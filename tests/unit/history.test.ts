import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";

import {
  discoverHistory,
  resolveManifestSourceFile,
} from "../../src/storage/history.ts";
import { createTrackingStorage } from "../../src/storage/tracking.ts";

const maintenance = {
  writerId: "maintainer-1",
  now: () => new Date("2026-09-07T12:00:00.000Z"),
  isPidAlive: () => false,
};

function historyOptions(root: string) {
  return { root, sessionDirectory: () => join(root, "pi-sessions") };
}

async function writeManifest(
  root: string,
  sessionId: string,
  fileName: "meta.json" | "meta.json.pending" = "meta.json",
  sourceFile = `${sessionId}.jsonl`,
): Promise<void> {
  const directory = join(root, "sessions", sessionId);
  await mkdir(directory, { recursive: true });
  const sessionDirectory = join(root, "pi-sessions");
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(join(sessionDirectory, sourceFile), "");
  await writeFile(
    join(directory, fileName),
    `${JSON.stringify({ schemaVersion: 2, sessionId, sourceFile, state: "tracking" })}\n`,
  );
}

test("promotes pending tracking metadata only when native marker evidence is available under a maintenance lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-"));
  try {
    await writeManifest(root, "pending-session", "meta.json.pending");

    let evidenceChecks = 0;
    const result = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async (sessionId) => {
        evidenceChecks += 1;
        assert.equal(sessionId, "pending-session");
        if (evidenceChecks === 2) {
          const owner = JSON.parse(
            await readFile(
              join(
                root,
                "sessions",
                "pending-session",
                "maintenance.lease",
                "owner.json",
              ),
              "utf8",
            ),
          ) as { writerId?: unknown };
          assert.equal(owner.writerId, "maintainer-1");
        }
        return true;
      },
      maintenance,
    });
    assert.equal(evidenceChecks, 2);

    assert.deepEqual(result, {
      availability: "available",
      sessions: [{ sessionId: "pending-session", availability: "available" }],
      diagnostics: [],
      discoveryLimited: false,
    });
    assert.equal(
      await readFile(
        join(root, "sessions", "pending-session", "meta.json"),
        "utf8",
      ),
      '{"schemaVersion":2,"sessionId":"pending-session","sourceFile":"pending-session.jsonl","state":"tracking"}\n',
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("rechecks marker evidence when another maintainer promotes metadata during lease acquisition", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-"));
  try {
    const sessionId = "concurrently-promoted";
    await writeManifest(root, sessionId, "meta.json.pending");
    let evidenceChecks = 0;

    const result = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async () => {
        evidenceChecks += 1;
        if (evidenceChecks === 1) {
          await rename(
            join(root, "sessions", sessionId, "meta.json.pending"),
            join(root, "sessions", sessionId, "meta.json"),
          );
          return true;
        }
        return false;
      },
      maintenance,
    });

    assert.equal(evidenceChecks, 2);
    assert.deepEqual(result.sessions, [
      { sessionId, availability: "unavailable", reason: "marker-unavailable" },
    ]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("does not promote pending metadata when marker evidence is removed after lease acquisition", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-"));
  try {
    await writeManifest(root, "rewritten-session", "meta.json.pending");
    let evidenceChecks = 0;

    const result = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async () => {
        evidenceChecks += 1;
        return evidenceChecks === 1;
      },
      maintenance,
    });

    assert.deepEqual(result.sessions, [
      {
        sessionId: "rewritten-session",
        availability: "unavailable",
        reason: "marker-unavailable",
      },
    ]);
    assert.equal(evidenceChecks, 2);
    await assert.rejects(
      readFile(
        join(root, "sessions", "rewritten-session", "meta.json"),
        "utf8",
      ),
      { code: "ENOENT" },
    );
    assert.equal(
      await readFile(
        join(root, "sessions", "rewritten-session", "meta.json.pending"),
        "utf8",
      ),
      '{"schemaVersion":2,"sessionId":"rewritten-session","sourceFile":"rewritten-session.jsonl","state":"tracking"}\n',
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("keeps pending metadata unavailable when marker evidence is absent or cannot be read", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-"));
  try {
    await writeManifest(root, "without-marker", "meta.json.pending");
    await writeManifest(root, "marker-error", "meta.json.pending");

    const result = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async (sessionId) => {
        if (sessionId === "marker-error") throw new Error("Pi unavailable");
        return false;
      },
      maintenance,
    });

    assert.deepEqual(result.sessions, [
      {
        sessionId: "marker-error",
        availability: "unavailable",
        reason: "marker-unavailable",
      },
      {
        sessionId: "without-marker",
        availability: "unavailable",
        reason: "marker-unavailable",
      },
    ]);
    assert.deepEqual(result.diagnostics, ["marker-unavailable"]);
    await assert.rejects(
      readFile(join(root, "sessions", "without-marker", "meta.json"), "utf8"),
      { code: "ENOENT" },
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("discovers at most 206 Inspector manifests without scanning Pi sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-"));
  try {
    await Promise.all(
      Array.from({ length: 207 }, (_, index) =>
        writeManifest(root, `session-${String(index).padStart(3, "0")}`),
      ),
    );
    await mkdir(join(root, "unrelated-pi-sessions"), { recursive: true });
    await writeFile(join(root, "unrelated-pi-sessions", "not-a-manifest"), "");

    const evidenceCalls: string[] = [];
    const result = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async (sessionId) => {
        evidenceCalls.push(sessionId);
        return true;
      },
      maintenance,
    });

    assert.equal(result.availability, "available");
    assert.equal(result.sessions.length, 206);
    assert.equal(evidenceCalls.length, 206);
    assert.deepEqual(result.diagnostics, ["history-limit-reached"]);
    assert.equal(result.sessions.at(-1)?.sessionId, "session-205");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("rejects oversized manifests before parsing them", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-"));
  try {
    const sessionId = "oversized-manifest";
    const directory = join(root, "sessions", sessionId);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "meta.json"), "x".repeat(1025));

    const result = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async () => {
        throw new Error(
          "must not read marker evidence for an invalid manifest",
        );
      },
      maintenance,
    });

    assert.deepEqual(result.sessions, [
      { sessionId, availability: "unavailable", reason: "no-manifest" },
    ]);
    assert.deepEqual(result.diagnostics, ["manifest-unavailable"]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("reports missing or unknown Inspector manifests as unavailable without guessing", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-"));
  try {
    const missing = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async () => true,
      maintenance,
    });
    assert.deepEqual(missing, {
      availability: "unavailable",
      sessions: [],
      diagnostics: ["history-unavailable"],
      discoveryLimited: false,
    });

    await mkdir(join(root, "sessions", "unknown-format"), { recursive: true });
    await writeFile(
      join(root, "sessions", "unknown-format", "meta.json"),
      "{}\n",
    );
    const unknown = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async () => true,
      maintenance,
    });
    assert.deepEqual(unknown.sessions, [
      {
        sessionId: "unknown-format",
        availability: "unavailable",
        reason: "no-manifest",
      },
    ]);
    assert.deepEqual(unknown.diagnostics, ["manifest-unavailable"]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("resolves only a direct regular JSONL source file without exposing its path in discovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-"));
  try {
    const sessionDirectory = join(root, "pi-sessions");
    await mkdir(sessionDirectory);
    await writeFile(join(sessionDirectory, "session.jsonl"), "{}\n");
    await mkdir(join(sessionDirectory, "nested"));
    await writeFile(join(sessionDirectory, "nested", "inside.jsonl"), "{}\n");
    await mkdir(join(sessionDirectory, "directory.jsonl"));
    await writeFile(join(root, "outside.jsonl"), "{}\n");
    await symlink(
      join(root, "outside.jsonl"),
      join(sessionDirectory, "link.jsonl"),
    );

    const resolved = await resolveManifestSourceFile({
      sourceFile: "session.jsonl",
      sessionDirectory,
    });
    assert.equal(basename(resolved ?? ""), "session.jsonl");
    for (const sourceFile of [
      "../outside.jsonl",
      "nested/inside.jsonl",
      "nested\\inside.jsonl",
      "link.jsonl",
      "directory.jsonl",
      "nested",
      "missing.jsonl",
      "not-jsonl.txt",
    ]) {
      assert.equal(
        await resolveManifestSourceFile({ sourceFile, sessionDirectory }),
        undefined,
      );
    }

    await writeManifest(root, "private-source", "meta.json", "session.jsonl");
    const result = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async () => true,
      maintenance,
    });
    assert.deepEqual(result, {
      availability: "available",
      sessions: [{ sessionId: "private-source", availability: "available" }],
      diagnostics: [],
      discoveryLimited: false,
    });
    assert.equal(JSON.stringify(result).includes("session.jsonl"), false);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("replays a versioned external source without exposing its path", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-"));
  try {
    const sourceFile = join(root, "outside.jsonl");
    const sessionDirectory = join(root, "pi-sessions");
    await mkdir(sessionDirectory);
    await writeFile(sourceFile, "{}\n");
    const manifestDirectory = join(root, "sessions", "external-session");
    await mkdir(manifestDirectory, { recursive: true });
    await writeFile(
      join(manifestDirectory, "meta.json"),
      JSON.stringify({
        schemaVersion: 3,
        sessionId: "external-session",
        sourceFile,
        state: "tracking",
      }),
    );
    const result = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async (_id, source) => source === sourceFile,
      maintenance,
    });
    assert.equal(result.sessions[0]?.availability, "available");
    assert.equal(JSON.stringify(result).includes(sourceFile), false);
    const link = join(root, "link.jsonl");
    await symlink(sourceFile, link);
    assert.equal(
      await resolveManifestSourceFile({ sourceFile: link, sessionDirectory }),
      undefined,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("recovers a long external locator written by tracking storage", async () => {
  const parent = await mkdtemp(join(tmpdir(), "inspector-history-"));
  const root = join(parent, "inspector");
  try {
    const directory = join(
      parent,
      ...Array.from({ length: 10 }, () => "a".repeat(110)),
    );
    await mkdir(directory, { recursive: true });
    const sourceFile = join(directory, 'session-"é.data');
    await writeFile(sourceFile, "{}\n");
    const storage = createTrackingStorage({
      root,
      sessionId: "long-session",
      sourceFile,
      appendEntry: () => undefined,
    });
    await storage.writePending("long-session");
    const result = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async (_id, source) => source === sourceFile,
      maintenance,
    });
    assert.equal(result.sessions[0]?.availability, "available");
    assert.equal(JSON.stringify(result).includes(sourceFile), false);
    const promoted = await readFile(
      join(root, "sessions", "long-session", "meta.json"),
      "utf8",
    );
    assert.ok(Buffer.byteLength(promoted) > 1024);
    const restarted = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async (_id, source) => source === sourceFile,
      maintenance,
    });
    assert.equal(restarted.sessions[0]?.availability, "available");
  } finally {
    await rm(parent, { force: true, recursive: true });
  }
});

test("history reports keep no direct storage evidence reads", async () => {
  // The L2 boundary (design §15.2): the loader may keep discovery/marker
  // validation, but no WAL, checkpoint, inventory, or archive reader may reach
  // it — the per-session L0 evidence arrives through the injected provider.
  const source = await readFile("src/ui/load-history.ts", "utf8");
  assert.equal(
    /readCheckpoint|readInventorySnapshot|recoverSession|readWal/.test(source),
    false,
  );
});

test("makes invalid or unavailable manifest sources unavailable without source diagnostics", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-"));
  try {
    await writeManifest(root, "missing-source", "meta.json", "not-jsonl.txt");
    await writeManifest(
      root,
      "traversal-source",
      "meta.json",
      "../outside.jsonl",
    );

    const result = await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async () => {
        throw new Error("must not examine invalid source");
      },
      maintenance,
    });
    assert.deepEqual(result.sessions, [
      {
        sessionId: "missing-source",
        availability: "unavailable",
        reason: "no-manifest",
      },
      {
        sessionId: "traversal-source",
        availability: "unavailable",
        reason: "no-manifest",
      },
    ]);
    assert.deepEqual(result.diagnostics, ["manifest-unavailable"]);
    assert.equal(JSON.stringify(result).includes("sourceFile"), false);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("recovery never promotes a pending manifest over a Pi session file", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-"));
  try {
    const manifestDirectory = join(root, "sessions", "moved-session");
    await mkdir(manifestDirectory, { recursive: true });
    await mkdir(join(root, "pi-sessions"));
    const piSession = `${JSON.stringify({ type: "session", version: 3, id: "moved-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/w" })}\n`;
    // The recorded source was later moved onto the manifest path and its old
    // directory now points here, so the source and the promotion target agree.
    await writeFile(join(manifestDirectory, "meta.json"), piSession);
    const alias = join(root, "former-dir");
    await symlink(manifestDirectory, alias);
    await writeFile(
      join(manifestDirectory, "meta.json.pending"),
      JSON.stringify({
        schemaVersion: 3,
        sessionId: "moved-session",
        sourceFile: join(alias, "meta.json"),
        state: "tracking",
      }),
    );
    await discoverHistory({
      ...historyOptions(root),
      markerEvidence: async () => true,
      maintenance,
    });
    assert.equal(
      await readFile(join(manifestDirectory, "meta.json"), "utf8"),
      piSession,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
