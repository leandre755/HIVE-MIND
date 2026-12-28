import path from 'node:path';
import { safeExistsSync } from '../../../utils/safeFs.js';

interface BashLookup {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists: (filePath: string) => boolean;
}

function windowsCandidates(env: NodeJS.ProcessEnv): string[] {
  const { win32 } = path;
  const pathDirs = (env.PATH ?? env.Path ?? '').split(win32.delimiter).filter(Boolean);
  const installRoots = [env.ProgramFiles, env.LOCALAPPDATA && `${env.LOCALAPPDATA}\\Programs`]
    .filter((root) => root !== undefined && root !== '')
    .map((root) => win32.join(String(root), 'Git'));
  // L'installateur de Git n'ajoute que `Git\cmd` au PATH : bash est dans le dossier voisin.
  const besideGit = pathDirs
    .filter((dir) => win32.basename(dir).toLowerCase() === 'cmd')
    .map((dir) => win32.dirname(dir));
  // Le bash de System32 et de WindowsApps ouvre WSL, un autre système de fichiers.
  const directDirs = pathDirs.filter((dir) => !/\\(system32|windowsapps)\\?$/i.test(dir));

  return [
    ...[...installRoots, ...besideGit].map((root) => win32.join(root, 'bin', 'bash.exe')),
    ...directDirs.map((dir) => win32.join(dir, 'bash.exe')),
  ];
}

function posixCandidates(env: NodeJS.ProcessEnv): string[] {
  const pathDirs = (env.PATH ?? '').split(path.posix.delimiter).filter(Boolean);
  return ['/bin/bash', ...pathDirs.map((dir) => path.posix.join(dir, 'bash'))];
}

/** Chemin de bash sur la machine. */
export function resolveBash({
  platform = process.platform,
  env = process.env,
  exists = safeExistsSync,
}: Partial<BashLookup> = {}): string {
  const isWindows = platform === 'win32';
  const candidates = isWindows ? windowsCandidates(env) : posixCandidates(env);
  const found = candidates.find((candidate) => exists(candidate));
  if (found) return found;
  throw new Error(
    isWindows
      ? 'bash introuvable. Installez Git pour Windows (https://git-scm.com), qui le contient.'
      : 'bash introuvable dans /bin et dans le PATH.',
  );
}
