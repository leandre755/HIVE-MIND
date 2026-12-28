import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { botCore } from '../../../core/index.js';
import { container, MissingConfigurationError } from '../../../core/ServiceContainer.js';

describe('BotCore._initServices', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stops at the configuration error instead of continuing without services', async () => {
    const error = new MissingConfigurationError(['Configuration Supabase manquante']);
    jest.spyOn(container, 'init').mockRejectedValue(error);
    const get = jest.spyOn(container, 'get');

    await expect(botCore._initServices()).rejects.toBe(error);
    expect(get).not.toHaveBeenCalled();
  });
});
