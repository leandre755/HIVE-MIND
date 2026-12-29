/**
 * Layer 0 Model Registry
 *
 * Loads models_config.json and resolves the configuration for each model.
 */

import { resolveConfigPath } from '../../config/ConfigPathResolver.js';
import { safeReadFileSync } from '../../utils/safeFs.js';
import {
  ModelCapabilities,
  ProtocolDialect,
  resolveCapabilities,
  resolveProtocolDialect,
} from '../GenerationParams.js';
import {
  validateCrossReferences,
  validateModelsConfig,
  validateServicesConfig,
} from './configValidator.js';
import { InvalidRequestError } from './errors.js';

export interface ResolvedModelConfig {
  modelId: string;
  provider: string;
  base_url?: string;
  protocol_family: ProtocolDialect;
  /** Name of the dedicated adapter, for providers whose API follows no shared protocol. */
  native_adapter?: string;
  header_family: string;
  capabilities: ModelCapabilities;
  familyConfig?: Record<string, unknown>;
  modelMeta?: Record<string, unknown>;
}

/**
 * Families served by a file in `providers/adapters` without declaring a `protocol_family`.
 * Their `base_url` is informative: only their adapter knows how to call them.
 */
const NATIVE_ADAPTER_FAMILIES: ReadonlySet<string> = new Set([
  'groq',
  'cohere',
  'cloudflare',
  'huggingface',
  'modal',
]);

/** `undefined` when nothing tells how to call the family: its models are not indexed. */
function dialectOf(
  providerName: string,
  familyEntry: Record<string, unknown>,
  isNative: boolean,
): ProtocolDialect | undefined {
  try {
    return resolveProtocolDialect(providerName, familyEntry);
  } catch {
    const baseUrl = familyEntry['base_url'];
    const hasBaseUrl = typeof baseUrl === 'string' && baseUrl.length > 0;
    return isNative || hasBaseUrl ? 'openai-compatible' : undefined;
  }
}

/** A model listed by several families belongs to the first one, in priority order. */
function familyOrder(configData: Record<string, unknown>, familyNames: string[]): string[] {
  const settings = configData['reglages_generaux'] as Record<string, unknown> | undefined;
  const priority = settings?.['familles_prioritaires'];
  const known = new Set(familyNames);
  const first = Array.isArray(priority) ? priority.filter((name) => known.has(name)) : [];
  return [...new Set([...first, ...familyNames])];
}

export function defaultModelsConfigPath(): string {
  return resolveConfigPath('models_config.json');
}

/**
 * Resolves the default path for services_config.json.
 */
function defaultServicesConfigPath(): string {
  return resolveConfigPath('services_config.json');
}

/**
 * Reads and parses a JSON file synchronously, returning undefined on failure.
 * Used for optional config loading (services_config.json) where absence is non-fatal.
 */
function tryReadJson(filePath: string): Record<string, unknown> | undefined {
  try {
    const content = safeReadFileSync(filePath, 'utf-8');
    return JSON.parse(content) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export class ModelRegistry {
  private static instance: ModelRegistry | null = null;
  private modelMap: Map<string, ResolvedModelConfig> = new Map();
  private rawConfig: Record<string, unknown> = {};

  constructor(configPathOrObject?: string | Record<string, unknown>) {
    this.load(configPathOrObject);
  }

  public load(configPathOrObject?: string | Record<string, unknown>): void {
    let configData: Record<string, unknown>;
    if (typeof configPathOrObject === 'object' && configPathOrObject !== null) {
      configData = configPathOrObject;
    } else {
      const filePath = configPathOrObject ?? defaultModelsConfigPath();
      const content = safeReadFileSync(filePath, 'utf-8');
      configData = JSON.parse(content) as Record<string, unknown>;
    }
    this.rawConfig = configData;
    this.buildIndex(configData);
    this.runConfigValidation(configData);
  }

  /**
   * Runs structural validation on both config files (warn-only).
   * Loads services_config.json independently to enable cross-reference checks.
   * Validation failures are logged as warnings and never block boot.
   */
  private runConfigValidation(modelsConfig: Record<string, unknown>): void {
    try {
      validateModelsConfig(modelsConfig);
    } catch (err) {
      console.warn('[ModelRegistry] models_config validation failed:', (err as Error).message);
    }

    const servicesConfig = tryReadJson(defaultServicesConfigPath());
    if (servicesConfig === undefined) {
      console.warn(
        '[ModelRegistry] services_config.json not found — skipping service validations.',
      );
      return;
    }

    try {
      validateServicesConfig(servicesConfig);
    } catch (err) {
      console.warn('[ModelRegistry] services_config validation failed:', (err as Error).message);
    }

    try {
      validateCrossReferences(modelsConfig, servicesConfig);
    } catch (err) {
      console.warn('[ModelRegistry] cross-reference validation failed:', (err as Error).message);
    }
  }

  private buildIndex(configData: Record<string, unknown>): void {
    this.modelMap.clear();
    const familles = (Reflect.get(configData, 'familles') ?? {}) as Record<
      string,
      Record<string, unknown>
    >;
    const familyEntries = new Map(Object.entries(familles));
    for (const providerName of familyOrder(configData, [...familyEntries.keys()])) {
      const familyEntry = familyEntries.get(providerName);
      if (typeof familyEntry === 'object' && familyEntry !== null) {
        this.indexFamily(providerName, familyEntry);
      }
    }
  }

  private indexFamily(providerName: string, familyEntry: Record<string, unknown>): void {
    const isNative =
      NATIVE_ADAPTER_FAMILIES.has(providerName) && familyEntry['protocol_family'] === undefined;
    const protocolFamily = dialectOf(providerName, familyEntry, isNative);
    if (protocolFamily === undefined) return;

    const headerFamily = this.resolveHeaderFamily(familyEntry);
    const rawBaseUrl = familyEntry['base_url'];
    const baseUrl = typeof rawBaseUrl === 'string' ? rawBaseUrl : undefined;

    const modeles = Array.isArray(familyEntry['modeles']) ? familyEntry['modeles'] : [];
    for (const m of modeles) {
      if (typeof m !== 'object' || m === null) continue;
      const mObj = m as Record<string, unknown>;
      const modelId = mObj['id'];
      if (typeof modelId !== 'string' || modelId.length === 0) continue;

      if (this.modelMap.has(modelId)) continue;

      const capabilities = resolveCapabilities(modelId, familyEntry);

      this.modelMap.set(modelId, {
        modelId,
        provider: providerName,
        base_url: baseUrl,
        protocol_family: protocolFamily,
        ...(isNative ? { native_adapter: providerName } : {}),
        header_family: headerFamily,
        capabilities,
        familyConfig: familyEntry,
        modelMeta: mObj,
      });
    }
  }

  private resolveHeaderFamily(familyEntry: Record<string, unknown>): string {
    const rawHeaderName = familyEntry['header_family'];
    if (typeof rawHeaderName === 'string' && rawHeaderName.trim().length > 0) {
      return rawHeaderName.trim();
    }
    return 'standard-bearer';
  }

  public getModelConfig(modelId: string): ResolvedModelConfig {
    const modelConfig = this.modelMap.get(modelId);
    if (!modelConfig) {
      throw new InvalidRequestError(`Model "${modelId}" is not registered in models_config.json`, {
        providerCode: 'MODEL_NOT_FOUND',
      });
    }
    return modelConfig;
  }

  public hasModel(modelId: string): boolean {
    return this.modelMap.has(modelId);
  }

  public listModels(): string[] {
    return Array.from(this.modelMap.keys());
  }

  public getRawConfig(): Record<string, unknown> {
    return this.rawConfig;
  }

  public static getInstance(): ModelRegistry {
    if (!ModelRegistry.instance) {
      ModelRegistry.instance = new ModelRegistry();
    }
    return ModelRegistry.instance;
  }

  public static resetInstance(): void {
    ModelRegistry.instance = null;
  }
}

export function getModelConfig(modelId: string): ResolvedModelConfig {
  return ModelRegistry.getInstance().getModelConfig(modelId);
}
