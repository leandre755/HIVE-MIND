import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { botCore } from '../../../core/index.js';
import { container, ServiceContainer } from '../../../core/ServiceContainer.js';
import { TieredContextLoader } from '../../../core/context/TieredContextLoader.js';
import { startupDisplay } from '../../../utils/startup.js';

type Registration = () => Promise<void>;
type Internals = Record<string, Registration> & { loadConfig: () => unknown };

const OPTIONAL = [
  ['registerVoiceProvider', 'Synthèse vocale'],
  ['registerMinimaxVoice', 'Voix MiniMax'],
  ['registerGroqSTT', 'Transcription audio'],
  ['registerGeminiLive', 'Audio en direct'],
  ['registerDream', 'Rêve'],
  ['registerBrowser', 'Navigateur'],
] as const;
const ESSENTIAL = [
  'registerBaseServices',
  'registerEmbeddingService',
  'registerCoreMemoriesAndConsciousness',
  'registerQuotaManager',
  'registerMemoryServices',
  'registerRuntimeServices',
  'registerProviderRouter',
] as const;

function buildContainer(failing: readonly string[]) {
  const target = new ServiceContainer();
  const internals = target as unknown as Internals;
  jest.spyOn(internals, 'loadConfig').mockReturnValue({ credentials: {}, modelsConfig: {} });
  for (const name of [...ESSENTIAL, ...OPTIONAL.map(([method]) => method)]) {
    const spy = jest.spyOn(internals, name);
    if (failing.includes(name)) spy.mockRejectedValue(new Error(`${name} en panne`));
    else spy.mockResolvedValue(undefined);
  }
  return target;
}

describe('optional services', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    container.degradedServices.length = 0;
  });

  it('starts without the optional services that fail, and names them', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const target = buildContainer(OPTIONAL.map(([method]) => method));
    await target.init();
    expect(target.degradedServices).toEqual(
      OPTIONAL.map(([method, service]) => ({ service, reason: `${method} en panne` })),
    );
  });

  it.each(ESSENTIAL.filter((name) => name !== 'registerEmbeddingService'))(
    'stops when %s fails',
    async (name) => {
      await expect(buildContainer([name]).init()).rejects.toThrow(`${name} en panne`);
    },
  );

  it.each([
    [true, "mémoire locale, effacée à l'arrêt"],
    [false, 'connected'],
  ])('tells whether Redis is replaced by local memory (%s)', async (isInMemory, detail) => {
    jest.spyOn(container, 'init').mockResolvedValue(undefined);
    const checkHealth = async () => ({ status: 'connected', isInMemory });
    container.register('workingMemory', { checkHealth });
    const success = jest.spyOn(startupDisplay, 'success').mockImplementation(() => {});
    await botCore._initServices();
    expect(success).toHaveBeenCalledWith('redis', detail);
  });

  it('shows Supabase as connected, whatever the type of its key', async () => {
    jest.spyOn(container, 'init').mockResolvedValue(undefined);
    container.register('supabase', { checkHealth: async () => ({ status: 'connected' }) });
    const success = jest.spyOn(startupDisplay, 'success').mockImplementation(() => {});
    await botCore._initServices();
    expect(success).toHaveBeenCalledWith('supabase', 'connected');
  });

  it.each([
    ['clé refusée', 'clé refusée'],
    [undefined, 'non connecté'],
  ])('shows why Supabase is unavailable (%s)', async (error, reason) => {
    jest.spyOn(container, 'init').mockResolvedValue(undefined);
    container.register('supabase', { checkHealth: async () => ({ status: 'error', error }) });
    const success = jest.spyOn(startupDisplay, 'success').mockImplementation(() => {});
    const failure = jest.spyOn(startupDisplay, 'error').mockImplementation(() => {});
    await botCore._initServices();
    expect(failure).toHaveBeenCalledWith('supabase', reason);
    expect(success).not.toHaveBeenCalledWith('supabase', expect.anything());
  });

  it.each([true, false])('prepares the context with or without a browser (%s)', (hasBrowser) => {
    const required = ['workingMemory', 'userService', 'groupService', 'adminService', 'facts'];
    const services = hasBrowser ? [...required, 'browser'] : required;
    jest.spyOn(container, 'has').mockImplementation((name) => services.includes(name));
    jest.spyOn(container, 'get').mockImplementation((name: string) => {
      if (!services.includes(name)) throw new Error(`Service non trouvé: ${name}`);
      return { name } as never;
    });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const loader = new TieredContextLoader();
    loader.init();
    expect(errors).not.toHaveBeenCalled();
    expect(loader.browser).toEqual(hasBrowser ? { name: 'browser' } : null);
  });

  it('shows the disabled services at startup', async () => {
    jest.spyOn(container, 'init').mockResolvedValue(undefined);
    container.degradedServices.push({ service: 'Navigateur', reason: 'absent' });
    const degraded = jest.spyOn(startupDisplay, 'degraded').mockImplementation(() => {});
    await botCore._initServices();
    expect(degraded).toHaveBeenCalledWith('Navigateur', 'absent');
  });
});
