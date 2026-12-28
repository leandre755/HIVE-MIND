import { describe, it, expect } from '@jest/globals';
import { resolveBash } from '../../../plugins/base/dev_tools/resolveBash.js';

const lookup = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv, files: string[]) =>
  resolveBash({ platform, env, exists: (filePath) => files.includes(filePath) });

describe('resolveBash', () => {
  it.each<NodeJS.Platform>(['linux', 'darwin'])('uses /bin/bash on %s', (platform) => {
    expect(lookup(platform, { PATH: '/opt/bin' }, ['/bin/bash', '/opt/bin/bash'])).toBe(
      '/bin/bash',
    );
  });

  it('falls back to the PATH when /bin/bash is absent', () => {
    expect(lookup('linux', { PATH: '/usr/bin:/nix/bin' }, ['/nix/bin/bash'])).toBe('/nix/bin/bash');
  });

  it('uses the installed Git Bash on Windows', () => {
    const bash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    expect(lookup('win32', { ProgramFiles: 'C:\\Program Files' }, [bash])).toBe(bash);
  });

  it('finds a Git installed elsewhere through the PATH', () => {
    const bash = 'D:\\tools\\git\\bin\\bash.exe';
    expect(lookup('win32', { Path: 'C:\\x;D:\\tools\\git\\cmd' }, [bash])).toBe(bash);
  });

  it('ignores the WSL launchers on Windows', () => {
    const dirs = [
      'C:\\WINDOWS\\system32',
      'C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\',
    ];
    const files = [`${dirs[0]}\\bash.exe`, `${dirs[1]}bash.exe`];
    expect(() => lookup('win32', { PATH: dirs.join(';') }, files)).toThrow(/Git pour Windows/);
  });

  it('reports a missing bash on Linux', () => {
    expect(() => lookup('linux', {}, [])).toThrow(/bash introuvable/);
  });
});
