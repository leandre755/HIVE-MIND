// Sans cette isolation, les tests écriraient dans les vrais ~/.hivemind et ~/.sandbox1.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workspace = join(tmpdir(), 'hive-mind-tests', process.env.JEST_WORKER_ID ?? '1');

process.env.HIVE_HOME_DIR = join(workspace, 'home');
process.env.HIVE_ENV_FILE = join(workspace, 'home', '.env');
process.env.HIVE_SANDBOX_DIR = join(workspace, 'sandbox');
