import assert from "node:assert/strict";
import {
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
  const root = await mkdtemp(join(tmpdir(), "inspector-tracking-"));
  try {
    const sourceFile = join(root, "external", "session.jsonl");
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
    await rm(root, { force: true, recursive: true });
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

test("never writes through a pending-manifest leaf alias of a Pi source", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-tracking-leaf-"));
  try {
    const directory = join(root, "sessions", "s1");
    await mkdir(directory, { recursive: true });
    const source = join(root, "pi.jsonl");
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
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a missing manifest-named source, including one created before promotion", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-tracking-missing-"));
  try {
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
    await mkdir(join(root, "pi"), { recursive: true });
    const dangling = join(root, "pi", "x.jsonl");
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
    await rm(root, { recursive: true, force: true });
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
