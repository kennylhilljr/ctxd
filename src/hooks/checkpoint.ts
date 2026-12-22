/**
 * The per-session working-tree checkpoint file (SPEC 9.2's PreCompact and Stop rows): written by
 * the hooks (src/hooks/writeMoments.ts), read by claim release to derive `changed_files` from
 * the latest checkpoint (SPEC 7.5.4).
 */
import { dirname, join, resolve } from "node:path";
import { readStateFile } from "./stateFile.js";

export interface Checkpoint {
  at: string;
  branch: string | null;
  head: string | null;
  /** Null when `git status` failed: no working-tree facts, so release ignores this checkpoint. */
  changedFiles: string[] | null;
  lastAssistantMessageExcerpt: string | null;
}

/**
 * The shared rule for any hook session id or session ref used in a file name under
 * `<dataDir>/sessions`: non-empty, no path separator or NUL, no leading dot. The client's session
 * id is untrusted hook input.
 */
export function isSafeSessionRef(value: string): boolean {
  return value.length > 0 && !/[/\\\0]/.test(value) && !value.startsWith(".");
}

/**
 * `<dataDir>/sessions/<client>-<session id><suffix>`, the hook state file naming (SPEC 9.8).
 * Throws on a session ref that could name a path outside the sessions directory.
 */
export function sessionStatePath(dataDir: string, sessionRef: string, suffix: string): string {
  if (!isSafeSessionRef(sessionRef)) throw new Error("unsafe session ref");
  const path = join(dataDir, "sessions", `${sessionRef.replace(":", "-")}${suffix}`);
  if (dirname(resolve(path)) !== resolve(dataDir, "sessions")) throw new Error("unsafe session ref");
  return path;
}

export function checkpointPath(dataDir: string, sessionRef: string): string {
  return sessionStatePath(dataDir, sessionRef, ".checkpoint.json");
}

/**
 * A session's checkpoint, or undefined when there is none, it is unreadable, or its shape is
 * wrong. Never throws. A session ref that could name a path outside the sessions directory is
 * treated as having no checkpoint, since release may be handed an agent-supplied `session`. So is
 * one with `changedFiles: null` (git status failed when it was written).
 */
export function readCheckpoint(dataDir: string, sessionRef: string): (Checkpoint & { changedFiles: string[] }) | undefined {
  if (!isSafeSessionRef(sessionRef)) return undefined;
  try {
    const value = readStateFile<Partial<Checkpoint>>(checkpointPath(dataDir, sessionRef));
    if (!value || typeof value.at !== "string" || !Array.isArray(value.changedFiles)) return undefined;
    if (Number.isNaN(Date.parse(value.at))) return undefined;
    return {
      at: value.at,
      branch: typeof value.branch === "string" ? value.branch : null,
      head: typeof value.head === "string" ? value.head : null,
      changedFiles: value.changedFiles.filter((f: unknown): f is string => typeof f === "string"),
      lastAssistantMessageExcerpt: typeof value.lastAssistantMessageExcerpt === "string" ? value.lastAssistantMessageExcerpt : null,
    };
  } catch {
    return undefined;
  }
}
