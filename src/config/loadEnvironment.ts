/**
 * À importer avant tout autre module : plusieurs lisent `process.env` dès leur chargement.
 * Une variable déjà définie n'est jamais remplacée, donc le premier fichier l'emporte.
 */
import { resolve } from 'node:path';
import { safeExistsSync } from '../utils/safeFs.js';
import { resolveEnvFilePath } from './workspacePaths.js';

[resolveEnvFilePath(), resolve('.env')]
  .filter((envFile) => safeExistsSync(envFile))
  .forEach((envFile) => process.loadEnvFile(envFile));
