// Sans cette isolation, les tests écriraient dans les vrais dossiers de l'utilisateur.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workspace = join(tmpdir(), 'hive-mind-tests', process.env.JEST_WORKER_ID ?? '1');

const INHERITED_PATH_VARIABLES = [
  'HIVE_CONFIG_DIR',
  'HIVE_CONNECTION_PATH',
  'HIVE_DATA_DIR',
  'HIVE_TEMP_DIR',
  'SANDBOX_DIR',
  'STORAGE_DIR',
  'AGENT_BROWSER_SCREENSHOT_DIR',
];
INHERITED_PATH_VARIABLES.forEach((name) => Reflect.deleteProperty(process.env, name));

process.env.HIVE_HOME_DIR = join(workspace, 'home');
process.env.HIVE_ENV_FILE = join(workspace, 'home', '.env');
process.env.HIVE_SANDBOX_DIR = join(workspace, 'sandbox');
