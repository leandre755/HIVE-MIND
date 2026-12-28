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
process.env.HIVE_SANDBOX_DIR = join(workspace, 'sandbox');

// Écrase les valeurs du shell : un test ne doit jamais atteindre les vrais services.
// Défini ici plutôt que dans les scripts npm, dont la syntaxe `VAR=valeur` échoue sous Windows.
process.env.NODE_ENV = 'test';
process.env.SUPABASE_URL = 'http://localhost:54321';
process.env.SUPABASE_KEY = 'dummy';
process.env.REDIS_URL = 'redis://localhost:6379';
