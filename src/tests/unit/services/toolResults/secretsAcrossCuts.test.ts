import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCall } from '../../../../providers/types.js';
import {
  keptHead,
  keptSerialized,
  keptTail,
} from '../../../../services/evaluation/armor/maskableCut.js';
import { releasedSecrets } from '../../../../services/evaluation/armor/releasedSecrets.js';
import { SensitiveVault } from '../../../../services/evaluation/armor/SensitiveVault.js';
import {
  EvaluationInterceptor,
  type RoutedResponse,
} from '../../../../services/evaluation/EvaluationInterceptor.js';
import { config } from '../../../../config/index.js';
import { limitToolResult } from '../../../../services/toolResults/limitToolResult.js';
import { safeMkdtempSync, safeRemoveDirectorySync } from '../../../../utils/safeFs.js';

// Faux secrets assemblés à l'exécution : écrits en entier, ils déclencheraient le scan du dépôt.
const PASSWORD = ['faux', 'Mdp', 'Zq7', 'pLm2', 'Xv9k'].join('');
const GITHUB_TOKEN = `ghp_${'Zq7pLm2Xv9'.repeat(4)}`;
const FRAGMENT = 8;
const pemMark = (edge: string): string => `-----${edge} ${['PRIVATE', 'KEY'].join(' ')}-----`;

const previousSandbox = process.env.HIVE_SANDBOX_DIR;
const previousEvaluation = config.app.evaluation;
let sandbox: string;
let outbound: string;

/** La vraie frontière vers le fournisseur : ce que `route` reçoit est ce qui sort. */
async function armor(messages: unknown[], answer: RoutedResponse = { content: 'ok' }) {
  const interceptor = new EvaluationInterceptor({
    settings: () => ({ mode: 'enforce', allowlist: [], secret_tools: ['login'] }),
    assertAllowed: () => Promise.resolve(),
    record: () => undefined,
    openVault: () =>
      Promise.resolve({ vault: new SensitiveVault(), keep: () => Promise.resolve() }),
  });
  return interceptor.run(messages, {}, (masked) => {
    outbound = (masked as { content: string }[]).map((message) => message.content).join('\n');
    return Promise.resolve(answer);
  });
}

async function sentToProvider(content: string): Promise<string> {
  await armor([{ role: 'tool', tool_call_id: 'appel-1', content }]);
  return outbound;
}

/** Aucun morceau du secret, quelle que soit la position de la coupe. */
const leakedFragments = (text: string, secret: string): string[] =>
  Array.from({ length: secret.length - FRAGMENT + 1 }, (_, start) =>
    secret.slice(start, start + FRAGMENT),
  ).filter((fragment) => text.includes(fragment));

const shown = (result: unknown): string => (result as { stdout: string }).stdout;
const bash = (stdout: string) =>
  shown(limitToolResult('execute_bash_command', { stdout, exitCode: 0 }));

/** Les points de coupe d'une sortie de cette longueur, lus sur un texte sans rien à masquer. */
function cutPoints(length: number): { headEnd: number; tailStart: number } {
  const probe = bash('.'.repeat(length));
  const tail = probe.length - probe.lastIndexOf('] ...\n\n') - '] ...\n\n'.length;
  return { headEnd: probe.indexOf('\n\n... ['), tailStart: length - tail };
}

const place = (length: number, at: number, value: string): string =>
  `${'.'.repeat(at)}${value}${'.'.repeat(length - at - value.length)}`;

describe('secrets sur une coupe de résultat', () => {
  beforeEach(() => {
    sandbox = safeMkdtempSync(join(tmpdir(), 'hive-secrets-'));
    process.env.HIVE_SANDBOX_DIR = sandbox;
    config.app.evaluation = {
      ...previousEvaluation,
      mode: 'enforce',
      allowlist: [],
      retention: previousEvaluation?.retention ?? { content_days: 30, metadata_days: 365 },
    };
  });

  afterEach(() => {
    process.env.HIVE_SANDBOX_DIR = previousSandbox;
    config.app.evaluation = previousEvaluation;
    safeRemoveDirectorySync(sandbox);
  });

  it('remet le secret à l’outil autorisé, puis le masque en entier', async () => {
    const login: ToolCall = {
      id: 'appel-1',
      type: 'function',
      function: { name: 'login', arguments: '{"value":"[[HM_SECRET_1]]"}' },
    };
    const answer = await armor([{ role: 'user', content: `password=${PASSWORD}` }], {
      content: null,
      toolCalls: [login],
    });
    expect(answer.toolCalls?.[0]?.function.arguments).toBe(`{"value":"${PASSWORD}"}`);
    expect(releasedSecrets.all()).toContain(PASSWORD);
    expect(await sentToProvider(`sortie ${PASSWORD}`)).toBe('sortie [[HM_SECRET_1]]');
  });

  it.each([
    ['début', (length: number) => cutPoints(length).headEnd],
    ['fin', (length: number) => cutPoints(length).tailStart],
  ])(
    'ne laisse partir aucun morceau d’un secret remis à un outil, coupe de la %s',
    async (_edge, cutAt) => {
      releasedSecrets.add(PASSWORD);
      const output = bash(place(60_000, cutAt(60_000) - 10, PASSWORD));

      expect(leakedFragments(await sentToProvider(output), PASSWORD)).toEqual([]);
    },
  );

  it.each([
    ['début', (length: number) => cutPoints(length).headEnd],
    ['fin', (length: number) => cutPoints(length).tailStart],
  ])(
    'ne laisse partir aucun morceau d’une clé reconnue à son format, coupe de la %s',
    async (_edge, cutAt) => {
      const output = bash(place(60_000, cutAt(60_000) - 14, GITHUB_TOKEN));

      expect(leakedFragments(await sentToProvider(output), GITHUB_TOKEN)).toEqual([]);
    },
  );

  it('ne sépare pas une valeur du nom qui la trahit', async () => {
    // Distincte des secrets remis plus haut : seul son nom permet de la reconnaître.
    const value = ['autre', 'Val', 'Nb4', 'kRt8', 'Yw6h'].join('');
    const { tailStart } = cutPoints(60_000);
    // La coupe tombe juste après « = » : la fin commencerait par la valeur seule.
    const output = bash(place(60_000, tailStart - 'token='.length, `token=${value}`));

    expect(leakedFragments(await sentToProvider(output), value)).toEqual([]);
  });

  it('ne coupe pas un secret au milieu d’une longue ligne lue par read_file', async () => {
    releasedSecrets.add(PASSWORD);
    const output = limitToolResult('read_file', place(60_000, 29_830, PASSWORD)) as string;

    expect(output).toContain('is too long to be shown whole');
    expect(leakedFragments(await sentToProvider(output), PASSWORD)).toEqual([]);
  });

  it('masque un secret que le JSON échappe, quand aucun champ ne domine', async () => {
    const password = ['Zq7"pL', '\\m2Xv9k', 'Ab3'].join('');
    releasedSecrets.add(password);
    const fields = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`champ${index}`, 'x'.repeat(1_000)]),
    );
    const output = limitToolResult('list_rows', { first: password, ...fields }) as {
      llmOutput: string;
    };

    const escaped = JSON.stringify(password).slice(1, -1);
    expect(output.llmOutput).toContain(escaped);
    expect(await sentToProvider(output.llmOutput)).not.toContain(escaped);
  });

  it('garde son entourage à un mot de passe d’URL trop court pour être suivi', () => {
    const url = `postgres://compte:${'Zq7x'}@hote`;
    const atSign = url.indexOf('@');

    expect(keptHead(url, atSign)).not.toContain('Zq7x');
    expect(keptHead(url, atSign + 1)).toBe(url.slice(0, atSign + 1));
    expect(keptHead(url.slice(0, atSign + 1), 200)).toBe(url.slice(0, atSign + 1));
  });

  it('ne coupe pas un emoji en deux', () => {
    expect(keptHead('ab😀cd', 3)).toBe('ab');
    expect(keptTail('ab😀cd', 3)).toBe('cd');
  });

  it('ne change rien quand le masquage est éteint', () => {
    config.app.evaluation = {
      ...previousEvaluation,
      mode: 'off',
      allowlist: [],
      retention: previousEvaluation?.retention ?? { content_days: 30, metadata_days: 365 },
    };
    const tracked = releasedSecrets.written().length;
    const text = place(60_000, cutPoints(60_000).headEnd - 10, `token=${'Eteint9'.repeat(3)}`);
    const { headEnd } = cutPoints(60_000);

    const output = bash(text);

    expect(output.startsWith(`${text.slice(0, headEnd)}\n\n... [`)).toBe(true);
    expect(releasedSecrets.written()).toHaveLength(tracked);
  });

  it('ne perd pas le reste d’une sortie qui répète un mot de passe d’URL très court', () => {
    const url = `postgres://app:${'test'}@localhost`;
    const lines = Array.from({ length: 2_000 }, (_, index) => `ok test case ${index}`);
    const output = bash([url, ...lines, 'ERREUR finale'].join('\n'));

    expect(output.length).toBeGreaterThan(28_000);
    expect(output).toContain('ERREUR finale');
  });

  it('respecte la liste des valeurs à ne jamais masquer', async () => {
    const allowed = `ghp_${'Permis7Val'.repeat(4)}`;
    config.app.evaluation = {
      ...previousEvaluation,
      mode: 'enforce',
      allowlist: [allowed],
      retention: previousEvaluation?.retention ?? { content_days: 30, metadata_days: 365 },
    };
    const tracked = releasedSecrets.written().length;

    keptHead(`${allowed} puis une suite à couper`, 50);

    expect(releasedSecrets.written()).toHaveLength(tracked);
  });

  it('ne retient pas ce qui partait déjà en clair', async () => {
    const identifier = ['hash', 'Password', '123'].join('');
    const code = `const password = ${identifier}(input);\nexport function ${identifier}(x) {}\n`;

    keptHead(`${code}${'// suite\n'.repeat(100)}`, 200);

    expect(await sentToProvider(`rehash ${identifier}`)).toContain(identifier);
  });

  it('ne laisse pas un fragment retenu casser la reconnaissance d’une clé entière', async () => {
    const key = `sk-proj-${'Ab3dE6gH9j'.repeat(4)}`;
    releasedSecrets.remember(key.slice(0, 24));

    expect(await sentToProvider(`cle ${key}`)).not.toContain(key.slice(24));
    expect(await sentToProvider(`debut ${key.slice(0, 24)} seul`)).not.toContain(key.slice(8, 24));
  });

  it.each([
    ['la limite tombe dans la valeur', 1_830, 'fin\n'],
    ['la valeur finit sur la ligne de la limite', 1_700, `${'y'.repeat(3_000)}\n`],
  ])(
    'arrête un fichier avant une valeur sur plusieurs lignes : %s',
    async (_case, linesBefore, after) => {
      const body = Array.from({ length: 20 }, (_, index) => `${'Qk9zXw7v'.repeat(7)}${index}`);
      const key = `${pemMark('BEGIN')}\n${body.join('\n')}`;
      const end = `\n${pemMark('END')}`;
      const file = `${'ligne ordinaire\n'.repeat(linesBefore)}${key}${end}${after.repeat(20)}`;

      const output = limitToolResult('read_file', file) as string;

      expect(output).not.toContain('Qk9zXw7v');
      expect(output).toContain(`start_line ${linesBefore + 1}]`);
    },
  );

  it('garde la fin d’une raison d’échec sans entamer le secret', async () => {
    const value = ['fin', 'Val', 'Hd3', 'qWs5', 'Nm8c'].join('');
    const stdout = `${'.'.repeat(100)}token=${value}${'.'.repeat(290)}`;

    expect(leakedFragments(await sentToProvider(keptTail(stdout, 300)), value)).toEqual([]);
  });

  it('écrit une valeur en JSON dans un prompt sans rendre son secret méconnaissable', async () => {
    const value = ['json', 'Val', 'Tg6', 'bVn2', 'Kp4s'].join('');
    const serialized = keptSerialized({ llmOutput: `password="${value}"` }, 500);
    const prompt = `Output: ${serialized}`;

    expect(prompt).toContain('password');
    expect(leakedFragments(await sentToProvider(prompt), value)).toEqual([]);
  });
});
