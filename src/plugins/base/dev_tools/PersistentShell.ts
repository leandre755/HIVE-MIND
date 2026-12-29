// plugins/dev_tools/PersistentShell.ts
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import { resolveSandboxDir } from '../../../config/ConfigPathResolver.js';
import { safeExistsSync, safeMkdirSync } from '../../../utils/safeFs.js';
import { startShell } from './shellProcess.js';

const IS_WINDOWS = process.platform === 'win32';
// `pwd` seul y renverrait `/c/...`, que Node ne sait pas résoudre.
const PRINT_CWD = IS_WINDOWS ? 'pwd -W' : 'pwd';

/**
 * Manages a persistent Shell process (bash) to maintain state (CWD, Env vars).
 * Inspired by the Claude Code pattern (PersistentShell.ts).
 */
export class PersistentShell extends EventEmitter {
  private static readonly SENTINEL_PATTERN = /__HIVE_MIND_SHELL_DONE__(\d+)\|([^\n\r]+)/;
  private shell: ChildProcessWithoutNullStreams | null = null;
  private stopShell: () => boolean = () => true;
  private outputBuffer: string = '';
  private currentCwd: string = resolveSandboxDir();
  private sentinel: string = '__HIVE_MIND_SHELL_DONE__';
  private isExecuting: boolean = false;
  private isDisposed: boolean = false;
  private executionPromise: {
    resolve: (val: { stdout: string; exitCode: number }) => void;
    reject: (err: Error) => void;
  } | null = null;

  constructor() {
    super();
    if (!safeExistsSync(this.currentCwd)) {
      safeMkdirSync(this.currentCwd, { recursive: true });
    }
  }

  private _initShell() {
    // Une commande a pu supprimer le dossier où se trouvait le shell précédent.
    if (!safeExistsSync(this.currentCwd)) {
      this.currentCwd = resolveSandboxDir();
      safeMkdirSync(this.currentCwd, { recursive: true });
    }
    // Un shell remplacé peut encore écrire ou se terminer : il ne doit plus rien changer ici.
    const isCurrent = () => this.shell === child;
    const { child, stop } = startShell(this.currentCwd, (text) => {
      if (!isCurrent()) return;
      this.outputBuffer += text;
      this._checkSentinel();
    });
    this.shell = child;
    this.stopShell = stop;

    child.on('error', (error) => {
      if (!isCurrent()) return;
      this.shell = null;
      this.isExecuting = false;
      this.outputBuffer = '';
      this.executionPromise?.reject(error);
      this.executionPromise = null;
    });

    child.on('exit', (code) => {
      if (this.isDisposed || !isCurrent()) return;
      if (this.executionPromise) {
        const pending = this.executionPromise;
        this.executionPromise = null;
        pending.reject(new Error(`Shell exited unexpectedly with code ${code}`));
      }
      this.isExecuting = false;
      this.outputBuffer = '';
      // Ses commandes en arrière-plan lui survivraient sans que plus rien ne puisse les arrêter.
      stop();
      console.log(`[PersistentShell] Shell exited with code ${code}. Restarting...`);
      this._initShell();
    });
  }

  /** Le shell a son propre groupe de processus : l'arrêt du bot ne l'atteint pas tout seul. */
  private readonly stopOnExit = () => {
    this.stopShell();
  };

  /** Abandonne le shell bloqué ; la commande suivante en démarre un neuf dans le même dossier. */
  private _stopTimedOutCommand(command: string, timeoutMs: number) {
    const pending = this.executionPromise;
    if (!pending) return;
    this.executionPromise = null;
    this.shell = null;
    this.outputBuffer = '';
    const outcome = this.stopShell()
      ? 'was stopped'
      : 'could not be fully stopped, some of its processes may still be running';
    if (!safeExistsSync(this.currentCwd)) this.currentCwd = resolveSandboxDir();
    this.isExecuting = false;
    pending.reject(
      new Error(
        `Command timed out after ${timeoutMs}ms and ${outcome}: ${command}\nThe shell was restarted in ${this.currentCwd}. Its variables are lost and its background commands were stopped too.`,
      ),
    );
  }

  private _checkSentinel() {
    if (!this.isExecuting || !this.executionPromise) return;

    // Search for the sentinel pattern: __HIVE_MIND_SHELL_DONE__<exitCode>|<cwd>
    // We look for digits for exitCode to avoid matching raw command echo in interactive bash shells.
    const match = this.outputBuffer.match(PersistentShell.SENTINEL_PATTERN);

    if (match) {
      const matchIndex = match.index!;
      // The actual stdout is everything in the buffer BEFORE the sentinel match
      const output = this.outputBuffer.substring(0, matchIndex).trim();

      const exitCode = parseInt(match[1], 10);
      const newCwd = match[2].trim();
      this.currentCwd = newCwd;

      // Clean buffer for next execution
      this.outputBuffer = '';
      this.isExecuting = false;

      this.executionPromise.resolve({
        stdout: output,
        exitCode,
      });

      this.executionPromise = null;
    }
  }

  /**
   * Returns the current working directory of the shell
   */
  getCwd(): string {
    return this.currentCwd;
  }

  /**
   * Executes a command in the persistent shell
   */
  async execute(
    command: string,
    timeoutMs: number = 120000,
  ): Promise<{ stdout: string; exitCode: number }> {
    if (this.isExecuting) {
      throw new Error('The shell is already executing a command.');
    }
    if (this.isDisposed) {
      throw new Error('Shell was shut down');
    }
    // Démarré à la première commande : le bot doit pouvoir se lancer sans bash.
    if (!this.shell) this._initShell();
    process.off('exit', this.stopOnExit).once('exit', this.stopOnExit);

    this.isExecuting = true;
    this.outputBuffer = '';

    return new Promise<{ stdout: string; exitCode: number }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this._stopTimedOutCommand(command, timeoutMs);
      }, timeoutMs);

      if (timeout && typeof timeout.unref === 'function') {
        timeout.unref();
      }

      this.executionPromise = {
        resolve: (val) => {
          clearTimeout(timeout);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timeout);
          reject(err);
        },
      };

      // Inject command + sentinel echo with exit code and pwd
      // We use ';' to ensure echo runs even if the command fails
      const fullCommand = `${command}\necho "${this.sentinel}$?|$(${PRINT_CWD})"\n`;
      this.shell?.stdin.write(fullCommand);
    });
  }

  /**
   * Terminates the shell
   */
  shutdown() {
    this.isDisposed = true;
    if (this.executionPromise) {
      this.executionPromise.reject(new Error('Shell was shut down'));
      this.executionPromise = null;
      this.isExecuting = false;
    }
    process.off('exit', this.stopOnExit);
    if (this.shell) this.stopShell();
    this.shell = null;
  }
}

export const persistentShell = new PersistentShell();
export default persistentShell;
