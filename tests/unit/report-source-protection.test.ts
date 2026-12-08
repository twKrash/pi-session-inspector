import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { protectedSessionSources } from "../../src/storage/report-sources.ts";

test("protects current and all stored session sources, including pending and legacy manifests", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-sources-"));
  try {
    for (const [id, file, version, name] of [
      ["one", "/external/session.json", 3, "meta.json"],
      ["two", "/external/session.html", 3, "meta.json.pending"],
      ["three", "legacy.jsonl", 2, "meta.json"],
    ] as const) {
      const directory = join(root, "sessions", id);
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, name),
        JSON.stringify({
          schemaVersion: version,
          sessionId: id,
          sourceFile: file,
          state: "tracking",
        }),
      );
    }
    const sources = await protectedSessionSources(
      root,
      "/pi/sessions",
      "/current.json",
    );
    assert.deepEqual(
      new Set(sources?.paths),
      new Set([
        "/current.json",
        "/external/session.json",
        "/external/session.html",
        "/pi/sessions/legacy.jsonl",
      ]),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("treats a session directory without a manifest as recording no source", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-sources-"));
  try {
    await mkdir(join(root, "sessions", "pending"), { recursive: true });
    assert.deepEqual(
      await protectedSessionSources(root, "/pi/sessions", "/current.json"),
      {
        paths: ["/current.json"],
        complete: true,
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("marks pathless legacy manifests as incomplete", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-sources-"));
  try {
    const directory = join(root, "sessions", "legacy");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        sessionId: "legacy",
        state: "tracking",
      }),
    );
    assert.deepEqual(
      await protectedSessionSources(root, "/pi/sessions", "/current.json"),
      { paths: ["/current.json"], complete: false },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses to infer safety from a malformed stored manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-sources-"));
  try {
    const directory = join(root, "sessions", "one");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "meta.json"), "not json");
    assert.equal(
      await protectedSessionSources(root, "/pi/sessions", "/current.json"),
      undefined,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
