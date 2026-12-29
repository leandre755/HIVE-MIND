import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { config } from '../../../config/index.js';
import { tieredContextLoader } from '../../../core/context/TieredContextLoader.js';
import { TransportManager } from '../../../core/transport/TransportManager.js';
import bashTool from '../../../plugins/base/dev_tools/BashTool.js';
import { SubAgentEngine } from '../../../services/agentic/SubAgentEngine.js';
import { releasedSecrets } from '../../../services/evaluation/armor/releasedSecrets.js';
import { SensitiveVault } from '../../../services/evaluation/armor/SensitiveVault.js';
import type { EvaluationSettings } from '../../../services/evaluation/evaluationSettings.js';
import { sensitiveDataRules } from '../../../services/evaluation/sensitiveDataRules.js';

const LOGIN_CODE = 'Tr0ub4dor-affichage';
const retention = { content_days: 30, metadata_days: 365 };

const useSettings = (mode: EvaluationSettings['mode'], secret_tools: string[] = []): void => {
  jest.replaceProperty(config.app, 'evaluation', {
    mode,
    allowlist: [],
    secret_tools,
    placeholder_ttl_days: 7,
    retention,
  });
};

describe('consigne sur les données masquées', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['off', 'observe'] as const)('est absente en `%s`', (mode) => {
    useSettings(mode, ['edit_file']);
    expect(sensitiveDataRules()).toBe('');
    expect(tieredContextLoader._buildExecutionBlock({})).not.toContain('<sensitive_data>');
  });

  it('nomme les outils autorisés, jamais un outil d’envoi', () => {
    useSettings('enforce', ['edit_file', 'send_message', 'execute_bash_command']);
    expect(sensitiveDataRules()).toContain('these tools: `edit_file`, `execute_bash_command`.');
    useSettings('enforce');
    expect(sensitiveDataRules()).toContain('these tools: none.');
  });

  it('arrive intacte au modèle après le masquage', () => {
    useSettings('enforce', ['execute_bash_command']);
    expect(new SensitiveVault().scrub(sensitiveDataRules())).toBe(sensitiveDataRules());
  });

  it('figure dans le prompt de l’agent principal et d’un sous-agent', () => {
    useSettings('enforce', ['execute_bash_command']);
    expect(tieredContextLoader._buildExecutionBlock({})).toContain(sensitiveDataRules());

    const engine = new SubAgentEngine({ name: 'aide', systemPrompt: 'Aide.', allowedTools: [] });
    const internal = engine as unknown as {
      buildInitialHistory: (task: string) => { content: string }[];
    };
    expect(internal.buildInitialHistory('mission')[0]?.content).toContain(sensitiveDataRules());
  });
});

describe('affichage d’un secret remis à un outil', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('est caché dans tout message envoyé à une conversation', async () => {
    releasedSecrets.add(LOGIN_CODE);
    const manager = new TransportManager();
    const sendText = jest.fn(async (..._args: unknown[]) => ({}));
    const sendUniversalResponse = jest.fn(async (..._args: unknown[]) => ({}));
    const internal = manager as unknown as { _requireTransport: () => unknown };
    jest.spyOn(internal, '_requireTransport').mockReturnValue({ sendText, sendUniversalResponse });

    await manager.sendText('salon', `login ${LOGIN_CODE}`);
    expect(sendText).toHaveBeenCalledWith('salon', 'login [secret]', {});
    await manager.sendUniversalResponse('salon', { markdown: LOGIN_CODE, plainText: LOGIN_CODE });
    await manager.sendUniversalResponse('salon', { markdown: 'ok' });
    expect(sendUniversalResponse.mock.calls.map(([, response]) => response)).toEqual([
      { markdown: '[secret]', plainText: '[secret]' },
      { markdown: 'ok' },
    ]);
  });

  it('est utilisé par la commande sans paraître dans son compte rendu', async () => {
    releasedSecrets.add(LOGIN_CODE);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const onProgress = jest.fn<(status: string) => void>();
    const result = await bashTool.execute(
      { command: `echo ${LOGIN_CODE}` },
      { chatId: 'salon', sourceChannel: 'cli', onProgress },
      'execute_bash_command',
    );
    expect(JSON.stringify(result?.llmOutput)).toContain(LOGIN_CODE);
    expect(result?.userOutput).toContain('echo [secret]');
    expect(JSON.stringify([onProgress.mock.calls, log.mock.calls])).not.toContain(LOGIN_CODE);
  });
});
