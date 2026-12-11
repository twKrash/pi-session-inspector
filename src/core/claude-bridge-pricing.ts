import type { Usage } from "./events.ts";

/**
 * API-equivalent prices for pi-claude-bridge turns (ADR 0030), in USD per 1M
 * tokens. The bridge registers zero prices, so Pi persists \$0 for every turn.
 * Copied from the pi-ai 1.9.0 anthropic catalog; tests/unit/claude-bridge-pricing.test.ts
 * fails when the pinned pi-ai devDependency disagrees and prints the table to paste.
 */
type ClaudeBridgeRates = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
};
export type ClaudeBridgePrice = ClaudeBridgeRates & {
  readonly tiers?: readonly (ClaudeBridgeRates & {
    readonly inputTokensAbove: number;
  })[];
};

export const CLAUDE_BRIDGE_PRICES: Readonly<Record<string, ClaudeBridgePrice>> =
  {
    "claude-fable-5": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
    "claude-fable-5-1": {
      input: 10,
      output: 50,
      cacheRead: 0.25,
      cacheWrite: 12.5,
    },
    "claude-fable-5-2": {
      input: 8,
      output: 40,
      cacheRead: 0.2,
      cacheWrite: 10,
    },
    "claude-haiku-4-5": {
      input: 1,
      output: 5,
      cacheRead: 0.1,
      cacheWrite: 1.25,
    },
    "claude-haiku-5-5": {
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
      tiers: [
        {
          inputTokensAbove: 100000,
          input: 0.5,
          output: 2.5,
          cacheRead: 0.05,
          cacheWrite: 0.625,
        },
      ],
    },
    "claude-opus-4-5": {
      input: 5,
      output: 25,
      cacheRead: 0.5,
      cacheWrite: 6.25,
    },
    "claude-opus-4-6": {
      input: 5,
      output: 25,
      cacheRead: 0.5,
      cacheWrite: 6.25,
    },
    "claude-opus-4-7": {
      input: 5,
      output: 25,
      cacheRead: 0.5,
      cacheWrite: 6.25,
    },
    "claude-opus-4-8": {
      input: 5,
      output: 25,
      cacheRead: 0.5,
      cacheWrite: 6.25,
    },
    "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-sonnet-4-6": {
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    },
    "claude-sonnet-5": {
      input: 2,
      output: 10,
      cacheRead: 0.2,
      cacheWrite: 2.5,
    },
    "claude-sonnet-5-5": {
      input: 2,
      output: 10,
      cacheRead: 0.1,
      cacheWrite: 2.5,
    },
  };

const PER_TOKEN = 1 / 1_000_000;

/**
 * Prices a claude-bridge turn persisted with zero cost, mirroring pi-ai
 * `calculateCost`. Any other usage is returned unchanged (same reference).
 * shortcut: all cache writes use the 5-minute rate because the bridge does not
 * persist the 1-hour split; upgrade if it starts persisting cacheWrite1h.
 */
export function estimateClaudeBridgeCost(
  usage: Usage,
  owner: Record<string, unknown>,
): Usage {
  const price = priceFor(owner);
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } =
    usage;
  if (
    price === undefined ||
    usage.cost !== 0 ||
    usage.totalTokens === 0 ||
    inputTokens === undefined ||
    outputTokens === undefined ||
    cacheReadTokens === undefined ||
    cacheWriteTokens === undefined
  ) {
    return usage;
  }
  const rates = tierRates(
    price,
    inputTokens + cacheReadTokens + cacheWriteTokens,
  );
  const inputCost = rates.input * inputTokens * PER_TOKEN;
  const outputCost = rates.output * outputTokens * PER_TOKEN;
  const cacheReadCost = rates.cacheRead * cacheReadTokens * PER_TOKEN;
  const cacheWriteCost = rates.cacheWrite * cacheWriteTokens * PER_TOKEN;
  return {
    ...usage,
    cost: inputCost + outputCost + cacheReadCost + cacheWriteCost,
    costProvenance: "catalog-estimate",
    inputCost,
    outputCost,
    cacheReadCost,
    cacheWriteCost,
  };
}

export type ClaudeBridgeTokens = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

/**
 * Prices a pi-subagents run summary whose model label is
 * `claude-bridge/<id>[:thinking]`. Tiered models return `undefined`: a sum over
 * a run's turns cannot pick the per-request tier.
 */
export function estimateClaudeBridgeRunCost(
  tokens: ClaudeBridgeTokens,
  model: unknown,
): number | undefined {
  const price = priceFor(labelOwner(model));
  if (price === undefined || price.tiers !== undefined) return undefined;
  return (
    (price.input * tokens.input +
      price.output * tokens.output +
      price.cacheRead * tokens.cacheRead +
      price.cacheWrite * tokens.cacheWrite) *
    PER_TOKEN
  );
}

/** Child results read for one shared label; more stays unpriced. */
const MAX_LABELLED_RESULTS = 256;

/**
 * Prices the zero-cost usage Pi persists on a pi-subagents `subagent` tool
 * result (the sum of its foreground children) when every `details.results[]`
 * child carries the same `claude-bridge/<id>[:thinking]` label. Tiered models
 * stay unpriced, as for run summaries; any other usage is returned unchanged.
 */
export function estimateClaudeBridgeToolResultCost(
  usage: Usage,
  message: Record<string, unknown>,
): Usage {
  const owner = labelOwner(
    message.toolName === "subagent"
      ? sharedResultModel(message.details)
      : undefined,
  );
  const price = priceFor(owner);
  return price === undefined || price.tiers !== undefined
    ? usage
    : estimateClaudeBridgeCost(usage, owner);
}

/** The one `model` every `details.results[]` child shares, else undefined. */
function sharedResultModel(details: unknown): string | undefined {
  const results = isRecord(details) ? details.results : undefined;
  if (
    !Array.isArray(results) ||
    results.length === 0 ||
    results.length > MAX_LABELLED_RESULTS
  ) {
    return undefined;
  }
  const models = new Set(
    results.map((result: unknown) =>
      isRecord(result) ? result.model : undefined,
    ),
  );
  const [model] = models;
  return models.size === 1 && typeof model === "string" ? model : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The owner a `claude-bridge/<id>[:thinking]` producer label names. */
function labelOwner(label: unknown): Record<string, unknown> {
  const id =
    typeof label === "string"
      ? /^claude-bridge\/([^:]+)(?::[^:]*)?$/.exec(label)?.[1]
      : undefined;
  return { provider: "claude-bridge", model: id };
}

function priceFor(
  owner: Record<string, unknown>,
): ClaudeBridgePrice | undefined {
  // Own keys only: a model named like an Object.prototype member is unknown.
  return owner.provider === "claude-bridge" &&
    typeof owner.model === "string" &&
    Object.hasOwn(CLAUDE_BRIDGE_PRICES, owner.model)
    ? CLAUDE_BRIDGE_PRICES[owner.model]
    : undefined;
}

// shortcut: tiers are assumed ascending by threshold, as pi-ai lists them; the
// catalog parity test covers every tier boundary in the table.
function tierRates(
  price: ClaudeBridgePrice,
  promptTokens: number,
): ClaudeBridgeRates {
  const tier = price.tiers?.findLast(
    ({ inputTokensAbove }) => promptTokens > inputTokensAbove,
  );
  return tier === undefined ? price : tier;
}
