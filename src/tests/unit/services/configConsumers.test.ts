import { describe, beforeEach, afterEach, it, expect, jest } from '@jest/globals';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  safeMkdirSync,
  safeWriteFileSync,
  safeRemoveDirectorySync,
  safeExistsSync,
  safeReadFileSync,
  safeSymlinkSync,
} from '../../../utils/safeFs.js';
import {
  resolveConfigPath,
  resolveDefaultsConfigDir,
  resolveLegacyConfigDir,
  resolveUserConfigDir,
  isPathInside,
  isTemplateOrReadOnlyConfig,
  clearLegacyWarningsCache,
} from '../../../config/ConfigPathResolver.js';
import { QuotaManager } from '../../../services/quotaManager.js';
import { envResolver } from '../../../services/envResolver.js';
import {
  MissingConfigurationError,
  ServiceContainer,
  isRedisConfigured,
  resolveSupabaseCredentials,
} from '../../../core/ServiceContainer.js';
import { InMemoryRedisMock, redis } from '../../../services/redisClient.js';
import { isValidCredentialString, resolveEnvReference } from '../../../utils/envValue.js';
import { readOptionalJson } from '../../../utils/readOptionalJson.js';
import { HuggingFaceAdapter } from '../../../providers/adapters/huggingface.js';
import { initGraphMemoryEmbeddings } from '../../../services/graphMemory.js';
import adminPlugin from '../../../plugins/base/admin/index.js';
import {
  db,
  initSupabaseClient,
  isSupabaseUrlValid,
  isSupabaseKeyValid,
  determineIfGroup,
} from '../../../services/supabase.js';

interface TestEnvironment {
  tempDir: string;
  prevEnvs: Map<string, string | undefined>;
}

const MONITORED_ENV_KEYS = [
  'HIVE_CONFIG_MODELS_CONFIG_JSON',
  'HIVE_CONFIG_CREDENTIALS_JSON',
  'HIVE_CONFIG_CONFIG_JSON',
  'HIVE_HOME_DIR',
  'HUGGINGFACE_KEY',
  'HF_TOKEN',
  'GEMINI_KEY',
  'GEMINI_KEY_2',
  'OPENAI_KEY',
  'MINIMAX_KEY',
  'GROQ_KEY',
  'SUPABASE_URL',
  'SUPABASE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'REDIS_URL',
  'HIVE_LEGACY_CONFIG_DIR',
  'HIVE_DEFAULTS_CONFIG_DIR',
  'HIVE_TRUST_PROJECT_CONFIG',
];

// Les clés réelles du poste ne doivent ni fausser les résultats ni apparaître dans un rapport d'échec.
const AI_KEY_PATTERN = /^(?:HF_TOKEN|(?!SUPABASE_)[A-Z0-9]+_(?:API_)?KEY(?:_[1-7])?)$/;

let env: TestEnvironment;

function setupTestEnv(): TestEnvironment {
  const tempDir = join(tmpdir(), `config-consumers-${randomUUID()}`);
  safeMkdirSync(tempDir, { recursive: true });
  const prevEnvs = new Map<string, string | undefined>();
  const aiKeys = Object.keys(process.env).filter((key) => AI_KEY_PATTERN.test(key));
  for (const key of [...MONITORED_ENV_KEYS, ...aiKeys]) {
    prevEnvs.set(key, Reflect.get(process.env, key));
  }
  for (const key of aiKeys) Reflect.deleteProperty(process.env, key);
  return { tempDir, prevEnvs };
}

function teardownTestEnv(targetEnv: TestEnvironment): void {
  for (const [key, value] of targetEnv.prevEnvs.entries()) {
    if (value !== undefined) Reflect.set(process.env, key, value);
    else Reflect.deleteProperty(process.env, key);
  }
  try {
    safeRemoveDirectorySync(targetEnv.tempDir);
  } catch {
    /* ignore */
  }
}

function setTestConfig(key: string, filename: string, data: unknown): string {
  const target = join(env.tempDir, filename);
  safeWriteFileSync(target, typeof data === 'string' ? data : JSON.stringify(data));
  Reflect.set(process.env, key, target);
  return target;
}

const clearEnv = (...keys: string[]) =>
  keys.forEach((key) => Reflect.deleteProperty(process.env, key));

// switchToMock remplace ces propriétés sur le client partagé : leur état d'origine est restauré entre les tests.
const redisOriginals = ['isOpen', 'isReady']
  .concat(Object.getOwnPropertyNames(InMemoryRedisMock.prototype))
  .filter((key) => key !== 'constructor')
  .map((key) => [key, Object.getOwnPropertyDescriptor(redis, key)] as const);
const resetRedis = () =>
  redisOriginals.forEach(([key, original]) => {
    if (original) Object.defineProperty(redis, key, original);
    else Reflect.deleteProperty(redis, key);
  });

beforeEach(() => {
  resetRedis();
  env = setupTestEnv();
});
afterEach(() => {
  teardownTestEnv(env);
  resetRedis();
});

async function withMockedAdmin<T>(fn: () => Promise<T>): Promise<T> {
  const { adminService } = await import('../../../services/adminService.js');
  const spy = jest.spyOn(adminService, 'init').mockResolvedValue(undefined);
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}

const defNull = async () => ({ data: null, error: null });
const eqChain = (maybeSingle: () => Promise<unknown>) => ({
  eq: () => ({
    eq: () => ({ maybeSingle }),
    limit: () => ({ maybeSingle }),
    maybeSingle,
    single: maybeSingle,
  }),
});

function mockDbClient(handlers: {
  user_identities?: { maybeSingle?: () => Promise<unknown>; upsert?: () => Promise<unknown> };
  users?: { single?: () => Promise<unknown>; delete?: jest.Mock };
  groups?: { maybeSingle?: () => Promise<unknown> };
}) {
  const delMock = jest
    .fn()
    .mockReturnValue({ eq: jest.fn().mockReturnValue(Promise.resolve({ error: null })) });
  return {
    from: (table: string) => {
      if (table === 'user_identities') {
        return {
          select: () => eqChain(handlers.user_identities?.maybeSingle ?? defNull),
          upsert: handlers.user_identities?.upsert ?? (async () => ({ error: null })),
        };
      }
      if (table === 'users') {
        return {
          insert: () => ({ select: () => ({ single: handlers.users?.single ?? defNull }) }),
          delete: handlers.users?.delete ?? delMock,
        };
      }
      return table === 'groups'
        ? { select: () => eqChain(handlers.groups?.maybeSingle ?? defNull) }
        : {};
    },
  };
}

const SB = { url: 'https://valid.supabase.co', key: 'valid-key' };

function setSupabaseEnv(url = SB.url, key = SB.key): void {
  process.env.SUPABASE_URL = url;
  process.env.SUPABASE_KEY = key;
}

interface LoadedConfig {
  supabase: { url: string; key: string };
  modelsConfig: { reglages_generaux: { familles_prioritaires: string[] } };
}

const loadContainerConfig = (mode?: string): LoadedConfig =>
  (new ServiceContainer() as unknown as { loadConfig: (m?: string) => LoadedConfig }).loadConfig(
    mode,
  );

const registerBaseServices = (container: ServiceContainer, creds: unknown): Promise<void> =>
  (
    container as unknown as { registerBaseServices: (c: unknown) => Promise<void> }
  ).registerBaseServices(creds);

const useDbClient = (client: unknown) => db.reinit(client as SupabaseClient);

describe('Config Consumers Migration - Core Loaders (#134)', () => {
  it('should resolve and load custom models_config.json via QuotaManager', async () => {
    setTestConfig('HIVE_CONFIG_MODELS_CONFIG_JSON', 'custom_models.json', {
      familles: {
        custom_provider: {
          modeles: [{ id: 'custom-model-1', quota: { rpm: 42, tpm: 100000, rpd: 500 } }],
        },
      },
    });
    const qm = new QuotaManager() as unknown as {
      quotas: Record<string, unknown>;
      modelToProvider: Map<string, string>;
    };
    expect(qm.modelToProvider.get('custom-model-1')).toBe('custom_provider');
    expect(qm.quotas['custom-model-1']).toEqual({ rpm: 42, tpm: 100000, rpd: 500 });
  });

  it('should load the environment and models_config via ServiceContainer', () => {
    setSupabaseEnv('http://localhost:54321', 'dummy-key');
    process.env.GEMINI_KEY = 'test-gemini-key-val';
    const config = loadContainerConfig();
    expect(config.supabase).toEqual({ url: 'http://localhost:54321', key: 'dummy-key' });
    expect(config.modelsConfig).toBeDefined();
  });

  it('should respect a custom models_config in ServiceContainer', () => {
    setSupabaseEnv('https://custom.supabase.co', 'custom-key');
    process.env.GEMINI_KEY = 'test-gemini-key-val';
    const emb = { provider: 'test', model: 'test-emb', dimensions: 1536 };
    setTestConfig('HIVE_CONFIG_MODELS_CONFIG_JSON', 'models.json', {
      reglages_generaux: {
        familles_prioritaires: ['custom'],
        mode_proactif: true,
        embeddings: { primary: emb, fallback: emb },
      },
      familles: { gemini: {} },
    });
    const config = loadContainerConfig();
    expect(config.supabase.url).toBe('https://custom.supabase.co');
    expect(config.modelsConfig.reglages_generaux.familles_prioritaires).toEqual(['custom']);
  });

  it('should throw clear error when Supabase configuration is missing or invalid in ServiceContainer', () => {
    clearEnv('SUPABASE_URL', 'SUPABASE_KEY', 'SUPABASE_SERVICE_ROLE_KEY');
    process.env.GEMINI_KEY = 'test-gemini-key-val';
    expect(() => loadContainerConfig()).toThrow(/Configuration Supabase manquante ou incomplète/);
  });

  it('should list every missing setting at once', () => {
    clearEnv(
      'SUPABASE_URL',
      'SUPABASE_KEY',
      'SUPABASE_SERVICE_ROLE_KEY',
      'GEMINI_KEY',
      'OPENAI_KEY',
      'HF_TOKEN',
      'HUGGINGFACE_KEY',
    );
    setTestConfig('HIVE_CONFIG_CREDENTIALS_JSON', 'empty_creds.json', {});
    expect(() => loadContainerConfig()).toThrow(MissingConfigurationError);
    expect(() => loadContainerConfig()).toThrow(/Supabase[\s\S]*Aucune clé API[\s\S]*\.env/);
  });

  it('should throw clear error when no AI keys are configured in ServiceContainer', () => {
    process.env.SUPABASE_URL = 'https://valid.supabase.co';
    process.env.SUPABASE_KEY = 'valid-key';
    clearEnv('GEMINI_KEY', 'OPENAI_KEY', 'HF_TOKEN', 'HUGGINGFACE_KEY');
    setTestConfig('HIVE_CONFIG_CREDENTIALS_JSON', 'no_ai_creds.json', {
      supabase: { url: 'https://valid.supabase.co', key: 'valid-key' },
      familles_ia: { gemini: 'VOTRE_CLE_GEMINI' },
    });

    const container = new ServiceContainer();
    expect(() => (container as unknown as { loadConfig: () => unknown }).loadConfig()).toThrow(
      /Aucune clé API d'IA configurée/,
    );
    expect(() =>
      (container as unknown as { loadConfig: (mode?: string) => unknown }).loadConfig('minimal'),
    ).not.toThrow();
  });

  it('should initialize successfully in minimal mode without AI keys configured in ServiceContainer', async () => {
    clearEnv(
      'GEMINI_KEY',
      'OPENAI_KEY',
      'ANTHROPIC_KEY',
      'GROQ_KEY',
      'MISTRAL_KEY',
      'HF_TOKEN',
      'HUGGINGFACE_KEY',
    );
    setSupabaseEnv();

    await withMockedAdmin(async () => {
      const container = new ServiceContainer();
      await container.init({ mode: 'minimal' });
      expect(container.has('supabase')).toBe(true);
      expect(container.has('redis')).toBe(true);
      expect(container.has('adminService')).toBe(true);
      expect(container.has('memory')).toBe(false);
      // Requis par la commande tools:index, qui démarre en mode minimal
      expect(container.get('embeddings')).toBeDefined();
    });
  });

  it('should log clear message and continue when Redis is absent in ServiceContainer', () => {
    Reflect.deleteProperty(process.env, 'REDIS_URL');
    setSupabaseEnv();
    process.env.GEMINI_KEY = 'test-gemini-key-val';

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(loadContainerConfig().supabase).toEqual(SB);
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Redis non configuré : poursuite du démarrage en mode mémoire local',
        ),
      );
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('One AI key from the environment is enough to start', () => {
  const NO_KEY = /Aucune clé API d'IA configurée/;
  const load = (): LoadedConfig => {
    setSupabaseEnv();
    return loadContainerConfig();
  };
  const routerKey = (family: string): string | null => envResolver.resolveProviderKey(family);

  it('should accept HF_TOKEN alone and hand it to the router', () => {
    process.env.HF_TOKEN = 'hf_valid_test_token_12345';
    load();
    expect(routerKey('huggingface')).toBe('hf_valid_test_token_12345');
    expect(envResolver.getAvailableKeysForProvider('huggingface')).toEqual([1]);
  });

  it('should prefer HUGGINGFACE_KEY over HF_TOKEN', () => {
    process.env.HF_TOKEN = 'hf_standard_token';
    process.env.HUGGINGFACE_KEY = 'hf_provider_key';
    load();
    expect(routerKey('huggingface')).toBe('hf_provider_key');
  });

  it('should not read a leftover credentials.json, and say so', () => {
    const path = setTestConfig('HIVE_CONFIG_CREDENTIALS_JSON', 'old.json', {
      familles_ia: { gemini: 'file-gemini-key' },
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => load()).toThrow(NO_KEY);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`${path} n'est plus lu`));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('should warn once, without calling it in use, about a credentials.json left in src', () => {
    process.env.HIVE_LEGACY_CONFIG_DIR = env.tempDir;
    safeWriteFileSync(join(env.tempDir, 'credentials.json'), '{}');
    clearLegacyWarningsCache();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => load()).toThrow(NO_KEY);
      const warnings = warnSpy.mock.calls.map(([first]) => String(first));
      const about = warnings.filter((text) => text.includes('credentials.json'));
      expect(about).toEqual([expect.stringContaining("n'est plus lu")]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('should refuse a key variable that still holds a placeholder', () => {
    process.env.GEMINI_KEY = 'VOTRE_CLE_GEMINI';
    expect(() => load()).toThrow(NO_KEY);
  });

  it('should accept a numbered key variable of a configured family', () => {
    process.env.GEMINI_KEY_2 = 'test-gemini-key-val';
    expect(() => load()).not.toThrow();
  });

  it('should not let a copied example hide a real key that comes after it', () => {
    process.env.HUGGINGFACE_KEY = 'VOTRE_CLE_HF';
    process.env.HF_TOKEN = 'hf_standard_token';
    load();
    expect(routerKey('huggingface')).toBe('hf_standard_token');
    process.env.GEMINI_KEY_1 = 'your-first-key';
    expect(envResolver.getAvailableKeysForProvider('gemini')).toEqual([]);
  });

  // `modal` ne déclare aucun modèle et `minimax` ne sert qu'à la voix.
  it.each(['MODAL_KEY', 'MINIMAX_KEY'])('should not start on %s alone', (variable) => {
    Reflect.set(process.env, variable, 'a-real-looking-key');
    expect(() => load()).toThrow(NO_KEY);
  });
});

describe('Config Consumers Migration - AI Provider Key Resolution (#134)', () => {
  it('should invoke registerBaseServices with the loaded Supabase settings during _doInit', async () => {
    const container = new ServiceContainer();
    (container as unknown as { loadConfig: () => unknown }).loadConfig = () => ({
      supabase: SB,
      modelsConfig: { reglages_generaux: { familles_prioritaires: [] } },
    });
    const registerBaseSpy = jest
      .spyOn(
        container as unknown as { registerBaseServices: (c?: unknown) => Promise<void> },
        'registerBaseServices',
      )
      .mockResolvedValue(undefined);

    const mockContainer = container as unknown as Record<string, unknown>;
    [
      'registerCoreMemoriesAndConsciousness',
      'registerVoiceServices',
      'registerMemoryServices',
      'registerLiveAndDreamServices',
      'registerBrowserAndProviderRouter',
    ].forEach((fn) => {
      Reflect.set(mockContainer, fn, jest.fn<() => Promise<void>>().mockResolvedValue(undefined));
    });
    mockContainer.registerEmbeddingService = jest.fn<() => void>();

    const targetContainer = container as unknown as {
      _doInit: (opts: { mode: 'full' }) => Promise<void>;
    };
    await targetContainer._doInit({ mode: 'full' });
    expect(registerBaseSpy).toHaveBeenCalledWith(SB);

    await targetContainer._doInit({ mode: 'full' });
    expect(registerBaseSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Config Consumers Migration - Supabase & Redis Resolution (#134)', () => {
  it('should keep redis unmocked when Redis IS configured in ServiceContainer', async () => {
    await withMockedAdmin(async () => {
      const container = new ServiceContainer();
      process.env.REDIS_URL = 'redis://localhost:6379';
      await registerBaseServices(container, SB);
      expect(Object.prototype.hasOwnProperty.call(redis, 'isOpen')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(redis, 'isReady')).toBe(false);
      expect(redis.isOpen).toBe(false);
      expect(redis.isReady).toBe(false);
    });
  });

  it('should activate switchToMock on redis when Redis is not configured in ServiceContainer', async () => {
    Reflect.deleteProperty(process.env, 'REDIS_URL');
    const { get, multi } = redis;
    await withMockedAdmin(async () => {
      try {
        const container = new ServiceContainer();
        await registerBaseServices(container, SB);
        expect(Object.prototype.hasOwnProperty.call(redis, 'isOpen')).toBe(true);
        expect(redis.isReady).toBe(true);
        expect(redis.isOpen).toBe(true);
      } finally {
        resetRedis();
      }
      expect(redis.get === get && redis.multi === multi).toBe(true);
    });
  });

  it('should correctly evaluate resolveSupabaseCredentials and isRedisConfigured', () => {
    clearEnv('SUPABASE_URL', 'SUPABASE_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'REDIS_URL');
    expect(resolveSupabaseCredentials()).toBeNull();
    const supabaseWith = (url: string, key: string) => {
      setSupabaseEnv(url, key);
      return resolveSupabaseCredentials();
    };

    [
      ['https://VOTRE_PROJET.supabase.co', 'k'],
      ['', 'k'],
      ['   ', 'k'],
      ['https://valid.co', 'DUMMY'],
      ['https://valid.co', '${SUPABASE_KEY}'],
    ].forEach(([url, key]) => expect(supabaseWith(url, key)).toBeNull());
    expect(supabaseWith('"https://valid.co"', "'key1'")).toEqual({
      url: 'https://valid.co',
      key: 'key1',
    });

    ['YOUR_SERVICE_ROLE_KEY', '${SUPABASE_SERVICE_ROLE_KEY}'].forEach((role) => {
      process.env.SUPABASE_SERVICE_ROLE_KEY = role;
      expect(supabaseWith('https://valid.co', 'usable-key')?.key).toBe('usable-key');
    });
    // SUPABASE_KEY est le nom documenté ; l'ancien nom ne sert qu'à défaut.
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'role-key-123';
    expect(supabaseWith('https://valid.co', 'key1')?.key).toBe('key1');
    expect(supabaseWith('https://valid.co', '')?.key).toBe('role-key-123');

    ['', '""', '   ', undefined].forEach((s) => expect(isValidCredentialString(s)).toBe(false));
    clearEnv('SUPABASE_URL', 'SUPABASE_KEY', 'SUPABASE_SERVICE_ROLE_KEY');

    const redisWith = (url: string) => {
      process.env.REDIS_URL = url;
      return isRedisConfigured();
    };
    expect(isRedisConfigured()).toBe(false);
    ['redis://YOUR_HOST:6379', 'redis://VOTRE_HOTE:6379', '', '   ', 'DUMMY'].forEach((url) =>
      expect(redisWith(url)).toBe(false),
    );
    [
      'redis://localhost:6379',
      '"redis://localhost:6379"',
      "'rediss://localhost:6379'",
      'rediss://your_app:secret@redis.example.com:6379',
    ].forEach((url) => expect(redisWith(url)).toBe(true));
    clearEnv('REDIS_URL');
  });
});

describe('Config Consumers Migration - Adapters, Write Confinement & Resilience (#134)', () => {
  // Booléen et non toBeNull() : en cas d'échec, Jest imprimerait le client, donc sa clé.
  const hasHfClient = (): boolean => new HuggingFaceAdapter().client !== null;

  it.each(['HF_TOKEN', 'HUGGINGFACE_KEY', 'HUGGINGFACE_KEY_1'])(
    'should initialize the HuggingFace client from %s',
    (variable) => {
      Reflect.set(process.env, variable, 'mock-hf-test-valid-token-12345');
      expect(hasHfClient()).toBe(true);
      clearEnv(variable);
    },
  );

  it('should leave the HuggingFace client as null when the key is a placeholder or missing', () => {
    expect(hasHfClient()).toBe(false);
    process.env.HF_TOKEN = 'VOTRE_CLE_HF';
    expect(hasHfClient()).toBe(false);
  });

  it('should read transcription mode and redirect write to user directory in Admin plugin', async () => {
    process.env.HIVE_HOME_DIR = join(env.tempDir, 'fake_home');
    const statusRes = await adminPlugin._setVoiceMode('status');
    expect(statusRes.success).toBe(true);
    expect(statusRes.message).toContain('Current transcription mode');

    const writeRes = await adminPlugin._setVoiceMode('full');
    expect(writeRes.success).toBe(true);
    const userCfg = join(process.env.HIVE_HOME_DIR, 'config', 'config.json');
    expect(safeExistsSync(userCfg)).toBe(true);
    expect(JSON.parse(safeReadFileSync(userCfg, 'utf-8')).voice_transcription?.mode).toBe('full');
  });

  it('should write directly to custom configPath when not a template in Admin plugin', async () => {
    const customConfigDir = join(env.tempDir, 'custom_cfg_dir');
    safeMkdirSync(customConfigDir, { recursive: true });
    const customPath = setTestConfig('HIVE_CONFIG_CONFIG_JSON', 'custom_cfg_dir/config.json', {
      voice_transcription: { mode: 'restricted' },
    });
    const res = await adminPlugin._setVoiceMode('full');
    expect(res.success).toBe(true);
    expect(JSON.parse(safeReadFileSync(customPath, 'utf-8')).voice_transcription?.mode).toBe(
      'full',
    );
  });

  it('should redirect writes away from defaults or legacy template to user config directory', () => {
    process.env.HIVE_HOME_DIR = join(env.tempDir, 'user_home');
    const configPath = resolveConfigPath('models_config.json');
    const isReadOnlyOrTemplate = isTemplateOrReadOnlyConfig(configPath);
    expect(isReadOnlyOrTemplate).toBe(true);
    const targetWritePath = isReadOnlyOrTemplate
      ? join(resolveUserConfigDir(), 'models_config.json')
      : configPath;
    expect(targetWritePath).toBe(join(process.env.HIVE_HOME_DIR, 'config', 'models_config.json'));
  });

  it('should initialize GraphMemory embeddings from the environment', () => {
    process.env.GEMINI_KEY = 'mock-gemini-key-12345';
    expect(initGraphMemoryEmbeddings()).not.toBeNull();
  });

  it('should return null without throwing when no key is present in GraphMemory', () => {
    clearEnv('GEMINI_KEY', 'OPENAI_KEY');
    expect(initGraphMemoryEmbeddings()).toBeNull();
  });
});

describe('Config Consumers Migration - Path Containment Helpers (#134)', () => {
  it('should correctly detect if a path is inside a parent directory with isPathInside', () => {
    const parent = join(resolveUserConfigDir(), 'parent_scope');
    [join(parent, 'sub', 'file.json'), join(parent, 'file.json')].forEach((p) =>
      expect(isPathInside(parent, p)).toBe(true),
    );
    [
      parent,
      `${parent}_sibling/file.json`,
      join(resolveUserConfigDir(), 'other', 'file.json'),
    ].forEach((p) => expect(isPathInside(parent, p)).toBe(false));
  });

  it('should accurately identify template/read-only configs with isTemplateOrReadOnlyConfig', () => {
    const isTmpl = isTemplateOrReadOnlyConfig;
    expect(isTmpl(join(resolveDefaultsConfigDir(), 'models_config.json'))).toBe(true);
    expect(isTmpl(join(resolveLegacyConfigDir(), 'models_config.json'))).toBe(true);
    expect(isTmpl(join(resolveUserConfigDir(), 'models_config.json'))).toBe(false);
    expect(isTmpl('/custom/unrelated/config.json')).toBe(false);
  });

  it('should accurately detect symlinks pointing to template or read-only configs', () => {
    const defaultsDir = join(env.tempDir, 'defaults');
    safeMkdirSync(defaultsDir);
    process.env.HIVE_DEFAULTS_CONFIG_DIR = defaultsDir;
    safeWriteFileSync(join(defaultsDir, 'models_config.json'), '{}');
    // Une jonction de dossier fonctionne aussi sous Windows sans privilège administrateur.
    const linkedDir = join(env.tempDir, 'linked_defaults');
    safeSymlinkSync(defaultsDir, linkedDir, 'junction');
    const symlinkPath = join(linkedDir, 'models_config.json');
    expect(isPathInside(defaultsDir, symlinkPath)).toBe(true);
    expect(isTemplateOrReadOnlyConfig(symlinkPath)).toBe(true);
  });

  it('should protect embedded defaults in isTemplateOrReadOnlyConfig even when HIVE_DEFAULTS_CONFIG_DIR is overridden', () => {
    Reflect.deleteProperty(process.env, 'HIVE_DEFAULTS_CONFIG_DIR');
    const realDefaults = resolveDefaultsConfigDir();
    const customDir = join(env.tempDir, 'custom_defaults');
    safeMkdirSync(customDir, { recursive: true });
    process.env.HIVE_DEFAULTS_CONFIG_DIR = customDir;
    expect(isTemplateOrReadOnlyConfig(join(realDefaults, 'models_config.json'))).toBe(true);
    const customConfig = join(customDir, 'models_config.json');
    safeWriteFileSync(customConfig, '{}');
    expect(isTemplateOrReadOnlyConfig(customConfig)).toBe(true);
  });

  it('should handle filesystem resolution errors gracefully in isPathInside', () => {
    expect(isPathInside(env.tempDir, join(env.tempDir, '\0test.json'))).toBe(true);
    expect(isPathInside(null as unknown as string, env.tempDir)).toBe(false);
  });
});

describe('Supabase Client normalization & dynamic reinitialization', () => {
  it('should strip quotes and instantiate client with initSupabaseClient', () => {
    [
      '"https://test.supabase.co"',
      "'https://single.supabase.co'",
      'https://unquoted.supabase.co',
    ].forEach((u) => expect(initSupabaseClient(u, 'secret-key')).not.toBeNull());
  });

  it('should resolve environment variables with or without quotes in initSupabaseClient', () => {
    process.env.TEST_CUSTOM_SB_URL = '"https://env-quoted.supabase.co"';
    process.env.TEST_CUSTOM_SB_KEY = "'env-key-quoted'";
    expect(initSupabaseClient('TEST_CUSTOM_SB_URL', 'TEST_CUSTOM_SB_KEY')).not.toBeNull();
    clearEnv('TEST_CUSTOM_SB_URL', 'TEST_CUSTOM_SB_KEY');
  });

  it('should fallback to process.env.SUPABASE_URL and process.env.SUPABASE_SERVICE_ROLE_KEY', () => {
    process.env.SUPABASE_URL = '"https://fallback.supabase.co"';
    process.env.SUPABASE_SERVICE_ROLE_KEY = '"fallback-role-key"';
    expect(initSupabaseClient()).not.toBeNull();
  });

  it('should return null when URL is placeholder, invalid or missing in initSupabaseClient', () => {
    clearEnv('SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_KEY');
    ['"https://VOTRE_PROJET.supabase.co"', 'not-a-valid-http-url', undefined].forEach((u) =>
      expect(initSupabaseClient(u, 'key')).toBeNull(),
    );
  });

  it('should reinitialize db.client dynamically via db.reinit', () => {
    const client = db.reinit('"https://reinit.supabase.co"', '"reinit-key"');
    expect(client).not.toBeNull();
    expect(db.client).toBe(client);
    clearEnv('SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_KEY');
    expect(db.reinit(undefined, undefined)).toBeNull();
    expect(db.client).toBeNull();
  });

  it('should reinitialize db from a quoted environment in ServiceContainer', async () => {
    setSupabaseEnv('"https://container-quoted.supabase.co"', '"quoted-key"');
    await withMockedAdmin(async () => {
      const container = new ServiceContainer();
      await container.init({ mode: 'minimal' });
      expect(container.get<{ client: unknown }>('supabase').client).not.toBeNull();
    });
  });
});

describe('Container Env & Model Resilience', () => {
  it('should initialize successfully from environment variables alone', async () => {
    process.env.SUPABASE_URL = 'https://pure-env.supabase.co';
    process.env.SUPABASE_KEY = 'pure-env-service-key-xyz';
    process.env.GEMINI_KEY = 'mock-pure-env-gemini-key';

    await withMockedAdmin(async () => {
      const container = new ServiceContainer();
      await container.init({ mode: 'minimal' });
      expect(container.has('supabase')).toBe(true);
      expect(container.get('db')).toBe(container.get('supabase'));
      expect(container.has('config')).toBe(true);
    });
  });

  it('should read optional JSON files, treating missing and null files as empty', () => {
    expect(readOptionalJson(join(env.tempDir, 'missing.json'))).toEqual({});
    expect(readOptionalJson(setTestConfig('UNUSED', 'null.json', 'null'))).toEqual({});
    expect(readOptionalJson(setTestConfig('UNUSED', 'data.json', { a: 1 }))).toEqual({ a: 1 });
    Reflect.deleteProperty(process.env, 'UNUSED');
  });

  it('should validate secret strings and reject placeholders when isUrl is false', () => {
    expect(isValidCredentialString('VOTRE_CLE_123')).toBe(false);
    expect(isValidCredentialString('YOUR_SECRET_TOKEN')).toBe(false);
    expect(isValidCredentialString('sk-ant-api-key-12345')).toBe(true);
  });

  it('should hand each service the key found in the environment', async () => {
    const target = new ServiceContainer();
    const register = target as unknown as Record<string, (models: unknown) => unknown>;
    const models = {
      reglages_generaux: { embeddings: { primary: { model: 'm', dimensions: 8 } } },
    };
    process.env.GEMINI_KEY = 'gemini-env-key';
    process.env.OPENAI_KEY_1 = 'openai-env-key';
    process.env.MINIMAX_KEY = 'minimax-env-key';
    process.env.GROQ_KEY_2 = 'groq-env-key';
    register.registerEmbeddingService(models);
    await register.registerMinimaxVoice(models);
    await register.registerGroqSTT(models);

    expect(target.get('embeddings')).toMatchObject({
      config: { geminiKey: 'gemini-env-key', openaiKey: 'openai-env-key' },
    });
    expect(target.get('voiceService')).toMatchObject({ apiKey: 'minimax-env-key' });
    expect(target.get('transcriptionService')).toMatchObject({ apiKey: 'groq-env-key' });
  });

  it('should exercise registerEmbeddingService, registerMinimaxVoice, and registerGroqSTT branches', async () => {
    const container = new ServiceContainer();
    const mockModels = {
      reglages_generaux: {
        embeddings: { primary: { model: 'gemini-embedding-001', dimensions: 768 } },
      },
      voice_provider: {
        minimax_config: { voice_id: 'test' },
        stt_models: [{ model: 'whisper-large' }],
      },
    };

    const cAny = container as unknown as {
      registerEmbeddingService: (m: unknown) => void;
      registerMinimaxVoice: (m: unknown) => Promise<void>;
      registerGroqSTT: (m: unknown) => Promise<void>;
      loadConfig: (mode?: string) => unknown;
    };

    // Une passe avec les clés, une passe sans.
    for (const key of ['k', 'no_key']) {
      ['GEMINI_KEY', 'OPENAI_KEY', 'MINIMAX_KEY', 'GROQ_KEY'].forEach((name) =>
        Reflect.set(process.env, name, key),
      );
      cAny.registerEmbeddingService(mockModels);
      await cAny.registerMinimaxVoice(mockModels);
      await cAny.registerGroqSTT(mockModels);
    }
    expect(container.has('embeddings')).toBe(true);
    expect(container.has('voiceService')).toBe(true);
    expect(container.has('transcriptionService')).toBe(true);
    clearEnv('GEMINI_KEY', 'OPENAI_KEY', 'MINIMAX_KEY', 'GROQ_KEY');

    process.env.HIVE_CONFIG_MODELS_CONFIG_JSON = join(env.tempDir, 'missing_models.json');
    clearEnv('SUPABASE_URL', 'SUPABASE_KEY', 'SUPABASE_SERVICE_ROLE_KEY');
    expect(() => cAny.loadConfig('minimal')).toThrow(/Configuration Supabase/);
  });
});

describe('Supabase Validation & Group Resolution', () => {
  it('should strictly reject empty keys and placeholders in initSupabaseClient', () => {
    ['', '   ', 'VOTRE_CLE_SERVICE', 'YOUR_KEY_HERE'].forEach((key) =>
      expect(initSupabaseClient('https://test.supabase.co', key)).toBeNull(),
    );
    expect(initSupabaseClient('https://test.supabase.co', 'valid-secret-key-123')).not.toBeNull();
  });

  it('should validate all branches of isSupabaseUrlValid and isSupabaseKeyValid', () => {
    [
      undefined,
      '',
      'ftp://example.com',
      'https://VOTRE_PROJET.supabase.co',
      'https://YOUR_PROJECT.supabase.co',
      'DUMMY',
      'PLACEHOLDER',
    ].forEach((url) => expect(isSupabaseUrlValid(url)).toBe(false));
    expect(isSupabaseUrlValid('https://valid.supabase.co')).toBe(true);

    [
      undefined,
      '',
      '   ',
      'VOTRE_CLE_ICI',
      'YOUR_KEY_HERE',
      'key_with_VOTRE_CLE_inside',
      'key_with_YOUR_KEY_inside',
      'DUMMY',
      'PLACEHOLDER',
      'UNDEFINED',
      'NULL',
    ].forEach((key) => expect(isSupabaseKeyValid(key)).toBe(false));
    expect(isSupabaseKeyValid('sb_secret_valid_key_12345')).toBe(true);
  });

  it('should not mistake the key of .env.example for a real one', () => {
    const example = String(safeReadFileSync(join(process.cwd(), '.env.example'), 'utf-8'));
    const key = /^SUPABASE_KEY=(.*?)\r?$/m.exec(example)?.[1];
    expect(key).toBeTruthy();
    expect(isSupabaseKeyValid(key)).toBe(false);
    expect(isValidCredentialString(key)).toBe(false);
  });

  it('should reject every example value of .env.example, hyphenated ones included', () => {
    const example = String(safeReadFileSync(join(process.cwd(), '.env.example'), 'utf-8'));
    const samples = [...example.matchAll(/^#?[ \t]*\w+(?:_KEY(?:_\d)?|_URL)=(.*your.*?)\r?$/gim)];
    expect(samples.length).toBeGreaterThan(10);
    expect(samples.map((m) => m[1]).filter((value) => isValidCredentialString(value))).toEqual([]);
  });

  it('should leave every optional key of .env.example commented out', () => {
    const example = String(safeReadFileSync(join(process.cwd(), '.env.example'), 'utf-8'));
    const active = [...example.matchAll(/^(\w+_KEY(?:_\d)?|REDIS_URL)=/gm)].map((m) => m[1]);
    expect(active).toEqual(['SUPABASE_KEY']);
  });

  it('should resolve environment variables and handle unquoted or missing values', () => {
    [undefined, ''].forEach((v) => expect(resolveEnvReference(v)).toBeUndefined());
    process.env.TEST_EXISTING_ENV = '"https://quoted-env.supabase.co"';
    process.env.TEST_EMPTY_ENV = '';
    expect(resolveEnvReference('TEST_EXISTING_ENV')).toBe('https://quoted-env.supabase.co');
    expect(resolveEnvReference('TEST_EMPTY_ENV')).toBeUndefined();
    expect(resolveEnvReference('NON_EXISTENT_VAR')).toBe('NON_EXISTENT_VAR');
    expect(resolveEnvReference('"literal-string"')).toBe('literal-string');
    clearEnv('TEST_EXISTING_ENV', 'TEST_EMPTY_ENV');
  });

  it('should correctly classify groups and users with determineIfGroup', () => {
    ['12345@g.us', '12345@G.US'].forEach((id) => expect(determineIfGroup(id, true)).toBe(true));
    expect(determineIfGroup('33612345678@s.whatsapp.net', true)).toBe(false);

    ['123e4567-e89b-12d3-a456-426614174000', 'user-12345', 'user_bob', 'simpleuser'].forEach((id) =>
      expect(determineIfGroup(id, false)).toBe(false),
    );
    ['chat_general', 'group_alpha', 'channel_dev', 'custom-channel-id'].forEach((id) =>
      expect(determineIfGroup(id, false)).toBe(true),
    );
  });

  it('should not classify UUIDs or usernames with hyphens as groups in resolveContextFromLegacyId', async () => {
    const uSpy = jest.spyOn(db, 'resolveUser').mockResolvedValue('user-uuid-123');
    const gSpy = jest.spyOn(db, 'resolveGroup').mockResolvedValue('group-uuid-456');
    try {
      expect((await db.resolveContextFromLegacyId('user-42'))?.type).toBe('user');
      expect(
        (await db.resolveContextFromLegacyId('123e4567-e89b-12d3-a456-426614174000'))?.type,
      ).toBe('user');
      expect(uSpy).toHaveBeenCalledTimes(2);
      expect((await db.resolveContextFromLegacyId('group_support'))?.type).toBe('group');
      expect(gSpy).toHaveBeenCalledWith('cli', 'group_support');
    } finally {
      uSpy.mockRestore();
      gSpy.mockRestore();
    }
  });
});

describe('Supabase User Identity, Concurrency & Group Resolution', () => {
  let orig: unknown;
  beforeEach(() => {
    orig = db.client;
  });
  afterEach(() => {
    useDbClient(orig);
  });

  it('should return null when client is null', async () => {
    db.reinit(undefined, undefined);
    expect(await db.resolveUser('cli', 'u1')).toBeNull();
    expect(await db.resolveGroup('cli', 'g1')).toBeNull();
  });

  it('should resolve existing user identity from user_identities table', async () => {
    useDbClient(
      mockDbClient({
        user_identities: {
          maybeSingle: async () => ({ data: { user_id: 'existing-user-uuid' }, error: null }),
        },
      }),
    );
    expect(await db.resolveUser('discord', 'disc-123')).toBe('existing-user-uuid');
  });

  const makeDelSpy = () =>
    jest.fn().mockReturnValue({ eq: jest.fn().mockReturnValue(Promise.resolve({ error: null })) });

  it('should handle concurrent resolution and clean up losing user record', async () => {
    const deleteSpy = makeDelSpy();
    let count = 0;
    useDbClient(
      mockDbClient({
        user_identities: {
          maybeSingle: async () => ({
            data: ++count === 1 ? null : { user_id: 'winner-concurrent-user-uuid' },
            error: null,
          }),
        },
        users: {
          single: async () => ({ data: { id: 'loser-user-uuid' }, error: null }),
          delete: deleteSpy,
        },
      }),
    );
    expect(await db.resolveUser('discord', 'concurrent-user')).toBe('winner-concurrent-user-uuid');
    expect(deleteSpy).toHaveBeenCalled();
  });

  it('should create fresh user and link identity successfully when no concurrency conflict exists', async () => {
    let count = 0;
    useDbClient(
      mockDbClient({
        user_identities: {
          maybeSingle: async () => ({
            data: ++count === 1 ? null : { user_id: 'brand-new-user-uuid' },
            error: null,
          }),
        },
        users: { single: async () => ({ data: { id: 'brand-new-user-uuid' }, error: null }) },
      }),
    );
    expect(await db.resolveUser('cli', 'fresh-user')).toBe('brand-new-user-uuid');
  });

  it('should return null and keep the user when the identity link cannot be confirmed', async () => {
    const deleteSpy = makeDelSpy();
    useDbClient(
      mockDbClient({
        users: {
          single: async () => ({ data: { id: 'unlinked-user' }, error: null }),
          delete: deleteSpy,
        },
      }),
    );
    expect(await db.resolveUser('discord', 'unconfirmed')).toBeNull();
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('should return null when user insertion fails', async () => {
    useDbClient(
      mockDbClient({
        user_identities: { maybeSingle: async () => ({ data: null, error: null }) },
        users: { single: async () => ({ data: null, error: new Error('DB insert failed') }) },
      }),
    );
    expect(await db.resolveUser('telegram', 'tg-456')).toBeNull();
  });

  it('should clean up created user and return null when identity upsert fails', async () => {
    const deleteSpy = makeDelSpy();
    useDbClient(
      mockDbClient({
        user_identities: {
          maybeSingle: async () => ({ data: null, error: null }),
          upsert: async () => ({ error: new Error('Upsert conflict') }),
        },
        users: {
          single: async () => ({ data: { id: 'new-user-to-delete' }, error: null }),
          delete: deleteSpy,
        },
      }),
    );
    expect(await db.resolveUser('cli', 'cli-fail')).toBeNull();
    expect(deleteSpy).toHaveBeenCalled();
  });

  it('should resolve existing group from groups table', async () => {
    useDbClient(
      mockDbClient({
        groups: {
          maybeSingle: async () => ({ data: { id: 'existing-group-uuid' }, error: null }),
        },
      }),
    );
    expect(await db.resolveGroup('discord', 'disc-grp')).toBe('existing-group-uuid');
  });

  it('should resolve the group founder identity on the platform of the group', async () => {
    const tables: Record<string, Record<string, string>[]> = {
      groups: [{ id: 'group-uuid', founder_id: 'founder-uuid', platform: 'whatsapp' }],
      user_identities: [
        { user_id: 'founder-uuid', platform: 'discord', platform_user_id: 'discord-founder' },
        { user_id: 'founder-uuid', platform: 'whatsapp', platform_user_id: 'wa-founder' },
      ],
    };
    const query = (rows: Record<string, string>[]) => {
      const first = async () => ({ data: rows[0] ?? null, error: null });
      return {
        eq: (column: string, value: string) =>
          query(rows.filter((row) => (Reflect.get(row, column) ?? value) === value)),
        limit: () => ({ maybeSingle: first }),
        maybeSingle: first,
        single: first,
      };
    };
    useDbClient({
      from: (table: string) => ({ select: () => query(Reflect.get(tables, table)) }),
    });
    expect(await db.getGroupFounder('12036302@g.us')).toBe('wa-founder');
    expect(await db.getGroupFounder('')).toBeNull();
  });
});
