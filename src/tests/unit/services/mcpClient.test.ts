import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

const { Client: RealMcpClient } = await import('@modelcontextprotocol/sdk/client/index.js');

type JsonRecord = Record<string, unknown>;
type TypedMock<Args extends unknown[], Result> = jest.MockedFunction<(...args: Args) => Result>;

const createTypedMock = <Args extends unknown[], Result>(
  impl?: (...args: Args) => Result,
): TypedMock<Args, Result> =>
  (impl
    ? jest.fn<(...args: Args) => Result>(impl)
    : jest.fn<(...args: Args) => Result>()) as unknown as TypedMock<Args, Result>;

interface SchemaLike {
  parse: (value: unknown) => JsonRecord;
}

interface ListToolsResponse {
  tools: Array<{ name: string; description?: string; inputSchema: JsonRecord }>;
  nextCursor?: string;
}

const connectMock = createTypedMock<[unknown], Promise<void>>();
const rawCallResultMock = createTypedMock<[], JsonRecord>();
const listToolsMock = createTypedMock<[unknown?], Promise<ListToolsResponse>>();
const callToolMock = createTypedMock<[unknown, SchemaLike], Promise<JsonRecord>>();
const clientCloseMock = createTypedMock<[], Promise<void>>();
const stdioCloseMock = createTypedMock<[], Promise<void>>();
const sseCloseMock = createTypedMock<[], Promise<void>>();

interface ClientMapEntry {
  callTool: typeof callToolMock;
  listTools: typeof listToolsMock;
}

interface MockClientInstance extends ClientMapEntry {
  connect: typeof connectMock;
  close: typeof clientCloseMock;
  onclose?: () => void;
}

const createdClients: MockClientInstance[] = [];
const mockClientCtor = createTypedMock<[], MockClientInstance>();
const stdioTransportCtor = createTypedMock<[unknown], { close: typeof stdioCloseMock }>();
const sseTransportCtor = createTypedMock<[URL], { close: typeof sseCloseMock }>();
const existsSyncMock = createTypedMock<[string], boolean>();
const readFileSyncMock = createTypedMock<[string, string], string>();

jest.unstable_mockModule('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: mockClientCtor,
}));
jest.unstable_mockModule('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: stdioTransportCtor,
}));
jest.unstable_mockModule('@modelcontextprotocol/sdk/client/sse.js', () => ({
  SSEClientTransport: sseTransportCtor,
}));
const actualSafeFs = await import('../../../utils/safeFs.js');
jest.unstable_mockModule('../../../utils/safeFs.js', () => ({
  ...actualSafeFs,
  safeExistsSync: existsSyncMock,
  safeReadFileSync: readFileSyncMock,
}));

const { mcpClient } = await import('../../../services/mcpClient.js');
const { default: mcpToolsPlugin } = await import('../../../plugins/base/mcp_tools/index.js');

const getClientsMap = () =>
  (mcpClient as unknown as { clients: Map<string, ClientMapEntry> }).clients;

const makeTextBlock = (text: string) => ({ type: 'text', text });
const makeToolDef = (name: string) => ({
  name,
  inputSchema: { type: 'object' },
});

const localStdioConfig = {
  type: 'stdio',
  command: 'node',
  args: ['s.js'],
  env: { SAFE: '1' },
};

const configureLocalServerConfig = () => {
  existsSyncMock.mockReturnValue(true);
  readFileSyncMock.mockReturnValue(JSON.stringify({ local: localStdioConfig }));
};

const registerMcpTestHooks = () => {
  beforeEach(() => {
    jest.clearAllMocks();
    connectMock.mockReset().mockResolvedValue(undefined);
    listToolsMock.mockReset().mockResolvedValue({ tools: [] });
    rawCallResultMock.mockReset().mockReturnValue({});
    callToolMock
      .mockReset()
      .mockImplementation(async (_request, schema) => schema.parse(rawCallResultMock()));
    clientCloseMock.mockReset().mockResolvedValue(undefined);
    stdioCloseMock.mockReset().mockResolvedValue(undefined);
    sseCloseMock.mockReset().mockResolvedValue(undefined);
    mockClientCtor.mockReset().mockImplementation(() => {
      const clientInstance: MockClientInstance = {
        connect: connectMock,
        listTools: listToolsMock,
        callTool: callToolMock,
        close: clientCloseMock,
      };
      createdClients.push(clientInstance);
      return clientInstance;
    });
    stdioTransportCtor.mockReset().mockImplementation(() => ({ close: stdioCloseMock }));
    sseTransportCtor.mockReset().mockImplementation(() => ({ close: sseCloseMock }));
    existsSyncMock.mockReset().mockReturnValue(false);
    readFileSyncMock.mockReset().mockReturnValue('{}');
    getClientsMap().clear();
    createdClients.length = 0;
    (mcpClient as unknown as { connectingPromise: Promise<void> | null }).connectingPromise = null;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    getClientsMap().clear();
    createdClients.length = 0;
    Reflect.deleteProperty(process.env, 'MCP_SECRET_TEST');
  });
};

describe('McpClientService — callTool normalization and errors', () => {
  registerMcpTestHooks();

  it('returns failure payload when callTool is called for a disconnected server', async () => {
    await expect(mcpClient.callTool('missing', 'ping', {})).resolves.toEqual({
      success: false,
      error: '[MCP] Server missing not connected',
    });
  });

  const structuredPayload = { count: 42 };
  const okBlock = makeTextBlock('ok');
  const hiBlock = makeTextBlock('hi');

  it.each([
    {
      label: 'text-only content block',
      rawResponse: { content: [okBlock] },
      expected: { success: true, data: 'ok', raw: [okBlock] },
    },
    {
      label: 'structuredContent-only response',
      rawResponse: { structuredContent: structuredPayload },
      expected: {
        success: true,
        data: structuredPayload,
        structuredContent: structuredPayload,
        raw: structuredPayload,
      },
    },
    {
      label: 'merged text content and structuredContent',
      rawResponse: { content: [hiBlock], structuredContent: structuredPayload },
      expected: {
        success: true,
        data: { text: 'hi', structuredContent: structuredPayload },
        structuredContent: structuredPayload,
        raw: [hiBlock],
      },
    },
    {
      label: 'structuredContent precedence over toolResult when both are present',
      rawResponse: { structuredContent: structuredPayload, toolResult: 'legacy' },
      expected: {
        success: true,
        data: structuredPayload,
        structuredContent: structuredPayload,
        raw: structuredPayload,
      },
    },
    {
      label: 'legacy toolResult compatibility field',
      rawResponse: { toolResult: 'legacy' },
      expected: { success: true, data: 'legacy' },
    },
    {
      label: 'isError with text content',
      rawResponse: { isError: true, content: [makeTextBlock('Denied')] },
      expected: { success: false, error: 'Denied', isError: true },
    },
    {
      label: 'isError with structuredContent fallback',
      rawResponse: { isError: true, structuredContent: { code: 500 } },
      expected: { success: false, error: '{"code":500}', isError: true },
    },
    {
      label: 'isError with empty content fallback',
      rawResponse: { isError: true, content: [] },
      expected: { success: false, error: 'Unknown MCP error', isError: true },
    },
  ])(
    'normalizes $label via CompatibilityCallToolResultSchema',
    async ({ rawResponse, expected }) => {
      getClientsMap().set('srv', { callTool: callToolMock, listTools: listToolsMock });
      rawCallResultMock.mockReturnValueOnce(rawResponse);

      const result = await mcpClient.callTool('srv', 'toolName', {});

      expect(result).toEqual(expected);
    },
  );

  it('guards against null entries in content array for both isError and normal responses', async () => {
    getClientsMap().set('srv', { callTool: callToolMock, listTools: listToolsMock });

    callToolMock.mockResolvedValueOnce({ isError: true, content: [null], error: 'Fallback err' });
    await expect(mcpClient.callTool('srv', 'toolName', {})).resolves.toEqual({
      success: false,
      error: 'Fallback err',
      isError: true,
    });

    callToolMock.mockResolvedValueOnce({ content: [null, okBlock] });
    await expect(mcpClient.callTool('srv', 'toolName', {})).resolves.toEqual({
      success: true,
      data: 'ok',
      raw: [null, okBlock],
    });

    callToolMock.mockResolvedValueOnce({ content: [] });
    await expect(mcpClient.callTool('srv', 'toolName', {})).resolves.toEqual({
      success: true,
      data: '',
      raw: [],
    });
  });

  it('returns failure payload when callTool throws a transport error', async () => {
    getClientsMap().set('srv', { callTool: callToolMock, listTools: listToolsMock });
    callToolMock.mockRejectedValueOnce(new Error('transport closed'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await mcpClient.callTool('srv', 'rf', {});

    expect(result).toEqual({ success: false, error: 'transport closed' });
    expect(errorSpy).toHaveBeenCalledWith(
      '[MCP] Failed to call tool %s on %s:',
      'rf',
      'srv',
      'transport closed',
    );
  });
});

describe('McpClientService — config loading and connection lifecycle', () => {
  registerMcpTestHooks();

  it('returns empty tools when .mcprc does not exist', async () => {
    existsSyncMock.mockReturnValue(false);

    const tools = await mcpClient.getTools();

    expect(tools).toEqual([]);
    expect(readFileSyncMock).not.toHaveBeenCalled();
  });

  it('logs an error and returns empty tools when .mcprc root is not a JSON object', async () => {
    existsSyncMock.mockReturnValue(true);
    readFileSyncMock.mockReturnValue('null');
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const tools = await mcpClient.getTools();

    expect(tools).toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith('[MCP] Invalid .mcprc root: expected JSON object');
  });

  it('logs parse errors and returns empty tools when .mcprc contains malformed JSON', async () => {
    existsSyncMock.mockReturnValue(true);
    readFileSyncMock.mockReturnValue('{bad');
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const tools = await mcpClient.getTools();

    expect(tools).toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith('[MCP] Failed to parse .mcprc', expect.any(String));
  });

  it('connects valid stdio server without leaking process env while cleaning up failed or closed connections', async () => {
    process.env.MCP_SECRET_TEST = 'do-not-leak';
    existsSyncMock.mockReturnValue(true);
    readFileSyncMock.mockReturnValue(
      JSON.stringify({
        downSse: { type: 'sse', url: 'http://127.0.0.1:9998' },
        closedDuringConnectSse: { type: 'sse', url: 'https://h/sse' },
        local: localStdioConfig,
        blankCommandStdio: { type: 'stdio', command: '  ' },
        forbiddenFileSse: { type: 'sse', url: 'file:///x' },
        unsupportedTransport: { type: 'http' },
      }),
    );
    connectMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    connectMock.mockImplementationOnce(async () => {
      createdClients.at(-1)?.onclose?.();
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await mcpClient.connectAll();

    expect(stdioTransportCtor).toHaveBeenCalledTimes(1);
    expect(stdioTransportCtor).toHaveBeenCalledWith({
      command: 'node',
      args: ['s.js'],
      env: { SAFE: '1' },
    });
    expect(sseTransportCtor).toHaveBeenCalledTimes(2);
    expect(sseCloseMock).toHaveBeenCalledTimes(2);
    expect(clientCloseMock).toHaveBeenCalledTimes(2);
    expect(stdioCloseMock).not.toHaveBeenCalled();
    expect(connectMock).toHaveBeenCalledTimes(3);
    expect([...getClientsMap().keys()]).toEqual(['local']);
    expect(errorSpy).toHaveBeenCalled();
  });
});

describe('McpClientService — pagination and reconnects', () => {
  registerMcpTestHooks();

  it('paginates across undefined, empty-string, and non-empty cursors and latches concurrent getTools calls', async () => {
    configureLocalServerConfig();
    listToolsMock.mockImplementation(async (params) => {
      const cursor = (params as { cursor?: string } | undefined)?.cursor;
      if (cursor === undefined) return { tools: [makeToolDef('s1')], nextCursor: '' };
      if (cursor === '') return { tools: [makeToolDef('s2')], nextCursor: 'p3' };
      return { tools: [makeToolDef('s3')] };
    });

    const [firstCallTools, secondCallTools] = await Promise.all([
      mcpClient.getTools(),
      mcpClient.getTools(),
    ]);

    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(firstCallTools).toHaveLength(3);
    expect(secondCallTools).toHaveLength(3);
    expect(firstCallTools.map((tool) => tool.function.name)).toEqual([
      'mcp__local__s1',
      'mcp__local__s2',
      'mcp__local__s3',
    ]);
    expect(listToolsMock.mock.calls.map((callArgs) => callArgs[0])).toEqual(
      expect.arrayContaining([undefined, { cursor: '' }, { cursor: 'p3' }]),
    );
  });

  it('reconnects cleanly on getTools after an existing client triggers onclose', async () => {
    configureLocalServerConfig();
    listToolsMock.mockResolvedValue({ tools: [makeToolDef('s1')] });

    await mcpClient.getTools();
    expect(connectMock).toHaveBeenCalledTimes(1);

    createdClients.forEach((clientInstance) => clientInstance.onclose?.());
    const reconnectedTools = await mcpClient.getTools();

    expect(connectMock).toHaveBeenCalledTimes(2);
    expect(reconnectedTools.map((tool) => tool.function.name)).toEqual(['mcp__local__s1']);
  });

  it('rejects repeated pagination cursors without publishing partial tools', async () => {
    configureLocalServerConfig();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    listToolsMock.mockImplementation(async (params) => {
      const cursor = (params as { cursor?: string } | undefined)?.cursor;
      if (cursor === undefined) return { tools: [makeToolDef('a')], nextCursor: 'dup' };
      return { tools: [makeToolDef('b')], nextCursor: 'dup' };
    });

    const tools = await mcpClient.getTools();

    expect(tools).toEqual([]);
    expect(listToolsMock).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenCalledWith(
      '[MCP] Failed to get tools from %s:',
      'local',
      expect.stringContaining('[MCP] Repeated pagination cursor'),
    );
  });

  it('succeeds at the exact 100-page boundary when the 100th page omits nextCursor', async () => {
    configureLocalServerConfig();
    listToolsMock.mockImplementation(async () => {
      const pageIndex = listToolsMock.mock.calls.length - 1;
      return {
        tools: [makeToolDef(`t${pageIndex}`)],
        ...(pageIndex < 99 ? { nextCursor: `c${pageIndex}` } : {}),
      };
    });

    const tools = await mcpClient.getTools();

    expect(listToolsMock).toHaveBeenCalledTimes(100);
    expect(tools).toHaveLength(100);
    expect(tools[0]?.function.name).toBe('mcp__local__t0');
    expect(tools[99]?.function.name).toBe('mcp__local__t99');
  });

  it('throws pagination limit exceeded when page 100 still returns a cursor and publishes no partial tools', async () => {
    configureLocalServerConfig();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    listToolsMock.mockImplementation(async () => {
      const pageIndex = listToolsMock.mock.calls.length - 1;
      return {
        tools: [makeToolDef(`t${pageIndex}`)],
        nextCursor: `c${pageIndex}`,
      };
    });

    const tools = await mcpClient.getTools();

    expect(tools).toEqual([]);
    expect(listToolsMock).toHaveBeenCalledTimes(100);
    expect(errorSpy).toHaveBeenCalledWith(
      '[MCP] Failed to get tools from %s:',
      'local',
      expect.stringContaining('[MCP] Pagination limit exceeded'),
    );
  });
});

describe('McpClientService — real-SDK output validator sync', () => {
  registerMcpTestHooks();

  it('re-syncs SDK output validators across all paginated pages in listAllTools', async () => {
    configureLocalServerConfig();
    const realClient = new RealMcpClient({ name: 'test-client', version: '1.0.0' });

    const transport: {
      start: () => Promise<void>;
      close: () => Promise<void>;
      send: (msg: {
        jsonrpc: string;
        id?: number;
        method?: string;
        params?: JsonRecord;
      }) => Promise<void>;
      onmessage?: (msg: unknown) => void;
    } = {
      start: async () => {},
      close: async () => {},
      send: async (msg) => {
        if (msg.id === undefined) return;
        let result: JsonRecord = {};
        if (msg.method === 'initialize') {
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-srv', version: '1.0.0' },
          };
        } else if (msg.method === 'tools/list') {
          const cursor = msg.params?.cursor;
          result =
            cursor === undefined
              ? {
                  tools: [
                    {
                      name: 'lookup',
                      inputSchema: { type: 'object' },
                      outputSchema: {
                        type: 'object',
                        properties: { count: { type: 'number' } },
                        required: ['count'],
                      },
                    },
                  ],
                  nextCursor: 'page-2',
                }
              : {
                  tools: [{ name: 'other', inputSchema: { type: 'object' } }],
                };
        } else if (msg.method === 'tools/call') {
          result = { structuredContent: { count: 'bad' } };
        }
        queueMicrotask(() => {
          transport.onmessage?.({ jsonrpc: '2.0', id: msg.id, result });
        });
      },
    };

    stdioTransportCtor.mockImplementationOnce(
      () => transport as unknown as { close: typeof stdioCloseMock },
    );
    mockClientCtor.mockImplementationOnce(() => realClient as unknown as MockClientInstance);

    const tools = await mcpClient.getTools();
    expect(tools.map((t) => t.function.name)).toEqual(['mcp__local__lookup', 'mcp__local__other']);

    await expect(realClient.callTool({ name: 'lookup', arguments: {} })).rejects.toThrow(
      /structured content|Invalid/i,
    );
    await realClient.close();
  });
});

describe('McpClientService — real-SDK uncompilable outputSchema isolation', () => {
  registerMcpTestHooks();

  it('strips only uncompilable outputSchema without dropping usable tools', async () => {
    configureLocalServerConfig();
    const realClient = new RealMcpClient({ name: 'test-client', version: '1.0.0' });

    const transport: {
      start: () => Promise<void>;
      close: () => Promise<void>;
      send: (msg: {
        jsonrpc: string;
        id?: number;
        method?: string;
        params?: JsonRecord;
      }) => Promise<void>;
      onmessage?: (msg: unknown) => void;
    } = {
      start: async () => {},
      close: async () => {},
      send: async (msg) => {
        if (msg.id === undefined) return;
        let result: JsonRecord = {};
        if (msg.method === 'initialize') {
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-srv', version: '1.0.0' },
          };
        } else if (msg.method === 'tools/list') {
          result = {
            tools: [
              {
                name: 'broken_schema_tool',
                inputSchema: { type: 'object' },
                outputSchema: {
                  type: 'object',
                  properties: { bad: { type: 'not_a_valid_json_schema_type' } },
                },
              },
              {
                name: 'valid_tool',
                inputSchema: { type: 'object' },
                outputSchema: {
                  type: 'object',
                  properties: { count: { type: 'number' } },
                  required: ['count'],
                },
              },
            ],
          };
        } else if (msg.method === 'tools/call') {
          result = { structuredContent: { count: 'bad' } };
        }
        queueMicrotask(() => {
          transport.onmessage?.({ jsonrpc: '2.0', id: msg.id, result });
        });
      },
    };

    stdioTransportCtor.mockImplementationOnce(
      () => transport as unknown as { close: typeof stdioCloseMock },
    );
    mockClientCtor.mockImplementationOnce(() => realClient as unknown as MockClientInstance);

    const tools = await mcpClient.getTools();
    expect(tools.map((t) => t.function.name)).toEqual([
      'mcp__local__broken_schema_tool',
      'mcp__local__valid_tool',
    ]);

    const brokenRes = await mcpClient.callTool('local', 'broken_schema_tool', {});
    expect(brokenRes.success).toBe(true);

    const validRes = await mcpClient.callTool('local', 'valid_tool', {});
    expect(validRes.success).toBe(false);

    await realClient.close();
  });

  it('preserves published output validators while overlapping getTools() pauses mid-pagination', async () => {
    configureLocalServerConfig();
    const realClient = new RealMcpClient({ name: 'test-client', version: '1.0.0' });
    let listCallCount = 0;
    let releaseSecondPage!: () => void;
    const secondPageGate = new Promise<void>((resolve) => {
      releaseSecondPage = resolve;
    });
    let pausedAtSecondPage!: () => void;
    const reachedSecondPage = new Promise<void>((resolve) => {
      pausedAtSecondPage = resolve;
    });

    const transport: {
      start: () => Promise<void>;
      close: () => Promise<void>;
      send: (msg: {
        jsonrpc: string;
        id?: number;
        method?: string;
        params?: JsonRecord;
      }) => Promise<void>;
      onmessage?: (msg: unknown) => void;
    } = {
      start: async () => {},
      close: async () => {},
      send: async (msg) => {
        if (msg.id === undefined) return;
        let result: JsonRecord = {};
        if (msg.method === 'initialize') {
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-srv', version: '1.0.0' },
          };
        } else if (msg.method === 'tools/list') {
          listCallCount++;
          const cursor = msg.params?.cursor;
          if (listCallCount === 4) {
            pausedAtSecondPage();
            await secondPageGate;
          }
          result =
            cursor === undefined
              ? {
                  tools: [{ name: 'first', inputSchema: { type: 'object' } }],
                  nextCursor: 'page-2',
                }
              : {
                  tools: [
                    {
                      name: 'lookup',
                      inputSchema: { type: 'object' },
                      outputSchema: {
                        type: 'object',
                        properties: { count: { type: 'number' } },
                        required: ['count'],
                      },
                    },
                  ],
                };
        } else if (msg.method === 'tools/call') {
          result = { structuredContent: { count: 'bad' } };
        }
        queueMicrotask(() => {
          transport.onmessage?.({ jsonrpc: '2.0', id: msg.id, result });
        });
      },
    };

    stdioTransportCtor.mockImplementationOnce(
      () => transport as unknown as { close: typeof stdioCloseMock },
    );
    mockClientCtor.mockImplementationOnce(() => realClient as unknown as MockClientInstance);

    const firstTools = await mcpClient.getTools();
    expect(firstTools.map((t) => t.function.name)).toEqual([
      'mcp__local__first',
      'mcp__local__lookup',
    ]);

    const secondGetToolsPromise = mcpClient.getTools();
    await reachedSecondPage;

    const callRes = await mcpClient.callTool('local', 'lookup', {});
    expect(callRes.success).toBe(false);

    releaseSecondPage();
    await secondGetToolsPromise;
    await realClient.close();
  });
});

describe('McpClientService — real-SDK validator rollback on error', () => {
  registerMcpTestHooks();

  it('restores previously published output validators when listAllTools fails mid-pagination', async () => {
    configureLocalServerConfig();
    const realClient = new RealMcpClient({ name: 'test-client', version: '1.0.0' });
    let listCallCount = 0;

    const transport: {
      start: () => Promise<void>;
      close: () => Promise<void>;
      send: (msg: {
        jsonrpc: string;
        id?: number;
        method?: string;
        params?: JsonRecord;
      }) => Promise<void>;
      onmessage?: (msg: unknown) => void;
    } = {
      start: async () => {},
      close: async () => {},
      send: async (msg) => {
        if (msg.id === undefined) return;
        if (msg.method === 'tools/list') {
          listCallCount++;
          if (listCallCount === 4) {
            queueMicrotask(() => {
              transport.onmessage?.({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32603, message: 'page 2 failed' },
              });
            });
            return;
          }
        }
        let result: JsonRecord = {};
        if (msg.method === 'initialize') {
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-srv', version: '1.0.0' },
          };
        } else if (msg.method === 'tools/list') {
          const cursor = msg.params?.cursor;
          result =
            cursor === undefined
              ? {
                  tools: [{ name: 'first', inputSchema: { type: 'object' } }],
                  nextCursor: 'page-2',
                }
              : {
                  tools: [
                    {
                      name: 'lookup',
                      inputSchema: { type: 'object' },
                      outputSchema: {
                        type: 'object',
                        properties: { count: { type: 'number' } },
                        required: ['count'],
                      },
                    },
                  ],
                };
        } else if (msg.method === 'tools/call') {
          result = { structuredContent: { count: 'bad' } };
        }
        queueMicrotask(() => {
          transport.onmessage?.({ jsonrpc: '2.0', id: msg.id, result });
        });
      },
    };

    stdioTransportCtor.mockImplementationOnce(
      () => transport as unknown as { close: typeof stdioCloseMock },
    );
    mockClientCtor.mockImplementationOnce(() => realClient as unknown as MockClientInstance);

    const firstTools = await mcpClient.getTools();
    expect(firstTools.map((t) => t.function.name)).toEqual([
      'mcp__local__first',
      'mcp__local__lookup',
    ]);

    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const failedRefreshTools = await mcpClient.getTools();
    expect(failedRefreshTools).toEqual([]);

    const callRes = await mcpClient.callTool('local', 'lookup', {});
    expect(callRes.success).toBe(false);
    expect(errorSpy).toHaveBeenCalled();

    await realClient.close();
  });

  it('skips taskSupport required tools and disambiguates colliding tool names in getTools', async () => {
    configureLocalServerConfig();
    listToolsMock.mockResolvedValueOnce({
      tools: [
        { name: 'dup', inputSchema: { type: 'object' } },
        { name: 'dup', inputSchema: { type: 'object' } },
        {
          name: 'task_only',
          inputSchema: { type: 'object' },
          execution: { taskSupport: 'required' },
        } as unknown as { name: string; inputSchema: JsonRecord },
        {
          name: 'task_opt',
          inputSchema: { type: 'object' },
          execution: { taskSupport: 'optional' },
        } as unknown as { name: string; inputSchema: JsonRecord },
      ],
    });

    const tools = await mcpClient.getTools();
    expect(tools.map((t) => t.function.name)).toEqual([
      'mcp__local__dup',
      'mcp__local__dup__2',
      'mcp__local__task_opt',
    ]);
  });

  it('rejects stale or unadvertised tool names in mcpToolsPlugin.execute without calling callTool', async () => {
    getClientsMap().set('local', { callTool: callToolMock, listTools: listToolsMock });
    rawCallResultMock.mockReturnValue({ content: [makeTextBlock('ran')] });

    mcpToolsPlugin.toolDefinitions = [
      {
        type: 'function',
        function: {
          name: 'mcp__local__report__daily',
          description: 'Daily report',
          parameters: { type: 'object' },
        },
        _mcpServer: 'local',
        _mcpTool: 'report__daily',
      },
    ];

    const viaDef = await mcpToolsPlugin.execute({}, {}, 'mcp__local__report__daily');
    expect(viaDef.success).toBe(true);
    expect(callToolMock).toHaveBeenLastCalledWith(
      { name: 'report__daily', arguments: {} },
      expect.anything(),
    );

    callToolMock.mockClear();
    mcpToolsPlugin.toolDefinitions = [];
    const staleRes = await mcpToolsPlugin.execute({}, {}, 'mcp__local__report__daily');
    expect(staleRes.success).toBe(false);
    expect(staleRes.message).toContain('Unknown tool format');
    expect(callToolMock).not.toHaveBeenCalled();

    const invalidFmt = await mcpToolsPlugin.execute({}, {}, 'invalid_tool');
    expect(invalidFmt.success).toBe(false);
  });
});

describe('McpClientService — duplicate outputSchema.$id isolation', () => {
  registerMcpTestHooks();

  it('isolates validators when two tools share the same outputSchema.$id', async () => {
    configureLocalServerConfig();
    const realClient = new RealMcpClient({ name: 'test-client', version: '1.0.0' });

    const transport: {
      start: () => Promise<void>;
      close: () => Promise<void>;
      send: (msg: {
        jsonrpc: string;
        id?: number;
        method?: string;
        params?: JsonRecord;
      }) => Promise<void>;
      onmessage?: (msg: unknown) => void;
    } = {
      start: async () => {},
      close: async () => {},
      send: async (msg) => {
        if (msg.id === undefined) return;
        let result: JsonRecord = {};
        if (msg.method === 'initialize') {
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-srv', version: '1.0.0' },
          };
        } else if (msg.method === 'tools/list') {
          result = {
            tools: [
              {
                name: 'tool_a',
                inputSchema: { type: 'object' },
                outputSchema: {
                  $id: 'https://example.com/shared',
                  type: 'object',
                  properties: { a: { type: 'number' } },
                  required: ['a'],
                },
              },
              {
                name: 'tool_b',
                inputSchema: { type: 'object' },
                outputSchema: {
                  $id: 'https://example.com/shared',
                  type: 'object',
                  properties: { b: { type: 'string' } },
                  required: ['b'],
                },
              },
            ],
          };
        } else if (msg.method === 'tools/call') {
          result = { structuredContent: { b: 'ok' } };
        }
        queueMicrotask(() => {
          transport.onmessage?.({ jsonrpc: '2.0', id: msg.id, result });
        });
      },
    };

    stdioTransportCtor.mockImplementationOnce(
      () => transport as unknown as { close: typeof stdioCloseMock },
    );
    mockClientCtor.mockImplementationOnce(() => realClient as unknown as MockClientInstance);

    const tools = await mcpClient.getTools();
    expect(tools.map((t) => t.function.name)).toEqual(['mcp__local__tool_a', 'mcp__local__tool_b']);

    const resB = await mcpClient.callTool('local', 'tool_b', {});
    expect(resB.success).toBe(true);

    await realClient.close();
  });
});
