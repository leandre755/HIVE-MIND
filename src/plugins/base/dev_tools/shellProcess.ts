import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { safeReadFileSync, safeReaddirSync } from '../../../utils/safeFs.js';
import { resolveBash } from './resolveBash.js';

const STOP_TIMEOUT_MS = 10_000;
const STOP_ATTEMPTS = 5;
const RETRY_DELAY_MS = 50;
const READY_LINE = /__HIVE_MIND_SHELL_PID__(\d+)\r?\n/;
// Les erreurs rejoignent la sortie, dans l'ordre. Tout ce qui précède la ligne du PID (messages de
// bash, texte affiché par `.bashrc`) est ignoré.
const PREPARE_SHELL = 'exec 2>&1; PS1= PS2= PROMPT_COMMAND=\necho "__HIVE_MIND_SHELL_PID__"$$\n';

/**
 * Git Bash casse le lien de parenté entre processus Windows : `taskkill /T` sur le shell laisse
 * vivre ses commandes. On suit donc les processus vus par Git Bash (groupe du shell et enfants),
 * et `taskkill` arrête chacun avec ses descendants Windows.
 */
const STOP_WINDOWS_SCRIPT = `
for attempt in {1..${STOP_ATTEMPTS}}; do
  declare -A members=()
  found=1
  while [ "$found" = 1 ]; do
    found=0
    for dir in /proc/[0-9]*; do
      pid=\${dir#/proc/}
      [ -n "\${members[$pid]}" ] && continue
      { read -r group < "$dir/pgid" && read -r parent < "$dir/ppid"; } 2>/dev/null || continue
      { read -r winpid < "$dir/winpid"; } 2>/dev/null || continue
      if [ "$group" = "$1" ] || [ -n "\${members[$parent]}" ]; then
        members[$pid]=$winpid
        found=1
      fi
    done
  done
  [ "\${#members[@]}" = 0 ] && exit 0
  targets=()
  for winpid in "\${members[@]}"; do targets+=(/PID "$winpid"); done
  MSYS_NO_PATHCONV=1 taskkill /T /F "\${targets[@]}" > /dev/null 2>&1
  unset members
  sleep 0.05
done
exit 1
`;

export interface ShellProcess {
  readonly child: ChildProcessWithoutNullStreams;
  /**
   * Arrête le shell et tout ce qu'il a lancé, même s'il s'est déjà terminé. Synchrone, car l'arrêt
   * du bot n'attend rien d'autre. Renvoie `false` si un processus a résisté.
   */
  readonly stop: () => boolean;
}

function stopWindowsTree(shellPid: number): boolean {
  const args = ['-c', STOP_WINDOWS_SCRIPT, 'stop-shell', String(shellPid)];
  const { status } = spawnSync(resolveBash(), args, {
    timeout: STOP_TIMEOUT_MS,
    windowsHide: true,
    stdio: 'ignore',
  });
  return status === 0;
}

/** Membres vivants du groupe du shell et leurs descendants, même passés dans un autre groupe. */
export function findShellProcesses(shellPid: number, processTable: string): number[] {
  const processes = processTable
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([, , , state]) => state !== undefined && !state.startsWith('Z'))
    .map(([pid, parent, group]) => ({
      pid: Number(pid),
      parent: Number(parent),
      group: Number(group),
    }));
  const members = new Set<number>();
  let previousSize = -1;
  while (members.size !== previousSize) {
    previousSize = members.size;
    for (const { pid, parent, group } of processes) {
      if (group === shellPid || members.has(parent)) members.add(pid);
    }
  }
  return [...members];
}

function kill(target: number): void {
  try {
    process.kill(target, 'SIGKILL');
  } catch {
    // Déjà terminé.
  }
}

/** Une ligne « pid parent groupe état » par processus, ou `null` si `ps` manque ou refuse. */
export function usablePsTable(result: { status: number | null; stdout: string }): string | null {
  return result.status === 0 && result.stdout !== '' ? result.stdout : null;
}

function readPsTable(): string | null {
  const result = spawnSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat='], {
    encoding: 'utf-8',
    timeout: STOP_TIMEOUT_MS,
  });
  return usablePsTable(result);
}

/** Même tableau, lu dans `/proc` : certaines images Linux minimales n'ont pas `ps`. */
export function readProcTable(root = '/proc'): string | null {
  try {
    const lines = safeReaddirSync(root)
      .filter((name) => /^\d+$/.test(name))
      .map((pid) => describeProcess(root, pid));
    return lines.length > 0 ? lines.join('\n') : null;
  } catch {
    return null;
  }
}

function describeProcess(root: string, pid: string): string {
  try {
    const stat = safeReadFileSync(`${root}/${pid}/stat`, 'utf-8') as string;
    // Le nom du programme, entre parenthèses, peut contenir des espaces et des parenthèses.
    const [state, parent, group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return `${pid} ${parent} ${group} ${state}`;
  } catch {
    // Le processus s'est terminé entre-temps.
    return '';
  }
}

function stopPosixTree(shellPid: number): boolean {
  let allStopped = false;
  for (let attempt = 0; attempt < STOP_ATTEMPTS; attempt++) {
    const table = readPsTable() ?? readProcTable();
    const members = findShellProcesses(shellPid, table ?? '');
    kill(-shellPid);
    // Sans liste des processus, rien ne prouve que tout est arrêté.
    allStopped = table !== null && members.length === 0;
    if (allStopped) break;
    members.forEach(kill);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_DELAY_MS);
  }
  return allStopped;
}

/** Lance bash dans son propre groupe de processus et transmet la sortie des commandes. */
export function startShell(
  cwd: string,
  onOutput: (text: string) => void,
  platform = process.platform,
): ShellProcess {
  const isWindows = platform === 'win32';
  // Sous Windows, `-i` ajouterait l'invite de Git Bash à chaque résultat.
  const child = spawn(resolveBash(), isWindows ? [] : ['--noediting', '-i'], {
    env: { ...process.env, PS1: '' },
    cwd,
    shell: false,
    detached: !isWindows,
    windowsHide: true,
  });

  // Sous Windows, ce numéro est celui de Git Bash, différent de `child.pid`.
  let shellPid: number | undefined;
  let startup = '';
  child.stdout.setEncoding('utf-8');
  child.stdout.on('data', (text: string) => {
    if (shellPid !== undefined) {
      onOutput(text);
      return;
    }
    startup += text;
    const ready = READY_LINE.exec(startup);
    if (!ready) return;
    shellPid = Number(ready[1]);
    onOutput(startup.slice(ready.index + ready[0].length));
  });
  child.stderr.resume();
  // Un shell qui n'a pas démarré est signalé par l'événement `error` du processus.
  child.stdin.on('error', () => {});
  child.stdin.write(PREPARE_SHELL);

  return {
    child,
    stop: () => {
      const stopTree = isWindows ? stopWindowsTree : stopPosixTree;
      const stopped = shellPid === undefined || stopTree(shellPid);
      child.kill('SIGKILL');
      return stopped;
    },
  };
}
