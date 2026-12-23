import { chmodSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../../src/store/db.js";
import { configSchema } from "../../src/config/config.js";
import { installClaudeCodeHooks, installCodexHooks } from "../../src/cli/install-hooks.js";
import {
  checkBackupAge,
  checkBindAddresses,
  checkDatabaseHealth,
  checkFileVault,
  checkHookInstallation,
  checkPeers,
  checkReviewRuleNarrowness,
  checkSyncRejections,
  checkSemanticSearch,
  checkTokenFilePermissions,
} from "../../src/cli/doctor.js";
import { EMBEDDING_DIM, type Embedder, MODEL_ID, MODEL_REVISION, modelCacheDir } from "../../src/embed/model.js";

/** `ctxd doctor` (SPEC v8 section 12, M4 slice 4): one test per check, each using a scratch
 * database or scratch home directory, never real config or real tokens. */

function tmpDataDir(): string {
  return mkdtempSync(join(tmpdir(), "ctxd-doctor-"));
}

function freshDb(dataDir: string) {
  return openDatabase(join(dataDir, "ctxd.db"), { create: true });
}

describe("checkBindAddresses", () => {
  it("passes when both listeners are loopback", () => {
    const config = configSchema.parse({ node: { name: "n", role: "home" }, mcp: { listen: "127.0.0.1:7411" }, sync: { listen: "[::1]:7412" } });
    expect(checkBindAddresses(config).ok).toBe(true);
  });

  it("fails when a listener binds to a non-loopback address", () => {
    const config = configSchema.parse({ node: { name: "n", role: "home" }, mcp: { listen: "0.0.0.0:7411" } });
    const result = checkBindAddresses(config);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("0.0.0.0:7411");
  });
});

describe("checkTokenFilePermissions", () => {
  it("passes when every token file is 0600", () => {
    const configDir = mkdtempSync(join(tmpdir(), "ctxd-doctor-cfg-"));
    const tokensDir = join(configDir, "tokens");
    mkdirSync(tokensDir, { recursive: true });
    const tokenPath = join(tokensDir, "human.token");
    writeFileSync(tokenPath, "secret");
    chmodSync(tokenPath, 0o600);
    expect(checkTokenFilePermissions(join(configDir, "config.toml")).ok).toBe(true);
  });

  it("fails when a token file is readable by group or other", () => {
    const configDir = mkdtempSync(join(tmpdir(), "ctxd-doctor-cfg-"));
    const tokensDir = join(configDir, "tokens");
    mkdirSync(tokensDir, { recursive: true });
    const tokenPath = join(tokensDir, "human.token");
    writeFileSync(tokenPath, "secret");
    chmodSync(tokenPath, 0o644);
    const result = checkTokenFilePermissions(join(configDir, "config.toml"));
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("human.token");
  });

  it("passes with no tokens directory yet", () => {
    const configDir = mkdtempSync(join(tmpdir(), "ctxd-doctor-cfg-"));
    expect(checkTokenFilePermissions(join(configDir, "config.toml")).ok).toBe(true);
  });
});

describe("checkDatabaseHealth", () => {
  it("passes for a freshly initialized database", () => {
    const db = freshDb(tmpDataDir());
    expect(checkDatabaseHealth(db).ok).toBe(true);
    db.close();
  });
});

describe("checkReviewRuleNarrowness", () => {
  it("passes when scopes have no rules, or only narrow ones", () => {
    const db = freshDb(tmpDataDir());
    db.prepare(
      "INSERT INTO scopes (scope_id, name, review_policy, created_at) VALUES (?, 'narrow', ?, datetime('now'))",
    ).run(randomUUID(), JSON.stringify([{ kind: "convention", client: "claude-code", action: "auto-accept" }]));
    expect(checkReviewRuleNarrowness(db).ok).toBe(true);
    db.close();
  });

  it("fails on a rule with no client and no confirmed_by_user", () => {
    const db = freshDb(tmpDataDir());
    db.prepare(
      "INSERT INTO scopes (scope_id, name, review_policy, created_at) VALUES (?, 'broad', ?, datetime('now'))",
    ).run(randomUUID(), JSON.stringify([{ kind: "convention", action: "auto-accept" }]));
    const result = checkReviewRuleNarrowness(db);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("broad[0]");
    db.close();
  });

  it("fails on a rule targeting kind skill or preference", () => {
    const db = freshDb(tmpDataDir());
    db.prepare(
      "INSERT INTO scopes (scope_id, name, review_policy, created_at) VALUES (?, 'skillrule', ?, datetime('now'))",
    ).run(randomUUID(), JSON.stringify([{ kind: "skill", client: "claude-code", action: "auto-accept" }]));
    expect(checkReviewRuleNarrowness(db).ok).toBe(false);
    db.close();
  });
});

describe("checkPeers", () => {
  it("passes with no peers configured", async () => {
    const db = freshDb(tmpDataDir());
    const result = await checkPeers(db);
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("no peers configured");
    db.close();
  });

  it("reports a reachable and an unreachable peer, using an injected fetch", async () => {
    const db = freshDb(tmpDataDir());
    db.prepare(
      "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES (?, 'up', 'https://up.example/sync', 'home', 'h', datetime('now'))",
    ).run(randomUUID());
    db.prepare(
      "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES (?, 'down', 'https://down.example/sync', 'home', 'h', datetime('now'))",
    ).run(randomUUID());

    const fakeFetch = (async (url: string | URL) => {
      if (url.toString().includes("down.example")) throw new Error("connection refused");
      return new Response("ok");
    }) as typeof fetch;

    const result = await checkPeers(db, fakeFetch);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("up: reachable");
    expect(result.detail).toContain("down: unreachable");
    db.close();
  });

  it("reports a real last-sync age per peer, from peers.last_synced_at (W3)", async () => {
    const db = freshDb(tmpDataDir());
    const syncedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    db.prepare(
      "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at, last_synced_at) VALUES (?, 'air', 'https://air.example/sync', 'home', 'h', datetime('now'), ?)",
    ).run(randomUUID(), syncedAt);

    const result = await checkPeers(db, (async () => new Response("ok")) as typeof fetch, 24);
    expect(result.ok).toBe(true);
    expect(result.detail).toMatch(/air: reachable \(last sync 2\.0h ago\)/);
    db.close();
  });

  it("warns past the stale threshold, and for a peer that has never synced", async () => {
    const db = freshDb(tmpDataDir());
    const longAgo = new Date(Date.now() - 48 * 3_600_000).toISOString();
    db.prepare(
      "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at, last_synced_at) VALUES (?, 'stale-peer', 'https://stale.example/sync', 'home', 'h', ?, ?)",
    ).run(randomUUID(), longAgo, longAgo);
    db.prepare(
      "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES (?, 'never-synced', 'https://never.example/sync', 'home', 'h', ?)",
    ).run(randomUUID(), longAgo);

    const result = await checkPeers(db, (async () => new Response("ok")) as typeof fetch, 24);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("STALE");
    expect(result.detail).toContain("never-synced: reachable (never synced, STALE)");
    db.close();
  });
});

describe("checkFileVault", () => {
  it("reports on, parsing a real fdesetup-shaped output", () => {
    const fakeExecFile = (() => "FileVault is On.\n") as unknown as typeof import("node:child_process").execFileSync;
    expect(checkFileVault(fakeExecFile).ok).toBe(true);
  });

  it("reports off", () => {
    const fakeExecFile = (() => "FileVault is Off.\n") as unknown as typeof import("node:child_process").execFileSync;
    expect(checkFileVault(fakeExecFile).ok).toBe(false);
  });

  it("fails without crashing when fdesetup itself errors", () => {
    const fakeExecFile = (() => {
      throw new Error("fdesetup: command not found");
    }) as unknown as typeof import("node:child_process").execFileSync;
    const result = checkFileVault(fakeExecFile);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("could not check");
  });
});

describe("checkHookInstallation", () => {
  it("fails for a fresh home with neither client installed", () => {
    const home = mkdtempSync(join(tmpdir(), "ctxd-doctor-home-"));
    const result = checkHookInstallation(home);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("claude-code");
    expect(result.detail).toContain("codex");
  });

  it("passes once both clients have ctxd's hooks installed", () => {
    const home = mkdtempSync(join(tmpdir(), "ctxd-doctor-home-"));
    installClaudeCodeHooks(join(home, ".claude", "settings.json"));
    installCodexHooks(join(home, ".codex", "config.toml"));
    expect(checkHookInstallation(home).ok).toBe(true);
  });
});

describe("checkSemanticSearch (SPEC v8 11.2, user condition: degrade to keyword-only and report why)", () => {
  it("passes, informationally, when semantic_search is off", async () => {
    const config = configSchema.parse({ node: { name: "n", role: "home" }, features: { semantic_search: false } });
    const result = await checkSemanticSearch(config, tmpDataDir());
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("off");
  });

  it("fails when semantic_search is on but the model is not cached", async () => {
    const config = configSchema.parse({ node: { name: "n", role: "home" }, features: { semantic_search: true } });
    const result = await checkSemanticSearch(config, tmpDataDir());
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("ctxd model fetch");
  });

  it("passes when semantic_search is on and the model is cached", async () => {
    const config = configSchema.parse({ node: { name: "n", role: "home" }, features: { semantic_search: true } });
    const dataDir = tmpDataDir();
    const weightFile = join(modelCacheDir(dataDir), MODEL_ID, MODEL_REVISION, "onnx", "model_quantized.onnx");
    mkdirSync(join(weightFile, ".."), { recursive: true });
    writeFileSync(weightFile, "marker");
    expect((await checkSemanticSearch(config, dataDir, workingLoader)).ok).toBe(true);
  });
});

/** A dummy weight file, as in hybrid-search.test.ts's fakeModelCache: present and non-empty, not a real model. */
function fakeModelCache(dataDir: string): void {
  const weightFile = join(modelCacheDir(dataDir), MODEL_ID, MODEL_REVISION, "onnx", "model_quantized.onnx");
  mkdirSync(join(weightFile, ".."), { recursive: true });
  writeFileSync(weightFile, "not a real model, just a presence marker");
}

async function workingLoader(): Promise<Embedder> {
  return { embed: async () => new Array<number>(EMBEDDING_DIM).fill(0.01) };
}

describe("checkSemanticSearch with a corrupt cached model (#338)", () => {
  const config = configSchema.parse({ node: { name: "n", role: "home" }, features: { semantic_search: true } });

  it("warns, instead of reporting hybrid search active, when the cached model fails to load", async () => {
    // Imported here so the declarations above keep the line numbers the test plan links to.
    const { formatDoctorCheck, isDoctorFailure } = await import("../../src/cli/doctor.js");
    const dataDir = tmpDataDir();
    fakeModelCache(dataDir);
    const result = await checkSemanticSearch(config, dataDir, async () => {
      throw new Error("Protobuf parsing failed");
    });
    expect(result).toMatchObject({ name: "semantic search", ok: false, warning: true });
    expect(result.detail).not.toContain("hybrid search is active");
    expect(result.detail).toContain("Protobuf parsing failed");
    expect(result.detail).toContain(`delete ${modelCacheDir(dataDir)}, then run`);
    expect(result.detail).toContain("ctxd model fetch");
    expect(formatDoctorCheck(result).startsWith("WARN ")).toBe(true);
    expect(isDoctorFailure(result)).toBe(false);
  });

  it("warns when the model loads but embedding throws", async () => {
    const dataDir = tmpDataDir();
    fakeModelCache(dataDir);
    const result = await checkSemanticSearch(config, dataDir, async () => ({
      embed: async () => {
        throw new Error("invalid input tensor");
      },
    }));
    expect(result).toMatchObject({ ok: false, warning: true });
    expect(result.detail).toContain("invalid input tensor");
  });

  it("warns when the loader returns nothing or the vector has the wrong dimension", async () => {
    const dataDir = tmpDataDir();
    fakeModelCache(dataDir);
    expect(await checkSemanticSearch(config, dataDir, async () => null)).toMatchObject({ ok: false, warning: true });
    const short = await checkSemanticSearch(config, dataDir, async () => ({ embed: async () => [0.1, 0.2] }));
    expect(short).toMatchObject({ ok: false, warning: true });
    expect(short.detail).toContain(`expected ${EMBEDDING_DIM}`);
  });

  it("reports hybrid search active when the model loads and embeds", async () => {
    const dataDir = tmpDataDir();
    fakeModelCache(dataDir);
    const result = await checkSemanticSearch(config, dataDir, workingLoader);
    expect(result).toMatchObject({ ok: true });
    expect(result.detail).toContain("hybrid search is active");
  });

  it("runDoctor passes its injected loader to the check", async () => {
    const { runDoctor } = await import("../../src/cli/doctor.js");
    const dataDir = tmpDataDir();
    fakeModelCache(dataDir);
    const db = freshDb(dataDir);
    const execFile = (() => "FileVault is On.\n") as unknown as typeof import("node:child_process").execFileSync;
    const checks = await runDoctor(db, config, {
      configPath: join(dataDir, "config.toml"),
      dataDir,
      home: tmpDataDir(),
      execFile,
      loadEmbedder: async () => {
        throw new Error("corrupt");
      },
    });
    expect(checks.find((c) => c.name === "semantic search")).toMatchObject({ ok: false, warning: true });
    db.close();
  });
});

describe("checkBackupAge (W4)", () => {
  it("passes informationally when backups is off", () => {
    const config = configSchema.parse({ node: { name: "n", role: "home" }, features: { backups: false } });
    const result = checkBackupAge(tmpDataDir(), config);
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("off");
  });

  it("fails when backups is on but there are no backups yet", () => {
    const config = configSchema.parse({ node: { name: "n", role: "home" } });
    const result = checkBackupAge(tmpDataDir(), config);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("no backups yet");
  });

  it("passes with a fresh backup, using its own file mtime", () => {
    const config = configSchema.parse({ node: { name: "n", role: "home" } });
    const dataDir = tmpDataDir();
    mkdirSync(join(dataDir, "backups"), { recursive: true });
    writeFileSync(join(dataDir, "backups", "ctxd-2026-01-01T00-00-00-000Z.db.age"), "fake");
    const result = checkBackupAge(dataDir, config);
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("newest backup");
  });

  it("warns past the stale threshold", () => {
    const config = configSchema.parse({ node: { name: "n", role: "home" } });
    const dataDir = tmpDataDir();
    const backupDir = join(dataDir, "backups");
    mkdirSync(backupDir, { recursive: true });
    const path = join(backupDir, "ctxd-2026-01-01T00-00-00-000Z.db.age");
    writeFileSync(path, "fake");
    const old = new Date(Date.now() - 48 * 3_600_000);
    utimesSync(path, old, old);
    const result = checkBackupAge(dataDir, config, 36);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("stale");
  });
});

describe("checkSyncRejections (#74)", () => {
  it("passes with no rejected replicated events", () => {
    const db = freshDb(tmpDataDir());
    expect(checkSyncRejections(db)).toMatchObject({ ok: true, detail: "no rejected replicated events" });
    db.close();
  });

  it("fails and names the peer, the count and the latest reason", () => {
    const db = freshDb(tmpDataDir());
    db.prepare(
      "INSERT INTO sync_rejections (peer_node, event_id, reason, first_rejected_at, last_rejected_at) VALUES ('hub', 'e1', 'Payload hash mismatch on event e1', 't', 't')",
    ).run();
    const check = checkSyncRejections(db);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("hub");
    expect(check.detail).toContain("1 rejected");
    expect(check.detail).toContain("Payload hash mismatch on event e1");
    db.close();
  });
});

describe("runDoctor keeps every check (#139)", () => {
  // A stale branch squash-merged over main once deleted the "peer binding" check (#126) while adding
  // "peer tokens at rest" (#111). Running the whole doctor guards the list, not only each function.
  it("reports peer binding (#69) and peer tokens at rest (#111) in one run", async () => {
    // Imported here so the declarations above keep the line numbers the test plan links to.
    const { runDoctor } = await import("../../src/cli/doctor.js");
    const dataDir = tmpDataDir();
    const db = freshDb(dataDir);
    const config = configSchema.parse({ node: { name: "n", role: "home" } });
    const execFile = (() => "FileVault is On.\n") as unknown as typeof import("node:child_process").execFileSync;
    const checks = await runDoctor(db, config, { configPath: join(dataDir, "config.toml"), dataDir, home: tmpDataDir(), execFile });
    const names = checks.map((c) => c.name);
    expect(names).toContain("peer binding");
    expect(names).toContain("peer tokens at rest");
    expect(checks.find((c) => c.name === "peer binding")).toMatchObject({ ok: true, detail: "every peer is key-bound" });
    db.close();
  });
});

describe("doctor warnings do not fail the run (#138)", () => {
  // RP-20 as approved by the owner in #110 (its criteria land with that issue's PRD change): an active
  // unbound peer keeps syncing and is reported as a warning in ctxd doctor, so a deliberately unbound
  // pair must not keep doctor exiting 1.
  it("prints an unbound peer as WARN and does not count it toward the exit code", async () => {
    // Imported here so the declarations above keep the line numbers the test plan links to.
    const { checkPeerBinding, formatDoctorCheck, isDoctorFailure } = await import("../../src/cli/doctor.js");
    const dataDir = tmpDataDir();
    const db = freshDb(dataDir);
    db.prepare(
      "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at) VALUES (?, 'node-c', 'http://127.0.0.1:9', 'home', 'h', '2026-01-01T00:00:00Z')",
    ).run(randomUUID());
    const check = checkPeerBinding(db);
    expect(check).toMatchObject({ name: "peer binding", ok: false, warning: true });
    expect(check.detail).toContain("node-c");
    expect(formatDoctorCheck(check)).toMatch(/^WARN peer binding: /);
    expect(isDoctorFailure(check)).toBe(false);
    db.close();
  });

  it("still fails on a check that is not ok and not a warning", async () => {
    const { formatDoctorCheck, isDoctorFailure } = await import("../../src/cli/doctor.js");
    const failed = { name: "sync rejections", ok: false, detail: "x" };
    expect(formatDoctorCheck(failed)).toBe("FAIL sync rejections: x");
    expect(isDoctorFailure(failed)).toBe(true);
    expect(isDoctorFailure({ name: "bind addresses", ok: true, detail: "y" })).toBe(false);
    expect(formatDoctorCheck({ name: "bind addresses", ok: true, detail: "y" })).toBe("OK   bind addresses: y");
  });

  it("keeps stale sync and stale backups as failures: only peer binding is a warning", async () => {
    const { checkPeerBinding, formatDoctorCheck, isDoctorFailure } = await import("../../src/cli/doctor.js");
    const dataDir = tmpDataDir();
    const db = freshDb(dataDir);
    const longAgo = new Date(Date.now() - 100 * 3600_000).toISOString();
    db.prepare(
      "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at, last_synced_at) VALUES (?, 'old', 'https://old.example/sync', 'home', 'h', ?, ?)",
    ).run(randomUUID(), longAgo, longAgo);
    const okFetch = (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
    const stale = await checkPeers(db, okFetch, 24);
    expect(stale.ok).toBe(false);
    expect(isDoctorFailure(stale)).toBe(true);
    expect(formatDoctorCheck(stale)).toMatch(/^FAIL /);

    mkdirSync(join(dataDir, "backups"));
    const backup = join(dataDir, "backups", "old.db.age");
    writeFileSync(backup, "x");
    utimesSync(backup, new Date(longAgo), new Date(longAgo));
    const config = configSchema.parse({ node: { name: "n", role: "home" }, features: { backups: true } });
    const oldBackup = checkBackupAge(dataDir, config);
    expect(oldBackup.ok).toBe(false);
    expect(isDoctorFailure(oldBackup)).toBe(true);
    expect(formatDoctorCheck(oldBackup)).toMatch(/^FAIL /);

    expect(checkPeerBinding(db).warning).toBe(true);
    db.close();
  });
});
