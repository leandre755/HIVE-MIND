import { readOptionalJson } from '../utils/readOptionalJson.js';
import { safeExistsSync } from '../utils/safeFs.js';
import { isValidCredentialString, resolveEnvReference, stripQuotes } from '../utils/envValue.js';
import { resolveConfigPath } from '../config/ConfigPathResolver.js';
import { resolveEnvFilePath } from '../config/workspacePaths.js';
import { envResolver } from '../services/envResolver.js';
import { EmbeddingsService, EmbeddingConfig } from '../services/ai/EmbeddingsService.js';
import { SemanticMemory, SemanticMemoryDependencies } from '../services/memory/SemanticMemory.js';
import { logger } from '../utils/logger.js';
import { describeError } from '../utils/errorMessages.js';
import { db } from '../services/supabase.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ModelsConfigSchema, ModelsConfig } from '../config/config.schema.js';
import { config as appConfig } from '../config/index.js';

/** Réglage à compléter par l'utilisateur : le message suffit, sans pile d'appels. */
export class MissingConfigurationError extends Error {
  constructor(missing: string[]) {
    super(
      [
        'Configuration à compléter :',
        ...missing.map((item) => `  • ${item}`),
        `Ajoutez ces valeurs dans ${resolveEnvFilePath()}, puis relancez.`,
      ].join('\n'),
    );
    this.name = 'MissingConfigurationError';
  }
}

interface ServiceEntry {
  factory: () => unknown;
  singleton: boolean;
  instance: unknown;
}

export interface ContainerInitOptions {
  mode: 'full' | 'minimal';
}

interface ServiceStats {
  total: number;
  singletons: number;
  instances: number;
  services: Record<string, { singleton: boolean; created: boolean }>;
}

export interface ServiceRegistry {
  logger: typeof logger;
  supabase: typeof db;
  config: typeof appConfig;
  redis: typeof import('../services/redisClient.js').redis;
  adminService: typeof import('../services/adminService.js').adminService;
  userService: typeof import('../services/userService.js').userService;
  agentMemory: typeof import('../services/agentMemory.js').agentMemory;
  actionMemory: typeof import('../services/memory/ActionMemory.js').actionMemory;
  groupService: typeof import('../services/groupService.js').groupService;
  workingMemory: typeof import('../services/workingMemory.js').workingMemory;
  consciousness: typeof import('../services/consciousnessService.js').consciousness;
  moderation: typeof import('../services/moderationService.js').moderationService;
  embeddings: EmbeddingsService;
  quotaManager: typeof import('../services/quotaManager.js').quotaManager;
  voiceProvider: InstanceType<typeof import('../services/voice/voiceProvider.js').VoiceProvider>;
  voiceService: InstanceType<typeof import('../services/voice/minimax.js').MinimaxVoiceService>;
  transcriptionService: InstanceType<
    typeof import('../services/transcription/groqSTT.js').GroqTranscriptionService
  >;
  memory: SemanticMemory;
  graphMemory: typeof import('../services/graphMemory.js').graphMemory;
  knowledgeWeaver: typeof import('../services/knowledgeWeaver.js').knowledgeWeaver;
  consolidationService: typeof import('../services/consolidationService.js').consolidationService;
  geminiLiveProvider: InstanceType<
    typeof import('../services/audio/geminiLiveProvider.js').GeminiLiveProvider
  >;
  dream: typeof import('../services/dreamService.js').dreamService;
  runtime: InstanceType<
    typeof import('../services/runtime/RuntimeInfrastructure.js').AIRuntimeInfrastructure
  >;
  contextWindow: InstanceType<
    typeof import('../services/runtime/ContextWindowService.js').ContextWindowService
  >;
  facts: typeof import('../services/memory.js').factsMemory;
  workspace: typeof import('../services/memory.js').workspaceMemory;
  browser: typeof import('../services/browser/BrowserService.js').browserService;
  providerRouter: typeof import('../providers/index.js').providerRouter;
  db: typeof db;
}

const DEFAULT_CONTAINER_OPTIONS: ContainerInitOptions = Object.freeze({ mode: 'full' });

function isValidHttpUrl(val: unknown): val is string {
  return isValidCredentialString(val) && stripQuotes(val).startsWith('http');
}

export function resolveSupabaseCredentials(): { url: string; key: string } | null {
  const url = [process.env.SUPABASE_URL].find(isValidHttpUrl);
  // Chaque candidat est validé avant d'être retenu : un placeholder ne doit pas
  // masquer une valeur exploitable placée après lui.
  const key = [process.env.SUPABASE_KEY, process.env.SUPABASE_SERVICE_ROLE_KEY].find(
    isValidCredentialString,
  );

  return url && key ? { url: stripQuotes(url), key: stripQuotes(key) } : null;
}

/** Même lecture que le routeur : une clé acceptée ici est celle qu'il essaiera. */
function providerKey(provider: string): string | undefined {
  return envResolver.resolveProviderKey(provider) ?? undefined;
}

export function isRedisConfigured(): boolean {
  const url = resolveEnvReference(process.env.REDIS_URL);
  return isValidCredentialString(url) && /^rediss?:\/\//.test(url);
}

/** `credentials.json` n'est plus lu : le dire à qui l'a rempli, plutôt que l'ignorer en silence. */
function warnAboutCredentialsFile(): void {
  const path = resolveConfigPath('credentials.json');
  if (safeExistsSync(path)) {
    console.warn(
      `⚠️ ${path} n'est plus lu. Placez vos clés dans ${resolveEnvFilePath()}, puis supprimez ce fichier.`,
    );
  }
}

/**
 * Conteneur d'Injection de Dépendances
 * Gère le cycle de vie et l'accès aux services de l'application
 */
export class ServiceContainer {
  private services: Map<string, ServiceEntry> = new Map();
  private initialized: boolean = false;
  private mode: 'full' | 'minimal' = 'full';
  private initPromise: Promise<void> | null = null;
  /** Services facultatifs en panne : le bot tourne sans eux. */
  public readonly degradedServices: { service: string; reason: string }[] = [];

  public init(options: ContainerInitOptions = DEFAULT_CONTAINER_OPTIONS): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._doInit(options).catch((err) => {
      this.initPromise = null;
      throw err;
    });
    return this.initPromise;
  }

  private async _doInit(options: ContainerInitOptions): Promise<void> {
    if (this.initialized) return;
    this.mode = options.mode;

    const { supabase, modelsConfig } = this.loadConfig(options.mode);

    await this.registerBaseServices(supabase);
    this.registerEmbeddingService(modelsConfig);
    if (options.mode === 'minimal') {
      this.initialized = true;
      return;
    }

    await this.registerCoreMemoriesAndConsciousness();
    await this.registerQuotaManager();
    await this.registerOptional('Synthèse vocale', () => this.registerVoiceProvider(modelsConfig));
    await this.registerOptional('Voix MiniMax', () => this.registerMinimaxVoice(modelsConfig));
    await this.registerOptional('Transcription audio', () => this.registerGroqSTT(modelsConfig));
    await this.registerMemoryServices();

    const geminiKey = providerKey('gemini') ?? null;
    await this.registerOptional('Audio en direct', () => this.registerGeminiLive(geminiKey));
    await this.registerOptional('Rêve', () => this.registerDream());
    await this.registerRuntimeServices();
    await this.registerOptional('Navigateur', () => this.registerBrowser());
    await this.registerProviderRouter();

    this.initialized = true;
  }

  private loadConfig(mode: 'full' | 'minimal' = 'full'): {
    supabase: { url: string; key: string };
    modelsConfig: ModelsConfig;
  } {
    warnAboutCredentialsFile();
    const parsedModelsConfig = ModelsConfigSchema.parse(
      readOptionalJson(resolveConfigPath('models_config.json')),
    );

    const supabase = resolveSupabaseCredentials();
    // Une famille à la liste de modèles vide ne peut répondre à rien : sa clé ne suffit pas.
    const hasAiKey = Object.entries(parsedModelsConfig.familles ?? {}).some(
      ([family, settings]) => settings?.modeles?.length !== 0 && providerKey(family) !== undefined,
    );
    const missing: string[] = [];
    if (!supabase) {
      missing.push(
        'Configuration Supabase manquante ou incomplète : SUPABASE_URL et SUPABASE_KEY sont requis.',
      );
    }
    if (mode !== 'minimal' && !hasAiKey) {
      missing.push(
        "Aucune clé API d'IA configurée : une seule suffit, par exemple GEMINI_KEY ou OPENAI_KEY",
      );
    }
    if (!supabase || missing.length > 0) throw new MissingConfigurationError(missing);

    if (!isRedisConfigured()) {
      console.log(
        'ℹ️ [ServiceContainer] Redis non configuré : poursuite du démarrage en mode mémoire local (in-memory mock). Les budgets du jour et du mois repartiront de zéro à chaque redémarrage.',
      );
    }

    return { supabase, modelsConfig: parsedModelsConfig };
  }

  private async registerBaseServices(supabase: { url: string; key: string }) {
    this.register('logger', logger);
    db.reinit(supabase.url, supabase.key);
    this.register('supabase', db);
    this.register('db', db);
    this.register('config', appConfig);

    const { redis, switchToMock } = await import('../services/redisClient.js');
    if (!isRedisConfigured()) {
      switchToMock(redis);
    }
    this.register('redis', redis);

    const { adminService } = await import('../services/adminService.js');
    await adminService.init();
    this.register('adminService', adminService);

    const { userService } = await import('../services/userService.js');
    this.register('userService', userService);

    const { agentMemory } = await import('../services/agentMemory.js');
    this.register('agentMemory', agentMemory);
  }

  private async registerCoreMemoriesAndConsciousness() {
    const { actionMemory } = await import('../services/memory/ActionMemory.js');
    this.register('actionMemory', actionMemory);

    const { groupService } = await import('../services/groupService.js');
    this.register('groupService', groupService);

    const { workingMemory } = await import('../services/workingMemory.js');
    this.register('workingMemory', workingMemory);

    const { consciousness } = await import('../services/consciousnessService.js');
    this.register('consciousness', consciousness);

    const { moderationService } = await import('../services/moderationService.js');
    this.register('moderation', moderationService);
  }

  private registerEmbeddingService(modelsConfig: ModelsConfig) {
    const cfg = modelsConfig.reglages_generaux.embeddings.primary;

    const embeddingConfig: EmbeddingConfig = {
      geminiKey: providerKey('gemini'),
      openaiKey: providerKey('openai'),
      model: cfg.model,
      dimensions: cfg.dimensions,
    };

    this.register('embeddings', () => new EmbeddingsService(embeddingConfig), { singleton: true });
  }

  private async registerOptional(service: string, register: () => Promise<void>): Promise<void> {
    try {
      await register();
    } catch (error: unknown) {
      this.degradedServices.push({ service, reason: describeError(error) });
      console.warn('[ServiceContainer] %s désactivé :', service, error);
    }
  }

  private async registerQuotaManager() {
    const { quotaManager } = await import('../services/quotaManager.js');
    await quotaManager.init();
    this.register('quotaManager', quotaManager);
  }

  private async registerVoiceProvider(modelsConfig: ModelsConfig) {
    const { VoiceProvider } = await import('../services/voice/voiceProvider.js');
    const voiceProviderConfig = modelsConfig.voice_provider || {};
    const voiceProvider = new VoiceProvider(
      voiceProviderConfig,
      this.get('quotaManager') as unknown as ConstructorParameters<typeof VoiceProvider>[1],
    );
    this.register('voiceProvider', voiceProvider);
  }

  private async registerMinimaxVoice(modelsConfig: ModelsConfig) {
    const { MinimaxVoiceService } = await import('../services/voice/minimax.js');
    const minimaxKey = providerKey('minimax') ?? '';
    const voiceConfig = modelsConfig.voice_provider?.minimax_config ?? {};
    this.register('voiceService', new MinimaxVoiceService(minimaxKey, voiceConfig));
  }

  private async registerGroqSTT(modelsConfig: ModelsConfig) {
    const { GroqTranscriptionService } = await import('../services/transcription/groqSTT.js');
    const groqKey = providerKey('groq') ?? '';
    const sttConfig = modelsConfig.voice_provider?.stt_models?.[0] ?? {};
    this.register('transcriptionService', new GroqTranscriptionService(groqKey, sttConfig));
  }

  private async registerMemoryServices() {
    const dbService = this.get('supabase');
    const memoryDeps: SemanticMemoryDependencies = {
      supabase: dbService.client as SupabaseClient,
      embeddings: this.get('embeddings'),
      logger: this.get('logger'),
    };
    const memory = new SemanticMemory(memoryDeps);
    this.register('memory', memory);

    const { graphMemory } = await import('../services/graphMemory.js');
    this.register('graphMemory', graphMemory);

    const { knowledgeWeaver } = await import('../services/knowledgeWeaver.js');
    this.register('knowledgeWeaver', knowledgeWeaver);

    const { consolidationService } = await import('../services/consolidationService.js');
    this.register('consolidationService', consolidationService);
  }

  private async registerGeminiLive(geminiKey: string | null) {
    const { GeminiLiveProvider } = await import('../services/audio/geminiLiveProvider.js');
    this.register('geminiLiveProvider', new GeminiLiveProvider({ apiKey: geminiKey || '' }));
  }

  private async registerDream() {
    const { dreamService } = await import('../services/dreamService.js');
    this.register('dream', dreamService);
  }

  private async registerRuntimeServices() {
    const [runtimeModule, contextWindowModule, budgetModule, storeModule] = await Promise.all([
      import('../services/runtime/RuntimeInfrastructure.js'),
      import('../services/runtime/ContextWindowService.js'),
      import('../services/runtime/SpendingBudget.js'),
      import('../services/runtime/redisSpendingStore.js'),
    ]);
    const budget = new budgetModule.SpendingBudget(
      appConfig.app.budget,
      appConfig.scheduler.timezone,
      storeModule.redisSpendingStore,
    );
    this.register('runtime', () => new runtimeModule.AIRuntimeInfrastructure(budget), {
      singleton: true,
    });
    this.register('contextWindow', () => new contextWindowModule.ContextWindowService(), {
      singleton: true,
    });

    const { factsMemory, workspaceMemory } = await import('../services/memory.js');
    this.register('facts', factsMemory);
    this.register('workspace', workspaceMemory);
  }

  private async registerBrowser() {
    const { browserService } = await import('../services/browser/BrowserService.js');
    this.register('browser', browserService);
  }

  private async registerProviderRouter() {
    const providerModule = await import('../providers/index.js');
    if (typeof providerModule.loadAdapters === 'function') {
      await providerModule.loadAdapters();
    }
    this.register('providerRouter', providerModule.providerRouter);
  }

  /**
   * Enregistre un service
   */
  public register(name: string, factory: unknown, options: { singleton?: boolean } = {}): this {
    const { singleton = false } = options;
    if (!factory) {
      console.error(`[ServiceContainer] ❌ Tentative d'enregistrement de service NULL: ${name}`);
      return this;
    }
    if (this.services.has(name)) {
      console.warn(`[ServiceContainer] Service ${name} déjà enregistré - remplacement`);
    }
    const factoryFn = typeof factory === 'function' ? (factory as () => unknown) : () => factory;
    this.services.set(name, { factory: factoryFn, singleton, instance: null });
    const factoryObj = factory as { setContainer?: (container: ServiceContainer) => void };
    if (!singleton && typeof factoryObj.setContainer === 'function') {
      factoryObj.setContainer(this);
    }
    return this;
  }

  /**
   * Récupère un service
   */
  public get<K extends keyof ServiceRegistry>(name: K): ServiceRegistry[K];
  public get<T = unknown>(name: string): T;
  public get(name: string): unknown {
    const service = this.services.get(name);
    if (!service) {
      throw new Error(`[ServiceContainer] Service non trouvé: ${name}`);
    }
    if (service.singleton) {
      return this.getSingleton(name, service);
    }
    const instance = service.factory();
    const instObj = instance as { setContainer?: (container: ServiceContainer) => void } | null;
    if (instObj && typeof instObj.setContainer === 'function') {
      instObj.setContainer(this);
    }
    return instance;
  }

  private getSingleton(name: string, service: ServiceEntry): unknown {
    if (!service.instance) {
      console.log(`[ServiceContainer] 🔄 Création singleton: ${name}`);
      service.instance = service.factory();
      const instObj = service.instance as {
        setContainer?: (container: ServiceContainer) => void;
      } | null;
      if (instObj && typeof instObj.setContainer === 'function') {
        instObj.setContainer(this);
      }
    }
    return service.instance;
  }

  public has(name: string): boolean {
    return this.services.has(name);
  }

  public getStats(): ServiceStats {
    const stats: ServiceStats = {
      total: this.services.size,
      singletons: 0,
      instances: 0,
      services: {},
    };

    for (const [name, service] of this.services.entries()) {
      Reflect.set(stats.services, name, {
        singleton: service.singleton,
        created: !!service.instance,
      });
      if (service.singleton) stats.singletons++;
      if (service.instance) stats.instances++;
    }

    return stats;
  }
}

export const container = new ServiceContainer();
Object.assign(globalThis, { container });
export default container;
