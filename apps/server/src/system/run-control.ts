import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Written by the running server: who it is and where it listens. Removed on a clean stop. */
export const RUN_FILE = 'server.run.json';
/**
 * Create this file in the data directory to ask the running server to shut down gracefully.
 * It is how the Windows tray stops the server (Windows has no SIGTERM for another process). It
 * is a file, not an HTTP endpoint, so there is no network surface for it: only a process that
 * can already write the user's data directory can stop the server.
 */
export const STOP_FILE = 'server.stop';

/** The content of {@link RUN_FILE}. */
export interface RunInfo {
  pid: number;
  /** Address the server is bound to (for example `127.0.0.1`). */
  host: string;
  port: number;
  /** A URL that opens Beacon on this machine (wildcard binds become `127.0.0.1`). */
  url: string;
  startedAt: string;
}

export interface RunControlOptions {
  dataDir: string;
  /** Called once when a stop request is seen (the stop file is deleted first). */
  onStopRequested: () => void;
  /** How often the stop file is checked, in ms. Default 500. */
  pollMs?: number;
  /** Process id to publish. Default `process.pid`. */
  pid?: number;
}

/** The browser URL for a bound address: wildcard addresses become the loopback literal. */
export function localUrl(host: string, port: number): string {
  const h = host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host;
  return `http://${h.includes(':') ? `[${h}]` : h}:${port}`;
}

/** Read {@link RUN_FILE} from a data directory; `null` when absent or unreadable. */
export function readRunInfo(dataDir: string): RunInfo | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(dataDir, RUN_FILE), 'utf8'));
    if (typeof raw !== 'object' || raw === null) return null;
    const r = raw as Partial<RunInfo>;
    return typeof r.pid === 'number' && typeof r.port === 'number' ? (r as RunInfo) : null;
  } catch {
    return null;
  }
}

/**
 * Publishes the run file and watches for a stop request. Start it once the server is
 * listening; call {@link RunControl.stop} after the server has closed.
 */
export class RunControl {
  private timer: NodeJS.Timeout | undefined;
  private readonly runPath: string;
  private readonly stopPath: string;
  private readonly pid: number;
  private fired = false;
  private readonly onExit = () => this.removeRunFile();

  constructor(private readonly options: RunControlOptions) {
    this.runPath = join(options.dataDir, RUN_FILE);
    this.stopPath = join(options.dataDir, STOP_FILE);
    this.pid = options.pid ?? process.pid;
  }

  start(host: string, port: number): void {
    mkdirSync(this.options.dataDir, { recursive: true });
    // A stop file left behind by a previous run (or written while we were down) must not stop us.
    rmSync(this.stopPath, { force: true });
    const info: RunInfo = {
      pid: this.pid,
      host,
      port,
      url: localUrl(host, port),
      startedAt: new Date().toISOString(),
    };
    const tmp = `${this.runPath}.${this.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(info)}\n`);
    renameSync(tmp, this.runPath);
    // A crash or process.exit() should not leave a run file that claims we are alive.
    process.once('exit', this.onExit);
    this.timer = setInterval(() => this.poll(), this.options.pollMs ?? 500);
    this.timer.unref();
  }

  /** Stop watching and remove the run file (only if it is still ours). */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    process.removeListener('exit', this.onExit);
    this.removeRunFile();
  }

  private poll(): void {
    if (this.fired || !existsSync(this.stopPath)) return;
    this.fired = true;
    rmSync(this.stopPath, { force: true });
    this.options.onStopRequested();
  }

  private removeRunFile(): void {
    if (readRunInfo(this.options.dataDir)?.pid === this.pid) rmSync(this.runPath, { force: true });
  }
}
