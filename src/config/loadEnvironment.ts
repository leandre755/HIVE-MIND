/**
 * À importer avant tout autre module : plusieurs lisent `process.env` dès leur chargement.
 * Une variable déjà définie n'est jamais remplacée, donc le premier fichier l'emporte.
 */
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { safeExistsSync, safeReadFileSync } from '../utils/safeFs.js';
import { resolveEnvFilePath } from './workspacePaths.js';

[resolveEnvFilePath(), resolve('.env')]
  .filter((envFile) => safeExistsSync(envFile))
  .flatMap((envFile) => Object.entries(parseEnv(safeReadFileSync(envFile))))
  .forEach(([name, value]) => {
    if (!Object.hasOwn(process.env, name)) Reflect.set(process.env, name, value);
  });
