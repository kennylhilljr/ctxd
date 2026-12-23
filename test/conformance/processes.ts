import { spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";

/**
 * Shared process handling for conformance files that start real `ctxd` processes (#328, #335, #348).
 * The CLI runs through tsx directly, with no npx layer, so a signal reaches tsx itself and tsx relays
 * it to the node process it started. Ports are picked free at run time, so two full suites on one host
 * never answer each other's probes.
 */

export const REPO_ROOT = join(import.meta.dirname, "..", "..");
export const TSX = join(REPO_ROOT, "node_modules", ".bin", "tsx");
export const CLI = join(REPO_ROOT, "src", "cli", "index.ts");

/** How long `stopProcess` waits after SIGTERM before it SIGKILLs. */
export const STOP_TIMEOUT_MS = 10_000;

/** `count` distinct free loopback ports, all held open together so none repeats, then released. */
export async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from(
      { length: count },
      () =>
        new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
          const server = createServer();
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
  );
  const ports = servers.map((server) => (server.address() as { port: number }).port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

const running = (proc: ChildProcess): boolean => proc.exitCode === null && proc.signalCode === null;

/**
 * Force-stops a process and its direct children (the node process tsx started, found by parent pid).
 * The children stay in the runner's process group, so a Ctrl-C or a CI job kill still reaches them.
 */
function killTree(proc: ChildProcess): void {
  if (proc.pid === undefined) return;
  const found = spawnSync("pgrep", ["-P", String(proc.pid)], { encoding: "utf8" });
  // pgrep exits 1 when there are no children; only a failure to run it would hide a leaked server.
  if (found.error) process.stderr.write(`conformance: could not list children of ${proc.pid} (${found.error.message}); a server under it may survive\n`);
  for (const pid of (found.stdout ?? "").split("\n").filter(Boolean)) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  proc.kill("SIGKILL");
}

/**
 * SIGTERM (tsx relays it, so a server frees its ports), then SIGKILL of the process and its children
 * if it has not exited within `timeoutMs`. Resolves once it is gone.
 */
export async function stopProcess(proc: ChildProcess | undefined, timeoutMs = STOP_TIMEOUT_MS): Promise<void> {
  // No pid: the spawn itself failed, so there is nothing to stop.
  if (!proc || proc.pid === undefined || !running(proc)) return;
  const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
  proc.kill("SIGTERM");
  const timedOut = await Promise.race([exited.then(() => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), timeoutMs).unref())]);
  if (timedOut && running(proc)) {
    killTree(proc);
    await exited;
  }
}

/** Every process a file started and has not stopped yet; `stopAll` in afterAll stops them whatever step failed. */
export class ProcessTracker {
  private readonly procs = new Set<ChildProcess>();

  track<T extends ChildProcess>(proc: T): T {
    this.procs.add(proc);
    proc.once("exit", () => this.procs.delete(proc));
    return proc;
  }

  get size(): number {
    return this.procs.size;
  }

  async stop(proc: ChildProcess | undefined, timeoutMs = STOP_TIMEOUT_MS): Promise<void> {
    await stopProcess(proc, timeoutMs);
    if (proc) this.procs.delete(proc);
  }

  async stopAll(timeoutMs = STOP_TIMEOUT_MS): Promise<void> {
    await Promise.all([...this.procs].map((proc) => this.stop(proc, timeoutMs)));
  }
}
