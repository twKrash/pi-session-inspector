import assert from "node:assert/strict";
import { test } from "node:test";

import { calculateCost } from "@earendil-works/pi-ai";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";

import {
  CLAUDE_BRIDGE_PRICES,
  estimateClaudeBridgeCost,
  estimateClaudeBridgeRunCost,
} from "../../src/core/claude-bridge-pricing.ts";
import type { SessionEntry, Usage } from "../../src/core/events.ts";
import { reduceEntries } from "../../src/core/reduce.ts";

const catalog = Object.values(ANTHROPIC_MODELS).filter(
  (model) => !/-20\d{6}$/.test(model.id),
);

type Buckets = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

function zeroCostUsage(tokens: Buckets): Usage {
  return {
    totalTokens:
      tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite,
    cost: 0,
    costProvenance: "catalog-estimate",
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    cacheReadTokens: tokens.cacheRead,
    cacheWriteTokens: tokens.cacheWrite,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  };
}

test("price table matches the pi-ai anthropic catalog", () => {
  const expected = Object.fromEntries(
    catalog.map(({ id, cost }) => [
      id,
      {
        input: cost.input,
        output: cost.output,
        cacheRead: cost.cacheRead,
        cacheWrite: cost.cacheWrite,
        ...(cost.tiers === undefined ? {} : { tiers: cost.tiers }),
      },
    ]),
  );
  assert.deepEqual(
    CLAUDE_BRIDGE_PRICES,
    expected,
    `Update src/core/claude-bridge-pricing.ts to:\n${JSON.stringify(expected, null, 2)}`,
  );
});

test("estimate equals pi-ai calculateCost for every catalog model", () => {
  const samples: Buckets[] = [
    { input: 2, output: 497, cacheRead: 55_093, cacheWrite: 4_844 },
    { input: 100_000, output: 10, cacheRead: 0, cacheWrite: 0 },
    { input: 100_001, output: 10, cacheRead: 0, cacheWrite: 0 },
    { input: 40_000, output: 10, cacheRead: 40_000, cacheWrite: 30_000 },
  ];
  for (const model of catalog) {
    for (const tokens of samples) {
      const estimated = estimateClaudeBridgeCost(zeroCostUsage(tokens), {
        provider: "claude-bridge",
        model: model.id,
      });
      const piUsage = {
        ...tokens,
        totalTokens: 0,
        cost: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
        },
      };
      const expected = calculateCost(model, piUsage);
      const label = `${model.id} ${JSON.stringify(tokens)}`;
      assert.ok(Math.abs(estimated.cost - expected.total) < 1e-12, label);
      assert.ok(
        Math.abs((estimated.inputCost ?? -1) - expected.input) < 1e-12,
        label,
      );
      assert.ok(
        Math.abs((estimated.outputCost ?? -1) - expected.output) < 1e-12,
        label,
      );
      assert.ok(
        Math.abs((estimated.cacheReadCost ?? -1) - expected.cacheRead) < 1e-12,
        label,
      );
      assert.ok(
        Math.abs((estimated.cacheWriteCost ?? -1) - expected.cacheWrite) <
          1e-12,
        label,
      );
      assert.equal(estimated.costProvenance, "catalog-estimate", label);
    }
  }
});

test("leaves non-bridge, priced, unknown-model and empty usage unchanged", () => {
  const base = zeroCostUsage({
    input: 10,
    output: 10,
    cacheRead: 10,
    cacheWrite: 10,
  });
  const bridge = { provider: "claude-bridge", model: "claude-opus-5-5" };
  const withoutBucket = (
    [
      "inputTokens",
      "outputTokens",
      "cacheReadTokens",
      "cacheWriteTokens",
    ] as const
  ).map((field): Usage => ({ ...base, [field]: undefined }));
  const cases: [Usage, Record<string, unknown>][] = [
    [base, { provider: "anthropic", model: "claude-opus-5-5" }],
    [{ ...base, cost: 0.5, costProvenance: "provider" }, bridge],
    [base, { provider: "claude-bridge", model: "claude-mythos-5-1" }],
    [base, { provider: "claude-bridge", model: 42 }],
    ...["constructor", "toString", "__proto__"].map(
      (model): [Usage, Record<string, unknown>] => [
        base,
        { provider: "claude-bridge", model },
      ],
    ),
    [{ ...base, totalTokens: 0 }, bridge],
    ...withoutBucket.map((usage): [Usage, Record<string, unknown>] => [
      usage,
      bridge,
    ]),
  ];
  for (const [usage, owner] of cases) {
    assert.equal(estimateClaudeBridgeCost(usage, owner), usage);
  }
});

/** A foreground `subagent` call whose result carries Pi's child usage sum. */
function subagentToolResult(
  toolName: string,
  models: unknown[],
): SessionEntry[] {
  return [
    {
      type: "message",
      id: "call",
      parentId: null,
      timestamp: "2026-12-11T08:50:00.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: toolName }],
      },
    },
    {
      type: "message",
      id: "result",
      parentId: "call",
      timestamp: "2026-12-11T08:50:30.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName,
        isError: false,
        content: [],
        // Shape observed on a real pi-subagents 0.90.0 foreground run.
        details: {
          mode: "single",
          results: models.map((model) => ({ agent: "scout", model })),
        },
        usage: {
          input: 2,
          output: 4,
          cacheRead: 0,
          cacheWrite: 13_735,
          totalTokens: 13_741,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
          },
        },
      },
    },
  ] as unknown as SessionEntry[];
}

test("prices a claude-bridge subagent tool result's child usage in native totals", () => {
  // sonnet-5-5: $2 input, $10 output, $2.5 cache write per 1M.
  const expected = (2 * 2 + 4 * 10 + 13_735 * 2.5) / 1e6;
  for (const models of [
    ["claude-bridge/claude-sonnet-5-5:low"],
    ["claude-bridge/claude-sonnet-5-5", "claude-bridge/claude-sonnet-5-5"],
  ]) {
    const reduced = reduceEntries("s", subagentToolResult("subagent", models));
    assert.equal(reduced.tools[0]?.usage?.cost, expected, String(models));
    assert.equal(reduced.tools[0]?.usage?.costProvenance, "catalog-estimate");
    assert.equal(reduced.usage.cost, expected);
    assert.equal(reduced.usage.totalTokens, 13_741);
  }
  for (const [toolName, models] of [
    [
      "subagent",
      ["claude-bridge/claude-sonnet-5-5", "claude-bridge/claude-opus-5-5"],
    ],
    ["subagent", ["claude-bridge/claude-sonnet-5-5", undefined]],
    ["subagent", ["claude-bridge/claude-haiku-5-5"]],
    ["subagent", ["openai/gpt-6.1-sol"]],
    ["subagent", []],
    ["other_tool", ["claude-bridge/claude-sonnet-5-5"]],
  ] as const) {
    const reduced = reduceEntries(
      "s",
      subagentToolResult(toolName, [...models]),
    );
    assert.equal(reduced.usage.cost, 0, `${toolName} ${String(models)}`);
    assert.equal(reduced.usage.totalTokens, 13_741);
  }
});

test("prices a subagent run summary by its claude-bridge model label", () => {
  const tokens = {
    input: 58,
    output: 20_501,
    cacheRead: 1_116_586,
    cacheWrite: 57_694,
  };
  // opus-5-5: $4 input, $20 output, $0.2 cache read, $5 cache write per 1M.
  const expected = (58 * 4 + 20_501 * 20 + 1_116_586 * 0.2 + 57_694 * 5) / 1e6;
  for (const model of [
    "claude-bridge/claude-opus-5-5:high",
    "claude-bridge/claude-opus-5-5",
  ]) {
    const cost = estimateClaudeBridgeRunCost(tokens, model);
    assert.ok(Math.abs((cost ?? -1) - expected) < 1e-12, model);
  }
  for (const model of [
    // A sum over turns cannot pick the per-request tier.
    "claude-bridge/claude-haiku-5-5",
    "anthropic/claude-opus-5-5",
    "claude-bridge/claude-mythos-5-1",
    "claude-bridge/constructor",
    "claude-opus-5-5",
    42,
    undefined,
  ]) {
    assert.equal(estimateClaudeBridgeRunCost(tokens, model), undefined);
  }
});
