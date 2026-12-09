import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  isPiSessionFile,
  refusePiSessionFile,
} from "../../src/safety/pi-session-file.ts";

const PI_SESSION = `${JSON.stringify({
  type: "session",
  version: 3,
  id: "s",
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/w",
})}\n{"type":"message"}\n`;

test("recognises a Pi session by its header, whatever the path", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  try {
    const session = join(root, "anything.dat");
    await writeFile(session, PI_SESSION);
    await writeFile(join(root, "padded.x"), ` \n${PI_SESSION}`.trimStart());
    await writeFile(join(root, "report.json"), '{"schemaVersion":1}\n');
    await writeFile(join(root, "message.jsonl"), '{"type":"message"}\n');
    await writeFile(join(root, "empty"), "");
    await mkdir(join(root, "dir"));
    assert.equal(await isPiSessionFile(session), true);
    assert.equal(await isPiSessionFile(join(root, "padded.x")), true);
    for (const name of [
      "report.json",
      "message.jsonl",
      "empty",
      "dir",
      "absent",
    ])
      assert.equal(await isPiSessionFile(join(root, name)), false, name);
    assert.equal(await isPiSessionFile(join(root, "absent", "deeper")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a symlink is followed for in-place writes and replaced, not followed, by renames", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  try {
    await writeFile(join(root, "pi"), PI_SESSION);
    await symlink(join(root, "pi"), join(root, "link"));
    assert.equal(await isPiSessionFile(join(root, "link")), true);
    await refusePiSessionFile(join(root, "link"));
    await assert.rejects(refusePiSessionFile(join(root, "pi")), TypeError);
    await refusePiSessionFile(join(root, "absent"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a file that cannot be inspected counts as a session", async () => {
  if (process.getuid?.() === 0) return;
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  try {
    const path = join(root, "locked");
    await writeFile(path, "x");
    await chmod(path, 0o000);
    assert.equal(await isPiSessionFile(path), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
