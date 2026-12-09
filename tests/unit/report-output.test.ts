import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import {
  cleanReportCache,
  generatedReportPath,
  generatedSnapshotPath,
  writeReportOutput,
} from "../../src/ui/report-output.ts";
import { reservePiSessionPath } from "../../src/safety/pi-session-file.ts";

const execFile = promisify(execFileCallback);
const reportOutputModule = new URL(
  "../../src/ui/report-output.ts",
  import.meta.url,
).href;

async function writeFromChild({
  cacheDirectory,
  path,
  content,
  explicit,
}: {
  cacheDirectory: string;
  path: string;
  content: string;
  explicit: boolean;
}): Promise<string | undefined> {
  const script = `
    import { writeReportOutput } from ${JSON.stringify(reportOutputModule)};
    const result = await writeReportOutput({
      cacheDirectory: process.argv[1], path: process.argv[2],
      content: process.argv[3], explicit: process.argv[4] === "true",
    });
    process.stdout.write(JSON.stringify(result ?? null));
  `;
  const { stdout } = await execFile(process.execPath, [
    "--import",
    "tsx",
    "--input-type=module",
    "--eval",
    script,
    cacheDirectory,
    path,
    content,
    String(explicit),
  ]);
  return (JSON.parse(stdout) as string | null) ?? undefined;
}

test("expires generated report cache after fourteen days", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const old = join(root, "old.html");
    const fresh = join(root, "fresh.html");
    await writeFile(old, "old");
    await writeFile(fresh, "fresh");
    await utimes(
      old,
      new Date("2026-01-01T00:00:00Z"),
      new Date("2026-01-01T00:00:00Z"),
    );
    await cleanReportCache(root, new Date("2026-01-16T00:00:00Z"));
    await assert.rejects(access(old));
    assert.equal(await readFile(fresh, "utf8"), "fresh");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("caps generated report cache at 100 MiB oldest first", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const old = join(root, "old.html");
    const fresh = join(root, "fresh.html");
    await writeFile(old, Buffer.alloc(60 * 1024 * 1024));
    await writeFile(fresh, Buffer.alloc(60 * 1024 * 1024));
    await utimes(
      old,
      new Date("2026-01-10T00:00:00Z"),
      new Date("2026-01-10T00:00:00Z"),
    );
    await cleanReportCache(root, new Date("2026-01-16T00:00:00Z"));
    await assert.rejects(access(old));
    await access(fresh);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("generates opaque cache filenames inside the cache for hostile session IDs", () => {
  const cache = "/tmp/inspector/reports";
  const output = generatedReportPath(
    cache,
    "../../outside/secret-session\\name",
    "html",
  );

  assert.equal(output.startsWith(`${cache}/`), true);
  assert.match(
    output,
    /^\/tmp\/inspector\/reports\/session-[a-f0-9]{64}\.html$/,
  );
});

test("never overwrites an explicit output, including one deliberately placed inside the cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const cache = join(root, "reports");
    const explicit = join(cache, "user-report.html");
    await writeReportOutput({
      path: explicit,
      content: "user",
      cacheDirectory: cache,
      explicit: true,
    });

    assert.equal(
      await writeReportOutput({
        path: explicit,
        content: "generated",
        cacheDirectory: cache,
        explicit: false,
      }),
      undefined,
    );
    assert.equal(await readFile(explicit, "utf8"), "user");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reserves the explicit-output registry filename from explicit cache outputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const cache = join(root, "reports");
    const registry = join(cache, ".explicit-outputs");
    assert.equal(
      await writeReportOutput({
        path: registry,
        content: "user content",
        cacheDirectory: cache,
        explicit: true,
      }),
      undefined,
    );
    await assert.rejects(access(registry));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps every concurrent explicit cache output protected", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const cache = join(root, "reports");
    const outputs = ["first.html", "second.html", "third.html"].map((name) =>
      join(cache, name),
    );
    await Promise.all(
      outputs.map((path, index) =>
        writeReportOutput({
          path,
          content: `user ${index}`,
          cacheDirectory: cache,
          explicit: true,
        }),
      ),
    );

    for (const path of outputs) {
      assert.equal(
        await writeReportOutput({
          path,
          content: "generated",
          cacheDirectory: cache,
          explicit: false,
        }),
        undefined,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("coordinates cache output registry across processes", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const cache = join(root, "reports");
    const names = Array.from(
      { length: 12 },
      (_, index) => `user-${index}.html`,
    );
    const outputs = await Promise.all(
      names.map((name) =>
        writeFromChild({
          cacheDirectory: cache,
          path: join(cache, name),
          content: name,
          explicit: true,
        }),
      ),
    );

    assert.deepEqual(
      outputs.sort(),
      names.map((name) => join(cache, name)).sort(),
    );
    assert.deepEqual(
      (await readFile(join(cache, ".explicit-outputs"), "utf8"))
        .trim()
        .split("\n"),
      [...names].sort(),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("generated output cannot overwrite a racing explicit cache output", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const cache = join(root, "reports");
    const output = join(cache, "same.html");
    const [explicit] = await Promise.all([
      writeFromChild({
        cacheDirectory: cache,
        path: output,
        content: "user",
        explicit: true,
      }),
      writeFromChild({
        cacheDirectory: cache,
        path: output,
        content: "generated",
        explicit: false,
      }),
    ]);

    assert.equal(explicit, output);
    assert.equal(await readFile(output, "utf8"), "user");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("recovers an orphaned stale cache lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const cache = join(root, "reports");
    await writeCacheLock(cache, {
      pid: 999_999_999,
      acquiredAt: Date.now() - 31_000,
    });
    const output = join(cache, "recovered.html");

    assert.equal(
      await writeReportOutput({
        path: output,
        content: "recovered",
        cacheDirectory: cache,
        explicit: false,
      }),
      output,
    );
    assert.equal(await readFile(output, "utf8"), "recovered");
    await assert.rejects(access(join(cache, ".report-output.lock")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reclaims through repeated abandoned cache claims without path growth", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const cache = join(root, "reports");
    const acquiredAt = Date.now() - 31_000;
    const owner = {
      schemaVersion: 1,
      lockId: "test-lock",
      pid: 999_999_999,
      acquiredAt,
    };
    const ownerText = JSON.stringify(owner);
    await writeCacheLock(cache, { pid: owner.pid, acquiredAt });

    const claimRoot = join(
      cache,
      `.report-output.reclaim-${createHash("sha256")
        .update(ownerText)
        .digest("hex")}`,
    );
    const firstClaim = { ...owner, lockId: "abandoned-claimer-1" };
    const firstClaimText = JSON.stringify(firstClaim);
    const secondClaim = { ...owner, lockId: "abandoned-claimer-2" };
    const secondClaimText = JSON.stringify(secondClaim);
    const firstSuccessor = `${claimRoot}.handoff-${createHash("sha256")
      .update(firstClaimText)
      .digest("hex")}`;
    const secondSuccessor = `${claimRoot}.handoff-${createHash("sha256")
      .update(secondClaimText)
      .digest("hex")}`;
    await mkdir(claimRoot);
    await writeFile(join(claimRoot, "owner.json"), firstClaimText);
    await mkdir(firstSuccessor);
    await writeFile(join(firstSuccessor, "owner.json"), secondClaimText);
    // The pre-fix recursive path is intentionally unavailable. Reclamation
    // must use the bounded root-anchored successor for the second claim.
    await writeFile(
      `${firstSuccessor}.handoff-${createHash("sha256")
        .update(secondClaimText)
        .digest("hex")}`,
      "blocked",
    );

    const output = join(cache, "recovered-after-claims.html");
    assert.equal(
      await writeReportOutput({
        path: output,
        content: "recovered",
        cacheDirectory: cache,
        explicit: false,
      }),
      output,
    );
    assert.equal(secondSuccessor.includes(".handoff-.handoff-"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not reclaim a fresh cache lock with a dead PID", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const cache = join(root, "reports");
    await writeCacheLock(cache, { pid: 999_999_999, acquiredAt: Date.now() });
    const output = join(cache, "fresh-contention.html");

    assert.equal(
      await writeReportOutput({
        path: output,
        content: "blocked",
        cacheDirectory: cache,
        explicit: false,
      }),
      undefined,
    );
    await access(join(cache, ".report-output.lock", "owner.json"));
    await assert.rejects(access(output));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not reclaim a stale-looking cache lock held by a live PID", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const cache = join(root, "reports");
    await writeCacheLock(cache, {
      pid: process.pid,
      acquiredAt: Date.now() - 31_000,
    });
    const output = join(cache, "contended.html");

    assert.equal(
      await writeReportOutput({
        path: output,
        content: "blocked",
        cacheDirectory: cache,
        explicit: false,
      }),
      undefined,
    );
    await access(join(cache, ".report-output.lock", "owner.json"));
    await assert.rejects(access(output));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function writeCacheLock(
  cacheDirectory: string,
  { pid, acquiredAt }: { pid: number; acquiredAt: number },
): Promise<void> {
  const lock = join(cacheDirectory, ".report-output.lock");
  await mkdir(lock, { recursive: true, mode: 0o700 });
  await writeFile(
    join(lock, "owner.json"),
    JSON.stringify({
      schemaVersion: 1,
      lockId: "test-lock",
      pid,
      acquiredAt,
    }),
    { encoding: "utf8", mode: 0o600 },
  );
}

test("never deletes explicit output, including output deliberately placed inside the cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const cache = join(root, "reports");
    const explicit = join(cache, "user-report.html");
    assert.equal(
      await writeReportOutput({
        path: explicit,
        content: "user",
        cacheDirectory: cache,
        explicit: true,
      }),
      explicit,
    );
    await utimes(
      explicit,
      new Date("2026-01-01T00:00:00Z"),
      new Date("2026-01-01T00:00:00Z"),
    );
    await cleanReportCache(cache, new Date("2026-01-16T00:00:00Z"));
    assert.equal(await readFile(explicit, "utf8"), "user");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("names each generated snapshot deterministically from its bounded identity", () => {
  const cache = "/tmp/reports";
  const identity = {
    target: "current",
    scope: "tree",
    range: { kind: "preset", preset: 7 },
    theme: "dark",
  } as const;
  const path = generatedSnapshotPath(cache, identity);
  assert.equal(generatedSnapshotPath(cache, { ...identity }), path);
  assert.match(path, /^\/tmp\/reports\/snapshot-[a-f0-9]{64}\.html$/);

  // Every field of the identity shapes the name, so two commands that produce
  // different documents never share one cache file.
  const identities: Parameters<typeof generatedSnapshotPath>[1][] = [
    {
      target: "current",
      scope: "tree",
      range: { kind: "preset", preset: 7 },
      theme: "dark",
    },
    {
      target: "current",
      scope: "tree",
      range: { kind: "preset", preset: 7 },
      theme: "light",
    },
    {
      target: "current",
      scope: "active",
      range: { kind: "preset", preset: 7 },
      theme: "dark",
    },
    {
      target: "current",
      scope: "tree",
      range: { kind: "preset", preset: 14 },
      theme: "dark",
    },
    {
      target: "current",
      scope: "tree",
      range: { kind: "custom", from: "2026-02-01", to: "2026-02-02" },
      theme: "dark",
    },
    { target: "current", scope: "tree", theme: "dark" },
    { target: "current", theme: "dark" },
    { target: "history", theme: "light" },
    { target: "global", theme: "light" },
    {
      target: "session",
      sessionId: "01a09c7b-0000-4000-8000-000000000000",
      theme: "light",
    },
    {
      target: "session",
      sessionId: "01a09c7b-0000-4000-8000-000000000001",
      theme: "light",
    },
  ];
  const names = identities.map((value) => generatedSnapshotPath(cache, value));
  assert.equal(new Set(names).size, identities.length);
  assert.equal(
    names.every((name) => name.startsWith(`${cache}/snapshot-`)),
    true,
  );
});

test("keeps a generated snapshot cache-owned while an explicit output stays protected", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-snapshot-output-"));
  try {
    const cache = join(root, "reports");
    const generated = generatedSnapshotPath(cache, {
      target: "global",
      theme: "light",
    });
    assert.equal(
      await writeReportOutput({
        path: generated,
        content: "<html>global</html>",
        cacheDirectory: cache,
        explicit: false,
      }),
      generated,
    );
    await assert.rejects(access(join(cache, ".explicit-outputs")));

    const explicit = join(cache, "user.html");
    await writeReportOutput({
      path: explicit,
      content: "user",
      cacheDirectory: cache,
      explicit: true,
    });
    assert.equal(
      await writeReportOutput({
        path: explicit,
        content: "generated",
        cacheDirectory: cache,
        explicit: false,
      }),
      undefined,
    );
    assert.equal(await readFile(explicit, "utf8"), "user");

    // The generated snapshot expires like any other cache artifact; the
    // registered user-owned export beside it does not.
    await utimes(
      generated,
      new Date("2026-01-01T00:00:00Z"),
      new Date("2026-01-01T00:00:00Z"),
    );
    await cleanReportCache(cache, new Date("2026-01-16T00:00:00Z"));
    await assert.rejects(access(generated));
    assert.equal(await readFile(explicit, "utf8"), "user");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("uses stable readable safe session and aggregate cache basenames", () => {
  const cache = "/tmp/reports";
  assert.equal(
    generatedReportPath(cache, "abc-123", "html"),
    join(cache, "abc-123.html"),
  );
  assert.equal(
    generatedReportPath(cache, "global", "html", "global"),
    join(cache, "global.html"),
  );
  assert.equal(
    generatedReportPath(cache, "history", "json", "history"),
    join(cache, "history.json"),
  );
  for (const id of [
    "..",
    "a".repeat(300),
    "CON",
    "nul",
    "COM1",
    "trailing.",
    "x/y",
    "x\\y",
  ]) {
    assert.match(
      generatedReportPath(cache, id, "html"),
      /session-[a-f0-9]{64}\.html$/,
    );
  }
});

test("returns an absolute output path so Pi exec cannot reinterpret a relative export", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-path-"));
  try {
    const { relative } = await import("node:path");
    const absolute = join(root, "-report.html");
    assert.equal(
      await writeReportOutput({
        path: relative(process.cwd(), absolute),
        content: "report",
        cacheDirectory: join(root, "cache"),
        explicit: true,
      }),
      absolute,
    );
    await assert.rejects(access(join(root, "cache")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps session identities separate from aggregate and hashed fallback namespaces", () => {
  const cache = "/tmp/reports";
  for (const kind of ["global", "history"] as const) {
    assert.notEqual(
      generatedReportPath(cache, kind, "html"),
      generatedReportPath(cache, kind, "html", kind),
    );
  }
  const hostile = generatedReportPath(cache, "../outside", "html");
  const impersonator = hostile.slice(cache.length + 1, -5);
  assert.notEqual(generatedReportPath(cache, impersonator, "html"), hostile);
});

const PI_SESSION = `${JSON.stringify({
  type: "session",
  version: 3,
  id: "pi-session",
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/work",
})}\n{"type":"message"}\n`;

test("never replaces a Pi session file, found by content at any path", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    const cache = join(root, "reports");
    await mkdir(cache);
    const session = join(root, "pi-arbitrary.dat");
    await writeFile(session, PI_SESSION);
    await symlink(session, join(root, "link.json"));
    const inCache = join(cache, "generated.html");
    await writeFile(inCache, PI_SESSION);
    for (const [path, explicit] of [
      [session, true],
      [inCache, false],
    ] as const) {
      assert.equal(
        await writeReportOutput({
          path,
          content: "REPORT",
          cacheDirectory: cache,
          explicit,
        }),
        undefined,
      );
    }
    assert.equal(await readFile(session, "utf8"), PI_SESSION);
    assert.equal(await readFile(inCache, "utf8"), PI_SESSION);

    // A symlink is replaced as a link; its Pi target is untouched.
    const alias = join(root, "link.json");
    assert.equal(
      await writeReportOutput({
        path: alias,
        content: "REPORT",
        cacheDirectory: cache,
        explicit: true,
      }),
      alias,
    );
    assert.equal(await readFile(alias, "utf8"), "REPORT");
    assert.equal(await readFile(session, "utf8"), PI_SESSION);

    // A plain file is still replaced, and an old Pi file is never cleaned up.
    const plain = join(root, "report.json");
    await writeFile(plain, "old");
    assert.equal(
      await writeReportOutput({
        path: plain,
        content: "REPORT",
        cacheDirectory: cache,
        explicit: true,
      }),
      plain,
    );
    assert.equal(await readFile(plain, "utf8"), "REPORT");
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await utimes(inCache, old, old);
    await cleanReportCache(cache);
    assert.equal(await readFile(inCache, "utf8"), PI_SESSION);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("explicit export never overwrites the cache registry when it is a Pi session", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    const cache = join(root, "reports");
    await mkdir(cache);
    const registry = `${PI_SESSION}PRIVATE_SENTINEL\n`;
    await writeFile(join(cache, ".explicit-outputs"), registry);
    assert.equal(
      await writeReportOutput({
        path: join(cache, "mine.json"),
        content: "REPORT",
        cacheDirectory: cache,
        explicit: true,
      }),
      undefined,
    );
    assert.equal(
      await readFile(join(cache, ".explicit-outputs"), "utf8"),
      registry,
    );
    // No export, and no temporary that copied the session's lines.
    assert.deepEqual(
      (await readdir(cache)).filter(
        (name) =>
          name !== ".explicit-outputs" && !name.startsWith(".report-output"),
      ),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stale lock recovery leaves foreign content inside the lock directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-cache-"));
  try {
    const cache = join(root, "reports");
    await writeCacheLock(cache, {
      pid: 999_999_999,
      acquiredAt: Date.now() - 31_000,
    });
    const foreign = join(cache, ".report-output.lock", "session.json");
    await writeFile(foreign, "pi-data");

    await writeReportOutput({
      path: join(cache, "x.html"),
      content: "x",
      cacheDirectory: cache,
      explicit: false,
    });
    assert.equal(await readFile(foreign, "utf8"), "pi-data");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanup keeps a registered explicit export when the registry cannot be read", async () => {
  if (process.getuid?.() === 0) return;
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    const cache = join(root, "reports");
    await mkdir(cache);
    const mine = join(cache, "mine.json");
    await writeReportOutput({
      path: mine,
      content: "REPORT",
      cacheDirectory: cache,
      explicit: true,
    });
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await utimes(mine, old, old);
    await chmod(join(cache, ".explicit-outputs"), 0o000);
    await cleanReportCache(cache);
    await chmod(join(cache, ".explicit-outputs"), 0o600);
    assert.equal(await readFile(mine, "utf8"), "REPORT");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cleanup keeps a registered explicit export when the registry is not a readable file", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    const cache = join(root, "reports");
    await mkdir(cache);
    const mine = join(cache, "mine.json");
    await writeFile(mine, "REPORT");
    await mkdir(join(cache, ".explicit-outputs"));
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await utimes(mine, old, old);
    await cleanReportCache(cache);
    assert.equal(await readFile(mine, "utf8"), "REPORT");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a generated write cleans old cache files and an explicit write does not", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    const cache = join(root, "reports");
    await mkdir(cache);
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const stale = join(cache, "stale.html");
    await writeFile(stale, "old");
    await utimes(stale, old, old);

    await writeReportOutput({
      path: join(cache, "mine.json"),
      content: "REPORT",
      cacheDirectory: cache,
      explicit: true,
    });
    assert.equal(await readFile(stale, "utf8"), "old");

    await writeReportOutput({
      path: join(cache, "fresh.html"),
      content: "REPORT",
      cacheDirectory: cache,
      explicit: false,
    });
    await assert.rejects(access(stale));
    assert.equal(await readFile(join(cache, "mine.json"), "utf8"), "REPORT");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a symlinked registry that points at a Pi session is never copied or replaced", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    const cache = join(root, "reports");
    await mkdir(cache);
    const session = join(root, "pi.dat");
    const content = `${PI_SESSION}PRIVATE_SENTINEL\n`;
    await writeFile(session, content);
    await symlink(session, join(cache, ".explicit-outputs"));
    assert.equal(
      await writeReportOutput({
        path: join(cache, "mine.json"),
        content: "REPORT",
        cacheDirectory: cache,
        explicit: true,
      }),
      undefined,
    );
    assert.equal(await readFile(session, "utf8"), content);
    assert.equal(
      (await lstat(join(cache, ".explicit-outputs"))).isSymbolicLink(),
      true,
    );
    assert.deepEqual(
      (await readdir(cache)).filter(
        (name) => !name.startsWith(".report-output"),
      ),
      [".explicit-outputs"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a Pi session larger than the cache budget does not make cleanup delete a fresh report", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    const cache = join(root, "reports");
    await mkdir(cache);
    const session = join(cache, "pi.dat");
    await writeFile(session, PI_SESSION);
    await truncate(session, 101 * 1024 * 1024);
    const report = join(cache, "fresh.html");
    assert.equal(
      await writeReportOutput({
        path: report,
        content: "REPORT",
        cacheDirectory: cache,
        explicit: false,
      }),
      report,
    );
    assert.equal(await readFile(report, "utf8"), "REPORT");
    assert.equal((await stat(session)).size, 101 * 1024 * 1024);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("never creates a report at the current Pi session path that does not exist yet", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    const cache = join(root, "reports");
    await mkdir(cache);
    const future = join(cache, "global.json");
    reservePiSessionPath(future);
    assert.equal(
      await writeReportOutput({
        path: future,
        content: "REPORT",
        cacheDirectory: cache,
        explicit: false,
      }),
      undefined,
    );
    await assert.rejects(access(future));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("never creates a directory where the current Pi session file will be written", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    const future = join(root, "pi-future.json");
    reservePiSessionPath(future);
    assert.equal(
      await writeReportOutput({
        path: join(future, "report.json"),
        content: "REPORT",
        cacheDirectory: join(root, "reports"),
        explicit: true,
      }),
      undefined,
    );
    await assert.rejects(access(future));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("never creates the cache directory where the current Pi session file will be written", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    const cache = join(root, "pi-future.dat");
    reservePiSessionPath(cache);
    assert.equal(
      await writeReportOutput({
        path: join(cache, "report.html"),
        content: "REPORT",
        cacheDirectory: cache,
        explicit: false,
      }),
      undefined,
    );
    await assert.rejects(access(cache));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a reserved but unused cache path does not block an export outside the cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    const cache = join(root, "reserved-cache");
    reservePiSessionPath(cache);
    const out = join(root, "unrelated.json");
    assert.equal(
      await writeReportOutput({
        path: out,
        content: "REPORT",
        cacheDirectory: cache,
        explicit: true,
      }),
      out,
    );
    await assert.rejects(access(cache));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the used cache directory is refused even when the raw export path resolves its parent elsewhere", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
  try {
    await mkdir(join(root, "real", "deep"), { recursive: true });
    await symlink(join(root, "real", "deep"), join(root, "alias"));
    const cache = join(root, "future");
    reservePiSessionPath(cache);
    assert.equal(
      await writeReportOutput({
        path: `${root}/alias/../future/report.json`,
        content: "REPORT",
        cacheDirectory: cache,
        explicit: true,
      }),
      undefined,
    );
    await assert.rejects(access(cache));
    await assert.rejects(access(join(root, "real", "future")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("never publishes the cache lock where the current Pi session file will be written", async () => {
  for (const reserved of [
    ".report-output.lock",
    ".report-output.lock/owner.json",
  ]) {
    const root = await mkdtemp(join(tmpdir(), "inspector-report-guard-"));
    try {
      const cache = join(root, "reports");
      reservePiSessionPath(join(cache, reserved));
      assert.equal(
        await writeReportOutput({
          path: join(cache, "fresh.html"),
          content: "REPORT",
          cacheDirectory: cache,
          explicit: false,
        }),
        undefined,
        reserved,
      );
      await assert.rejects(access(join(cache, reserved)), reserved);
      await assert.rejects(access(join(cache, "fresh.html")), reserved);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
