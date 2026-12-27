import {
  safeLstatSync,
  safeReaddirSync,
  safeUnlinkSync,
  resolveWithinRoot,
  type Stats,
} from '../utils/safeFs.js';
import {
  isPathInside,
  isSamePath,
  resolveDataDir,
  resolveSandboxDir,
  resolveTempDir,
  resolveUserConfigDir,
} from '../config/ConfigPathResolver.js';

/** `HIVE_CONFIG_DIR` et `HIVE_CONFIG_<FICHIER>`, qui peut désigner un fichier d'identifiants. */
const listConfigOverrides = (): string[] =>
  Object.entries(process.env).flatMap(([name, value]) =>
    name.startsWith('HIVE_CONFIG_') && value?.trim() ? [value.trim()] : [],
  );

/** Vrai si nettoyer `tempDir` effacerait le travail de l'agent, ses données ou la configuration. */
function overlapsAgentFiles(tempDir: string): boolean {
  const protectedDirs = [
    resolveSandboxDir(),
    resolveDataDir(),
    resolveDataDir('storage'),
    resolveUserConfigDir(),
    ...listConfigOverrides(),
  ];
  return protectedDirs.some(
    (dir) => isSamePath(tempDir, dir) || isPathInside(tempDir, dir) || isPathInside(dir, tempDir),
  );
}

export class CleanupService {
  tempDir: string;
  thresholdMs: number;

  constructor() {
    this.tempDir = resolveTempDir();
    this.thresholdMs = 60 * 60 * 1000; // 1 Hour
  }

  async run() {
    console.log('[Cleanup] 🧹 Démarrage du nettoyage temp...');
    if (overlapsAgentFiles(this.tempDir)) {
      console.error(
        `[Cleanup] Nettoyage refusé : ${this.tempDir} recouvre le bac à sable ou les données de l'agent. Définissez HIVE_TEMP_DIR sur un dossier séparé.`,
      );
      return;
    }
    try {
      this._cleanRecursive(this.tempDir, Date.now());
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error('[Cleanup] Erreur:', errorMessage);
    }
  }

  private _cleanFile(filePath: string, file: string, stat: Stats, now: number) {
    if (now - stat.mtimeMs > this.thresholdMs) {
      try {
        safeUnlinkSync(filePath);
      } catch (e: unknown) {
        const eMessage = e instanceof Error ? e.message : String(e);
        console.warn(`[Cleanup] Echec suppression ${file}: ${eMessage}`);
      }
    }
  }

  private _safeLstat(filePath: string, file: string): Stats | null {
    try {
      return safeLstatSync(filePath);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT')
        console.warn(`[Cleanup] Erreur stat ${file}: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  _cleanRecursive(directory: string, now: number, rootDir: string = this.tempDir) {
    const dirStat = this._safeLstat(directory, directory);
    if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) return;
    try {
      const files = safeReaddirSync(directory);

      for (const file of files) {
        if (file === '.gitkeep') continue;

        const filePath = resolveWithinRoot(rootDir, file, directory);
        const stat = this._safeLstat(filePath, file);
        if (!stat || stat.isSymbolicLink()) continue;

        if (stat.isDirectory()) {
          this._cleanRecursive(filePath, now, rootDir);
        } else {
          this._cleanFile(filePath, file, stat, now);
        }
      }
    } catch (e: unknown) {
      const eMessage = e instanceof Error ? e.message : String(e);
      console.warn(`[Cleanup] Erreur lecture dossier ${directory}: ${eMessage}`);
    }
  }
}
