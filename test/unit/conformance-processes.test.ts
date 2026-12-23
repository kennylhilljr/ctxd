import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { freePorts, ProcessTracker, stopProcess } from "../conformance/processes.js";

/**
 * The process helper the conformance files share (#348): free ports instead of fixed ones, and a stop
 * that cannot leave a server behind, even one that ignores SIGTERM under a parent that does too.
 */

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A parent and a child that both ignore SIGTERM, as a hung server under tsx would; resolves with both pids. */
async function stubbornPair(): Promise<{ parent: ReturnType<typeof spawn>; childPid: number }> {
  const childCode = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`;
  const parentCode = `
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => {});
    const child = spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}], { stdio: "ignore" });
    console.log(child.pid);
    setInterval(() => {}, 1000);
  `;
  const parent = spawn(process.execPath, ["-e", parentCode], { stdio: ["ignore", "pipe", "ignore"] });
  const childPid = await new Promise<number>((resolve) => parent.stdout!.once("data", (d: Buffer) => resolve(Number(d.toString().trim()))));
  return { parent, childPid };
}

describe("conformance process helper (#348)", () => {
  it("freePorts returns distinct loopback ports that are free to bind", async () => {
    const ports = await freePorts(4);
    expect(new Set(ports).size).toBe(4);
    for (const port of ports) {
      const server = createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("stopProcess SIGKILLs a process and its child when both ignore SIGTERM, and resolves once they are gone", async () => {
    const { parent, childPid } = await stubbornPair();
    expect(alive(childPid)).toBe(true);
    await stopProcess(parent, 300);
    expect(parent.signalCode).toBe("SIGKILL");
    // The orphaned child is reaped by init shortly after its SIGKILL.
    const deadline = Date.now() + 2_000;
    while (alive(childPid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(alive(childPid)).toBe(false);
  });

  it("stopProcess sends SIGTERM first and does not escalate when the process exits", async () => {
    const proc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await new Promise((resolve) => proc.once("spawn", resolve));
    await stopProcess(proc, 5_000);
    expect(proc.signalCode).toBe("SIGTERM");
  });

  it("stopProcess returns at once for a process that never started", async () => {
    const proc = spawn("/nonexistent/ctxd-test-binary", [], { stdio: "ignore" });
    proc.on("error", () => {});
    await stopProcess(proc, 5_000);
    expect(proc.pid).toBeUndefined();
  });

  it("ProcessTracker.stopAll stops every tracked process, whatever step failed", async () => {
    const tracker = new ProcessTracker();
    const { parent, childPid } = await stubbornPair();
    tracker.track(parent);
    const plain = tracker.track(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }));
    expect(tracker.size).toBe(2);
    await tracker.stopAll(300);
    expect(tracker.size).toBe(0);
    expect(parent.exitCode !== null || parent.signalCode !== null).toBe(true);
    expect(plain.exitCode !== null || plain.signalCode !== null).toBe(true);
    const deadline = Date.now() + 2_000;
    while (alive(childPid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(alive(childPid)).toBe(false);
  });
});
