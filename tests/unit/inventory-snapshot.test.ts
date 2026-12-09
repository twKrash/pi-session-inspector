import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readInventory } from "../../src/integrations/inventory.ts";
import {
  boundInventorySnapshot,
  parseInventorySnapshot,
  readInventorySnapshot,
  refreshInventorySnapshot,
  writeInventorySnapshot,
} from "../../src/storage/inventory-snapshot.ts";

const BASE = {
  schemaVersion: 1,
  commands: [],
  skills: [],
  resources: [],
  toolSources: {},
};

function commandRow(overrides: Record<string, unknown> = {}) {
  return {
    name: "cmd",
    source: "extension",
    sourceLabel: "local",
    scope: "user",
    origin: "top-level",
    ...overrides,
  };
}

function resourceRow(overrides: Record<string, unknown> = {}) {
  return {
    sourceLabel: "local",
    scope: "user",
    origin: "top-level",
    commands: 0,
    skills: 0,
    prompts: 0,
    tools: 0,
    ...overrides,
  };
}

test("writes, hash-compares, and validates the bounded inventory snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  const snapshot = readInventory(
    [
      {
        name: "ponytail",
        source: "extension",
        sourceInfo: {
          path: "/home/dev/x",
          source: "npm:ponytail",
          scope: "user",
          origin: "package",
        },
      },
    ],
    [],
  );

  assert.equal(await readInventorySnapshot(directory), undefined);
  await refreshInventorySnapshot({ directory, snapshot });
  const first = await stat(join(directory, "inventory.json"));
  await refreshInventorySnapshot({ directory, snapshot });
  const second = await stat(join(directory, "inventory.json"));
  assert.equal(
    first.mtimeMs,
    second.mtimeMs,
    "unchanged snapshot must not rewrite",
  );

  const read = await readInventorySnapshot(directory);
  assert.deepEqual(read, snapshot);

  await writeFile(join(directory, "inventory.json"), "{ not json");
  assert.equal(await readInventorySnapshot(directory), undefined);

  const oversize = { ...snapshot, commands: [] };
  await writeFile(
    join(directory, "inventory.json"),
    JSON.stringify({ ...oversize, padding: "x".repeat(70 * 1024) }),
  );
  assert.equal(await readInventorySnapshot(directory), undefined);
});

test("rejects snapshots beyond the reader's array caps", () => {
  assert.equal(
    parseInventorySnapshot({
      ...BASE,
      commands: Array.from({ length: 257 }, (_, i) =>
        commandRow({ name: `cmd-${i}` }),
      ),
    }),
    undefined,
  );
  assert.equal(
    parseInventorySnapshot({
      ...BASE,
      skills: Array.from({ length: 129 }, (_, i) => ({ name: `skill-${i}` })),
    }),
    undefined,
  );
  assert.equal(
    parseInventorySnapshot({
      ...BASE,
      resources: Array.from({ length: 65 }, () => resourceRow()),
    }),
    undefined,
  );
});

test("rejects a snapshot with a non-grammar name", () => {
  assert.equal(
    parseInventorySnapshot({
      ...BASE,
      commands: [commandRow({ name: "/abs/path" })],
    }),
    undefined,
  );
  assert.equal(
    parseInventorySnapshot({
      ...BASE,
      commands: [commandRow({ name: "white space" })],
    }),
    undefined,
  );
  assert.equal(
    parseInventorySnapshot({ ...BASE, toolSources: { "../escape": "local" } }),
    undefined,
  );
});

test("re-sanitizes tampered labels and drops unknown fields on read", () => {
  const parsed = parseInventorySnapshot({
    schemaVersion: 1,
    commands: [
      commandRow({
        sourceLabel: "file:///home/dev/secret-plugin",
        unexpected: "ignored",
      }),
    ],
    skills: [
      {
        name: "skill-1",
        sourceLabel: "/home/dev/secret",
        scope: "user",
        origin: "package",
      },
    ],
    resources: [
      resourceRow({ sourceLabel: "C:\\Users\\dev\\secret", commands: 1 }),
    ],
    toolSources: { read: "/home/dev/tools/read.ts" },
    schemaExtension: { anything: true },
  });
  const expected = {
    schemaVersion: 1,
    commands: [commandRow({ sourceLabel: "other" })],
    skills: [
      {
        name: "skill-1",
        sourceLabel: "other",
        scope: "user",
        origin: "package",
      },
    ],
    resources: [resourceRow({ sourceLabel: "other", commands: 1 })],
    toolSources: Object.assign(Object.create(null), { read: "other" }),
  };
  assert.deepEqual(parsed, expected);
  // Stable: re-parsing the sanitized result is a no-op.
  assert.deepEqual(parseInventorySnapshot(parsed), parsed);
  // A null prototype means a tool named after an `Object.prototype` member
  // (for example `toString`) can never resolve to an inherited value.
  assert.ok(parsed);
  assert.equal(Object.getPrototypeOf(parsed.toolSources), null);
  assert.equal(parsed.toolSources.toString, undefined);
});

test("drops a description that fails the bounded privacy policy", () => {
  const parsed = parseInventorySnapshot({
    ...BASE,
    commands: [
      commandRow({ name: "safe", description: "lists files" }),
      commandRow({ name: "secret", description: "api key sk-abcdef123" }),
      commandRow({ name: "path", description: "read /home/dev/notes" }),
      commandRow({ name: "long", description: "x".repeat(121) }),
    ],
  });
  assert.ok(parsed);
  assert.deepEqual(
    parsed.commands.map((row) => row.description),
    ["lists files", undefined, undefined, undefined],
  );
});

test("writes the snapshot with user-only file mode", async () => {
  if (process.platform === "win32") return;
  const directory = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  const snapshot = readInventory([], []);
  assert.equal(await writeInventorySnapshot(directory, snapshot), true);
  assert.equal(
    (await stat(join(directory, "inventory.json"))).mode & 0o777,
    0o600,
  );
});

test("a snapshot at the array caps writes and reads back deep-equal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  const snapshot = parseInventorySnapshot({
    schemaVersion: 1,
    commands: Array.from({ length: 256 }, (_, i) =>
      commandRow({ name: `cmd-${i}` }),
    ),
    skills: Array.from({ length: 128 }, (_, i) => ({ name: `skill-${i}` })),
    resources: Array.from({ length: 64 }, (_, i) =>
      resourceRow({ commands: i }),
    ),
    toolSources: Object.fromEntries(
      Array.from({ length: 256 }, (_, i) => [`tool-${i}`, "local"]),
    ),
  });
  assert.ok(snapshot);
  assert.equal(await writeInventorySnapshot(directory, snapshot), true);
  const read = await readInventorySnapshot(directory);
  assert.notEqual(read, undefined);
  assert.deepEqual(read, snapshot);
});

test("bounds an oversized write so the reader can always read it back", async () => {
  const directory = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  const snapshot = parseInventorySnapshot({
    schemaVersion: 1,
    commands: Array.from({ length: 256 }, (_, i) =>
      commandRow({ name: `cmd-${i}`, description: "d".repeat(120) }),
    ),
    skills: Array.from({ length: 128 }, (_, i) => ({
      name: `skill-${i}`,
      description: "d".repeat(120),
    })),
    resources: Array.from({ length: 64 }, () => resourceRow()),
    toolSources: Object.fromEntries(
      Array.from({ length: 256 }, (_, i) => [`tool-${i}`, "local"]),
    ),
  });
  assert.ok(snapshot);
  assert.ok(
    Buffer.byteLength(JSON.stringify(snapshot), "utf8") > 64 * 1024,
    "fixture must exceed the reader bound",
  );
  const bounded = boundInventorySnapshot(snapshot);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded), "utf8") <= 64 * 1024);
  assert.equal(await writeInventorySnapshot(directory, snapshot), true);
  const read = await readInventorySnapshot(directory);
  assert.notEqual(read, undefined);
  assert.deepEqual(read, bounded);
  assert.deepEqual(boundInventorySnapshot(bounded), bounded);
});

test("an oversized snapshot does not churn on refresh", async () => {
  const directory = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  const snapshot = parseInventorySnapshot({
    schemaVersion: 1,
    commands: Array.from({ length: 256 }, (_, i) =>
      commandRow({ name: `cmd-${i}`, description: "d".repeat(120) }),
    ),
    skills: Array.from({ length: 128 }, (_, i) => ({
      name: `skill-${i}`,
      description: "d".repeat(120),
    })),
    resources: Array.from({ length: 64 }, () => resourceRow()),
    toolSources: {},
  });
  assert.ok(snapshot);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot), "utf8") > 64 * 1024);
  await refreshInventorySnapshot({ directory, snapshot });
  const first = await stat(join(directory, "inventory.json"));
  await refreshInventorySnapshot({ directory, snapshot });
  const second = await stat(join(directory, "inventory.json"));
  assert.equal(
    first.mtimeMs,
    second.mtimeMs,
    "bounded snapshot must not rewrite",
  );
  assert.notEqual(await readInventorySnapshot(directory), undefined);
});

test("a failed inventory producer read preserves stored resource counts", async () => {
  const { readSessionInventory, refreshSessionInventory } = await import(
    "../../src/pi/session-start.ts"
  );
  const { maintainSession } = await import("../../src/storage/maintenance.ts");
  const { readCheckpoint } = await import("../../src/storage/checkpoint.ts");
  const root = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  const directory = join(root, "sessions", "session-1");
  const source = join(root, "pi.jsonl");
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(
      source,
      [
        '{"type":"session","version":3,"id":"session-1","timestamp":"2026-01-01T00:00:00Z"}',
        '{"id":"marker","parentId":null,"timestamp":"2026-01-01T00:00:00Z","type":"custom","customType":"session-inspector:tracking-start","data":{"schemaVersion":1}}',
        "",
      ].join("\n"),
    );
    assert.equal(
      (
        await maintainSession({
          root,
          sessionId: "session-1",
          sessionFile: source,
          writerId: "m1",
          inventoryCounts: { commands: 3, skills: 1 },
        })
      ).status,
      "available",
    );
    assert.deepEqual(
      (await readCheckpoint({ directory }))?.aggregates.resourceCounts,
      { commands: 3, skills: 1 },
    );

    const throwing = {
      getCommands() {
        throw new Error("transient producer failure");
      },
      getAllTools() {
        return [];
      },
    };
    assert.equal(readSessionInventory(throwing), undefined);
    assert.equal(
      await refreshSessionInventory({
        api: throwing,
        root,
        sessionId: "session-1",
      }),
      undefined,
    );
    // Nothing fabricated: no snapshot is written and no zero counts exist.
    assert.equal((await readdir(directory)).includes("inventory.json"), false);

    // Omitted counts preserve the previously stored real values.
    assert.equal(
      (
        await maintainSession({
          root,
          sessionId: "session-1",
          sessionFile: source,
          writerId: "m2",
        })
      ).status,
      "available",
    );
    assert.deepEqual(
      (await readCheckpoint({ directory }))?.aggregates.resourceCounts,
      { commands: 3, skills: 1 },
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

function emptyInventory() {
  return {
    schemaVersion: 1 as const,
    commands: [],
    skills: [],
    resources: [],
    toolSources: {},
  };
}

test("records and advances observedAt for a byte-equivalent observation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  try {
    const snapshot = emptyInventory();
    await refreshInventorySnapshot({
      directory,
      snapshot,
      observedAt: "2026-09-12T10:00:00.000Z",
    });
    assert.equal(
      (await readInventorySnapshot(directory))?.observedAt,
      "2026-09-12T10:00:00.000Z",
    );

    // Byte-equivalent content must still advance the observation time.
    await refreshInventorySnapshot({
      directory,
      snapshot,
      observedAt: "2026-09-12T11:00:00.000Z",
    });
    const read = await readInventorySnapshot(directory);
    assert.equal(read?.observedAt, "2026-09-12T11:00:00.000Z");
    assert.deepEqual(read?.commands, snapshot.commands);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("an older observation time never regresses stored freshness", async () => {
  const directory = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  try {
    const snapshot = emptyInventory();
    await refreshInventorySnapshot({
      directory,
      snapshot,
      observedAt: "2026-09-12T11:00:00.000Z",
    });
    await refreshInventorySnapshot({
      directory,
      snapshot,
      observedAt: "2026-09-12T10:00:00.000Z",
    });
    assert.equal(
      (await readInventorySnapshot(directory))?.observedAt,
      "2026-09-12T11:00:00.000Z",
    );

    // A payload change with a regressed clock still must not move freshness
    // backwards.
    await refreshInventorySnapshot({
      directory,
      snapshot: {
        ...snapshot,
        commands: [
          {
            name: "cmd",
            source: "extension",
            sourceLabel: "local",
            scope: "user",
            origin: "top-level",
          },
        ],
      },
      observedAt: "2026-09-12T09:00:00.000Z",
    });
    const read = await readInventorySnapshot(directory);
    assert.equal(read?.observedAt, "2026-09-12T11:00:00.000Z");
    assert.equal(read?.commands.length, 1);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("a failed observation never advances the stored observation time", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  const directory = join(root, "sessions", "session-1");
  try {
    // refreshSessionInventory writes into <root>/sessions/<sessionId>.
    await mkdir(directory, { recursive: true });
    await refreshInventorySnapshot({
      directory,
      snapshot: emptyInventory(),
      observedAt: "2026-09-12T10:00:00.000Z",
    });

    const { refreshSessionInventory } = await import(
      "../../src/pi/session-start.ts"
    );
    const throwing = {
      getCommands() {
        throw new Error("transient producer failure");
      },
      getAllTools() {
        return [];
      },
    };
    assert.equal(
      await refreshSessionInventory({
        api: throwing,
        root,
        sessionId: "session-1",
        now: () => new Date("2026-09-12T11:00:00.000Z"),
      }),
      undefined,
    );
    assert.equal(
      (await readInventorySnapshot(directory))?.observedAt,
      "2026-09-12T10:00:00.000Z",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("refreshSessionInventory stamps observedAt from the injected clock", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  const directory = join(root, "sessions", "session-1");
  try {
    await mkdir(directory, { recursive: true });
    const { readSessionInventory, refreshSessionInventory } = await import(
      "../../src/pi/session-start.ts"
    );
    const api = { getCommands: () => [], getAllTools: () => [] };
    const snapshot = await refreshSessionInventory({
      api,
      root,
      sessionId: "session-1",
      now: () => new Date("2026-09-12T12:00:00.000Z"),
    });
    // The in-memory producer read stays payload-only.
    assert.deepEqual(snapshot, readSessionInventory(api));
    assert.equal(
      (await readInventorySnapshot(directory))?.observedAt,
      "2026-09-12T12:00:00.000Z",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("validates observedAt additively without discarding payload", () => {
  const valid = parseInventorySnapshot({
    ...BASE,
    observedAt: "2026-09-12T10:00:00.000Z",
  });
  assert.equal(valid?.observedAt, "2026-09-12T10:00:00.000Z");

  // Present-but-invalid is dropped, never fabricated, and never corrupts the
  // payload the reader already validated.
  const invalid = parseInventorySnapshot({ ...BASE, observedAt: "yesterday" });
  assert.ok(invalid);
  assert.equal(invalid.observedAt, undefined);

  // An over-long value is not a bounded instant either.
  const overlong = parseInventorySnapshot({
    ...BASE,
    observedAt: `2026-09-12T10:00:00.${"0".repeat(40)}Z`,
  });
  assert.equal(overlong?.observedAt, undefined);
});

test("a payload change with no observation time keeps the last known freshness", async () => {
  const directory = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  try {
    await refreshInventorySnapshot({
      directory,
      snapshot: emptyInventory(),
      observedAt: "2026-09-12T11:00:00.000Z",
    });
    await refreshInventorySnapshot({
      directory,
      snapshot: {
        ...emptyInventory(),
        commands: [
          {
            name: "cmd",
            source: "extension",
            sourceLabel: "local",
            scope: "user",
            origin: "top-level",
          },
        ],
      },
    });
    const read = await readInventorySnapshot(directory);
    assert.equal(read?.commands.length, 1);
    assert.equal(read?.observedAt, "2026-09-12T11:00:00.000Z");
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

const PI_SESSION = `${JSON.stringify({
  type: "session",
  version: 3,
  id: "s",
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/w",
})}\n{"type":"message"}\n`;

test("never replaces a Pi session file at the snapshot path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "inspector-inventory-"));
  try {
    await writeFile(join(directory, "inventory.json"), PI_SESSION);
    assert.equal(
      await writeInventorySnapshot(directory, readInventory([], [])),
      false,
    );
    assert.equal(
      await readFile(join(directory, "inventory.json"), "utf8"),
      PI_SESSION,
    );
    assert.deepEqual(await readdir(directory), ["inventory.json"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const WIDE_LABEL = "l".repeat(200);

function wideSnapshot(
  commands: number,
  skills: number,
  resources: number,
  toolSources: number,
) {
  const snapshot = parseInventorySnapshot({
    schemaVersion: 1,
    commands: Array.from({ length: commands }, (_, i) =>
      commandRow({
        name: `${"c".repeat(60)}${i}`.slice(-64),
        sourceLabel: WIDE_LABEL,
      }),
    ),
    skills: Array.from({ length: skills }, (_, i) => ({
      name: `${"s".repeat(60)}${i}`.slice(-64),
      sourceLabel: WIDE_LABEL,
      scope: "user",
      origin: "top-level",
    })),
    resources: Array.from({ length: resources }, (_, i) =>
      resourceRow({ sourceLabel: `${WIDE_LABEL}${i}` }),
    ),
    toolSources: Object.fromEntries(
      Array.from({ length: toolSources }, (_, i) => [
        `${"t".repeat(60)}${i}`.slice(-64),
        WIDE_LABEL,
      ]),
    ),
  });
  assert.ok(snapshot);
  return snapshot;
}

function shape(snapshot: ReturnType<typeof boundInventorySnapshot>) {
  return [
    snapshot.commands.length,
    snapshot.skills.length,
    snapshot.resources.length,
    Object.keys(snapshot.toolSources).length,
  ];
}

test("bounding drops commands first, then skills, resources and tool sources", () => {
  // Commands alone are enough to trim: later groups stay whole.
  const trimmed = boundInventorySnapshot(wideSnapshot(256, 128, 64, 256));
  assert.deepEqual(shape(trimmed), [149, 128, 64, 256]);
  assert.equal(trimmed.schemaVersion, 1);
  assert.equal(trimmed.commands[0]?.name.endsWith("0"), true);

  // Without commands, every later group is emptied in order down to tool sources.
  const emptied = boundInventorySnapshot(wideSnapshot(0, 128, 64, 2000));
  assert.deepEqual(shape(emptied), [0, 0, 0, 886]);
  assert.equal(emptied.schemaVersion, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(emptied), "utf8") <= 64 * 1024);
  assert.deepEqual(boundInventorySnapshot(emptied), emptied);

  assert.deepEqual(
    shape(boundInventorySnapshot(wideSnapshot(0, 0, 0, 2000))),
    [0, 0, 0, 886],
  );
});
