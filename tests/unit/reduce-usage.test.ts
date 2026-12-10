import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { SessionEntry } from "../../src/core/events.ts";
import { addUsage, reduceEntries } from "../../src/core/reduce.ts";
import { toSessionReport } from "../../src/core/reports.ts";
import { parseSessionJsonl } from "../../src/pi/adapter.ts";
import { renderJson } from "../../src/ui/json.ts";
import { sessionView } from "../../src/ui/report-projection.ts";
import { selectScope } from "../../src/pi/sessions.ts";

const fixture = readFileSync(
  "tests/fixtures/pi/0.85.1/branching.jsonl",
  "utf8",
);
const compositionFixture = readFileSync(
  "tests/fixtures/pi/0.85.1/usage-composition.jsonl",
  "utf8",
);
const economicsFixture = readFileSync(
  "tests/fixtures/pi/0.85.1/token-economics.jsonl",
  "utf8",
);

function fixtureReport() {
  const session = parseSessionJsonl(fixture);
  return toSessionReport(
    reduceEntries(session.id, selectScope(session.entries, "e7", "tree")),
  );
}

test("counts Pi 1.8 recorded usage without inventing a generation", () => {
  const source = [
    {
      type: "session",
      version: 3,
      id: "recorded-usage",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/fixture",
    },
    {
      type: "usage",
      id: "u1",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      kind: "future-kind",
      provider: "fixture",
      model: "model-a",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 2,
        cacheWrite: 1,
        totalTokens: 18,
        cost: {
          input: 0.01,
          output: 0.01,
          cacheRead: 0.005,
          cacheWrite: 0.005,
          total: 0.03,
        },
      },
    },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n");
  const session = parseSessionJsonl(source);
  const report = toSessionReport(reduceEntries(session.id, session.entries));

  assert.equal(report.usage?.totalTokens, 18);
  assert.equal(report.usage?.cost, 0.03);
  assert.equal(report.generations.length, 0);
});

test("attributes recorded usage without exposing its kind or note", () => {
  const source = readFileSync(
    "tests/fixtures/pi/1.8.0/recorded-usage.jsonl",
    "utf8",
  );
  const session = parseSessionJsonl(source);
  const report = toSessionReport(reduceEntries(session.id, session.entries));

  assert.equal(session.unknownEntryCount, 0);
  assert.equal(report.usage?.totalTokens, 60);
  assert.equal(report.usage?.cost, 3);
  const composition = sessionView(report).composition;
  assert.deepEqual(composition.parts.at(-1), {
    key: "recordedUsage",
    totalTokens: 50,
    cost: 2,
    confidence: "native",
  });
  assert.equal(composition.reconciles, true);
  assert.deepEqual(report.models, [
    {
      provider: "fixture",
      model: "child-model",
      generations: 0,
      totalTokens: 50,
      cost: 2,
    },
    {
      provider: "fixture",
      model: "parent-model",
      generations: 1,
      totalTokens: 10,
      cost: 1,
    },
  ]);
  const json = renderJson(report);
  assert.equal(json.includes("private-fixture-note"), false);
  assert.equal(json.includes("future-kind"), false);
});

test("retains Pi 0.85.1 input/output/cacheRead/cacheWrite token breakdown", () => {
  const report = fixtureReport();

  assert.deepEqual(report.generations[0]?.usage, {
    totalTokens: 15,
    cost: 0.03,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputCost: 0.01,
    outputCost: 0.02,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  });
  assert.deepEqual(report.usage, {
    totalTokens: 72,
    cost: 0.086,
    inputTokens: 45,
    outputTokens: 27,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputCost: 0.044,
    outputCost: 0.042,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  });
});

test("preserves Pi 1.5.0 provider versus catalog cost provenance and leaves unmarked cost unknown", () => {
  const text = readFileSync(
    "tests/fixtures/pi/1.5.0/usage-cost-provenance.jsonl",
    "utf8",
  );
  const session = parseSessionJsonl(text);
  const report = toSessionReport(reduceEntries(session.id, session.entries));
  assert.deepEqual(
    report.generations.map((generation) => generation.usage?.costProvenance),
    [
      undefined,
      "provider",
      "catalog-estimate",
      undefined,
      undefined,
      "provider",
      "catalog-estimate",
      undefined,
    ],
  );
  assert.equal(report.usage?.cost, 0.3);
  assert.equal(report.usage?.costProvenance, "mixed");
  const json = JSON.parse(renderJson(report)) as {
    usage?: { costProvenance?: string };
  };
  assert.equal(json.usage?.costProvenance, "mixed");
  assert.equal(
    session.entries.some(
      (entry) =>
        entry.message?.role === "toolResult" &&
        entry.message.toolName === "fixture_tool",
    ),
    true,
  );
  assert.equal(
    report.tools.some((tool) => tool.name === "fixture_tool"),
    true,
  );
});

test("estimates claude-bridge zero-cost turns from the price table", () => {
  const text = readFileSync(
    "tests/fixtures/pi/claude-bridge/usage-estimate.jsonl",
    "utf8",
  );
  const session = parseSessionJsonl(text);
  const reduced = reduceEntries(session.id, session.entries);
  const [bridge, provider, gated] = reduced.generations.map((g) => g.usage);
  // opus-5-5: $4 input, $20 output, $0.2 cache read, $5 cache write per 1M.
  const bridgeCost = (2 * 4 + 97 * 20 + 54904 * 0.2 + 189 * 5) / 1e6;
  assert.ok(Math.abs((bridge?.cost ?? 0) - bridgeCost) < 1e-12);
  assert.equal(bridge?.costProvenance, "catalog-estimate");
  assert.equal(provider?.cost, 0.12);
  assert.equal(gated?.cost, 0);
  const recordedCost = (1000 * 4) / 1e6;
  assert.ok(
    Math.abs((reduced.recordedUsage?.[0]?.usage?.cost ?? 0) - recordedCost) <
      1e-12,
  );
  const report = toSessionReport(reduced);
  assert.ok(
    Math.abs((report.usage?.cost ?? 0) - (bridgeCost + 0.12 + recordedCost)) <
      1e-9,
  );
  assert.equal(report.usage?.costProvenance, "mixed");
});

test("keeps pi-subagents child usage outside native session totals", async () => {
  const text = readFileSync(
    "tests/fixtures/pi-subagents/0.86.0/configured-wait-tool.jsonl",
    "utf8",
  );
  const session = parseSessionJsonl(text);
  const report = toSessionReport(reduceEntries(session.id, session.entries));
  assert.deepEqual(report.usage, { totalTokens: 2, cost: 0.002 });
});

test("keeps absent or invalid optional token fields absent instead of zero", () => {
  const report = toSessionReport(
    reduceEntries("tokens", [
      {
        type: "message",
        id: "generation",
        parentId: null,
        timestamp: "2026-09-07T00:00:00.000Z",
        message: {
          role: "assistant",
          provider: "provider",
          model: "model",
          usage: {
            totalTokens: 5,
            cost: { total: 0.05 },
            input: -1,
            output: "many",
            cacheRead: Number.POSITIVE_INFINITY,
          },
        },
      },
    ]),
  );

  assert.equal(report.usage?.totalTokens, 5);
  assert.equal(report.usage?.cost, 0.05);
  assert.equal(Object.hasOwn(report.usage ?? {}, "inputTokens"), false);
  assert.equal(Object.hasOwn(report.usage ?? {}, "outputTokens"), false);
  assert.equal(Object.hasOwn(report.usage ?? {}, "cacheReadTokens"), false);
  assert.equal(Object.hasOwn(report.usage ?? {}, "cacheWriteTokens"), false);
});

test("usage composition reconciles to the session total exactly", () => {
  const report = fixtureReport();
  assert.ok(report.usageComposition);
  assert.ok(report.usage);
  const { generations, toolResults, compactions, branchSummaries } =
    report.usageComposition;

  assert.deepEqual(generations, {
    totalTokens: 65,
    cost: 0.08,
    inputTokens: 42,
    outputTokens: 23,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputCost: 0.042,
    outputCost: 0.038,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  });
  assert.deepEqual(toolResults, {
    totalTokens: 4,
    cost: 0.003,
    inputTokens: 2,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputCost: 0.001,
    outputCost: 0.002,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  });
  assert.deepEqual(compactions, {
    totalTokens: 3,
    cost: 0.003,
    inputTokens: 1,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputCost: 0.001,
    outputCost: 0.002,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  });
  assert.deepEqual(branchSummaries, { totalTokens: 0, cost: 0 });
  assert.deepEqual(
    addUsage(
      addUsage(addUsage(generations, toolResults), compactions),
      branchSummaries,
    ),
    report.usage,
  );
});

test("four-way composition splits compaction from branch-summary usage", () => {
  const session = parseSessionJsonl(compositionFixture);
  const report = toSessionReport(
    reduceEntries(session.id, selectScope(session.entries, "b1", "tree")),
  );
  assert.ok(report.usageComposition);
  assert.ok(report.usage);
  const { generations, toolResults, compactions, branchSummaries } =
    report.usageComposition;

  assert.deepEqual(generations, {
    totalTokens: 18,
    cost: 0.03,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
    inputCost: 0.01,
    outputCost: 0.01,
    cacheReadCost: 0.005,
    cacheWriteCost: 0.005,
  });
  assert.deepEqual(toolResults, {
    totalTokens: 2,
    cost: 0.001,
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputCost: 0.0005,
    outputCost: 0.0005,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  });
  assert.deepEqual(compactions, {
    totalTokens: 150,
    cost: 0.15,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputCost: 0.1,
    outputCost: 0.05,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  });
  assert.deepEqual(branchSummaries, {
    totalTokens: 10,
    cost: 0.01,
    inputTokens: 7,
    outputTokens: 3,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputCost: 0.007,
    outputCost: 0.003,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  });
  assert.deepEqual(report.usage, {
    totalTokens: 180,
    cost: 0.191,
    inputTokens: 118,
    outputTokens: 59,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
    inputCost: 0.1175,
    outputCost: 0.0635,
    cacheReadCost: 0.005,
    cacheWriteCost: 0.005,
  });
  assert.deepEqual(
    addUsage(
      addUsage(addUsage(generations, toolResults), compactions),
      branchSummaries,
    ),
    report.usage,
  );
  // Branch summaries stay in the compactions array for ledger/count consumers.
  assert.deepEqual(
    report.compactions.map((item) => item.id),
    ["compaction:c1", "compaction:b1"],
  );
});

test("tool usage is absent without result evidence and observed zero stays zero", () => {
  const entries: SessionEntry[] = [
    {
      type: "message",
      id: "generation-a",
      parentId: null,
      timestamp: "2026-09-07T00:00:00.000Z",
      message: {
        role: "assistant",
        provider: "provider",
        model: "model",
        content: [{ type: "toolCall", id: "call-a", name: "read" }],
        usage: { totalTokens: 5, cost: { total: 0.01 } },
      },
    },
    {
      type: "message",
      id: "generation-b",
      parentId: null,
      timestamp: "2026-09-07T00:00:01.000Z",
      message: {
        role: "assistant",
        provider: "provider",
        model: "model",
        content: [{ type: "toolCall", id: "call-b", name: "read" }],
        usage: { totalTokens: 5, cost: { total: 0.01 } },
      },
    },
    {
      type: "message",
      id: "result-b",
      parentId: null,
      timestamp: "2026-09-07T00:00:02.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-b",
        isError: false,
        usage: { totalTokens: 0, cost: { total: 0 } },
      },
    },
  ];
  const report = toSessionReport(reduceEntries("tools", entries));
  const callA = report.tools.find((tool) => tool.id === "tool:call-a");
  const callB = report.tools.find((tool) => tool.id === "tool:call-b");

  assert.equal(callA?.status, "interrupted");
  assert.equal(callA?.usage, undefined);
  assert.equal(Object.hasOwn(callA ?? {}, "usage"), false);
  assert.deepEqual(callB?.usage, { totalTokens: 0, cost: 0 });
});

function toolSession(resultUsage: unknown): SessionEntry[] {
  return [
    {
      type: "message",
      id: "generation",
      parentId: null,
      timestamp: "2026-09-07T00:00:00.000Z",
      message: {
        role: "assistant",
        provider: "provider",
        model: "model",
        content: [{ type: "toolCall", id: "call-a", name: "read" }],
        usage: { totalTokens: 4, cost: { total: 0.004 } },
      },
    },
    {
      type: "message",
      id: "result",
      parentId: null,
      timestamp: "2026-09-07T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-a",
        isError: false,
        ...(resultUsage === undefined ? {} : { usage: resultUsage }),
      },
    },
  ];
}

test("tool usage stays absent when a result carries no valid usage record", () => {
  for (const resultUsage of [
    undefined,
    { totalTokens: 7 },
    { cost: { total: 0.007 } },
  ]) {
    const report = toSessionReport(
      reduceEntries("missing-result-usage", toolSession(resultUsage)),
    );
    const tool = report.tools.find((item) => item.id === "tool:call-a");
    const json = JSON.parse(renderJson(report)) as {
      tools: Array<Record<string, unknown>>;
    };

    assert.equal(tool?.status, "succeeded");
    assert.equal(Object.hasOwn(tool ?? {}, "usage"), false);
    assert.equal(Object.hasOwn(json.tools[0] ?? {}, "usage"), false);
    assert.deepEqual(report.usage, { totalTokens: 4, cost: 0.004 });
    assert.deepEqual(report.usageComposition?.toolResults, {
      totalTokens: 0,
      cost: 0,
    });
  }
});

test("a duplicate tool result for one call id accumulates usage once", () => {
  const entries = toolSession({ totalTokens: 4, cost: { total: 0.004 } });
  entries.push({
    type: "message",
    id: "result-duplicate",
    parentId: null,
    timestamp: "2026-09-07T00:00:02.000Z",
    message: {
      role: "toolResult",
      toolCallId: "call-a",
      isError: false,
      usage: { totalTokens: 9, cost: { total: 0.009 } },
    },
  });
  const report = toSessionReport(reduceEntries("duplicate-result", entries));

  assert.equal(report.tools.length, 1);
  assert.deepEqual(report.tools[0]?.usage, { totalTokens: 4, cost: 0.004 });
  assert.deepEqual(report.usage, { totalTokens: 8, cost: 0.008 });
  assert.deepEqual(report.usageComposition?.toolResults, {
    totalTokens: 4,
    cost: 0.004,
  });
});

test("a later duplicate result supplies usage the first result omitted", () => {
  const entries = toolSession(undefined);
  entries.push({
    type: "message",
    id: "result-duplicate",
    parentId: null,
    timestamp: "2026-09-07T00:00:02.000Z",
    message: {
      role: "toolResult",
      toolCallId: "call-a",
      isError: false,
      usage: { totalTokens: 7, cost: { total: 0.007 } },
    },
  });
  const report = toSessionReport(reduceEntries("late-result-usage", entries));

  assert.equal(report.tools.length, 1);
  assert.equal(report.tools[0]?.status, "succeeded");
  assert.deepEqual(report.tools[0]?.usage, { totalTokens: 7, cost: 0.007 });
  assert.deepEqual(report.usage, { totalTokens: 11, cost: 0.011 });
  assert.deepEqual(report.usageComposition?.toolResults, {
    totalTokens: 7,
    cost: 0.007,
  });
});

test("the first result still decides status when a later duplicate adds usage", () => {
  const entries: SessionEntry[] = [
    {
      type: "message",
      id: "generation",
      parentId: null,
      timestamp: "2026-09-07T00:00:00.000Z",
      message: {
        role: "assistant",
        provider: "provider",
        model: "model",
        content: [{ type: "toolCall", id: "call-a", name: "read" }],
        usage: { totalTokens: 4, cost: { total: 0.004 } },
      },
    },
    {
      type: "message",
      id: "result",
      parentId: null,
      timestamp: "2026-09-07T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-a",
        isError: true,
        content: "permission denied for /home/dev/first.txt",
      },
    },
    {
      type: "message",
      id: "result-duplicate",
      parentId: null,
      timestamp: "2026-09-07T00:00:02.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-a",
        isError: false,
        content: "SHOULD_NOT_REPLACE /home/dev/later.txt",
        usage: { totalTokens: 7, cost: { total: 0.007 } },
      },
    },
  ];
  const report = toSessionReport(reduceEntries("late-result-status", entries));

  assert.equal(report.tools[0]?.status, "failed");
  assert.deepEqual(report.tools[0]?.usage, { totalTokens: 7, cost: 0.007 });
  assert.deepEqual(report.usage, { totalTokens: 11, cost: 0.011 });
  assert.deepEqual(report.usageComposition?.toolResults, {
    totalTokens: 7,
    cost: 0.007,
  });
  assert.deepEqual(
    report.errors.filter((error) => error.kind === "tool-error"),
    [
      {
        id: "tool:call-a",
        timestamp: "2026-09-07T00:00:01.000Z",
        kind: "tool-error",
        confidence: "native",
        message: "permission denied for [PATH]",
      },
    ],
  );
});

test("bounds out-of-range usage instead of propagating it", () => {
  const entries = toolSession({ totalTokens: 1e308, cost: { total: 1e308 } });
  entries.push({
    type: "compaction",
    id: "compaction",
    parentId: null,
    timestamp: "2026-09-07T00:00:02.000Z",
    usage: { totalTokens: 5, cost: { total: 0.05 } },
  });
  const report = toSessionReport(reduceEntries("bounded", entries));

  assert.equal(Object.hasOwn(report.tools[0] ?? {}, "usage"), false);
  assert.deepEqual(report.usage, { totalTokens: 9, cost: 0.054 });
  assert.deepEqual(report.usageComposition?.toolResults, {
    totalTokens: 0,
    cost: 0,
  });
  assert.equal(Number.isFinite(report.usage?.cost), true);
});

test("addUsage keeps totals finite and safe when a part is out of range", () => {
  const safe = { totalTokens: Number.MAX_SAFE_INTEGER, cost: 0 };

  assert.deepEqual(addUsage(safe, { totalTokens: 1, cost: 0 }), safe);
  assert.deepEqual(
    addUsage({ totalTokens: 1, cost: 1 }, { totalTokens: 1e308, cost: 0 }),
    { totalTokens: 1, cost: 1 },
  );
  assert.equal(
    Number.isSafeInteger(
      addUsage(safe, { totalTokens: 1, cost: 0 }).totalTokens,
    ),
    true,
  );
});

function economicsFixtureReport() {
  const session = parseSessionJsonl(economicsFixture);
  return toSessionReport(
    reduceEntries(session.id, selectScope(session.entries, "marker", "tree")),
  );
}

test("retains native bucket costs and reasoning tokens through reduction", () => {
  const report = economicsFixtureReport();

  assert.deepEqual(report.generations[0]?.usage, {
    totalTokens: 30,
    cost: 0.123,
    inputTokens: 20,
    outputTokens: 8,
    cacheReadTokens: 1,
    cacheWriteTokens: 1,
    reasoningTokens: 3,
    inputCost: 0.04,
    outputCost: 0.06,
    cacheReadCost: 0.01,
    cacheWriteCost: 0.013,
  });
  assert.deepEqual(report.usage, {
    totalTokens: 41,
    cost: 0.182,
    inputTokens: 27,
    outputTokens: 12,
    cacheReadTokens: 1,
    cacheWriteTokens: 1,
    reasoningTokens: 3,
    inputCost: 0.065,
    outputCost: 0.094,
    cacheReadCost: 0.01,
    cacheWriteCost: 0.013,
  });
  assert.equal(report.usageEconomics?.cacheReuse.percent, 3.4);
  assert.equal(report.usageEconomics?.cacheReuse.denominatorTokens, 29);
  assert.equal(report.usageEconomics?.cacheReuse.coverage, "partial");
  assert.equal(report.usageEconomics?.reasoning.coverage, "partial");
});

test("keeps invalid optional economics absent and native zero known", () => {
  const invalid = toSessionReport(
    reduceEntries("invalid-economics", [
      {
        type: "message",
        id: "generation",
        parentId: null,
        timestamp: "2026-09-07T00:00:00.000Z",
        message: {
          role: "assistant",
          provider: "provider",
          model: "model",
          usage: {
            totalTokens: 0,
            cost: {
              total: 0,
              input: -1,
              output: "many",
              cacheRead: Number.POSITIVE_INFINITY,
            },
            input: -1,
            output: "many",
            cacheRead: Number.POSITIVE_INFINITY,
            reasoning: "unknown",
          },
        },
      },
    ]),
  );
  assert.equal(Object.hasOwn(invalid.usage ?? {}, "inputTokens"), false);
  assert.equal(Object.hasOwn(invalid.usage ?? {}, "inputCost"), false);
  assert.equal(Object.hasOwn(invalid.usage ?? {}, "reasoningTokens"), false);
  assert.equal(invalid.usageEconomics?.reasoning.coverage, "unavailable");

  const zero = toSessionReport(
    reduceEntries("zero-economics", [
      {
        type: "message",
        id: "generation",
        parentId: null,
        timestamp: "2026-09-07T00:00:00.000Z",
        message: {
          role: "assistant",
          provider: "provider",
          model: "model",
          usage: {
            totalTokens: 0,
            cost: {
              total: 0,
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
            },
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
          },
        },
      },
    ]),
  );
  assert.equal(zero.usage?.inputTokens, 0);
  assert.equal(zero.usage?.inputCost, 0);
  assert.equal(zero.usage?.reasoningTokens, 0);
  assert.equal(zero.usageEconomics?.reasoning.coverage, "complete");
  assert.equal(zero.usageEconomics?.cacheReuse.percent, undefined);
});

test("a sub-precision unmarked cost is empty in every grouping", () => {
  const unmarked = { totalTokens: 0, cost: 1e-13 };
  const empty = { totalTokens: 0, cost: 0 };
  const provider = {
    totalTokens: 1,
    cost: 0.1,
    costProvenance: "provider" as const,
  };
  assert.equal(
    addUsage(addUsage(unmarked, empty), provider).costProvenance,
    "provider",
  );
  assert.equal(
    addUsage(unmarked, addUsage(empty, provider)).costProvenance,
    "provider",
  );
  assert.equal(
    addUsage(addUsage(provider, empty), unmarked).costProvenance,
    "provider",
  );
});

test("recorded usage accumulates across entries in the composition", () => {
  const entry = (id: string, totalTokens: number, total: number) => ({
    type: "usage",
    id,
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    provider: "fixture",
    model: "model-a",
    usage: {
      input: totalTokens,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
    },
  });
  const session = parseSessionJsonl(
    [
      {
        type: "session",
        version: 3,
        id: "recorded-twice",
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd: "/fixture",
      },
      entry("u1", 10, 1),
      entry("u2", 5, 0.5),
    ]
      .map((line) => JSON.stringify(line))
      .join("\n"),
  );
  const report = toSessionReport(reduceEntries(session.id, session.entries));
  assert.equal(report.usageComposition?.recordedUsage?.totalTokens, 15);
  assert.equal(report.usageComposition?.recordedUsage?.cost, 1.5);
});

test("the session view splits model tokens only when no recorded usage exists", () => {
  const view = (source: string) => {
    const session = parseSessionJsonl(source);
    return sessionView(
      toSessionReport(reduceEntries(session.id, session.entries)),
    );
  };
  assert.deepEqual(
    view(compositionFixture).models.map((row) => [
      row.inputTokens,
      row.outputTokens,
      row.cacheReadTokens,
      row.cacheWriteTokens,
    ]),
    [[10, 5, 2, 1]],
  );
  assert.equal(
    view(
      readFileSync("tests/fixtures/pi/1.8.0/recorded-usage.jsonl", "utf8"),
    ).models.some((row) => row.inputTokens !== undefined),
    false,
  );
});

test("never reports a file path used as a recorded usage provider or model label", () => {
  const entry = (id: string, provider: string, model: string) => ({
    type: "usage",
    id,
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    provider,
    model,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const source = [
    {
      type: "session",
      version: 3,
      id: "labels",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/f",
    },
    entry(
      "u1",
      "/home/alice/private-client/runner",
      "C:\\Users\\alice\\m.gguf",
    ),
    entry("u2", "~/models", "anthropic/claude-x"),
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  const session = parseSessionJsonl(source);
  const json = renderJson(
    toSessionReport(reduceEntries(session.id, session.entries)),
  );
  assert.equal(json.includes("alice"), false);
  assert.equal(json.includes("anthropic/claude-x"), true);
});

test("redacts relative, padded and embedded file paths used as recorded usage labels", () => {
  const labels = [
    "../private/provider",
    "./private/local.gguf",
    "..\\private\\model",
    ".\\local.gguf",
    " /home/fictional/private/model.gguf",
    "\u0000/home/fictional/model",
    "runner (/opt/models/x)",
  ];
  const usage = {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const rows = labels.map((label, index) => ({
    type: "usage",
    id: `u${index}`,
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    provider: label,
    model: label,
    usage,
  }));
  const source = [
    {
      type: "session",
      version: 3,
      id: "rel",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/f",
    },
    ...rows,
    {
      ...rows[0],
      id: "keep",
      provider: "anthropic",
      model: "anthropic/claude-x",
    },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n");
  const session = parseSessionJsonl(source);
  const json = renderJson(
    toSessionReport(reduceEntries(session.id, session.entries)),
  );
  for (const fragment of ["private", "fictional", "local.gguf", "/opt/models"])
    assert.equal(json.includes(fragment), false, fragment);
  assert.equal(json.includes("anthropic/claude-x"), true);
});
