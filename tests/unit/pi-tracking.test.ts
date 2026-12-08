import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

type TrackPiSession = (options: {
  root: string;
  sessionId: string;
  sessionFile?: string;
  sourceFile: string;
  appendEntry(type: string, data: unknown): void;
  revalidateSession(): boolean;
}) => Promise<boolean>;

async function loadTrackPiSession(): Promise<TrackPiSession | undefined> {
  try {
    return (
      await import(new URL("../../src/pi/tracking-pi.ts", import.meta.url).href)
    ).trackPiSession;
  } catch {
    return undefined;
  }
}

test("returns false rather than throwing for invalid tracking input", async () => {
  const trackPiSession = await loadTrackPiSession();
  assert.ok(trackPiSession);

  await assert.doesNotReject(async () => {
    assert.equal(
      await trackPiSession({
        root: tmpdir(),
        sessionId: "../outside",
        sourceFile: "session.jsonl",
        appendEntry: () => undefined,
        revalidateSession: () => true,
      }),
      false,
    );
  });
});

test("does not mark or promote when session revalidation fails after pending metadata", async () => {
  const trackPiSession = await loadTrackPiSession();
  assert.ok(trackPiSession);

  const root = await mkdtemp(join(tmpdir(), "inspector-pi-tracking-"));
  try {
    const calls: string[] = [];
    assert.equal(
      await trackPiSession({
        root,
        sessionId: "session-1",
        sourceFile: "session-1.jsonl",
        appendEntry: (type) => calls.push(type),
        revalidateSession: () => false,
      }),
      false,
    );
    assert.deepEqual(calls, []);
    assert.equal(
      await readFile(
        join(root, "sessions", "session-1", "meta.json.pending"),
        "utf8",
      ),
      '{"schemaVersion":2,"sessionId":"session-1","sourceFile":"session-1.jsonl","state":"tracking"}\n',
    );
    await assert.rejects(
      readFile(join(root, "sessions", "session-1", "meta.json"), "utf8"),
      { code: "ENOENT" },
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("composes Inspector metadata with Pi's sole tracking marker write", async () => {
  const trackPiSession = await loadTrackPiSession();
  assert.ok(trackPiSession);

  const root = await mkdtemp(join(tmpdir(), "inspector-pi-tracking-"));
  try {
    const calls: string[] = [];
    assert.equal(
      await trackPiSession({
        root,
        sessionId: "session-1",
        sourceFile: "session-1.jsonl",
        appendEntry: (type, data) =>
          calls.push(`${type}:${JSON.stringify(data)}`),
        revalidateSession: () => true,
      }),
      true,
    );
    assert.deepEqual(calls, [
      'session-inspector:tracking-start:{"schemaVersion":1}',
    ]);
    assert.equal(
      await readFile(join(root, "sessions", "session-1", "meta.json"), "utf8"),
      '{"schemaVersion":2,"sessionId":"session-1","sourceFile":"session-1.jsonl","state":"tracking"}\n',
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("never tracks a Pi session file that lives inside Inspector storage", async () => {
  const trackPiSession = await loadTrackPiSession();
  assert.ok(trackPiSession);

  const root = await mkdtemp(join(tmpdir(), "inspector-pi-tracking-"));
  try {
    const directory = join(root, "sessions", "session-1");
    await mkdir(directory, { recursive: true });
    const sourceFile = join(directory, "inventory.json");
    await writeFile(sourceFile, "pi-session-data");
    const calls: string[] = [];
    assert.equal(
      await trackPiSession({
        root,
        sessionId: "session-1",
        sourceFile,
        appendEntry: (type) => calls.push(type),
        revalidateSession: () => true,
      }),
      false,
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(await readdir(directory), ["inventory.json"]);
    assert.equal(await readFile(sourceFile, "utf8"), "pi-session-data");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("never tracks a basename-captured session file that lives inside Inspector storage", async () => {
  const trackPiSession = await loadTrackPiSession();
  assert.ok(trackPiSession);

  const root = await mkdtemp(join(tmpdir(), "inspector-pi-tracking-"));
  try {
    const directory = join(root, "debug");
    await mkdir(directory, { recursive: true });
    const sessionFile = join(directory, "s1.jsonl");
    await writeFile(sessionFile, "pi-session-data");
    const calls: string[] = [];
    assert.equal(
      await trackPiSession({
        root,
        sessionId: "s1",
        sessionFile,
        sourceFile: "s1.jsonl",
        appendEntry: (type) => calls.push(type),
        revalidateSession: () => true,
      }),
      false,
    );
    assert.deepEqual(calls, []);
    assert.equal(await readFile(sessionFile, "utf8"), "pi-session-data");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
