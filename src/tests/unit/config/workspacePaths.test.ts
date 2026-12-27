import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import { join, resolve } from 'node:path';
import * as safeFs from '../../../utils/safeFs.js';

const existingPaths = new Set<string>();
const removeDirectory = jest.fn<(path: string) => void>(safeFs.safeRemoveDirectorySync);
const readFile = jest.fn<typeof safeFs.safeReadFileSync>(safeFs.safeReadFileSync);
const symlink = jest.fn<typeof safeFs.safeSymlinkSync>(safeFs.safeSymlinkSync);
const fakeExists = jest.fn<(path: string) => boolean>((path) => existingPaths.has(path));

const homedir = jest.fn<() => string>(os.homedir);
const osMock = { ...os, homedir, default: { ...os, homedir } };
jest.unstable_mockModule('os', () => osMock);
jest.unstable_mockModule('node:os', () => osMock);
jest.unstable_mockModule('../../../utils/safeFs.js', () => ({
  ...safeFs,
  safeRemoveDirectorySync: (path: string) => removeDirectory(path),
  safeReadFileSync: readFile,
  safeSymlinkSync: symlink,
  safeExistsSync: (path: string) => fakeExists(path) || safeFs.safeExistsSync(path),
}));

const paths = await import('../../../config/workspacePaths.js');
const { acquireLock } = await import('../../../utils/pidLock.js');
const { disconnectDiscord, disconnectWhatsApp, isDiscordConnected } =
  await import('../../../cli/authSessionManager.js');
const { resolveDataDir, resolveSandboxDir } = await import('../../../config/ConfigPathResolver.js');
const { PermissionManager } = await import('../../../core/security/PermissionManager.js');
const { transportManager } = await import('../../../core/transport/TransportManager.js');
const { CleanupService } = await import('../../../services/cleanup.js');
const { readSkillFiles } = await import('../../../services/learning/skillFiles.js');

const PATH_VARIABLES = [
  'HIVE_HOME_DIR',
  'HIVE_CONFIG_DIR',
  'HIVE_DATA_DIR',
  'HIVE_TEMP_DIR',
  'HIVE_SANDBOX_DIR',
  'SANDBOX_DIR',
  'STORAGE_DIR',
  'HIVE_CONNECTION_PATH',
  'HIVE_ENV_FILE',
];

const originalEnv = { ...process.env };
let root: string;

const write = (path: string, content = 'x'): string => {
  safeFs.safeMkdirSync(join(path, '..'), { recursive: true });
  safeFs.safeWriteFileSync(path, content);
  return path;
};

beforeEach(() => {
  PATH_VARIABLES.forEach((name) => Reflect.deleteProperty(process.env, name));
  root = join(safeFs.safeRealPathSync(os.tmpdir()), `hive-paths-${randomUUID()}`);
  safeFs.safeMkdirSync(root, { recursive: true });
  homedir.mockReturnValue(root);
  process.env.HIVE_HOME_DIR = join(root, 'home');
  process.env.HIVE_SANDBOX_DIR = join(root, 'sandbox');
});

afterEach(() => {
  process.env = { ...originalEnv };
  existingPaths.clear();
  jest.restoreAllMocks();
  safeFs.safeRemoveDirectorySync(root);
});

describe('state left in the source tree', () => {
  const sourcePath = (...parts: string[]) => join(paths.PACKAGE_ROOT, ...parts);

  it('keeps an existing WhatsApp session, media index and .env', () => {
    Reflect.deleteProperty(process.env, 'HIVE_HOME_DIR');
    existingPaths.add(sourcePath('session', 'creds.json'));
    existingPaths.add(sourcePath('mediaDB', 'media_embeddings.json'));
    existingPaths.add(sourcePath('.env'));

    expect(paths.resolveWhatsAppSessionDir()).toBe(sourcePath('session'));
    expect(paths.resolveMediaDbDir()).toBe(sourcePath('mediaDB'));
    expect(paths.resolveEnvFilePath()).toBe(sourcePath('.env'));
  });

  it('ignores it when the user chose a home directory', () => {
    existingPaths.add(sourcePath('session', 'creds.json'));

    expect(paths.resolveWhatsAppSessionDir()).toBe(join(root, 'home', 'data', 'session'));
  });

  it('keeps using the .env that npm start loads, unless HIVE_ENV_FILE is set', () => {
    existingPaths.add(sourcePath('.env'));
    expect(paths.resolveEnvFilePath()).toBe(sourcePath('.env'));

    process.env.HIVE_ENV_FILE = join(root, 'custom.env');
    expect(paths.resolveEnvFilePath()).toBe(join(root, 'custom.env'));
  });

  it('warns about an old Sandbox1 only while it is unused', () => {
    existingPaths.add(sourcePath('Sandbox1'));
    expect(paths.findUnmigratedSandbox()).toBeUndefined();

    Reflect.deleteProperty(process.env, 'HIVE_SANDBOX_DIR');
    expect(paths.findUnmigratedSandbox()).toBe(sourcePath('Sandbox1'));
  });
});

it('honours an explicit TUI connection file, then falls back to the checkout', () => {
  process.env.HIVE_CONNECTION_PATH = join(root, 'tui.json');
  expect(paths.resolveTuiConnectionPath()).toBe(join(root, 'tui.json'));

  Reflect.deleteProperty(process.env, 'HIVE_CONNECTION_PATH');
  existingPaths.add(join(paths.PACKAGE_ROOT, '.git'));
  expect(paths.resolveTuiConnectionPath()).toBe(join(paths.PACKAGE_ROOT, 'tui-connection.json'));
});

it('reads .mcprc from the user configuration before the package root', () => {
  expect(paths.resolveMcpConfigPath()).toBe(join(paths.PACKAGE_ROOT, '.mcprc'));
  const userConfig = write(join(root, 'home', 'config', '.mcprc'), '{}');
  expect(paths.resolveMcpConfigPath()).toBe(userConfig);
});

describe('resolveAgentFile', () => {
  it('finds files in the sandbox, the storage and the temp directory', () => {
    process.env.STORAGE_DIR = join(root, 'storage');
    const files = [
      write(join(root, 'sandbox', 'a.txt')),
      write(join(root, 'storage', 'b.txt')),
      write(join(root, 'home', 'tmp', 'c.txt')),
    ];

    files.forEach((file) => expect(paths.resolveAgentFile(file)).toBe(file));
    expect(paths.resolveAgentFile('b.txt')).toBe(files[1]);
  });

  it('refuses files outside these directories, even through a link', () => {
    const secret = write(join(root, 'private', 'secret.txt'));
    safeFs.safeMkdirSync(join(root, 'sandbox'), { recursive: true });
    safeFs.safeSymlinkSync(join(root, 'private'), join(root, 'sandbox', 'link'), 'junction');

    [secret, '../private/secret.txt', 'link/secret.txt'].forEach((path) =>
      expect(() => paths.resolveAgentFile(path)).toThrow(/outside allowed root/),
    );
  });
});

describe('PermissionManager', () => {
  it('leads storage_hm to an external STORAGE_DIR', () => {
    process.env.STORAGE_DIR = join(root, 'storage');
    const manager = new PermissionManager();
    write(join(manager.sandboxDir, 'storage_hm', 'note.txt'), 'hello');

    expect(safeFs.safeReadFileSync(join(root, 'storage', 'note.txt'))).toBe('hello');
    expect(manager.validateFileWrite('storage_hm/x.txt', manager.sandboxDir).result).toBe(true);
  });

  it('does not follow a link that leaves the sandbox', () => {
    const manager = new PermissionManager();
    const secret = write(join(root, 'private', 'secret.ts'));
    safeFs.safeSymlinkSync(join(root, 'private'), join(manager.sandboxDir, 'link'), 'junction');

    expect(manager.isInSandbox(write(join(manager.sandboxDir, 'ok.ts')))).toBe(true);
    expect(manager.isInSandbox(secret)).toBe(false);
    expect(manager.isInSandbox(join(manager.sandboxDir, 'link', 'secret.ts'))).toBe(false);
  });

  it('updates the link when STORAGE_DIR changes, even if the old target is gone', () => {
    process.env.STORAGE_DIR = join(root, 'old');
    new PermissionManager().resolveAgentPath('.');
    safeFs.safeRemoveDirectorySync(join(root, 'old'));
    process.env.STORAGE_DIR = join(root, 'new');
    const manager = new PermissionManager();
    write(join(manager.sandboxDir, 'storage_hm', 'note.txt'), 'hello');

    expect(safeFs.safeReadFileSync(join(root, 'new', 'note.txt'))).toBe('hello');
  });

  it('resolves absolute paths of an external storage and refuses the rest', () => {
    process.env.STORAGE_DIR = join(root, 'storage');
    const manager = new PermissionManager();

    expect(manager.resolveAgentPath('a.txt')).toBe(join(manager.sandboxDir, 'a.txt'));
    expect(manager.resolveAgentPath(join(root, 'storage', 'b.txt'))).toBe(
      join(root, 'storage', 'b.txt'),
    );
    expect(() => manager.resolveAgentPath('../private/x')).toThrow(/outside allowed root/);
    expect(() => manager.resolveAgentPath(join(root, 'private'))).toThrow(/outside allowed root/);
  });

  it('replaces an empty storage_hm directory by the link', () => {
    safeFs.safeMkdirSync(join(root, 'sandbox', 'storage_hm'), { recursive: true });
    process.env.STORAGE_DIR = join(root, 'storage');
    const manager = new PermissionManager();
    write(join(manager.sandboxDir, 'storage_hm', 'note.txt'), 'hello');

    expect(safeFs.safeReadFileSync(join(root, 'storage', 'note.txt'))).toBe('hello');
  });

  it('still starts when the link cannot be created', () => {
    process.env.STORAGE_DIR = join(root, 'storage');
    symlink.mockImplementationOnce(() => {
      throw new Error('EPERM');
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new PermissionManager();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EPERM'));
    expect(manager.validateFileWrite(join(root, 'storage', 'x.txt')).result).toBe(true);
  });

  it('tells where to move the content of an old Sandbox1', () => {
    Reflect.deleteProperty(process.env, 'HIVE_SANDBOX_DIR');
    existingPaths.add(join(paths.PACKAGE_ROOT, 'Sandbox1'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = new PermissionManager();

    expect(manager.sandboxDir).toBe(join(root, '.sandbox1'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(manager.sandboxDir));
  });

  it('never replaces a storage_hm directory that holds files', () => {
    const note = write(join(root, 'sandbox', 'storage_hm', 'note.txt'), 'keep');
    process.env.STORAGE_DIR = join(root, 'storage');
    const manager = new PermissionManager();

    expect(manager.storageDir).toBe(join(root, 'storage'));
    expect(safeFs.safeReadFileSync(note)).toBe('keep');
    expect(safeFs.safeExistsSync(join(root, 'storage', 'note.txt'))).toBe(false);
  });
});

it('PermissionManager starts even when the storage link cannot be created', () => {
  process.env.STORAGE_DIR = join(root, 'storage');
  write(join(root, 'sandbox', 'storage_hm'), 'a file, not a directory');
  const manager = new PermissionManager();
  expect(manager.validateFileWrite(join(root, 'storage', 'x.txt')).result).toBe(true);
});

it('TransportManager refuses to send a file from outside the workspace', async () => {
  const secret = write(join(root, 'private', 'secret.txt'));
  await expect(transportManager.sendFile('chat', secret, 'secret.txt')).rejects.toThrow(
    /outside allowed root/,
  );
});

describe('CleanupService', () => {
  const age = (service: InstanceType<typeof CleanupService>) => {
    service.thresholdMs = -1000;
    return service;
  };

  it('deletes expired temp files and leaves the sandbox alone', async () => {
    const temporary = write(join(root, 'home', 'tmp', 'stt', 'old.ogg'));
    const work = write(join(resolveSandboxDir(), 'work.txt'));
    await age(new CleanupService()).run();

    expect(safeFs.safeExistsSync(temporary)).toBe(false);
    expect(safeFs.safeExistsSync(work)).toBe(true);
  });

  it.each([
    ['equals the sandbox', 'sandbox'],
    ['contains the sandbox', '.'],
    ['is inside the sandbox', 'sandbox/tmp'],
    ['contains the data directory', 'home'],
    ['equals the user configuration', 'home/config'],
    ['equals HIVE_CONFIG_DIR', 'custom-config'],
  ])('refuses to run when the temp directory %s', async (_label, tempDir) => {
    process.env.HIVE_TEMP_DIR = resolve(root, tempDir);
    process.env.HIVE_CONFIG_DIR = join(root, 'custom-config');
    const work = write(join(process.env.HIVE_TEMP_DIR, 'work.txt'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    await age(new CleanupService()).run();

    expect(safeFs.safeExistsSync(work)).toBe(true);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Nettoyage refusé'));
  });
});

it('refuses to clean the sandbox reached through a link', async () => {
  process.env.STORAGE_DIR = join(root, 'storage');
  process.env.HIVE_SANDBOX_DIR = join(root, 'real', 'work');
  const work = write(join(root, 'real', 'work', 'work.txt'));
  safeFs.safeSymlinkSync(join(root, 'real'), join(root, 'alias'), 'junction');
  process.env.HIVE_TEMP_DIR = join(root, 'alias', 'work');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const service = new CleanupService();
  service.thresholdMs = -1000;
  await service.run();

  expect(safeFs.safeExistsSync(work)).toBe(true);
});

it('disconnecting WhatsApp also removes the old copy of the session', () => {
  Reflect.deleteProperty(process.env, 'HIVE_HOME_DIR');
  const removed: string[] = [];
  const sourceSession = join(paths.PACKAGE_ROOT, 'session');
  existingPaths.add(join(resolveDataDir('session'), 'creds.json')).add(resolveDataDir('session'));
  existingPaths.add(join(sourceSession, 'creds.json')).add(sourceSession);
  removeDirectory.mockImplementation((dir) => {
    removed.push(dir);
    existingPaths.delete(dir);
    existingPaths.delete(join(dir, 'creds.json'));
  });
  const portableSession = resolveDataDir('session');
  disconnectWhatsApp();
  removeDirectory.mockImplementation(safeFs.safeRemoveDirectorySync);

  expect(removed).toEqual([portableSession, sourceSession]);
});

it('works without a user skills directory', async () => {
  expect((await readSkillFiles()).length).toBeGreaterThan(0);
  expect(await readSkillFiles('missing-category')).toEqual([]);
});

it('reports Discord as disconnected when no .env exists', () => {
  process.env.HIVE_ENV_FILE = join(root, 'missing.env');
  Reflect.deleteProperty(process.env, 'DISCORD_TOKEN');
  expect(isDiscordConnected()).toBe(false);
});

it('connects then disconnects Discord in the chosen .env, keeping other variables', () => {
  Reflect.deleteProperty(process.env, 'DISCORD_TOKEN');
  process.env.HIVE_ENV_FILE = write(join(root, 'custom.env'), 'OTHER=kept\nDISCORD_TOKEN=dummy\n');
  expect(isDiscordConnected()).toBe(true);

  disconnectDiscord();
  expect(isDiscordConnected()).toBe(false);
  expect(safeFs.safeReadFileSync(join(root, 'custom.env'))).toContain('OTHER=kept');
});

it('refuses to start while an older version runs from the checkout', () => {
  existingPaths.add(join(paths.PACKAGE_ROOT, '.hive-mind.pid'));
  readFile.mockReturnValueOnce(String(process.pid));
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('exit');
  });

  expect(() => acquireLock()).toThrow('exit');
  expect(error).toHaveBeenCalledWith(expect.stringContaining('.hive-mind.pid'));
  expect(safeFs.safeExistsSync(join(resolveDataDir(), 'hive-mind.pid'))).toBe(false);
});

it('merges bundled skills with user skills, which win on the same name', async () => {
  const userSkills = join(root, 'home', 'data', 'skills');
  write(join(userSkills, 'mine', 'skill.md'), '---\nname: mine\n---\n');
  write(join(userSkills, 'theme-factory', 'SKILL.md'), '---\nname: custom\n---\n');
  write(join(userSkills, 'broken', 'SKILL.md'), 'no frontmatter');
  safeFs.safeMkdirSync(join(userSkills, 'empty'), { recursive: true });

  const skills = await readSkillFiles();
  expect(skills.map(({ directoryName }) => directoryName).sort()).toEqual([
    'mine',
    'theme-factory',
  ]);
  expect(skills.find((s) => s.directoryName === 'theme-factory')?.frontmatter).toBe('name: custom');
});
