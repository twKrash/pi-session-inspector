import assert from "node:assert/strict";
import {
  access,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reservePiSessionPath } from "../../src/safety/pi-session-file.ts";
import {
  createTrackingStorage,
  isTrackingSourcePath,
  parseTrackingMetadata,
} from "../../src/storage/tracking.ts";

test("validates absolute tracking paths and manifest versions at their boundaries", () => {
  assert.equal(isTrackingSourcePath(`/${"a".repeat(4095)}`), true);
  for (const path of [
    `/${"a".repeat(4096)}`,
    "relative/session.jsonl",
    "/tmp/../session.jsonl",
    "/tmp/\0session.jsonl",
    "/",
  ]) {
    assert.equal(isTrackingSourcePath(path), false, path);
  }
  const metadata = {
    schemaVersion: 3,
    sessionId: "session-1",
    sourceFile: "/tmp/session.jsonl",
    state: "tracking",
  };
  assert.deepEqual(parseTrackingMetadata(metadata, "session-1"), metadata);
  assert.equal(
    parseTrackingMetadata({ ...metadata, schemaVersion: 4 }, "session-1"),
    undefined,
  );
  assert.equal(
    parseTrackingMetadata({ ...metadata, schemaVersion: 2 }, "session-1"),
    undefined,
  );
});

test("persists pending metadata, appends one namespaced marker, then atomically promotes", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-tracking-"));
  try {
    const calls: string[] = [];
    const storage = createTrackingStorage({
      root,
      sessionId: "session-1",
      sourceFile: "session-1.jsonl",
      appendEntry: (type, data) =>
        calls.push(`${type}:${JSON.stringify(data)}`),
    });

    await storage.writePending("session-1");
    storage.appendMarker();
    await storage.promote("session-1");

    assert.deepEqual(calls, [
      'session-inspector:tracking-start:{"schemaVersion":1}',
    ]);
    assert.equal(
      await readFile(join(root, "sessions", "session-1", "meta.json"), "utf8"),
      '{"schemaVersion":2,"sessionId":"session-1","sourceFile":"session-1.jsonl","state":"tracking"}\n',
    );
    await assert.rejects(
      readFile(
        join(root, "sessions", "session-1", "meta.json.pending"),
        "utf8",
      ),
      { code: "ENOENT" },
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("stores a Pi-supplied external path in a versioned private manifest", async () => {
  const parent = await mkdtemp(join(tmpdir(), "inspector-tracking-"));
  try {
    const root = join(parent, "inspector");
    const sourceFile = join(parent, "external", "session.jsonl");
    const storage = createTrackingStorage({
      root,
      sessionId: "session-1",
      sourceFile,
      appendEntry: () => undefined,
    });
    await storage.writePending("session-1");
    const metadata = JSON.parse(
      await readFile(
        join(root, "sessions", "session-1", "meta.json.pending"),
        "utf8",
      ),
    );
    assert.deepEqual(metadata, {
      schemaVersion: 3,
      sessionId: "session-1",
      sourceFile,
      state: "tracking",
    });
  } finally {
    await rm(parent, { force: true, recursive: true });
  }
});

test("rejects path-unsafe or mismatched session IDs before storage access", async () => {
  assert.throws(
    () =>
      createTrackingStorage({
        root: tmpdir(),
        sessionId: "../outside",
        sourceFile: "session.jsonl",
        appendEntry: () => undefined,
      }),
    /path-safe ASCII token/,
  );

  const root = await mkdtemp(join(tmpdir(), "inspector-tracking-"));
  try {
    const storage = createTrackingStorage({
      root,
      sessionId: "session-1",
      sourceFile: "session-1.jsonl",
      appendEntry: () => undefined,
    });

    await assert.rejects(
      storage.writePending("../outside"),
      /path-safe ASCII token/,
    );
    await assert.rejects(
      storage.writePending("session-2"),
      /does not match this tracking storage/,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("refuses a Pi source that is, or aliases, its own tracking manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-tracking-alias-"));
  try {
    const directory = join(root, "sessions", "s1");
    await mkdir(directory, { recursive: true });
    await symlink(join(root, "sessions"), join(root, "alias"));
    for (const source of [
      join(directory, "meta.json.pending"),
      join(root, "alias", "s1", "meta.json"),
    ]) {
      await writeFile(join(directory, "meta.json"), "pi-data");
      await writeFile(join(directory, "meta.json.pending"), "pi-data");
      const storage = createTrackingStorage({
        root,
        sessionId: "s1",
        sourceFile: source,
        appendEntry: () => assert.fail("no marker on refusal"),
      });
      await assert.rejects(storage.writePending("s1"), TypeError);
      assert.equal(
        await readFile(join(directory, "meta.json"), "utf8"),
        "pi-data",
      );
      assert.equal(
        await readFile(join(directory, "meta.json.pending"), "utf8"),
        "pi-data",
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a Pi source anywhere inside Inspector storage, before any marker", async () => {
  const parent = await mkdtemp(join(tmpdir(), "inspector-tracking-owned-"));
  try {
    const root = join(parent, "inspector");
    const directory = join(root, "sessions", "s1");
    await mkdir(join(root, "sessions", "s2"), { recursive: true });
    await mkdir(directory, { recursive: true });
    await symlink(root, join(parent, "alias"));
    await symlink(
      join(directory, "inventory.json"),
      join(parent, "leaf-link.json"),
    );
    const sources = [
      join(directory, "inventory.json"),
      join(root, "sessions", "s2", "meta.json"),
      join(root, "wal", "checkpoint.json"),
      join(parent, "alias", "sessions", "s1", "inventory.json"),
      join(parent, "leaf-link.json"),
    ];
    await writeFile(sources[0] ?? "", "pi-data");
    for (const source of sources) {
      const storage = createTrackingStorage({
        root,
        sessionId: "s1",
        sourceFile: source,
        appendEntry: () => assert.fail("no marker on refusal"),
      });
      await assert.rejects(storage.writePending("s1"), TypeError, source);
      await assert.rejects(storage.promote("s1"), TypeError, source);
    }
    assert.equal(await readFile(sources[0] ?? "", "utf8"), "pi-data");
    const outside = join(parent, "outside", "pi.jsonl");
    await mkdir(join(parent, "outside"));
    await createTrackingStorage({
      root,
      sessionId: "s1",
      sourceFile: outside,
      appendEntry: () => undefined,
    }).writePending("s1");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("refuses a Pi session file inside Inspector storage even when only its basename is recorded", async () => {
  const parent = await mkdtemp(join(tmpdir(), "inspector-tracking-base-"));
  try {
    const root = join(parent, "inspector");
    const directory = join(root, "debug");
    await mkdir(directory, { recursive: true });
    const sessionFile = join(directory, "s1.jsonl");
    await writeFile(sessionFile, "pi-data");
    const storage = createTrackingStorage({
      root,
      sessionId: "s1",
      sourceFile: "s1.jsonl",
      sessionFile,
      appendEntry: () => assert.fail("no marker on refusal"),
    });
    await assert.rejects(storage.writePending("s1"), TypeError);
    await assert.rejects(
      access(join(root, "sessions", "s1", "meta.json.pending")),
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("refuses a source reached through an alias into the root with missing intermediate directories", async () => {
  const parent = await mkdtemp(join(tmpdir(), "inspector-tracking-miss-"));
  try {
    const root = join(parent, "inspector");
    await mkdir(root, { recursive: true });
    await symlink(root, join(parent, "alias"));
    const storage = createTrackingStorage({
      root,
      sessionId: "s2",
      sourceFile: join(parent, "alias", "debug", "deeper", "s2.jsonl"),
      appendEntry: () => assert.fail("no marker on refusal"),
    });
    await assert.rejects(storage.writePending("s2"), TypeError);
    await assert.rejects(
      access(join(root, "sessions", "s2", "meta.json.pending")),
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("never writes through a pending-manifest leaf alias of a Pi source", async () => {
  const parent = await mkdtemp(join(tmpdir(), "inspector-tracking-leaf-"));
  try {
    const root = join(parent, "inspector");
    const directory = join(root, "sessions", "s1");
    await mkdir(directory, { recursive: true });
    const source = join(parent, "pi.jsonl");
    for (const alias of [symlink, link]) {
      await writeFile(source, "pi-data");
      await rm(join(directory, "meta.json.pending"), { force: true });
      await alias(source, join(directory, "meta.json.pending"));
      await createTrackingStorage({
        root,
        sessionId: "s1",
        sourceFile: source,
        appendEntry: () => undefined,
      }).writePending("s1");
      assert.equal(await readFile(source, "utf8"), "pi-data");
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("refuses a missing manifest-named source, including one created before promotion", async () => {
  const parent = await mkdtemp(join(tmpdir(), "inspector-tracking-missing-"));
  try {
    const root = join(parent, "inspector");
    const directory = join(root, "sessions", "s1");
    await mkdir(directory, { recursive: true });
    const source = join(directory, "meta.json");
    await assert.rejects(
      createTrackingStorage({
        root,
        sessionId: "s1",
        sourceFile: source,
        appendEntry: () => undefined,
      }).writePending("s1"),
      TypeError,
    );
    // A source that only becomes the manifest once the marker append fills it in.
    await mkdir(join(parent, "pi"), { recursive: true });
    const dangling = join(parent, "pi", "x.jsonl");
    await symlink(join(directory, "meta.json"), dangling);
    const storage = createTrackingStorage({
      root,
      sessionId: "s1",
      sourceFile: dangling,
      appendEntry: () => undefined,
    });
    await storage.writePending("s1");
    await writeFile(dangling, "pi-data");
    await assert.rejects(storage.promote("s1"), TypeError);
    assert.equal(
      await readFile(join(directory, "meta.json"), "utf8"),
      "pi-data",
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("a failed pending publication leaves no temporary file behind", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-tracking-fail-"));
  try {
    const directory = join(root, "sessions", "s1");
    // A non-empty directory at the pending path makes the final rename fail.
    await mkdir(join(directory, "meta.json.pending"), { recursive: true });
    await writeFile(join(directory, "meta.json.pending", "x"), "x");
    await assert.rejects(
      createTrackingStorage({
        root,
        sessionId: "s1",
        sourceFile: "s1.jsonl",
        appendEntry: () => undefined,
      }).writePending("s1"),
    );
    assert.deepEqual(await readdir(directory), ["meta.json.pending"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const PI_SESSION = `${JSON.stringify({
  type: "session",
  version: 3,
  id: "s",
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/w",
})}\n{"type":"message"}\n`;

test("never replaces a Pi session file at a manifest path", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-tracking-"));
  try {
    const directory = join(root, "sessions", "s1");
    await mkdir(directory, { recursive: true });
    for (const name of ["meta.json.pending", "meta.json"]) {
      await writeFile(join(directory, name), PI_SESSION);
      const storage = createTrackingStorage({
        root,
        sessionId: "s1",
        sourceFile: "s1.jsonl",
        appendEntry: () => undefined,
      });
      await assert.rejects(
        name === "meta.json.pending"
          ? storage.writePending("s1")
          : storage.promote("s1"),
        TypeError,
        name,
      );
      assert.equal(await readFile(join(directory, name), "utf8"), PI_SESSION);
      await rm(join(directory, name));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a source at the session directory before creating any directory there", async () => {
  const parent = await mkdtemp(join(tmpdir(), "inspector-tracking-early-"));
  try {
    const root = join(parent, "missing-root");
    const source = join(root, "sessions", "s1");
    await assert.rejects(
      createTrackingStorage({
        root,
        sessionId: "s1",
        sourceFile: source,
        appendEntry: () => assert.fail("no marker on refusal"),
      }).writePending("s1"),
      TypeError,
    );
    await assert.rejects(access(source), { code: "ENOENT" });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("refuses a dangling Pi link whose target is the session directory before creating it", async () => {
  const parent = await mkdtemp(join(tmpdir(), "inspector-tracking-link-"));
  try {
    const root = join(parent, "inspector");
    await mkdir(root);
    const target = join(root, "sessions", "s1");
    const opened = join(parent, "opened.dat");
    await symlink(target, opened);
    reservePiSessionPath(opened);
    await assert.rejects(
      createTrackingStorage({
        root,
        sessionId: "s1",
        sourceFile: opened,
        appendEntry: () => assert.fail("no marker on refusal"),
      }).writePending("s1"),
      TypeError,
    );
    await assert.rejects(access(target), { code: "ENOENT" });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
