import {
  estimateClaudeBridgeCost,
  estimateClaudeBridgeToolResultCost,
} from "./claude-bridge-pricing.ts";
import { combineCostProvenance } from "./cost-provenance.ts";
import {
  usageFieldCoverage,
  type Compaction,
  type ErrorKind,
  type ErrorRecord,
  type Generation,
  type RecordedUsage,
  type ReducedSession,
  type SessionEntry,
  type Tool,
  type Usage,
  type UsageComposition,
} from "./events.ts";
import {
  pathLikeValue,
  REDACTED,
  redactBoundedText,
  secretLikeValue,
} from "./redact.ts";
import { roundCost } from "./rounding.ts";

const zeroUsage: Usage = { totalTokens: 0, cost: 0 };
const MAX_REPORT_LABEL_BYTES = 128;
/** Token and cost fields stay inside the safe, finite aggregate range. */
const MAX_USAGE_VALUE = Number.MAX_SAFE_INTEGER;
// Explicit allowlist: only recognisably errored/aborted/truncated stop reasons
// become error records, so an unlisted term degrades to absent (PRD-08).
const STOP_REASON_ERROR_KINDS: Readonly<Record<string, ErrorKind>> = {
  error: "generation-error",
  aborted: "generation-aborted",
  length: "generation-length",
};
const OPTIONAL_TOKEN_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;
const OPTIONAL_COST_FIELDS = [
  "inputCost",
  "outputCost",
  "cacheReadCost",
  "cacheWriteCost",
] as const;
const encoder = new TextEncoder();

export function reduceEntries(
  sessionId: string,
  entries: readonly SessionEntry[],
): ReducedSession {
  const generations: Generation[] = [];
  const recordedUsage: RecordedUsage[] = [];
  const tools: Tool[] = [];
  const compactions: Compaction[] = [];
  const errors: ErrorRecord[] = [];
  const toolsByCallId = new Map<string, Tool>();
  const statusResolvedToolCalls = new Set<string>();
  const usageCountedToolCalls = new Set<string>();
  let usage = { ...zeroUsage };
  const composition: UsageComposition = {
    generations: { ...zeroUsage },
    toolResults: { ...zeroUsage },
    compactions: { ...zeroUsage },
    branchSummaries: { ...zeroUsage },
  };

  for (const entry of entries) {
    if (entry.type === "usage") {
      const observed = readUsage(entry.usage, entry);
      recordedUsage.push({
        id: entry.id,
        timestamp: entry.timestamp,
        provider: reportLabel(entry.provider, "unknown"),
        model: reportLabel(entry.model, "unknown"),
        ...(observed === undefined ? {} : { usage: observed }),
      });
      if (observed !== undefined) {
        usage = addUsage(usage, observed);
        composition.recordedUsage = addUsage(
          composition.recordedUsage === undefined
            ? zeroUsage
            : composition.recordedUsage,
          observed,
        );
      }
    }
    if (entry.type === "message" && isRecord(entry.message)) {
      const message = entry.message;
      if (message.role === "assistant") {
        const generationUsage = readUsage(message.usage, message) ?? {
          ...zeroUsage,
        };
        const generation = {
          id: `generation:${entry.id}`,
          timestamp: entry.timestamp,
          provider: reportLabel(message.provider, "unknown"),
          model: reportLabel(message.model, "unknown"),
          usage: generationUsage,
        };
        generations.push(generation);
        usage = addUsage(usage, generationUsage);
        composition.generations = addUsage(
          composition.generations,
          generationUsage,
        );
        const generationError = readGenerationError(message);
        if (generationError !== undefined) {
          errors.push({
            id: generation.id,
            timestamp: entry.timestamp,
            kind: generationError.kind,
            confidence: "native",
            // The bounded redacted message is the only persisted text that may
            // leave the reducer; an unusable message stays omitted.
            ...(generationError.message === undefined
              ? {}
              : { message: generationError.message }),
          });
        }
        for (const call of toolCalls(message.content)) {
          const tool: Tool = {
            id: `tool:${call.id}`,
            timestamp: entry.timestamp,
            name: reportLabel(call.name, "unknown"),
            status: "interrupted",
          };
          tools.push(tool);
          toolsByCallId.set(call.id, tool);
        }
      } else if (message.role === "toolResult") {
        const callId =
          typeof message.toolCallId === "string" ? message.toolCallId : "";
        const tool = toolsByCallId.get(callId);
        // The first result wins status and error classification for a call id,
        // so a duplicate result never overwrites the resolved tool.
        if (tool !== undefined && !statusResolvedToolCalls.has(callId)) {
          statusResolvedToolCalls.add(callId);
          tool.status = message.isError === true ? "failed" : "succeeded";
          if (message.isError === true) {
            const toolErrorMessage = readToolResultMessage(message.content);
            errors.push({
              id: tool.id,
              timestamp: entry.timestamp,
              kind: "tool-error",
              confidence: "native",
              ...(toolErrorMessage === undefined
                ? {}
                : { message: toolErrorMessage }),
            });
          }
        }
        // Usage comes from the first result that observed it and is counted once
        // per call id, so a usage-less first result never discards a later
        // observed value and a duplicate never double counts.
        const observedUsage = readUsage(message.usage);
        const resultUsage =
          observedUsage === undefined
            ? undefined
            : estimateClaudeBridgeToolResultCost(observedUsage, message);
        if (
          tool !== undefined &&
          resultUsage !== undefined &&
          !usageCountedToolCalls.has(callId)
        ) {
          usageCountedToolCalls.add(callId);
          tool.usage = resultUsage;
          usage = addUsage(usage, resultUsage);
          composition.toolResults = addUsage(
            composition.toolResults,
            resultUsage,
          );
        }
      }
    }
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      const compactionUsage = readUsage(entry.usage) ?? { ...zeroUsage };
      compactions.push({
        id: `compaction:${entry.id}`,
        timestamp: entry.timestamp,
        kind: entry.type === "branch_summary" ? "branch_summary" : "compaction",
        usage: compactionUsage,
      });
      usage = addUsage(usage, compactionUsage);
      // Branch summaries stay in `compactions` for ledger/count consumers, but
      // the composition keeps their usage distinct from compaction usage.
      if (entry.type === "branch_summary") {
        composition.branchSummaries = addUsage(
          composition.branchSummaries,
          compactionUsage,
        );
      } else {
        composition.compactions = addUsage(
          composition.compactions,
          compactionUsage,
        );
      }
    }
  }

  return {
    sessionId,
    usage,
    usageComposition: composition,
    usageFieldCoverage: usageFieldCoverage([
      ...generations.map((generation) => generation.usage),
      ...recordedUsage.map((entry) => entry.usage),
      ...tools.map((tool) => tool.usage),
      ...compactions.map((compaction) => compaction.usage),
    ]),
    generations,
    ...(recordedUsage.length === 0 ? {} : { recordedUsage }),
    tools,
    compactions,
    errors,
  };
}

function readGenerationError(
  message: Record<string, unknown>,
): { kind: ErrorKind; message?: string } | undefined {
  const stopReason = message.stopReason;
  // Only a bounded classification leaves this function; the raw persisted stop
  // reason is never copied into the report (PRD-08). The optional message is
  // the persisted assistant `errorMessage`, bounded and redacted.
  if (
    typeof stopReason !== "string" ||
    !Object.hasOwn(STOP_REASON_ERROR_KINDS, stopReason)
  ) {
    return undefined;
  }
  const text = redactBoundedText(message.errorMessage);
  return {
    kind: STOP_REASON_ERROR_KINDS[stopReason],
    ...(text === undefined ? {} : { message: text }),
  };
}

/**
 * Reads only text-bearing tool-result content. Images and other structured
 * blocks are ignored before the shared bounded redactor runs.
 */
function readToolResultMessage(value: unknown): string | undefined {
  const text =
    typeof value === "string"
      ? value
      : Array.isArray(value)
        ? value
            .flatMap((item) =>
              isRecord(item) &&
              item.type === "text" &&
              typeof item.text === "string"
                ? [item.text]
                : [],
            )
            .join(" ")
        : undefined;
  return redactBoundedText(text);
}

/**
 * Adds bounded usage parts. A part with out-of-range fields, or a sum that
 * leaves the safe range, contributes nothing so totals never reach a
 * non-finite or unsafe number. Optional fields stay absent unless at least
 * one input observed them, so unknown never becomes a fabricated zero.
 */
export function addUsage(left: Usage, right: Usage): Usage {
  if (!isBoundedUsage(right)) return left;
  const totalTokens = left.totalTokens + right.totalTokens;
  const cost = roundCost(left.cost + right.cost);
  const optionalTokens = sumOptionalTokens(left, right);
  const optionalCosts = sumOptionalCosts(left, right);
  if (
    !isBoundedTokens(totalTokens) ||
    !isBoundedCost(cost) ||
    !isBoundedOptionalFields({ ...optionalTokens, ...optionalCosts })
  ) {
    return left;
  }
  const costProvenance = combineCostProvenance(left, right);
  return {
    totalTokens,
    cost,
    ...(costProvenance === undefined ? {} : { costProvenance }),
    ...optionalTokens,
    ...optionalCosts,
  };
}
/**
 * A missing, malformed, or out-of-range usage record stays absent so unknown
 * never becomes a fabricated zero. Exported so canonical presence checks share
 * the exact reducer validation (spec §7.2 gate 8). With an `owner` (the turn
 * or usage entry), a zero-cost claude-bridge turn is priced (ADR 0030).
 */
export function readUsage(
  value: unknown,
  owner?: Record<string, unknown>,
): Usage | undefined {
  if (!isRecord(value) || !isRecord(value.cost)) return undefined;
  if (!isBoundedTokens(value.totalTokens) || !isBoundedCost(value.cost.total)) {
    return undefined;
  }
  const costProvenance = readCostProvenance(value.cost.totalFromProvider);
  const usage: Usage = {
    totalTokens: value.totalTokens,
    cost: value.cost.total,
    ...(costProvenance === undefined ? {} : { costProvenance }),
    ...readOptionalTokens(value),
    ...readOptionalCosts(value.cost),
  };
  return owner === undefined ? usage : estimateClaudeBridgeCost(usage, owner);
}

function readCostProvenance(
  value: unknown,
): Usage["costProvenance"] | undefined {
  if (value === true) return "provider";
  if (value === false) return "catalog-estimate";
  return undefined;
}
function isBoundedUsage(usage: Usage): boolean {
  return (
    isBoundedTokens(usage.totalTokens) &&
    isBoundedCost(usage.cost) &&
    isBoundedOptionalFields(usage)
  );
}

function isBoundedOptionalFields(usage: Partial<Usage>): boolean {
  return (
    OPTIONAL_TOKEN_FIELDS.every((field) => {
      const value = usage[field];
      return value === undefined || isBoundedTokens(value);
    }) &&
    OPTIONAL_COST_FIELDS.every((field) => {
      const value = usage[field];
      return value === undefined || isBoundedCost(value);
    })
  );
}

function isBoundedTokens(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedCost(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_USAGE_VALUE
  );
}

function sumOptionalTokens(left: Usage, right: Usage): Partial<Usage> {
  const summed: Partial<Usage> = {};
  for (const field of OPTIONAL_TOKEN_FIELDS) {
    const leftValue = left[field];
    const rightValue = right[field];
    if (leftValue === undefined && rightValue === undefined) continue;
    summed[field] = (leftValue ?? 0) + (rightValue ?? 0);
  }
  return summed;
}

function sumOptionalCosts(left: Usage, right: Usage): Partial<Usage> {
  const summed: Partial<Usage> = {};
  for (const field of OPTIONAL_COST_FIELDS) {
    const leftValue = left[field];
    const rightValue = right[field];
    if (leftValue === undefined && rightValue === undefined) continue;
    summed[field] = roundCost((leftValue ?? 0) + (rightValue ?? 0));
  }
  return summed;
}

function readOptionalTokens(value: Record<string, unknown>): Partial<Usage> {
  const tokens: Partial<Usage> = {};
  const input = boundedToken(value.input);
  if (input !== undefined) tokens.inputTokens = input;
  const output = boundedToken(value.output);
  if (output !== undefined) tokens.outputTokens = output;
  const cacheRead = boundedToken(value.cacheRead);
  if (cacheRead !== undefined) tokens.cacheReadTokens = cacheRead;
  const cacheWrite = boundedToken(value.cacheWrite);
  if (cacheWrite !== undefined) tokens.cacheWriteTokens = cacheWrite;
  const reasoning = boundedToken(value.reasoning);
  if (reasoning !== undefined) tokens.reasoningTokens = reasoning;
  return tokens;
}

function readOptionalCosts(value: Record<string, unknown>): Partial<Usage> {
  const costs: Partial<Usage> = {};
  const input = boundedCost(value.input);
  if (input !== undefined) costs.inputCost = input;
  const output = boundedCost(value.output);
  if (output !== undefined) costs.outputCost = output;
  const cacheRead = boundedCost(value.cacheRead);
  if (cacheRead !== undefined) costs.cacheReadCost = cacheRead;
  const cacheWrite = boundedCost(value.cacheWrite);
  if (cacheWrite !== undefined) costs.cacheWriteCost = cacheWrite;
  return costs;
}

function boundedToken(value: unknown): number | undefined {
  return isBoundedTokens(value) ? value : undefined;
}

function boundedCost(value: unknown): number | undefined {
  return isBoundedCost(value) ? value : undefined;
}

function toolCalls(value: unknown): { id: string; name: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) =>
    isRecord(item) &&
    item.type === "toolCall" &&
    typeof item.id === "string" &&
    typeof item.name === "string"
      ? [{ id: item.id, name: item.name }]
      : [],
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function reportLabel(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  if (
    encoder.encode(value).byteLength > MAX_REPORT_LABEL_BYTES ||
    secretLikeValue(value) ||
    // A local model served from a file path must not put that path in a report.
    pathLikeValue(value)
  ) {
    return REDACTED;
  }
  return value;
}
