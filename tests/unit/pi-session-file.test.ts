import assert from "node:assert/strict";
import {
  access,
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
  refusePiSessionAncestor,
  refusePiSessionFile,
  reservePiSessionPath,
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

test("a reserved Pi session path counts as a session before the file exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  try {
    await mkdir(join(root, "real"));
    await symlink(join(root, "real"), join(root, "alias"));
    const path = join(root, "real", "future.dat");
    assert.equal(await isPiSessionFile(path), false);
    reservePiSessionPath(path);
    assert.equal(await isPiSessionFile(path), true);
    // Through a directory alias, and as a symlink Pi opened: never replaced.
    assert.equal(
      await isPiSessionFile(join(root, "alias", "future.dat")),
      true,
    );
    await assert.rejects(refusePiSessionFile(path), TypeError);
    await writeFile(join(root, "target"), "x");
    await symlink(join(root, "target"), join(root, "real", "opened.dat"));
    reservePiSessionPath(join(root, "real", "opened.dat"));
    await assert.rejects(
      refusePiSessionFile(join(root, "real", "opened.dat")),
      TypeError,
    );
    // Relative or absent paths reserve nothing.
    reservePiSessionPath(undefined);
    reservePiSessionPath("relative.dat");
    assert.equal(await isPiSessionFile(join(root, "relative.dat")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a reservation covers a leaf link's target, a missing tail behind an alias, and refuses directories on the path", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  try {
    await mkdir(join(root, "real"));
    await symlink(join(root, "real"), join(root, "alias"));
    // Pi opened a link whose target does not exist yet.
    await symlink(join(root, "real", "dangling.dat"), join(root, "link.dat"));
    reservePiSessionPath(join(root, "link.dat"));
    assert.equal(
      await isPiSessionFile(join(root, "real", "dangling.dat")),
      true,
    );
    // Missing intermediate directories behind an alias.
    reservePiSessionPath(join(root, "alias", "x", "y", "s.dat"));
    assert.equal(
      await isPiSessionFile(join(root, "real", "x", "y", "s.dat")),
      true,
    );
    assert.throws(
      () =>
        refusePiSessionAncestor(
          join(root, "real", "x", "y", "s.dat", "deeper"),
        ),
      TypeError,
    );
    assert.doesNotThrow(() => refusePiSessionAncestor(join(root, "real", "x")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a dangling link target is resolved component by component, so `..` follows an alias", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  try {
    await mkdir(join(root, "real", "deep"), { recursive: true });
    await symlink(join(root, "real", "deep"), join(root, "alias"));
    // alias/.. is `real`, not the directory holding the link.
    await symlink("alias/../future.json", join(root, "opened.dat"));
    reservePiSessionPath(join(root, "opened.dat"));
    assert.equal(
      await isPiSessionFile(join(root, "real", "future.json")),
      true,
    );
    assert.equal(await isPiSessionFile(join(root, "future.json")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unrelated link to the reserved source can still be replaced, but not written through", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  try {
    const source = join(root, "source.dat");
    reservePiSessionPath(source);
    await symlink(source, join(root, "export-link.json"));
    await assert.doesNotReject(
      refusePiSessionFile(join(root, "export-link.json")),
    );
    assert.equal(await isPiSessionFile(join(root, "export-link.json")), true);
    await assert.rejects(refusePiSessionFile(source), TypeError);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("every link on Pi's opened chain is protected from replacement, unrelated links are not", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  try {
    await writeFile(join(root, "source.dat"), "x");
    await symlink(join(root, "source.dat"), join(root, "middle.json"));
    await symlink(join(root, "middle.json"), join(root, "opened.dat"));
    await symlink(join(root, "source.dat"), join(root, "unrelated.json"));
    reservePiSessionPath(join(root, "opened.dat"));
    await assert.rejects(
      refusePiSessionFile(join(root, "middle.json")),
      TypeError,
    );
    await assert.rejects(
      refusePiSessionFile(join(root, "opened.dat")),
      TypeError,
    );
    await assert.doesNotReject(
      refusePiSessionFile(join(root, "unrelated.json")),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a relative path keeps `..` after an alias instead of collapsing it", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  const cwd = process.cwd();
  try {
    await mkdir(join(root, "real", "deep"), { recursive: true });
    await symlink(join(root, "real", "deep"), join(root, "alias"));
    await symlink("alias/../future.json", join(root, "opened.dat"));
    reservePiSessionPath(join(root, "opened.dat"));
    process.chdir(root);
    assert.equal(await isPiSessionFile("alias/../future.json"), true);
    assert.equal(await isPiSessionFile("future.json"), false);
  } finally {
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
});

test("a reserved opened path stays protected after it is replaced by a link elsewhere", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  try {
    const opened = join(root, "opened.dat");
    reservePiSessionPath(opened);
    await symlink(join(root, "new-target"), opened);
    assert.equal(await isPiSessionFile(opened), true);
    assert.throws(
      () =>
        refusePiSessionAncestor(
          join(root, "new-target", "..", "opened.dat", "sub"),
        ),
      TypeError,
    );
    // A sibling beside it stays usable.
    assert.equal(await isPiSessionFile(join(root, "other.dat")), false);
    assert.doesNotThrow(() => refusePiSessionAncestor(join(root, "other")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a reserved opened path stays protected when it is only traversed through another link", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  try {
    const opened = join(root, "opened.dat");
    reservePiSessionPath(opened);
    await symlink(join(root, "new-target"), opened);
    await symlink(opened, join(root, "debug.jsonl"));
    await symlink(opened, join(root, "alias"));
    assert.equal(await isPiSessionFile(join(root, "debug.jsonl")), true);
    assert.throws(
      () =>
        refusePiSessionAncestor(join(root, "new-target", "..", "alias", "sub")),
      TypeError,
    );
    await assert.rejects(access(join(root, "new-target")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a reservation follows its path when a parent alias or an intermediate link is retargeted later", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-guard-"));
  try {
    await mkdir(join(root, "old"));
    await mkdir(join(root, "fresh"));
    await symlink(join(root, "old"), join(root, "alias"));
    reservePiSessionPath(join(root, "alias", "future.dat"));
    await rm(join(root, "alias"));
    await symlink(join(root, "fresh"), join(root, "alias"));
    assert.throws(
      () => refusePiSessionAncestor(join(root, "alias", "future.dat", "sub")),
      TypeError,
    );
    // A sibling beside Pi's file through the same alias stays usable.
    assert.doesNotThrow(() =>
      refusePiSessionAncestor(join(root, "alias", "other")),
    );
    assert.equal(
      await isPiSessionFile(join(root, "alias", "other.json")),
      false,
    );

    await symlink(join(root, "target-a"), join(root, "mid.json"));
    await symlink(join(root, "mid.json"), join(root, "opened.dat"));
    reservePiSessionPath(join(root, "opened.dat"));
    await rm(join(root, "mid.json"));
    await symlink(join(root, "target-b"), join(root, "mid.json"));
    assert.equal(await isPiSessionFile(join(root, "mid.json")), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
