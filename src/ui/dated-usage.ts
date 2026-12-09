import type {
  CanonicalSession,
  CanonicalUsageLine,
} from "../core/canonical.ts";
import { foldCostProvenance } from "../core/cost-provenance.ts";
import {
  type Usage,
  type UsageCoverageState,
  type UsageFieldCoverageMap,
  usageFieldCoverage,
} from "../core/events.ts";

export type OptionalUsageFields = Pick<
  Usage,
  | "inputTokens"
  | "outputTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens"
  | "reasoningTokens"
  | "inputCost"
  | "outputCost"
  | "cacheReadCost"
  | "cacheWriteCost"
>;
export type SafeUsage = Pick<Usage, "totalTokens" | "cost" | "costProvenance"> &
  OptionalUsageFields;
export type DateUsageRow = {
  date: string;
  totalTokens: number;
  cost: number;
  generations: number;
  tools: number;
  errors: number;
  composition: {
    generations: SafeUsage;
    toolResults: SafeUsage;
    compactions: SafeUsage;
    branchSummaries: SafeUsage;
    recordedUsage?: SafeUsage;
  };
} & OptionalUsageFields &
  Pick<Usage, "costProvenance"> &
  UsageCoverageCarrier;
export type DatedModelRow = {
  date: string;
  provider: string;
  model: string;
  generations: number;
  totalTokens: number;
  cost: number;
} & Pick<Usage, "costProvenance">;

export const MAX_DATED_DATES = 366;
export const MAX_MODELS_PER_DATE = 64;
const COMPOSITION_PART: Readonly<
  Record<
    CanonicalUsageLine["bucket"],
    keyof DateUsageRow["composition"] | undefined
  >
> = {
  generation: "generations",
  "tool-result": "toolResults",
  compaction: "compactions",
  "branch-summary": "branchSummaries",
  "recorded-usage": "recordedUsage",
  "child-run": undefined,
};
export const OPTIONAL_USAGE_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "inputCost",
  "outputCost",
  "cacheReadCost",
  "cacheWriteCost",
] as const;

/** Internal, non-serialized evidence carried alongside one dated row. */
const USAGE_FIELD_COVERAGE = Symbol("usageFieldCoverage");
export type UsageCoverageCarrier = {
  [USAGE_FIELD_COVERAGE]?: UsageFieldCoverageMap;
};

export function usageFieldCoverageOf(
  row: UsageCoverageCarrier | undefined,
): UsageFieldCoverageMap | undefined {
  return row?.[USAGE_FIELD_COVERAGE];
}

export function attachUsageFieldCoverage<T extends object>(
  row: T,
  coverage: UsageFieldCoverageMap,
): T & UsageCoverageCarrier {
  Object.defineProperty(row, USAGE_FIELD_COVERAGE, {
    configurable: true,
    value: coverage,
    writable: true,
  });
  return row as T & UsageCoverageCarrier;
}

function coverageState(
  owners: number,
  ownersWithValue: number,
): UsageCoverageState {
  return ownersWithValue === 0
    ? "unavailable"
    : ownersWithValue === owners
      ? "complete"
      : "partial";
}

/** Sums independent owner evidence; counts make this fold associative. */
export function mergeUsageFieldCoverage(
  parts: readonly (UsageFieldCoverageMap | undefined)[],
): UsageFieldCoverageMap {
  return Object.fromEntries(
    OPTIONAL_USAGE_FIELDS.map((field) => {
      let owners = 0;
      let ownersWithValue = 0;
      for (const part of parts) {
        const fieldCoverage = part?.[field];
        if (fieldCoverage === undefined) continue;
        owners += fieldCoverage.owners;
        ownersWithValue += fieldCoverage.ownersWithValue;
      }
      return [
        field,
        {
          state: coverageState(owners, ownersWithValue),
          owners,
          ownersWithValue,
        },
      ];
    }),
  ) as UsageFieldCoverageMap;
}

const zero = (): SafeUsage => ({ totalTokens: 0, cost: 0 });
// The canonical builder and the reducer both round costs at this precision, so
// a per-date sum can equal the report's own total exactly (spec §5.6).
const round = (value: number): number =>
  Math.round(value * 1_000_000_000_000) / 1_000_000_000_000;
const dayOf = (timestamp: unknown): string | undefined => {
  if (typeof timestamp !== "string") return undefined;
  const date = timestamp.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
};

/**
 * THE dated projection (spec §5.4, R19): every per-date figure comes from the
 * builder's own attribution. Line dates are grouped by bucket; `dateByOwner`
 * makes the model rows share the very same decision, so a generation can never
 * appear in one projection and not the other. Observation counters
 * (`generations`/`tools`/`errors`) describe activity, not spend.
 */
export function sessionDatedUsage(session: CanonicalSession): {
  dates: DateUsageRow[];
  models: DatedModelRow[];
  truncated: boolean;
  modelsTruncated: boolean;
} {
  const byDate = new Map<string, DateUsageRow>();
  const rowFor = (date: string): DateUsageRow => {
    const existing =
      byDate.get(date) ??
      attachUsageFieldCoverage(
        {
          date,
          totalTokens: 0,
          cost: 0,
          generations: 0,
          tools: 0,
          errors: 0,
          composition: {
            generations: zero(),
            toolResults: zero(),
            compactions: zero(),
            branchSummaries: zero(),
          },
        },
        usageFieldCoverage([]),
      );
    byDate.set(date, existing);
    return existing;
  };
  const addUsage = (
    row: DateUsageRow,
    usage: Usage,
    part: keyof DateUsageRow["composition"],
  ): void => {
    const existing = row.composition[part];
    const component = existing === undefined ? zero() : existing;
    row.composition[part] = component;
    foldCostProvenance(row, usage);
    foldCostProvenance(component, usage);
    component.totalTokens += usage.totalTokens;
    component.cost = round(component.cost + usage.cost);
    row.totalTokens += usage.totalTokens;
    row.cost = round(row.cost + usage.cost);
    for (const field of OPTIONAL_USAGE_FIELDS) {
      const value = usage[field];
      if (value === undefined) continue;
      const add = (current: number | undefined): number => {
        const next = (current ?? 0) + value;
        return field.endsWith("Cost") ? round(next) : next;
      };
      row[field] = add(row[field]);
      component[field] = add(component[field]);
    }
    attachUsageFieldCoverage(
      row,
      mergeUsageFieldCoverage([
        usageFieldCoverageOf(row),
        usageFieldCoverage([usage]),
      ]),
    );
  };
  const dateByOwner = new Map<string, string>();
  let unattributed = false;
  let nativeLines = 0;
  // Canonical field coverage counts every native owner, including owners whose
  // usage record is absent. Keep those owner facts dated even though no line
  // can carry their value.
  const nativeUsageOwnerIds = new Set(
    session.usage.lines
      .filter(
        (line) => line.domain === "native-session" && line.contributesToSession,
      )
      .map((line) => line.ownerId),
  );
  const addMissingOwner = (ownerId: string, timestamp: string): void => {
    if (nativeUsageOwnerIds.has(ownerId)) return;
    const date = dayOf(timestamp);
    if (date === undefined) {
      unattributed = true;
      return;
    }
    const row = rowFor(date);
    attachUsageFieldCoverage(
      row,
      mergeUsageFieldCoverage([
        usageFieldCoverageOf(row),
        usageFieldCoverage([undefined]),
      ]),
    );
  };
  // An overflowed aggregate publishes no total, so its bounded lines are never
  // summed here either (`unavailable != 0`); they only make the window partial
  // below instead of being dated as a fabricated zero row.
  const publishable = session.usage.state === "known";
  for (const line of session.usage.lines) {
    // Child runs are a breakdown of this session's tool-result usage and are
    // never added to a native date row.
    if (line.domain !== "native-session") continue;
    nativeLines += 1;
    if (!publishable) continue;
    const date =
      line.attributedAt.state === "known"
        ? dayOf(line.attributedAt.at)
        : undefined;
    if (date === undefined) {
      unattributed = true;
      continue;
    }
    dateByOwner.set(line.ownerId, date);
    const part = COMPOSITION_PART[line.bucket];
    if (part !== undefined) addUsage(rowFor(date), line.usage, part);
  }
  for (const generation of session.generations) {
    addMissingOwner(generation.id, generation.timestamp);
    const date = dayOf(generation.timestamp);
    if (date !== undefined) rowFor(date).generations += 1;
  }
  for (const tool of session.tools) {
    addMissingOwner(tool.id, tool.timestamp);
    const date = dayOf(tool.timestamp);
    if (date !== undefined) rowFor(date).tools += 1;
  }
  for (const compaction of session.compactions) {
    addMissingOwner(compaction.id, compaction.timestamp);
  }
  for (const recorded of session.recordedUsage === undefined
    ? []
    : session.recordedUsage) {
    addMissingOwner(`recorded:${recorded.id}`, recorded.timestamp);
  }
  for (const error of session.errors) {
    const date = dayOf(error.timestamp);
    if (date !== undefined) rowFor(date).errors += 1;
  }
  const byModel = new Map<string, DatedModelRow>();
  const perDate = new Map<string, Set<string>>();
  let modelsTruncated = false;
  const addModel = (
    ownerId: string,
    provider: string,
    model: string,
    usage: Usage,
    generations: number,
  ) => {
    const date = dateByOwner.get(ownerId);
    if (date === undefined) return;
    const key = `${date}\u0000${provider}\u0000${model}`;
    const seen = perDate.get(date) ?? new Set<string>();
    if (!seen.has(key)) {
      if (seen.size >= MAX_MODELS_PER_DATE) {
        modelsTruncated = true;
        return;
      }
      seen.add(key);
      perDate.set(date, seen);
    }
    const row = byModel.get(key) ?? {
      date,
      provider,
      model,
      generations: 0,
      totalTokens: 0,
      cost: 0,
    };
    row.generations += generations;
    foldCostProvenance(row, usage);
    row.totalTokens += usage.totalTokens;
    row.cost = round(row.cost + usage.cost);
    byModel.set(key, row);
  };
  for (const generation of session.generations) {
    addModel(
      generation.id,
      generation.provider,
      generation.model,
      generation.usage,
      1,
    );
  }
  for (const recorded of session.recordedUsage === undefined
    ? []
    : session.recordedUsage) {
    if (recorded.usage !== undefined) {
      addModel(
        `recorded:${recorded.id}`,
        recorded.provider,
        recorded.model,
        recorded.usage,
        0,
      );
    }
  }
  const all = [...byDate.keys()].sort();
  const capped = all.length > MAX_DATED_DATES;
  // An unavailable summary with native lines means spend exists that this
  // window cannot represent: it is partial, never complete. With no native
  // line there is simply nothing to date (spec §5.6).
  const usageUnavailable = nativeLines > 0 && !publishable;
  const retained = capped ? all.slice(all.length - MAX_DATED_DATES) : all;
  const kept = new Set(retained);
  const dates = retained.map((date) => byDate.get(date) as DateUsageRow);
  return {
    dates,
    models: [...byModel.values()]
      .filter((row) => kept.has(row.date))
      .sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          a.provider.localeCompare(b.provider) ||
          a.model.localeCompare(b.model),
      ),
    truncated:
      capped ||
      unattributed ||
      usageUnavailable ||
      session.health.usage.dated === "partial",
    modelsTruncated,
  };
}
