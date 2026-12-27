import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  CompatibilityCallToolResultSchema,
  ListToolsResultSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { safeReadFileSync as readFileSync, safeExistsSync as existsSync } from '../utils/safeFs.js';
import { resolveConfigPath } from '../config/ConfigPathResolver.js';

export interface McpServerConfig {
  type: 'stdio' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
}

interface McpToolDefinition {
  type: string;
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
  _mcpServer: string;
  _mcpTool: string;
}

interface McpToolResult {
  success: boolean;
  data?: unknown;
  structuredContent?: Record<string, unknown>;
  error?: string;
  isError?: boolean;
  raw?: unknown;
}

interface McpToolContent {
  type: string;
  text?: string;
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Unknown error';
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
function buildSseTransport(name: string, def: Rec): SSEClientTransport {
  const rawUrl = typeof def.url === 'string' ? def.url.trim() : '';
  if (!rawUrl) throw new Error(`[MCP] Server ${name} (sse) missing required url`);
  const parsed = new URL(rawUrl);
  if (!/^https?:$/.test(parsed.protocol))
    throw new Error(`[MCP] Server ${name} (sse) requires http/https`);
  return new SSEClientTransport(parsed);
}
const isStr = (v: unknown): v is string => typeof v === 'string';
function buildStdioTransport(name: string, def: Rec): StdioClientTransport {
  const command = typeof def.command === 'string' ? def.command.trim() : '';
  if (!command) throw new Error(`[MCP] Server ${name} (stdio) missing required command`);
  const args = Array.isArray(def.args) ? def.args.filter(isStr) : [];
  const isPair = (e: [string, unknown]): e is [string, string] => isStr(e[1]);
  const pairs = isRec(def.env) ? Object.entries(def.env).filter(isPair) : null;
  const opt = pairs ? { command, args, env: Object.fromEntries(pairs) } : { command, args };
  return new StdioClientTransport(opt);
}
function buildTransport(name: string, def: unknown): SSEClientTransport | StdioClientTransport {
  if (!isRec(def)) throw new Error(`[MCP] Invalid config for server ${name}`);
  if (def.type === 'sse') return buildSseTransport(name, def);
  if (def.type === 'stdio') return buildStdioTransport(name, def);
  throw new Error(`[MCP] Server ${name} has unsupported transport type: ${String(def.type)}`);
}
function resolveMcpError(r: Rec): string {
  const c = Array.isArray(r.content) ? (r.content as unknown[]) : [];
  const t = c
    .flatMap((b) => (isRec(b) && b.type === 'text' && isStr(b.text) ? [b.text] : []))
    .join('\n');
  const sc = isRec(r.structuredContent) ? JSON.stringify(r.structuredContent) : '';
  return t.trim() || sc || (isStr(r.error) ? r.error : '') || 'Unknown MCP error';
}
function resolveMcpContent(r: Rec, c: unknown[], texts: string): McpToolResult {
  const sc = isRec(r.structuredContent) ? r.structuredContent : undefined;
  if (!sc) return { success: true, data: texts || (c.length ? c : ''), raw: c };
  const data = texts ? { text: texts, structuredContent: sc } : sc;
  return { success: true, data, structuredContent: sc, raw: c.length ? c : sc };
}
const closeAll = (...xs: Array<{ close(): unknown } | undefined>) =>
  Promise.allSettled(xs.map((x) => Promise.resolve().then(() => x?.close())));
type McpToolList = Awaited<ReturnType<Client['listTools']>>['tools'];
const publishedTools = new WeakMap<Client, McpToolList>();

function deduplicateOutputSchemaIds(tools: McpToolList): McpToolList {
  const idCounts = new Map<string, number>();
  for (const t of tools) {
    const id = isRec(t.outputSchema) && isStr(t.outputSchema.$id) ? t.outputSchema.$id : '';
    if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  }
  return tools.map((t) => {
    const rawId = t.outputSchema?.$id;
    if (!t.outputSchema || !isStr(rawId) || (idCounts.get(rawId) ?? 0) <= 1) return t;
    const schema = { ...t.outputSchema };
    delete schema.$id;
    return { ...t, outputSchema: schema };
  });
}

function syncToolMetadata(c: Client, tools: McpToolList): void {
  const cache = Reflect.get(c, 'cacheToolMetadata');
  if (typeof cache !== 'function') return;
  const cacheFn = cache as (tools: McpToolList) => void;
  const normalized = deduplicateOutputSchemaIds(tools);
  try {
    cacheFn.call(c, normalized);
  } catch {
    const sanitized = normalized.map((t) => {
      if (!('outputSchema' in t) || t.outputSchema === undefined) return t;
      try {
        cacheFn.call(c, [t]);
        return t;
      } catch {
        const rest = { ...t };
        delete rest.outputSchema;
        return rest;
      }
    });
    cacheFn.call(c, sanitized);
  }
}

function mergeTools(prev: McpToolList, next: McpToolList): McpToolList {
  const merged = new Map<string, McpToolList[number]>();
  for (const t of prev) merged.set(t.name, t);
  for (const t of next) merged.set(t.name, t);
  return [...merged.values()];
}

function fetchToolsPage(c: Client, cur: string | undefined, hasRawRequest: boolean) {
  const params = cur !== undefined ? { cursor: cur } : undefined;
  if (hasRawRequest) {
    return c.request({ method: 'tools/list', params }, ListToolsResultSchema);
  }
  return c.listTools(params);
}

async function listAllTools(c: Client) {
  const out: McpToolList = [];
  const seen = new Set<string>();
  const prev = publishedTools.get(c) ?? [];
  const hasRawRequest = typeof (c as { request?: unknown }).request === 'function';
  try {
    for (let i = 0, cur: string | undefined; i < 100; i++) {
      const r = await fetchToolsPage(c, cur, hasRawRequest);
      out.push(...r.tools);
      syncToolMetadata(c, mergeTools(prev, out));
      if (r.nextCursor === undefined) {
        publishedTools.set(c, out);
        syncToolMetadata(c, out);
        return out;
      }
      if (seen.has(r.nextCursor)) throw new Error('[MCP] Repeated pagination cursor');
      cur = r.nextCursor;
      seen.add(cur);
    }
    throw new Error('[MCP] Pagination limit exceeded');
  } catch (err: unknown) {
    if (publishedTools.has(c)) {
      syncToolMetadata(c, prev);
    }
    throw err;
  }
}
class McpClientService {
  private clients: Map<string, Client> = new Map();
  private connectingPromise: Promise<void> | null = null;

  constructor() {}

  private loadConfig(): Record<string, unknown> {
    const configPath = resolveConfigPath('.mcprc');
    if (existsSync(configPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf-8'));
        if (isRec(parsed)) return parsed;
        console.error('[MCP] Invalid .mcprc root: expected JSON object');
      } catch (error: unknown) {
        console.error('[MCP] Failed to parse .mcprc', extractErrorMessage(error));
      }
    }
    return {};
  }

  private async _connectConfiguredServers(): Promise<void> {
    const config = this.loadConfig();
    for (const [name, serverDef] of Object.entries(config)) {
      if (this.clients.has(name)) continue;

      let transport: SSEClientTransport | StdioClientTransport | undefined;
      let client: Client | undefined;
      try {
        transport = buildTransport(name, serverDef);
        const c = new Client({ name: 'hive-mind', version: '1.0.0' }, { capabilities: {} });
        client = c;
        let closed = false;
        c.onclose = () => {
          closed = true;
          if (this.clients.get(name) === c) this.clients.delete(name);
        };
        await c.connect(transport);
        if (closed) throw new Error('MCP transport closed during connect');
        this.clients.set(name, c);
        console.log(`[MCP] ✅ Connected to server: ${name}`);
      } catch (error: unknown) {
        await closeAll(client, transport);
        console.error('[MCP] ❌ Failed to connect to server %s:', name, extractErrorMessage(error));
      }
    }
  }

  async connectAll(): Promise<void> {
    if (this.connectingPromise) return this.connectingPromise;
    const run = this._connectConfiguredServers().finally(() => {
      if (this.connectingPromise === run) this.connectingPromise = null;
    });
    this.connectingPromise = run;
    return run;
  }

  async getTools(): Promise<McpToolDefinition[]> {
    await this.connectAll();

    const tools: McpToolDefinition[] = [];
    const usedNames = new Set<string>();
    for (const [name, client] of this.clients.entries()) {
      try {
        for (const tool of await listAllTools(client)) {
          if (tool.execution?.taskSupport === 'required') continue;
          const baseName = `mcp__${name}__${tool.name}`;
          let uniqueName = baseName;
          let suffix = 2;
          while (usedNames.has(uniqueName)) {
            uniqueName = `${baseName}__${suffix++}`;
          }
          usedNames.add(uniqueName);
          tools.push({
            type: 'function',
            function: {
              name: uniqueName,
              description: tool.description || `MCP Tool from ${name}`,
              parameters: tool.inputSchema as Record<string, unknown>,
            },
            _mcpServer: name,
            _mcpTool: tool.name,
          });
        }
      } catch (error: unknown) {
        console.error('[MCP] Failed to get tools from %s:', name, extractErrorMessage(error));
      }
    }
    return tools;
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpToolResult> {
    const client = this.clients.get(serverName);
    if (!client) {
      return { success: false, error: `[MCP] Server ${serverName} not connected` };
    }

    try {
      const result = await client.callTool(
        {
          name: toolName,
          arguments: args,
        },
        CompatibilityCallToolResultSchema,
      );
      const rec = result as Record<string, unknown>;

      if (result.isError) {
        return {
          success: false,
          error: resolveMcpError(rec),
          isError: true,
        };
      }

      const hasStructured = isRec(rec.structuredContent);
      const hasContentArray = 'content' in result && Array.isArray(result.content);
      const rawContent = hasContentArray ? (result.content as unknown[]) : [];
      if (hasStructured || rawContent.length > 0) {
        const texts = rawContent
          .filter((c): c is McpToolContent => isRec(c) && c.type === 'text' && isStr(c.text))
          .map((c) => c.text as string)
          .join('\n');
        return resolveMcpContent(rec, rawContent, texts);
      }

      if ('toolResult' in result) {
        return { success: true, data: result.toolResult };
      }

      if (hasContentArray) {
        return resolveMcpContent(rec, rawContent, '');
      }
      return { success: true, data: result };
    } catch (error: unknown) {
      const errorMessage = extractErrorMessage(error);
      console.error('[MCP] Failed to call tool %s on %s:', toolName, serverName, errorMessage);
      return { success: false, error: errorMessage };
    }
  }
}

export const mcpClient = new McpClientService();
export default mcpClient;
