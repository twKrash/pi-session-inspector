import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { FoldedAggregateEvidence } from "../../src/core/evidence.ts";
import type { SessionEvidenceHealth } from "../../src/core/evidence-health.ts";
import type { CanonicalRetainedAggregates } from "../../src/core/retained-aggregates.ts";
import type { PresenceContext } from "../../src/integrations/contract.ts";
import { readInventory } from "../../src/integrations/inventory.ts";
import { readPresence } from "../../src/integrations/presence.ts";
import type { CoverageReason } from "../../src/storage/history.ts";
import { renderJson } from "../../src/ui/json.ts";
import { loadInspectorBundle } from "../../src/ui/bundle.ts";
import {
  type HistorySessionEvidence,
  loadGlobalReport,
  loadHistoryReports,
  loadHistorySessionReport,
  type SessionEvidenceProvider,
} from "../../src/ui/load-history.ts";
import {
  projectGlobalReport,
  projectHistoryReport,
} from "../../src/ui/ui-projection.ts";

/** The registry's presence model, keyed by every registered integration. */
const readIntegrationPresence = (signals: PresenceContext) =>
  readPresence(signals).presence;

const maintenance = {
  writerId: "maintainer-1",
  now: () => new Date("2026-02-03T12:00:00.000Z"),
  isPidAlive: () => false,
};

const unavailableInventory = {
  commands: { state: "unavailable", items: [], count: null },
  skills: {
    state: "unavailable",
    items: [],
    count: null,
    invocationState: "unavailable",
    invocationCount: null,
    otherInvocations: null,
  },
  resources: { state: "unavailable", items: [] },
};

const unavailableUsageEconomics = {
  input: { tokenCoverage: "unavailable", costCoverage: "unavailable" },
  output: { tokenCoverage: "unavailable", costCoverage: "unavailable" },
  cacheRead: { tokenCoverage: "unavailable", costCoverage: "unavailable" },
  cacheWrite: { tokenCoverage: "unavailable", costCoverage: "unavailable" },
  reasoning: { coverage: "unavailable" },
  cacheReuse: { coverage: "unavailable" },
};

async function createHistoryRoot(): Promise<{
  root: string;
  sessionDirectory: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-reports-"));
  const sessionDirectory = join(root, "public-sessions");
  await mkdir(sessionDirectory);
  await cp(
    "tests/fixtures/reports/history-session.jsonl",
    join(sessionDirectory, "history-session.jsonl"),
  );
  await mkdir(join(root, "sessions", "history-session"), { recursive: true });
  await writeFile(
    join(root, "sessions", "history-session", "meta.json"),
    '{"schemaVersion":2,"sessionId":"history-session","sourceFile":"history-session.jsonl","state":"tracking"}\n',
  );
  return { root, sessionDirectory };
}

/** L2 history options with an injected per-session evidence provider (R51). */
function historyOptions(root: string, sessionDirectory: string) {
  return {
    root,
    sessionDirectory: () => sessionDirectory,
    scope: "tree" as const,
    maintenance,
  };
}

/** A provider that answers exactly the keyed sessions, `undefined` otherwise. */
function providerFor(
  evidence: Readonly<Record<string, HistorySessionEvidence | undefined>>,
): SessionEvidenceProvider {
  return async ({ sessionId }) => evidence[sessionId];
}

const emptyEvidence: SessionEvidenceProvider = async () => ({
  evidence: { atomic: [], folded: [] },
});

/** Local fixture of the folded checkpoint-wal-aggregates L0 evidence. */
function foldedWalEvidence(
  sessionId: string,
  input: {
    foldedThrough?: Record<string, number>;
    sealedThrough?: Record<string, number>;
    integrationCounters?: Record<string, Record<string, number>>;
    skillInvocations?: Record<string, number>;
    skillOverflowInvocations?: number;
    presence?: { permission?: true };
  } = {},
): FoldedAggregateEvidence {
  return {
    kind: "checkpoint-wal-aggregates",
    sessionId,
    foldedThrough: input.foldedThrough ?? {},
    sealedThrough: input.sealedThrough ?? {},
    ...(input.integrationCounters === undefined
      ? {}
      : { integrationCounters: input.integrationCounters }),
    ...(input.skillInvocations === undefined
      ? {}
      : { skillInvocations: input.skillInvocations }),
    ...(input.skillOverflowInvocations === undefined
      ? {}
      : { skillOverflowInvocations: input.skillOverflowInvocations }),
    ...(input.presence === undefined ? {} : { presence: input.presence }),
    checkpointedAt: { state: "unavailable" },
    provenance: {
      source: "checkpoint",
      authority: "derived",
      schemaVersion: 1,
    },
  };
}

/** Local fixture of the folded checkpoint-resource-aggregates L0 evidence. */
function foldedResourceEvidence(
  sessionId: string,
  resourceCounts: { commands: number; skills: number; resources?: number },
): FoldedAggregateEvidence {
  return {
    kind: "checkpoint-resource-aggregates",
    sessionId,
    resourceCounts,
    observedAt: { state: "unavailable" },
    checkpointedAt: { state: "unavailable" },
    provenance: {
      source: "checkpoint",
      authority: "derived",
      schemaVersion: 1,
    },
  };
}

/**
 * The canonical health a manifest session with valid Pi evidence and no
 * Inspector-owned evidence produces through L1.
 */
function expectedHistoryHealth(input: {
  recordsSeen: number;
  nativeLines: number;
}): SessionEvidenceHealth {
  return {
    schemaVersion: 1,
    core: "supported",
    sources: [
      {
        source: "pi-jsonl",
        authority: "native",
        state: "supported",
        schemaVersion: 3,
        recordsSeen: input.recordsSeen,
        factsAccepted: input.recordsSeen,
        recordsRejected: 0,
        detail: "full",
      },
      {
        source: "inspector-wal",
        authority: "live",
        state: "unavailable",
        recordsSeen: 0,
        factsAccepted: 0,
        recordsRejected: 0,
        detail: "not-observed",
      },
      {
        source: "subagent-result",
        authority: "cooperative",
        state: "unavailable",
        schemaVersion: 1,
        recordsSeen: 0,
        factsAccepted: 0,
        recordsRejected: 0,
        detail: "full",
      },
    ],
    joins: {
      toolCalls: 0,
      toolResults: 0,
      matchedToolResults: 0,
      matchedLiveToolTimings: 0,
      agentRuns: 0,
      knownAgentParents: 0,
    },
    usage: {
      nativeLines: input.nativeLines,
      childLines: 0,
      compositionReconciled: true,
      dated: "supported",
    },
    aggregates: {
      detail: "expired",
      integrationCounters: 0,
      skillInvocations: { names: 0, overflow: 0, retainedInvocations: 0 },
      permissionPresence: "unavailable",
      resources: "expired",
    },
    diagnostics: [],
  };
}

/** The canonical expired boundary a session without a checkpoint reports. */
function expiredRetainedAggregates(): CanonicalRetainedAggregates {
  return {
    schemaVersion: 1,
    boundary: {
      detail: "expired",
      // The report projection copies cursor maps with a null prototype.
      foldedThrough: Object.create(null) as Record<string, number>,
      sealedThrough: Object.create(null) as Record<string, number>,
      checkpointedAt: { state: "unavailable" },
    },
  };
}

/** Adds one manifest-discovered session with a valid native marker. */
async function addManifestSession(
  root: string,
  sessionDirectory: string,
  sessionId: string,
): Promise<void> {
  await writeFile(
    join(sessionDirectory, `${sessionId}.jsonl`),
    [
      JSON.stringify({ type: "session", version: 3, id: sessionId }),
      JSON.stringify({
        type: "custom",
        id: "marker",
        parentId: null,
        timestamp: "2026-02-01T00:00:01.000Z",
        customType: "session-inspector:tracking-start",
        data: { schemaVersion: 1 },
      }),
    ].join("\n"),
  );
  const directory = join(root, "sessions", sessionId);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "meta.json"),
    `${JSON.stringify({ schemaVersion: 2, sessionId, sourceFile: `${sessionId}.jsonl`, state: "tracking" })}\n`,
  );
}

test("history session report comes from the canonical builder", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    const reports = await loadHistoryReports({
      ...historyOptions(root, sessionDirectory),
      sessionEvidence: providerFor({
        "history-session": {
          evidence: {
            atomic: [],
            folded: [
              foldedWalEvidence("history-session", {
                integrationCounters: { permission: { decisions: 2 } },
                skillInvocations: { "council-mode": 3 },
                skillOverflowInvocations: 2,
                presence: { permission: true },
              }),
              foldedResourceEvidence("history-session", {
                commands: 9,
                skills: 4,
              }),
            ],
          },
        },
      }),
    });
    const session = reports.sessions[0];
    assert.equal(session?.availability, "available");
    if (session?.availability !== "available") return;

    // The report is the builder's projection: canonical health, L1 retained
    // aggregates, and no loader-local evidence shape leaking into the DTO.
    assert.equal(session.report.evidenceHealth.core, "supported");
    assert.equal(
      session.report.evidenceHealth.aggregates.detail,
      "aggregate-only",
    );
    assert.equal(
      session.report.retainedAggregates?.boundary.detail,
      "aggregate-only",
    );
    assert.equal("resourceCounts" in (session.report.skills ?? {}), false);
    assert.equal(session.report.commands.count, 9);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("the evidence provider receives the parent session file as Pi names it, even behind a symlinked directory", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    // A child's header names the parent exactly as Pi built the path, so a
    // symlinked ancestor must not be resolved away.
    const linked = join(root, "linked-sessions");
    await symlink(sessionDirectory, linked);
    for (const directory of [sessionDirectory, linked]) {
      const received: (string | undefined)[] = [];
      await loadHistoryReports({
        ...historyOptions(root, directory),
        sessionEvidence: async ({ sessionFile }) => {
          received.push(sessionFile);
          return { evidence: { atomic: [], folded: [] } };
        },
      });
      assert.deepEqual(received, [join(directory, "history-session.jsonl")]);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("passes the exact external parent file to the evidence provider", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    const sourceFile = join(root, "external-session.data");
    await cp(join(sessionDirectory, "history-session.jsonl"), sourceFile);
    await writeFile(
      join(root, "sessions", "history-session", "meta.json"),
      JSON.stringify({
        schemaVersion: 3,
        sessionId: "history-session",
        sourceFile,
        state: "tracking",
      }),
    );
    const received: (string | undefined)[] = [];
    const history = await loadHistoryReports({
      ...historyOptions(root, sessionDirectory),
      sessionEvidence: async ({ sessionFile }) => {
        received.push(sessionFile);
        return { evidence: { atomic: [], folded: [] } };
      },
    });
    assert.equal(history.sessions[0]?.availability, "available");
    assert.deepEqual(received, [sourceFile]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("degrades one session to unavailable when its evidence provider fails or returns nothing", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    const providers: SessionEvidenceProvider[] = [
      async () => {
        throw new Error("provider unavailable");
      },
      async () => undefined,
    ];
    for (const sessionEvidence of providers) {
      const history = await loadHistoryReports({
        ...historyOptions(root, sessionDirectory),
        sessionEvidence,
      });
      assert.deepEqual(history.sessions, [
        {
          availability: "unavailable",
          sessionId: "history-session",
          reason: "replay-failed",
        },
      ]);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("forwards provider-supplied WAL records and live overflow into the canonical fold", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    const permissionDeny = {
      schemaVersion: 1,
      source: "permission-system",
      metric: "permission.decision",
      kind: "counter",
      value: 1,
      dimensions: { result: "deny", resolution: "user_denied" },
    };
    const history = await loadHistoryReports({
      ...historyOptions(root, sessionDirectory),
      sessionEvidence: providerFor({
        "history-session": {
          evidence: {
            atomic: [],
            folded: [
              foldedWalEvidence("history-session", {
                foldedThrough: { "writer-a": 1 },
              }),
            ],
          },
          walRecords: [
            {
              eventId: "event-2",
              writerId: "writer-a",
              writerSequence: 2,
              telemetry: permissionDeny,
            },
          ],
          liveOverflow: 1,
        },
      }),
    });
    const session = history.sessions[0];
    assert.equal(session?.availability, "available");
    if (session?.availability !== "available") return;

    // The retained suffix is folded by L1, never by the loader; the live
    // overflow count reaches the same live-source partiality as Task 15.
    assert.deepEqual(
      session.report.integrations.find(
        (row) => row.integration === "permission",
      )?.counters,
      { decisions: 1, denied: 1 },
    );
    assert.equal(
      session.report.evidenceHealth.sources.find(
        (row) => row.source === "inspector-wal",
      )?.state,
      "partial",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("reduces exactly the builder's tree-scoped entries and never pre-marker facts", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    await writeFile(
      join(sessionDirectory, "history-session.jsonl"),
      [
        '{"type":"session","version":3,"id":"history-session"}',
        '{"type":"message","id":"pre","parentId":null,"timestamp":"2026-02-01T09:00:00.000Z","message":{"role":"assistant","provider":"acme","model":"alpha","usage":{"totalTokens":99,"cost":{"total":0.99}}}}',
        '{"type":"custom","id":"marker","parentId":"pre","timestamp":"2026-02-01T09:00:01.000Z","customType":"session-inspector:tracking-start","data":{"schemaVersion":1}}',
        '{"type":"message","id":"post","parentId":"marker","timestamp":"2026-02-01T10:00:00.000Z","message":{"role":"assistant","provider":"acme","model":"alpha","usage":{"totalTokens":7,"cost":{"total":0.07}}}}',
      ].join("\n"),
    );

    const history = await loadHistoryReports(
      historyOptions(root, sessionDirectory),
    );
    const session = history.sessions[0];
    assert.equal(session?.availability, "available");
    if (session?.availability !== "available") return;

    // R49: the builder is the single scope authority; the body reduces its
    // resolved ids (post-marker only), never every parsed entry.
    assert.equal(session.report.usage?.totalTokens, 7);
    assert.deepEqual(
      session.report.generations.map((generation) => generation.id),
      ["generation:post"],
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("keeps the cold-detail notice only when a checkpoint seal proves pruned detail", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    const sealed = await loadHistoryReports({
      ...historyOptions(root, sessionDirectory),
      sessionEvidence: providerFor({
        "history-session": {
          evidence: {
            atomic: [],
            folded: [
              foldedWalEvidence("history-session", {
                foldedThrough: { "writer-a": 1 },
                sealedThrough: { "writer-a": 1 },
              }),
            ],
          },
        },
      }),
    });
    const sealedSession = sealed.sessions[0];
    if (sealedSession?.availability !== "available") return;
    assert.equal(sealedSession.report.walDetail, "expired");

    const unsealed = await loadHistoryReports({
      ...historyOptions(root, sessionDirectory),
      sessionEvidence: providerFor({
        "history-session": {
          evidence: {
            atomic: [],
            folded: [
              foldedWalEvidence("history-session", {
                foldedThrough: { "writer-a": 1 },
              }),
            ],
          },
        },
      }),
    });
    const unsealedSession = unsealed.sessions[0];
    if (unsealedSession?.availability !== "available") return;
    assert.equal(unsealedSession.report.walDetail, undefined);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("keeps history health joined to the subagent evidence the DTO publishes", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-reports-"));
  const sessionDirectory = join(root, "public-sessions");
  try {
    await mkdir(sessionDirectory);
    await cp(
      "tests/fixtures/pi/0.85.1/uat-session.jsonl",
      join(sessionDirectory, "uat-session.jsonl"),
    );
    const directory = join(root, "sessions", "uat-session");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "meta.json"),
      `${JSON.stringify({ schemaVersion: 2, sessionId: "uat-session", sourceFile: "uat-session.jsonl", state: "tracking" })}\n`,
    );

    const history = await loadHistoryReports({
      ...historyOptions(root, sessionDirectory),
      sessionEvidence: emptyEvidence,
    });
    const session = history.sessions[0];
    assert.equal(session?.availability, "available");
    if (session?.availability !== "available") return;

    // P1.2: the builder receives the same cooperative evidence the report
    // publishes, so health and body cannot contradict each other.
    assert.equal(session.report.agents.length, 1);
    assert.equal(session.report.agentActivity.calls, 1);
    assert.equal(
      session.report.evidenceHealth.joins.agentRuns,
      session.report.agents.length,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("sums canonical resource counts across sessions and stays unknown without them", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    await addManifestSession(root, sessionDirectory, "second-session");
    const evidence = {
      "history-session": {
        evidence: {
          atomic: [],
          folded: [
            foldedResourceEvidence("history-session", {
              commands: 9,
              skills: 4,
            }),
          ],
        },
      },
      "second-session": {
        evidence: {
          atomic: [],
          folded: [
            foldedResourceEvidence("second-session", {
              commands: 1,
              skills: 2,
            }),
          ],
        },
      },
    };

    const global = await loadGlobalReport({
      ...historyOptions(root, sessionDirectory),
      sessionEvidence: providerFor(evidence),
    });
    assert.deepEqual(global.inventory, {
      commands: 10,
      skills: 6,
      resources: null,
    });

    // An unavailable session contributes nothing, and with no session
    // reporting a count the field stays unknown, never a fabricated zero.
    const partial = await loadGlobalReport({
      ...historyOptions(root, sessionDirectory),
      sessionEvidence: providerFor({
        "history-session": evidence["history-session"],
      }),
    });
    assert.deepEqual(partial.inventory, {
      commands: 9,
      skills: 4,
      resources: null,
    });

    const unknown = await loadGlobalReport({
      ...historyOptions(root, sessionDirectory),
      sessionEvidence: emptyEvidence,
    });
    assert.deepEqual(unknown.inventory, {
      commands: null,
      skills: null,
      resources: null,
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("replays manifest-discovered history through the shared session report pipeline without exposing source locators", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    const history = await loadHistoryReports({
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "tree",
      maintenance,
    });

    assert.deepEqual(history, {
      availability: "available",
      sessions: [
        {
          availability: "available",
          sessionId: "history-session",
          usageByDate: [
            {
              date: "2026-02-01",
              totalTokens: 10,
              cost: 0.1,
              generations: 1,
              tools: 0,
              errors: 0,
              composition: {
                generations: { totalTokens: 10, cost: 0.1 },
                toolResults: { totalTokens: 0, cost: 0 },
                compactions: { totalTokens: 0, cost: 0 },
                branchSummaries: { totalTokens: 0, cost: 0 },
              },
            },
            {
              date: "2026-02-02",
              totalTokens: 20,
              cost: 0.2,
              generations: 1,
              tools: 0,
              errors: 0,
              composition: {
                generations: { totalTokens: 20, cost: 0.2 },
                toolResults: { totalTokens: 0, cost: 0 },
                compactions: { totalTokens: 0, cost: 0 },
                branchSummaries: { totalTokens: 0, cost: 0 },
              },
            },
          ],
          usageByDateTruncated: false,
          datedModels: [
            {
              date: "2026-02-01",
              provider: "acme",
              model: "alpha",
              generations: 1,
              totalTokens: 10,
              cost: 0.1,
            },
            {
              date: "2026-02-02",
              provider: "acme",
              model: "alpha",
              generations: 1,
              totalTokens: 20,
              cost: 0.2,
            },
          ],
          modelsTruncated: false,
          report: {
            sessionId: "history-session",
            usage: { totalTokens: 30, cost: 0.3 },
            usageEconomics: unavailableUsageEconomics,
            usageComposition: {
              generations: { totalTokens: 30, cost: 0.3 },
              toolResults: { totalTokens: 0, cost: 0 },
              compactions: { totalTokens: 0, cost: 0 },
              branchSummaries: { totalTokens: 0, cost: 0 },
            },
            models: [
              {
                provider: "acme",
                model: "alpha",
                generations: 2,
                totalTokens: 30,
                cost: 0.3,
              },
            ],
            tools: [],
            compactions: [],
            generations: [
              {
                id: "generation:main",
                timestamp: "2026-02-01T10:00:00.000Z",
                provider: "acme",
                model: "alpha",
                usage: { totalTokens: 10, cost: 0.1 },
              },
              {
                id: "generation:other",
                timestamp: "2026-02-02T11:00:00.000Z",
                provider: "acme",
                model: "alpha",
                usage: { totalTokens: 20, cost: 0.2 },
              },
            ],
            agents: [],
            agentUsage: { runsTotal: 0, runsWithUsage: 0 },
            agentEvidence: "unavailable",
            agentActivity: {
              state: "unavailable",
              calls: 0,
              succeeded: 0,
              failed: 0,
              interrupted: 0,
              tools: [],
            },
            integrations: [],
            durationEvidence: "unavailable",
            evidenceHealth: expectedHistoryHealth({
              recordsSeen: 3,
              nativeLines: 2,
            }),
            retainedAggregates: expiredRetainedAggregates(),
            ...unavailableInventory,
            errors: [],
          },
        },
      ],
      diagnostics: [],
      coverage: {
        inspected: 1,
        available: 1,
        unavailable: 0,
        sessionRatio: 1,
        complete: true,
        discoveryLimited: false,
        reasons: {},
      },
    });
    assert.equal(renderJson(history).includes("history-session.jsonl"), false);
    assert.equal(renderJson(history).includes(sessionDirectory), false);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("returns explicit unavailable sessions when a manifest source cannot replay", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    await writeFile(
      join(root, "sessions", "history-session", "meta.json"),
      '{"schemaVersion":2,"sessionId":"history-session","sourceFile":"missing.jsonl","state":"tracking"}\n',
    );
    const history = await loadHistoryReports({
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "tree",
      maintenance,
    });
    assert.deepEqual(history.sessions, [
      {
        availability: "unavailable",
        sessionId: "history-session",
        reason: "manifest-unavailable",
      },
    ]);
    assert.equal(JSON.stringify(history).includes("missing.jsonl"), false);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("makes malformed JSONL after a valid header and marker unavailable rather than undercounting", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    await writeFile(
      join(sessionDirectory, "history-session.jsonl"),
      [
        '{"type":"session","version":3,"id":"history-session"}',
        '{"type":"custom","id":"marker","parentId":null,"timestamp":"2026-02-01T00:00:01.000Z","customType":"session-inspector:tracking-start","data":{"schemaVersion":1}}',
        '{"type":"message","id":"valid","parentId":"marker","timestamp":"2026-02-01T10:00:00.000Z","message":{"role":"assistant","content":[],"provider":"acme","model":"alpha","usage":{"totalTokens":10,"cost":{"total":0.1}}}}',
        "{ malformed JSONL",
      ].join("\n"),
    );

    const history = await loadHistoryReports({
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "tree",
      maintenance,
    });
    const global = await loadGlobalReport({
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "tree",
      maintenance,
    });

    assert.deepEqual(history.sessions, [
      {
        availability: "unavailable",
        sessionId: "history-session",
        reason: "session-unreadable",
      },
    ]);
    assert.deepEqual(global.sessions, [
      { availability: "unavailable", sessionId: "history-session" },
    ]);
    assert.deepEqual(global.usage, { totalTokens: 0, cost: 0 });
    assert.deepEqual(global.dates, []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("rejects active scope for durable history and global reports rather than inventing historical active leaves", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    const active = await loadHistoryReports({
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "active",
      activeLeafId: () => "main",
      maintenance,
    });
    assert.equal(active.availability, "unavailable");
    assert.deepEqual(active.sessions, []);

    const global = await loadGlobalReport({
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "active",
      maintenance,
    });
    assert.equal(global.availability, "unavailable");
    assert.deepEqual(global.sessions, []);
    assert.deepEqual(global.usage, { totalTokens: 0, cost: 0 });

    await writeFile(
      join(sessionDirectory, "history-session.jsonl"),
      '{"type":"session","version":3,"id":"history-session"}\n',
    );
    const unavailable = await loadHistoryReports({
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "tree",
      maintenance,
    });
    assert.deepEqual(unavailable.sessions, [
      {
        availability: "unavailable",
        sessionId: "history-session",
        reason: "marker-unavailable",
      },
    ]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("preserves branch-summary usage once through history and global reports", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    await writeFile(
      join(sessionDirectory, "history-session.jsonl"),
      [
        '{"type":"session","version":3,"id":"history-session"}',
        '{"type":"custom","id":"marker","parentId":null,"timestamp":"2026-02-01T00:00:01.000Z","customType":"session-inspector:tracking-start","data":{"schemaVersion":1}}',
        '{"type":"branch_summary","id":"summary","parentId":"marker","timestamp":"2026-02-02T11:00:00.000Z","usage":{"totalTokens":17,"cost":{"total":0.17}}}',
      ].join("\n"),
    );
    const options = {
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "tree" as const,
      maintenance,
    };
    const history = await loadHistoryReports(options);
    const global = await loadGlobalReport(options);

    assert.deepEqual(history.sessions[0], {
      availability: "available",
      sessionId: "history-session",
      usageByDate: [
        {
          date: "2026-02-02",
          totalTokens: 17,
          cost: 0.17,
          generations: 0,
          tools: 0,
          errors: 0,
          composition: {
            generations: { totalTokens: 0, cost: 0 },
            toolResults: { totalTokens: 0, cost: 0 },
            compactions: { totalTokens: 0, cost: 0 },
            branchSummaries: { totalTokens: 17, cost: 0.17 },
          },
        },
      ],
      usageByDateTruncated: false,
      datedModels: [],
      modelsTruncated: false,
      report: {
        sessionId: "history-session",
        usage: { totalTokens: 17, cost: 0.17 },
        usageEconomics: unavailableUsageEconomics,
        usageComposition: {
          generations: { totalTokens: 0, cost: 0 },
          toolResults: { totalTokens: 0, cost: 0 },
          compactions: { totalTokens: 0, cost: 0 },
          branchSummaries: { totalTokens: 17, cost: 0.17 },
        },
        models: [],
        tools: [],
        compactions: [
          {
            id: "compaction:summary",
            timestamp: "2026-02-02T11:00:00.000Z",
            kind: "branch_summary",
            usage: { totalTokens: 17, cost: 0.17 },
          },
        ],
        generations: [],
        errors: [],
        agents: [],
        agentUsage: { runsTotal: 0, runsWithUsage: 0 },
        agentEvidence: "unavailable",
        agentActivity: {
          state: "unavailable",
          calls: 0,
          succeeded: 0,
          failed: 0,
          interrupted: 0,
          tools: [],
        },
        integrations: [],
        durationEvidence: "unavailable",
        evidenceHealth: expectedHistoryHealth({
          recordsSeen: 2,
          nativeLines: 1,
        }),
        retainedAggregates: expiredRetainedAggregates(),
        ...unavailableInventory,
      },
    });
    assert.deepEqual(global.usage, { totalTokens: 17, cost: 0.17 });
    assert.deepEqual(global.dates, [
      {
        date: "2026-02-02",
        sessions: 1,
        usage: { totalTokens: 17, cost: 0.17 },
      },
    ]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("keeps the optional token breakdown in global and per-date folds", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    await writeFile(
      join(sessionDirectory, "history-session.jsonl"),
      [
        '{"type":"session","version":3,"id":"history-session"}',
        '{"type":"custom","id":"marker","parentId":null,"timestamp":"2026-02-01T00:00:01.000Z","customType":"session-inspector:tracking-start","data":{"schemaVersion":1}}',
        '{"type":"message","id":"gen","parentId":"marker","timestamp":"2026-02-01T10:00:00.000Z","message":{"role":"assistant","content":[],"provider":"acme","model":"alpha","usage":{"input":10,"output":5,"cacheRead":2,"cacheWrite":1,"reasoning":3,"totalTokens":18,"cost":{"input":0.01,"output":0.015,"cacheRead":0.001,"cacheWrite":0.002,"total":0.03}}}}',
      ].join("\n"),
    );
    const expected = {
      totalTokens: 18,
      cost: 0.03,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      reasoningTokens: 3,
      inputCost: 0.01,
      outputCost: 0.015,
      cacheReadCost: 0.001,
      cacheWriteCost: 0.002,
    };

    const global = await loadGlobalReport({
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "tree",
      maintenance,
    });

    assert.deepEqual(global.usage, expected);
    assert.equal(global.usageEconomics?.input.tokens, 10);
    assert.equal(global.usageEconomics?.output.cost, 0.015);
    assert.equal(global.usageEconomics?.reasoning.tokens, 3);
    assert.equal(global.usageEconomics?.cacheReuse.percent, 15.4);
    assert.deepEqual(global.dates, [
      { date: "2026-02-01", sessions: 1, usage: expected },
    ]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("direct global economics uses date-filtered coverage evidence", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    await writeFile(
      join(sessionDirectory, "history-session.jsonl"),
      [
        '{"type":"session","version":3,"id":"history-session"}',
        '{"type":"custom","id":"marker","parentId":null,"timestamp":"2026-02-01T00:00:01.000Z","customType":"session-inspector:tracking-start","data":{"schemaVersion":1}}',
        '{"type":"message","id":"complete","parentId":"marker","timestamp":"2026-02-01T10:00:00.000Z","message":{"role":"assistant","content":[],"provider":"acme","model":"alpha","usage":{"input":10,"output":5,"cacheRead":2,"cacheWrite":1,"totalTokens":18,"cost":{"input":0.01,"output":0.015,"cacheRead":0.001,"cacheWrite":0.002,"total":0.03}}}}',
        '{"type":"message","id":"missing-cache-write","parentId":"complete","timestamp":"2026-02-02T10:00:00.000Z","message":{"role":"assistant","content":[],"provider":"acme","model":"alpha","usage":{"input":10,"output":5,"cacheRead":2,"totalTokens":17,"cost":{"input":0.01,"output":0.015,"cacheRead":0.001,"total":0.026}}}}',
      ].join("\n"),
    );
    const global = await loadGlobalReport({
      ...historyOptions(root, sessionDirectory),
      dateRange: { from: "2026-02-02", to: "2026-02-02" },
    });
    assert.deepEqual(global.usage, {
      totalTokens: 17,
      cost: 0.026,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      inputCost: 0.01,
      outputCost: 0.015,
      cacheReadCost: 0.001,
    });
    assert.equal(global.usageEconomics?.input.tokenCoverage, "complete");
    assert.equal(
      global.usageEconomics?.cacheWrite.tokenCoverage,
      "unavailable",
    );
    assert.equal(global.usageEconomics?.cacheReuse.coverage, "partial");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("marks history and global economics partial when one discovered session is unavailable", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    const unavailableDirectory = join(root, "sessions", "unavailable-session");
    await mkdir(unavailableDirectory, { recursive: true });
    await writeFile(
      join(unavailableDirectory, "meta.json"),
      '{"schemaVersion":2,"sessionId":"unavailable-session","sourceFile":"missing.jsonl","state":"tracking"}\n',
    );
    await writeFile(
      join(sessionDirectory, "history-session.jsonl"),
      [
        '{"type":"session","version":3,"id":"history-session"}',
        '{"type":"custom","id":"marker","parentId":null,"timestamp":"2026-02-01T00:00:01.000Z","customType":"session-inspector:tracking-start","data":{"schemaVersion":1}}',
        '{"type":"message","id":"gen","parentId":"marker","timestamp":"2026-02-01T10:00:00.000Z","message":{"role":"assistant","content":[],"provider":"acme","model":"alpha","usage":{"input":10,"output":5,"cacheRead":2,"cacheWrite":1,"reasoning":3,"totalTokens":18,"cost":{"input":0.01,"output":0.015,"cacheRead":0.001,"cacheWrite":0.002,"total":0.03}}}}',
      ].join("\n"),
    );
    const options = historyOptions(root, sessionDirectory);
    const history = await loadHistoryReports(options);
    const projectedHistory = projectHistoryReport(history);
    assert.equal(projectedHistory.totals.totalTokens, 18);
    assert.equal(
      projectedHistory.usageEconomics?.input.tokenCoverage,
      "partial",
    );
    assert.equal(
      projectedHistory.usageEconomics?.cacheReuse.coverage,
      "partial",
    );

    const global = await loadGlobalReport(options);
    assert.equal(global.usage.totalTokens, 18);
    assert.equal(global.usageEconomics?.input.tokenCoverage, "partial");
    assert.equal(global.usageEconomics?.cacheReuse.coverage, "partial");
    const projectedGlobal = projectGlobalReport(global);
    assert.equal(
      projectedGlobal.usageEconomics?.input.tokenCoverage,
      "partial",
    );
    assert.equal(
      projectedGlobal.usageEconomics?.cacheReuse.coverage,
      "partial",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("folds native session usage once into deterministic sorted date rows and inclusive date filters", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    const global = await loadGlobalReport({
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "tree",
      dateRange: { from: "2026-02-02", to: "2026-02-02" },
      maintenance,
    });
    assert.deepEqual(global, {
      availability: "available",
      sessions: [
        {
          availability: "available",
          sessionId: "history-session",
          usageByDateTruncated: false,
        },
      ],
      usage: { totalTokens: 20, cost: 0.2 },
      usageEconomics: unavailableUsageEconomics,
      dates: [
        {
          date: "2026-02-02",
          sessions: 1,
          usage: { totalTokens: 20, cost: 0.2 },
        },
      ],
      inventory: { commands: null, skills: null, resources: null },
      diagnostics: [],
      coverage: {
        inspected: 1,
        available: 1,
        unavailable: 0,
        sessionRatio: 1,
        complete: true,
        discoveryLimited: false,
        reasons: {},
      },
    });

    const repeated = await loadGlobalReport({
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "tree",
      maintenance,
    });
    const repeatedAgain = await loadGlobalReport({
      root,
      sessionDirectory: () => sessionDirectory,
      scope: "tree",
      maintenance,
    });
    assert.equal(renderJson(repeated), renderJson(repeatedAgain));
    assert.deepEqual(
      repeated.dates.map((row) => row.date),
      ["2026-02-01", "2026-02-02"],
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("reads history counters from injected checkpoint aggregates and counts after the snapshot expires", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    // The checkpoint aggregates arrive as L0 folded evidence from the
    // composition root; the loader itself reads no checkpoint.
    const options = {
      ...historyOptions(root, sessionDirectory),
      sessionEvidence: providerFor({
        "history-session": {
          evidence: {
            atomic: [],
            folded: [
              foldedWalEvidence("history-session", {
                integrationCounters: { permission: { decisions: 2 } },
                skillInvocations: { "council-mode": 3 },
                skillOverflowInvocations: 2,
                presence: { permission: true },
              }),
              foldedResourceEvidence("history-session", {
                commands: 9,
                skills: 4,
              }),
            ],
          },
        },
      }),
    };

    const history = await loadHistoryReports(options);
    const session = history.sessions[0];
    assert.equal(session?.availability, "available");
    if (session?.availability !== "available") return;

    assert.equal(session.report.commands.state, "unavailable");
    assert.equal(session.report.commands.count, 9);
    assert.deepEqual(session.report.commands.items, []);
    assert.equal(session.report.skills.state, "unavailable");
    assert.equal(session.report.skills.invocationState, "supported");
    assert.equal(session.report.skills.invocationCount, 5);
    assert.equal(session.report.skills.otherInvocations, 2);
    assert.deepEqual(session.report.skills.items, [
      { name: "council-mode", explicitInvocations: 3 },
    ]);
    assert.equal(
      session.report.integrations.find(
        (row) => row.integration === "permission",
      )?.presence,
      "present",
    );

    const global = await loadGlobalReport(options);
    assert.deepEqual(global.inventory, {
      commands: 9,
      skills: 4,
      resources: null,
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("projects history inventory rows from the persisted snapshot", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  try {
    const snapshot = readInventory(
      [
        {
          name: "ponytail",
          source: "extension",
          sourceInfo: {
            path: "/x",
            source: "npm:ponytail",
            scope: "user",
            origin: "package",
          },
        },
      ],
      [
        {
          name: "subagent",
          parameters: {},
          sourceInfo: {
            path: "/y",
            source: "npm:pi-subagents",
            scope: "user",
            origin: "package",
          },
        },
      ],
    );
    await writeFile(
      join(root, "sessions", "history-session", "inventory.json"),
      JSON.stringify(snapshot),
    );
    // The persisted snapshot and its presence model arrive through the
    // injected observation; the loader never reads `inventory.json` itself.
    const options = {
      ...historyOptions(root, sessionDirectory),
      sessionEvidence: providerFor({
        "history-session": {
          evidence: { atomic: [], folded: [] },
          observation: {
            presence: readIntegrationPresence({
              extensionCommands: snapshot.commands
                .filter((row) => row.source === "extension")
                .map((row) => row.name),
              tools: Object.keys(snapshot.toolSources),
              observed: [],
              inventoryAvailable: true,
            }),
            inventory: snapshot,
          },
        },
      }),
    };

    const history = await loadHistoryReports(options);
    const session = history.sessions[0];
    assert.equal(session?.availability, "available");
    if (session?.availability !== "available") return;

    assert.equal(session.report.commands.state, "supported");
    assert.equal(session.report.commands.count, 1);
    assert.equal(session.report.commands.items[0]?.name, "ponytail");
    assert.equal(session.report.resources.state, "supported");
    assert.equal(session.report.resources.items.length, 2);
    assert.equal(
      session.report.integrations.find((row) => row.integration === "ponytail")
        ?.presence,
      "present",
    );

    const global = await loadGlobalReport(options);
    assert.deepEqual(global.inventory, {
      commands: null,
      skills: null,
      resources: 2,
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

/** The one session id every coverage case below uses. */
const COVERAGE_SESSION_ID = "11111111-1111-4111-8111-111111111111";

/** The marker's bounded customType token; a source either carries it or not. */
const TRACKING_MARKER_TOKEN = "session-inspector:tracking-start";

/** The session header line for one Pi session id. */
function headerFor(id: string): string {
  return JSON.stringify({ type: "session", version: 3, id });
}

/** The native tracking marker Pi persists when a session starts tracking. */
function trackingMarkerLine(): string {
  return JSON.stringify({
    type: "custom",
    id: "marker",
    parentId: null,
    timestamp: "2026-02-01T00:00:01.000Z",
    customType: TRACKING_MARKER_TOKEN,
    data: { schemaVersion: 1 },
  });
}

/** A complete body: the session header plus the tracking marker. */
function validSource(): string {
  return `${headerFor(COVERAGE_SESSION_ID)}\n${trackingMarkerLine()}`;
}

/**
 * Writes one manifest and one JSONL source into a fresh temp root and returns
 * LoadHistoryOptions. The helper owns the marker line, so a case body can fail
 * on its own first line while the session still counts as Inspector-tracked.
 */
async function optionsWithSource(
  source: string,
  { marker = true }: { marker?: boolean } = {},
): Promise<Parameters<typeof loadHistoryReports>[0]> {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-coverage-"));
  const sessionDirectory = join(root, "public-sessions");
  await mkdir(sessionDirectory);
  const body = [
    ...source
      .split("\n")
      .filter((line) => line.trim() && !line.includes(TRACKING_MARKER_TOKEN)),
    ...(marker ? [trackingMarkerLine()] : []),
  ].join("\n");
  await writeFile(
    join(sessionDirectory, `${COVERAGE_SESSION_ID}.jsonl`),
    `${body}\n`,
  );
  const directory = join(root, "sessions", COVERAGE_SESSION_ID);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "meta.json"),
    `${JSON.stringify({ schemaVersion: 2, sessionId: COVERAGE_SESSION_ID, sourceFile: `${COVERAGE_SESSION_ID}.jsonl`, state: "tracking" })}\n`,
  );
  return {
    root,
    sessionDirectory: () => sessionDirectory,
    scope: "tree",
    maintenance,
  };
}

test("history and global report the same coverage from the same inputs", async () => {
  const options = await optionsWithSource(validSource());
  const history = await loadHistoryReports(options);
  const global = await loadGlobalReport(options);
  assert.equal(history.coverage?.inspected, 1);
  assert.equal(history.coverage?.complete, true);
  assert.deepEqual(history.coverage, global.coverage);
});

test("every declared reason is produced by a real path", async () => {
  const cases: [string, string, CoverageReason][] = [
    ["malformed JSON", "{not json\n", "session-unreadable"],
    [
      "missing session header",
      '{"type":"message","id":"x"}\n',
      "session-unreadable",
    ],
    [
      "session id mismatch",
      headerFor("99999999-9999-4999-8999-999999999999"),
      "session-unreadable",
    ],
  ];
  for (const [label, source, reason] of cases) {
    const history = await loadHistoryReports(await optionsWithSource(source));
    assert.equal(history.coverage?.reasons[reason], 1, label);
    assert.equal(history.coverage?.unavailable, 1, label);
  }
  const failing = await loadHistoryReports({
    ...(await optionsWithSource(validSource())),
    replay: () => {
      throw new Error("projection exploded");
    },
  });
  assert.deepEqual(
    [failing.coverage?.reasons["replay-failed"], failing.coverage?.available],
    [1, 0],
  );
});

test("a missing marker keeps its own reason, not replay-failed", async () => {
  const history = await loadHistoryReports(
    await optionsWithSource(validSource(), { marker: false }),
  );
  // The manifest cannot be promoted without marker evidence, so discovery already
  // reports it and the row never becomes a report.
  assert.equal(history.sessions[0]?.availability, "unavailable");
  assert.deepEqual(history.coverage?.reasons, { "marker-unavailable": 1 });
  assert.equal(history.coverage?.available, 0);
});

/** One usage-bearing assistant generation line for the dated-window cases. */
function usageGenerationLine(input: {
  id: string;
  parentId: string;
  timestamp: string;
}): string {
  return JSON.stringify({
    type: "message",
    id: input.id,
    parentId: input.parentId,
    timestamp: input.timestamp,
    message: {
      role: "assistant",
      provider: "acme",
      model: "alpha",
      content: [],
      usage: { totalTokens: 2, cost: { total: 0.02 } },
    },
  });
}

/**
 * A marker-first source with one usage-bearing generation on each of `days`
 * distinct UTC dates, chained from the marker (the >366-date pattern of
 * `tests/unit/dated-usage.test.ts`).
 */
function datedSource(days: number): string {
  const lines = [headerFor(COVERAGE_SESSION_ID), trackingMarkerLine()];
  let parentId = "marker";
  for (let index = 0; index < days; index += 1) {
    const id = `g${index}`;
    lines.push(
      usageGenerationLine({
        id,
        parentId,
        timestamp: new Date(
          Date.UTC(2026, 1, 2) + index * 86_400_000,
        ).toISOString(),
      }),
    );
    parentId = id;
  }
  return lines.join("\n");
}

/**
 * Writes one manifest and one marker-first dated window into a fresh temp root
 * and returns LoadHistoryOptions.
 */
async function datedWindowOptions(
  days: number,
): Promise<Parameters<typeof loadGlobalReport>[0]> {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-dated-"));
  const sessionDirectory = join(root, "public-sessions");
  await mkdir(sessionDirectory);
  await writeFile(
    join(sessionDirectory, `${COVERAGE_SESSION_ID}.jsonl`),
    `${datedSource(days)}\n`,
  );
  const directory = join(root, "sessions", COVERAGE_SESSION_ID);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "meta.json"),
    `${JSON.stringify({ schemaVersion: 2, sessionId: COVERAGE_SESSION_ID, sourceFile: `${COVERAGE_SESSION_ID}.jsonl`, state: "tracking" })}\n`,
  );
  return {
    root,
    sessionDirectory: () => sessionDirectory,
    scope: "tree",
    maintenance,
  };
}

test("the global rows publish each session's dated-window partiality", async () => {
  const partialOptions = await datedWindowOptions(400);
  try {
    const partial = await loadGlobalReport(partialOptions);
    // A capped window is visible on the aggregate's own rows, so the global
    // report never reads as complete while a contribution is partial.
    assert.deepEqual(partial.sessions, [
      {
        availability: "available",
        sessionId: COVERAGE_SESSION_ID,
        usageByDateTruncated: true,
      },
    ]);
  } finally {
    await rm(partialOptions.root, { force: true, recursive: true });
  }

  const completeOptions = await datedWindowOptions(3);
  try {
    const complete = await loadGlobalReport(completeOptions);
    assert.deepEqual(complete.sessions, [
      {
        availability: "available",
        sessionId: COVERAGE_SESSION_ID,
        usageByDateTruncated: false,
      },
    ]);
  } finally {
    await rm(completeOptions.root, { force: true, recursive: true });
  }
});

test("loads exactly one requested session through the same bounded discovery path", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-atomic-"));
  const sessionDirectory = join(root, "public-sessions");
  await mkdir(sessionDirectory);
  const writeTrackedSession = async (
    sessionId: string,
    body: readonly string[],
  ): Promise<void> => {
    await writeFile(
      join(sessionDirectory, `${sessionId}.jsonl`),
      `${[headerFor(sessionId), trackingMarkerLine(), ...body].join("\n")}\n`,
    );
    const directory = join(root, "sessions", sessionId);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "meta.json"),
      `${JSON.stringify({ schemaVersion: 2, sessionId, sourceFile: `${sessionId}.jsonl`, state: "tracking" })}\n`,
    );
  };
  try {
    await writeTrackedSession(COVERAGE_SESSION_ID, [
      usageGenerationLine({
        id: "g1",
        parentId: "marker",
        timestamp: "2026-02-02T10:00:00.000Z",
      }),
    ]);
    await writeTrackedSession("second-session", [
      usageGenerationLine({
        id: "g2",
        parentId: "marker",
        timestamp: "2026-02-03T10:00:00.000Z",
      }),
    ]);
    const options = {
      root,
      sessionDirectory: () => sessionDirectory,
      maintenance,
    };
    const history = await loadHistoryReports({ ...options, scope: "tree" });
    assert.equal(history.sessions.length, 2);

    const requested = await loadHistorySessionReport(
      COVERAGE_SESSION_ID,
      options,
    );
    if (requested?.availability !== "available") {
      throw new Error("fixture session must replay");
    }
    // The atomic read is the same bounded replay history performs, limited to
    // the one requested session.
    assert.deepEqual(
      requested,
      history.sessions.find(
        (session) => session.sessionId === COVERAGE_SESSION_ID,
      ),
    );
    assert.equal(requested.report.sessionId, COVERAGE_SESSION_ID);
    assert.equal(requested.report.usage?.totalTokens, 2);
    assert.deepEqual(
      requested.usageByDate.map((row) => row.date),
      ["2026-02-02"],
    );

    // An id no manifest names has no row at all.
    assert.equal(
      await loadHistorySessionReport("no-such-session", options),
      undefined,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("exact session lookup reaches beyond the cap while Global stays bounded", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-history-pages-cap-"));
  const sessionDirectory = join(root, "public-sessions");
  await mkdir(sessionDirectory);
  try {
    for (let index = 0; index < 207; index += 1) {
      await addManifestSession(
        root,
        sessionDirectory,
        `session-${String(index).padStart(3, "0")}`,
      );
    }

    const options = {
      root,
      sessionDirectory: () => sessionDirectory,
      maintenance,
    };
    const later = await loadHistorySessionReport("session-206", options);
    assert.equal(later?.availability, "available");
    assert.equal(later?.sessionId, "session-206");

    const global = await loadGlobalReport({ ...options, scope: "tree" });
    assert.equal(global.sessions.length, 206);
    assert.ok(global.diagnostics.includes("history-limit-reached"));
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("one requested session's failures stay bounded and fabricate no report", async () => {
  const unmarked = await optionsWithSource(validSource(), { marker: false });
  try {
    assert.deepEqual(
      await loadHistorySessionReport(COVERAGE_SESSION_ID, {
        root: unmarked.root,
        sessionDirectory: unmarked.sessionDirectory,
        maintenance,
      }),
      {
        availability: "unavailable",
        sessionId: COVERAGE_SESSION_ID,
        reason: "marker-unavailable",
      },
    );
  } finally {
    await rm(unmarked.root, { force: true, recursive: true });
  }

  const tracked = await optionsWithSource(validSource());
  try {
    assert.deepEqual(
      await loadHistorySessionReport(COVERAGE_SESSION_ID, {
        root: tracked.root,
        sessionDirectory: tracked.sessionDirectory,
        maintenance,
        sessionEvidence: async () => undefined,
      }),
      {
        availability: "unavailable",
        sessionId: COVERAGE_SESSION_ID,
        reason: "replay-failed",
      },
    );
  } finally {
    await rm(tracked.root, { force: true, recursive: true });
  }
});

test("global session windows are opt-in and carry only the bounded contribution fields", async () => {
  const options = await datedWindowOptions(400);
  try {
    const history = await loadHistoryReports(options);
    const session = history.sessions[0];
    if (session?.availability !== "available") {
      throw new Error("fixture session must replay");
    }

    // Ordinary JSON keeps its existing representation: no windows at all.
    const plain = await loadGlobalReport(options);
    assert.equal("sessionWindows" in plain, false);
    assert.equal(renderJson(plain).includes("sessionWindows"), false);

    const windowed = await loadGlobalReport({
      ...options,
      includeSessionWindows: true,
    });
    assert.deepEqual(windowed.sessionWindows, [
      {
        availability: "available",
        sessionId: COVERAGE_SESSION_ID,
        usageByDate: session.usageByDate,
        usageByDateTruncated: true,
      },
    ]);
    assert.deepEqual(Object.keys(windowed.sessionWindows?.[0] ?? {}).sort(), [
      "availability",
      "sessionId",
      "usageByDate",
      "usageByDateTruncated",
    ]);

    // The bounded windows are the aggregate's partiality input: the projection
    // reaches the same verdict from the loader's own windows as from the
    // history sessions, and neither input is reconstructed on the way.
    const intent = { kind: "preset", preset: 7 } as const;
    assert.deepEqual(
      projectGlobalReport(windowed, intent, windowed.sessionWindows),
      projectGlobalReport(windowed, intent, history.sessions),
    );

    // A coarse `GlobalReport` cannot carry that partiality on its own rows; the
    // loader's window for the truncated session is what turns it partial.
    const coarse = {
      ...windowed,
      sessions: windowed.sessions.map((row) => ({
        availability: "available" as const,
        sessionId: row.sessionId,
        usageByDateTruncated: false,
      })),
    };
    const reaching = {
      kind: "custom",
      from: "2026-01-01",
      to: "2030-01-01",
    } as const;
    assert.equal(projectGlobalReport(coarse, reaching).truncated, false);
    assert.equal(
      projectGlobalReport(coarse, reaching, windowed.sessionWindows).truncated,
      true,
    );
  } finally {
    await rm(options.root, { force: true, recursive: true });
  }
});

test("an unavailable session's opt-in window carries no usage", async () => {
  const options = await optionsWithSource(validSource(), { marker: false });
  try {
    const global = await loadGlobalReport({
      ...options,
      includeSessionWindows: true,
    });
    assert.deepEqual(global.sessionWindows, [
      { availability: "unavailable", sessionId: COVERAGE_SESSION_ID },
    ]);
    assert.deepEqual(Object.keys(global.sessionWindows?.[0] ?? {}).sort(), [
      "availability",
      "sessionId",
    ]);
  } finally {
    await rm(options.root, { force: true, recursive: true });
  }
});

test("UI bundle shares one history scan between history and global", async () => {
  const { root, sessionDirectory } = await createHistoryRoot();
  const evidenceReads: string[] = [];
  try {
    const bundle = await loadInspectorBundle({
      theme: "dark",
      initialScope: "tree",
      root,
      sessionDirectory: () => sessionDirectory,
      maintenance,
      historyEvidence: async ({ sessionId }) => {
        evidenceReads.push(sessionId);
        return { evidence: { atomic: [], folded: [] } };
      },
    });

    assert.equal(bundle.history.availability, "available");
    assert.equal(bundle.history.sessions.length, 1);
    assert.equal(bundle.global.availability, "available");
    assert.equal(bundle.global.sessions.length, 1);
    assert.deepEqual(evidenceReads, ["history-session"]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
