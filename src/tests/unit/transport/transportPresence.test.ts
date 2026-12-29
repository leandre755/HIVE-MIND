import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { TransportManager } from '../../../core/transport/TransportManager.js';

describe('TransportManager.setPresence', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not interrupt the work when the typing indicator cannot be sent', async () => {
    const manager = new TransportManager();
    const setPresence = jest.fn(async (..._args: unknown[]) => {
      throw new Error('discord');
    });
    const internal = manager as unknown as { _requireTransport: () => unknown };
    jest.spyOn(internal, '_requireTransport').mockReturnValue({ setPresence });
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(manager.setPresence('chat', 'composing', 'discord')).resolves.toBeUndefined();
    expect(setPresence).toHaveBeenCalledWith('chat', 'composing');
    expect(warned).toHaveBeenCalledTimes(1);
  });
});
