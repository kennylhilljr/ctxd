import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { FakeInboxTransport } from "../../src/inbox/fakeTransport.js";
import { runPublishBriefs } from "../../src/inbox/publishBriefs.js";
import { handleClaim } from "../../src/store/claim.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";

/** The human client reads every scope, but a published brief may name nothing from a scope that is never published (MI-7). */

const RESTRICT = { "local-only": "vendor_policy = 'local-only'", home: "replication = 'home'" } as const;

describe("notices of a published brief", () => {
  it.each([
    ["none", "private-a"],
    ["local-only", "private-a"],
    ["home", "private-a"],
    ["local-only", "sample-app"],
  ] as const)("names a superseded decision and its replacement only when their scope may be published (restriction: %s, old decision in %s)", async (restriction, oldScope) => {
    const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-inbox-notices-")), "ctxd.db"), { create: true });
    const now = new Date().toISOString();
    const nodeId = newId();
    const humanId = newId();
    db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now);
    for (const name of ["sample-app", "private-a"]) db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(newId(), name, now);
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now);
    const ctx: WriteContext = { db, clock: new HlcClock(nodeId), nodeId, clientId: humanId };
    const write = (input: Record<string, unknown>): { id: string; ref: string } => {
      const result = writeEntry(ctx, { body: "Body.", request_id: newId(), ...input } as never);
      if ("held" in result) throw new Error("unexpected hold");
      return result;
    };
    const old = write({ scope: oldScope, kind: "decision", title: "Use flat files" });
    const task = write({ scope: "sample-app", kind: "task", title: "Build cache", links: [{ type: "implements", ref: old.ref }] });
    handleClaim(ctx, { scope: "sample-app", action: "claim", task_id: task.id, ttl_minutes: 120 });
    const next = write({ scope: "private-a", kind: "decision", title: "Use a database", supersedes: old.ref });
    if (restriction !== "none") db.prepare(`UPDATE scopes SET ${RESTRICT[restriction]} WHERE name = 'private-a'`).run();

    const transport = new FakeInboxTransport();
    await runPublishBriefs(db, nodeId, humanId, ["sample-app"], transport, new Map([["mobile_inbox.publish_briefs", true]]));
    expect(transport.publishedBriefs).toHaveLength(1);
    const { notices } = transport.publishedBriefs[0]!.payload as { notices: string[] };
    const named = notices.filter((n) => n.startsWith("Your claimed task "));
    if (restriction === "none") {
      expect(named).toEqual([`Your claimed task "Build cache" implements "Use flat files", which was superseded by "Use a database" (${next.ref}).`]);
      return;
    }
    const oldIsPublic = oldScope === "sample-app";
    expect(named).toHaveLength(oldIsPublic ? 1 : 0);
    if (oldIsPublic) expect(named[0]).toContain("Use flat files");
    const sent = JSON.stringify(transport.publishedBriefs);
    for (const secret of ["private-a", next.id, "Use a database", ...(oldIsPublic ? [] : [old.id, "Use flat files"])]) expect(sent).not.toContain(secret);
  });
});
