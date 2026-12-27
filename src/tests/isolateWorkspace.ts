// Sans cette isolation, les tests liraient et écriraient dans les vrais dossiers de l'utilisateur.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workspace = join(tmpdir(), 'hive-mind-tests', process.env.JEST_WORKER_ID ?? '1');
const OTHER_PATH_VARIABLES = new Set([
  'SANDBOX_DIR',
  'STORAGE_DIR',
  'AGENT_BROWSER_SCREENSHOT_DIR',
]);

// Tout le préfixe : `HIVE_CONFIG_<FICHIER>` peut désigner de vrais identifiants
Object.keys(process.env)
  .filter((name) => name.startsWith('HIVE_') || OTHER_PATH_VARIABLES.has(name))
  .forEach((name) => Reflect.deleteProperty(process.env, name));

process.env.HIVE_HOME_DIR = join(workspace, 'home');
process.env.HIVE_ENV_FILE = join(workspace, 'home', '.env');
process.env.HIVE_SANDBOX_DIR = join(workspace, 'sandbox');
