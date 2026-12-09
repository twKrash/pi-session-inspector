import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import {
  attachSubagentEvidence,
  buildCanonicalSession,
  type CanonicalSession,
  type RetainedWalRecord,
} from "../core/canonical.ts";
import {
  type Scope,
  type SessionEntry,
  type SubagentSourceEvidence,
  type Usage,
  type UsageFieldCoverageMap,
  usageFieldCoverage,
} from "../core/events.ts";
import type { L0Evidence } from "../core/evidence.ts";
import { addUsage } from "../core/reduce.ts";
import {
  mergeUsageEconomics,
  projectUsageEconomics,
  type SessionReport,
  toSessionReport,
  type UsageEconomics,
} from "../core/reports.ts";
import {
  buildSessionCoverage,
  type SessionCoverage,
} from "../core/session-coverage.ts";
import { readSubagentEvidence } from "../integrations/subagents.ts";
import { type ParsedSession, parseSessionJsonl } from "../pi/adapter.ts";
import {
  hasTrackingStartMarker,
  selectResolvedEntries,
  selectScope,
} from "../pi/sessions.ts";
import {
  type CoverageReason,
  discoverHistory,
  discoverHistorySession,
  type HistoryDiagnostic,
  type HistoryDiscoveryResult,
  type HistorySession,
  resolveManifestSourceFile,
} from "../storage/history.ts";
import {
  attachUsageFieldCoverage,
  type DatedModelRow,
  type DateUsageRow,
  mergeUsageFieldCoverage,
  sessionDatedUsage,
  type UsageCoverageCarrier,
  usageFieldCoverageOf,
} from "./dated-usage.ts";
import { countersFrom, resourceCountsFrom } from "./l2-projection.ts";
import {
  type LoadInstrumentation,
  measureAsync,
  measureSync,
} from "./load-instrumentation.ts";
import type { SessionObservation } from "./observation.ts";

type MaintenanceOptions = {
  writerId: string;
  now: () => Date;
  isPidAlive: (pid: number) => boolean;
};

/** One session's evidence request; the provider owns every durable read. */
export type SessionEvidenceRequest = {
  sessionId: string;
  /** Inspector root (`root/sessions/<sessionId>` lives under it). */
  root: string;
  /** `root/sessions/<sessionId>`, already resolved by the loader. */
  directory: string;
  /** Parsed Pi entries in L1 tree scope, after the tracking marker. */
  entries: readonly SessionEntry[];
  /** Parent Pi session file as Pi names it; absent when the source cannot be verified. */
  sessionFile?: string;
};

/**
 * The per-session L0 evidence the composition root assembles (R51): the
 * unreconciled checkpoint folded aggregates plus the process-local observation.
 * A history session normally has no live WAL evidence of its own, so the
 * optional live signals stay absent unless a provider has them.
 */
export type HistorySessionEvidence = {
  evidence: L0Evidence;
  /** WAL-validated retained records (R41/R46); absent for a historical read. */
  walRecords?: readonly RetainedWalRecord[];
  /** Process-local dropped-tool-start overflow (R29); absent for history. */
  liveOverflow?: number;
  /** Sanitized inventory snapshot plus the explicit presence model. */
  observation?: SessionObservation;
  /** Cooperative evidence assembled by the composition-root provider. */
  subagents?: SubagentSourceEvidence;
};

/**
 * Async evidence provider injected by the composition root. It is the only
 * path from durable storage into a history/global report; a throw or an
 * `undefined` result degrades exactly that session to `unavailable` and never
 * fabricates a zero (R51).
 */
export type SessionEvidenceProvider = (
  request: SessionEvidenceRequest,
) => Promise<HistorySessionEvidence | undefined>;

export type HistoricalSession =
  | {
      availability: "available";
      sessionId: string;
      /**
       * Bounded per-session dated evidence (spec §5.6), projected from the
       * builder's own attribution: the newest `MAX_DATED_DATES` observed dates.
       */
      usageByDate: readonly DateUsageRow[];
      /** True when `usageByDate` cannot represent the session's whole native usage. */
      usageByDateTruncated: boolean;
      /**
       * The same projection's per-date model rows, so a history session detail
       * ranges its Models tab exactly like the current section (one projection,
       * no second timestamp walk).
       */
      datedModels: readonly DatedModelRow[];
      /** True when the model cap dropped a row from `datedModels`. */
      modelsTruncated: boolean;
      report: SessionReport;
    }
  | {
      availability: "unavailable";
      sessionId: string;
      /**
       * Bounded cause of the unavailable row; never a producer string. Absent
       * only for older reports, where renderers show "Unavailable".
       */
      reason?: CoverageReason;
    };

export type HistoryReport = {
  availability: "available" | "unavailable";
  sessions: HistoricalSession[];
  diagnostics: HistoryDiagnostic[];
  coverage?: SessionCoverage;
};

/**
 * One global aggregate row: the session's identity plus, for an available
 * session, whether its dated window can represent its whole native usage. The
 * per-session dated rows themselves stay on the history report; the aggregate
 * only needs the partiality of each contribution (spec §5.6, ADR-level honesty
 * carry-forward: a partial contribution makes the aggregate visibly partial).
 */
export type GlobalSessionRow =
  | {
      availability: "available";
      sessionId: string;
      /** True when this session's dated window cannot represent its whole native usage. */
      usageByDateTruncated: boolean;
    }
  | { availability: "unavailable"; sessionId: string };

export type DateRange = { from?: string; to?: string };

export type DateUsage = {
  date: string;
  sessions: number;
  usage: Usage;
} & UsageCoverageCarrier;

export type GlobalReport = {
  availability: "available" | "unavailable";
  sessions: GlobalSessionRow[];
  usage: Usage;
  usageEconomics?: UsageEconomics;
  dates: DateUsage[];
  diagnostics: HistoryDiagnostic[];
  coverage?: SessionCoverage;
  inventory: {
    commands: number | null;
    skills: number | null;
    resources: number | null;
  };
  /**
   * Opt-in bounded per-session windows (`includeSessionWindows`), the global
   * aggregate's partiality input. Absent from the ordinary `GlobalReport`
   * representation, so the JSON export is unchanged.
   */
  sessionWindows?: readonly GlobalSessionWindow[];
};

/**
 * One bounded session window: the identity plus the four values a global
 * partiality verdict needs, never a report, dated model or membership verdict.
 * An unavailable session carries no usage at all rather than an empty window
 * that could read as observed history.
 */
export type GlobalSessionWindow =
  | {
      availability: "available";
      sessionId: string;
      usageByDate: readonly DateUsageRow[];
      usageByDateTruncated: boolean;
    }
  | { availability: "unavailable"; sessionId: string };

export type HistoryLoadOptions = {
  root: string;
  sessionDirectory(): string;
  scope: Scope;
  activeLeafId?: (sessionId: string) => string | null;
  maintenance: MaintenanceOptions;
  /**
   * Per-session L0 evidence (R51). The loader never reads storage for it; an
   * absent provider means "no Inspector evidence", a failing provider means
   * that session is `unavailable`.
   */
  sessionEvidence?: SessionEvidenceProvider;
  instrumentation?: LoadInstrumentation;
  /** Test seam only; production uses `defaultReplay`. */
  replay?: (input: HistoryReplayInput) => SessionReport;
};

/**
 * One requested session's atomic read: the shared history options, minus the
 * scope/range seams a caller could otherwise use to widen the one session this
 * seam owns.
 */
export type HistorySessionLoadOptions = Omit<
  HistoryLoadOptions,
  "scope" | "activeLeafId"
>;

/**
 * Per-session scan result. History and global reads share this so a session is
 * replayed exactly once and every global value comes from the same report.
 */
type SessionScan =
  | {
      availability: "available";
      sessionId: string;
      usageByDate: readonly DateUsageRow[];
      usageByDateTruncated: boolean;
      datedModels: readonly DatedModelRow[];
      modelsTruncated: boolean;
      report: SessionReport;
    }
  | { availability: "unavailable"; sessionId: string; reason: CoverageReason };

/** One session's report inputs; the same values the builder received. */
export type HistoryReplayInput = {
  session: CanonicalSession;
  entries: readonly SessionEntry[];
  observation: SessionObservation | undefined;
  subagentEvidence: SubagentSourceEvidence;
  sealed: boolean;
};

type HistoryScan = {
  availability: "available" | "unavailable";
  sessions: SessionScan[];
  diagnostics: HistoryDiagnostic[];
  discoveryLimited: boolean;
  coverage: SessionCoverage | undefined;
};

/** No Inspector evidence observed; never a fabricated zero. */
const NO_EVIDENCE: L0Evidence = { atomic: [], folded: [] };

/** Replays only manifest-discovered Pi sources into renderer-neutral reports. */
export async function loadHistoryReports(
  options: HistoryLoadOptions,
): Promise<HistoryReport> {
  const scan = await scanHistory(options);
  return measureSync(options.instrumentation, "history-aggregation", () =>
    historyReportFromScan(scan),
  );
}

function historyReportFromScan(scan: HistoryScan): HistoryReport {
  return {
    availability: scan.availability,
    sessions: scan.sessions.map(toHistoricalSession),
    diagnostics: scan.diagnostics,
    ...(scan.coverage === undefined ? {} : { coverage: scan.coverage }),
  };
}

/**
 * One requested session's atomic history result, through the same bounded
 * manifest discovery and replay as `loadHistoryReports`: the requested session
 * alone (never the sibling sessions of its root), its own availability verdict,
 * and `undefined` when no manifest declares it. A caller supplies no scope or
 * range, so this seam cannot widen one session's rows; read and replay
 * failures degrade to `unavailable` exactly as they do for a history row.
 */
export async function loadHistorySessionReport(
  sessionId: string,
  options: HistorySessionLoadOptions,
): Promise<HistoricalSession | undefined> {
  // Request-local: the parse marker validation already produced is handed to the
  // replay, so one requested session is read and parsed once per load.
  const validated = new Map<string, ParsedSession>();
  const discovered = await discoverHistorySession({
    ...options,
    sessionId,
    markerEvidence: historyMarkerEvidence(options, (id, parsed) =>
      validated.set(id, parsed),
    ),
  });
  if (discovered === undefined) return undefined;
  return replayDiscoveredHistorySession(
    options,
    discovered,
    takeParse(validated, sessionId),
  );
}

export type HistoryDiscoveryReadOptions = {
  maxSessions?: number | null;
  observeParsedSession?: (sessionId: string, parsed: ParsedSession) => void;
};

/**
 * Discovers manifest-backed history through the shared source and marker
 * checks. Optional date collection is request-local; aggregate callers omit it
 * and retain the bounded default.
 */
export function discoverHistorySessions(
  options: HistoryLoadOptions,
  readOptions: HistoryDiscoveryReadOptions = {},
): Promise<HistoryDiscoveryResult> {
  return discoverHistory({
    ...options,
    ...(readOptions.maxSessions === undefined
      ? {}
      : { maxSessions: readOptions.maxSessions }),
    markerEvidence: historyMarkerEvidence(
      options,
      readOptions.observeParsedSession,
    ),
  });
}

function historyMarkerEvidence(
  options: Pick<HistoryLoadOptions, "sessionDirectory" | "instrumentation">,
  observeParsedSession?: (sessionId: string, parsed: ParsedSession) => void,
) {
  return async (sessionId: string, sourceFile: string) => {
    const source = await resolveManifestSourceFile({
      sourceFile,
      sessionDirectory: options.sessionDirectory(),
    });
    if (source === undefined) return false;
    const contents = await measureAsync(
      options.instrumentation,
      "history-jsonl-read",
      () => readFile(source, "utf8"),
      (text) => Buffer.byteLength(text, "utf8"),
    );
    const parsed = measureSync(
      options.instrumentation,
      "history-jsonl-parse",
      () => parseSessionJsonl(contents),
    );
    const marked = hasTrackingStartMarker(parsed.entries);
    // Only a v3 source that reads cleanly is observed; a malformed source gets
    // no parse, so a page orders it last and replay re-reads it to degrade.
    if (
      marked &&
      observeParsedSession !== undefined &&
      parsed.formatVersion === 3 &&
      sourceReadFailure(parsed, sessionId) === undefined
    ) {
      observeParsedSession(sessionId, parsed);
    }
    return marked;
  };
}

/** Replays a previously discovered row through the same atomic report path. */
export async function replayDiscoveredHistorySession(
  options: HistorySessionLoadOptions,
  discovered: HistorySession,
  /** The parse this load already validated; absent means read and validate now. */
  prevalidated?: ParsedSession,
): Promise<HistoricalSession> {
  return toHistoricalSession(
    await scanDiscoveredSession(options, discovered, prevalidated),
  );
}

async function scanHistory(options: HistoryLoadOptions): Promise<HistoryScan> {
  if (options.scope !== "tree") {
    return {
      availability: "unavailable",
      sessions: [],
      diagnostics: [],
      discoveryLimited: false,
      coverage: undefined,
    };
  }
  // Request-local: discovery's marker-validation parse is reused by the replay
  // below, so one bundle load reads and parses each history source once.
  const validated = new Map<string, ParsedSession>();
  const discovery = await measureAsync(
    options.instrumentation,
    "history-discovery",
    () =>
      discoverHistorySessions(options, {
        observeParsedSession: (sessionId, parsed) =>
          validated.set(sessionId, parsed),
      }),
  );
  const sessions = await Promise.all(
    discovery.sessions.map((session) =>
      scanDiscoveredSession(
        options,
        session,
        takeParse(validated, session.sessionId),
      ),
    ),
  );
  return {
    availability: discovery.availability,
    sessions,
    diagnostics: discovery.diagnostics,
    discoveryLimited: discovery.discoveryLimited,
    coverage: buildSessionCoverage({
      availability: discovery.availability,
      discoveryLimited: discovery.discoveryLimited,
      sessions,
    }),
  };
}

/** Hands a validated parse to its single replay and drops the map's reference. */
function takeParse(
  validated: Map<string, ParsedSession>,
  sessionId: string,
): ParsedSession | undefined {
  const parsed = validated.get(sessionId);
  validated.delete(sessionId);
  return parsed;
}

/**
 * Replays one discovered manifest into its scan result. Discovery already named
 * why a manifest never became a session; a row without a named reason is an
 * unresolvable manifest. Every read/provider/replay failure stays bounded to
 * this one session, never a fabricated report.
 */
async function scanDiscoveredSession(
  options: HistorySessionLoadOptions,
  { sessionId, availability, sourceFile, reason }: HistorySession,
  prevalidated?: ParsedSession,
): Promise<SessionScan> {
  if (availability !== "available" || sourceFile === undefined) {
    return {
      availability: "unavailable",
      sessionId,
      reason: reason ?? "manifest-unavailable",
    };
  }
  // (a)+(b) The source read phase: resolution, parse, header/id/marker.
  // Every failure it can name is one bounded reason. `prevalidated` is the parse
  // this same load already resolved, read and validated against the marker, so
  // replay skips only that repeated read: the report is a snapshot of the bytes
  // validated moments earlier, never a cross-load cache, and the next load
  // re-reads the source. Without it the full check below runs unchanged.
  let parsed: ParsedSession;
  // The verified parent file, kept so the evidence provider can follow durable
  // child session files; a prevalidated parse verifies it lazily at replay.
  let resolvedSource: string | undefined;
  try {
    // Replay accepts a reused parse only when it passed the same identity and
    // readability checks the fallback below runs; otherwise it re-reads.
    if (
      prevalidated !== undefined &&
      prevalidated.formatVersion === 3 &&
      sourceReadFailure(prevalidated, sessionId) === undefined &&
      hasTrackingStartMarker(prevalidated.entries)
    ) {
      parsed = prevalidated;
    } else {
      const source = await resolveManifestSourceFile({
        sourceFile,
        sessionDirectory: options.sessionDirectory(),
      });
      if (source === undefined)
        return {
          availability: "unavailable",
          sessionId,
          reason: "manifest-unavailable",
        };
      resolvedSource = source;
      // Same stages as discovery's read, so every source read is measured.
      const contents = await measureAsync(
        options.instrumentation,
        "history-jsonl-read",
        () => readFile(source, "utf8"),
        (text) => Buffer.byteLength(text, "utf8"),
      );
      parsed = measureSync(options.instrumentation, "history-jsonl-parse", () =>
        parseSessionJsonl(contents),
      );
      const readFailure = sourceReadFailure(parsed, sessionId);
      if (
        readFailure !== undefined ||
        !hasTrackingStartMarker(parsed.entries)
      ) {
        return {
          availability: "unavailable",
          sessionId,
          reason: readFailure ?? "marker-unavailable",
        };
      }
    }
  } catch {
    return {
      availability: "unavailable",
      sessionId,
      reason: "session-unreadable",
    };
  }
  // (c)+(d)+(e) The replay phase: evidence, canonical build, projection.
  // A failure here degrades exactly this session, never the report.
  try {
    return await measureAsync(
      options.instrumentation,
      "history-replay",
      async () => {
        const directory = join(options.root, "sessions", sessionId);
        // R51: the per-session L0 evidence is injected. A provider that
        // throws or cannot supply this session is an unavailable session,
        // never a report with fabricated zeros.
        const sessionEvidence = options.sessionEvidence;
        resolvedSource ??= await resolveManifestSourceFile({
          sourceFile,
          sessionDirectory: options.sessionDirectory(),
        });
        const supplied =
          sessionEvidence === undefined
            ? undefined
            : await measureAsync(
                options.instrumentation,
                "history-evidence-provider",
                () =>
                  sessionEvidence({
                    sessionId,
                    root: options.root,
                    directory,
                    entries: selectScope(parsed.entries, null, "tree"),
                    // Pi writes this unresolved path into a child's header; the
                    // resolved one only guards the read above.
                    ...(resolvedSource === undefined
                      ? {}
                      : {
                          sessionFile: isAbsolute(sourceFile)
                            ? sourceFile
                            : join(options.sessionDirectory(), sourceFile),
                        }),
                  }),
              );
        if (sessionEvidence !== undefined && supplied === undefined) {
          return {
            availability: "unavailable",
            sessionId,
            reason: "replay-failed",
          };
        }
        const observation = supplied?.observation;
        const buildInput = {
          parsed,
          // `tree` only: active ancestry is a live concept the builder owns
          // elsewhere, and both callers of this replay are tree-scoped.
          scope: "tree" as const,
          leafId: null,
          evidence: supplied?.evidence ?? NO_EVIDENCE,
          ...(supplied?.walRecords === undefined
            ? {}
            : { walRecords: supplied.walRecords }),
          ...(supplied?.liveOverflow === undefined
            ? {}
            : { liveOverflow: supplied.liveOverflow }),
          ...(observation?.inventory === undefined
            ? {}
            : { inventory: observation.inventory }),
        };
        // The builder is the single scope authority (R49) and the single
        // health/availability authority for the session.
        const resolved = buildCanonicalSession(buildInput);
        if (resolved.state !== "ready")
          return {
            availability: "unavailable",
            sessionId,
            reason: "replay-failed",
          };
        // R49: the entry set is the builder's resolution in order, mapped
        // back to parsed entries; an id without a parsed entry (an
        // unknown-semantic node) is skipped instead of fabricating a node.
        const entries = selectResolvedEntries(
          parsed.entries,
          resolved.session.scopedEntryIds,
        );
        // Subagent runs are auto-discovered from persisted tool results;
        // their usage is a breakdown of this session's toolResult usage.
        // Published archive presence is validated, bounded, and never a path.
        const subagentEvidence =
          supplied?.subagents ?? readSubagentEvidence(entries, sessionId);
        // Task 15 discipline: attach the same cooperative evidence the DTO
        // publishes without replaying native entries or integration adapters.
        const session = attachSubagentEvidence(
          resolved.session,
          subagentEvidence,
        );
        // R47: `expired` keeps its existing meaning — some prune seal exists.
        const sealed = Object.values(
          session.retainedAggregates.boundary.sealedThrough,
        ).some((cursor) => cursor > 0);
        return {
          availability: "available",
          sessionId,
          // R19: the one dated projection of the canonical session reaches
          // the DTO here; nothing downstream re-walks report timestamps.
          ...datedFields(session),
          report: (options.replay ?? defaultReplay)({
            session,
            entries,
            observation,
            subagentEvidence,
            sealed,
          }),
        };
      },
    );
  } catch {
    // (c)+(e) A provider or report projection that threw is this one
    // session's replay failure, never a guessed report.
    return {
      availability: "unavailable",
      sessionId,
      reason: "replay-failed",
    };
  }
}

/** Deterministic source-read validation; every failure it can name maps to ONE reason. */
function sourceReadFailure(
  parsed: {
    id?: unknown;
    hasMalformedJson?: unknown;
    hasSessionHeader?: unknown;
  },
  sessionId: string,
): CoverageReason | undefined {
  if (parsed.hasMalformedJson === true) return "session-unreadable";
  if (parsed.hasSessionHeader !== true) return "session-unreadable";
  if (parsed.id !== sessionId) return "session-unreadable";
  return undefined;
}

/**
 * The production projection: the L2 report of the builder's resolution. It is
 * a pure function of the replay inputs, so a failure is bounded to the one
 * session being replayed.
 */
function defaultReplay(input: HistoryReplayInput): SessionReport {
  return toSessionReport(input.session, {
    agents: {
      state: input.subagentEvidence.state,
      runs: input.session.agents,
    },
    agentActivity: input.subagentEvidence.activity,
    presence: input.observation?.presence,
    ...countersFrom(input.session),
    ...resourceCountsFrom(input.session),
  });
}

function toGlobalSessionRow(session: SessionScan): GlobalSessionRow {
  return session.availability === "available"
    ? {
        availability: "available",
        sessionId: session.sessionId,
        usageByDateTruncated: session.usageByDateTruncated,
      }
    : { availability: "unavailable", sessionId: session.sessionId };
}

function toHistoricalSession(session: SessionScan): HistoricalSession {
  return session.availability === "available"
    ? {
        availability: "available",
        sessionId: session.sessionId,
        usageByDate: session.usageByDate,
        usageByDateTruncated: session.usageByDateTruncated,
        datedModels: session.datedModels,
        modelsTruncated: session.modelsTruncated,
        report: session.report,
      }
    : {
        availability: "unavailable",
        sessionId: session.sessionId,
        reason: session.reason,
      };
}

type GlobalLoadOptions = HistoryLoadOptions & {
  dateRange?: DateRange;
  /** Add the bounded per-session windows the partiality verdict needs. */
  includeSessionWindows?: boolean;
};

/** Share one validated scan between History and Global within one UI bundle. */
export function loadHistoryAndGlobalReports(options: GlobalLoadOptions): {
  history: Promise<HistoryReport>;
  global: Promise<GlobalReport>;
} {
  const scan = scanHistory(options);
  return {
    history: scan.then((result) =>
      measureSync(options.instrumentation, "history-aggregation", () =>
        historyReportFromScan(result),
      ),
    ),
    global: scan.then((result) =>
      measureSync(options.instrumentation, "global-aggregation", () =>
        globalReportFromScan(result, options),
      ),
    ),
  };
}

/** Folds shared session reports without adding child-agent breakdown usage. */
export async function loadGlobalReport(
  options: GlobalLoadOptions,
): Promise<GlobalReport> {
  const scan = await scanHistory(options);
  return measureSync(options.instrumentation, "global-aggregation", () =>
    globalReportFromScan(scan, options),
  );
}

function globalReportFromScan(
  history: HistoryScan,
  options: GlobalLoadOptions,
): GlobalReport {
  const rows = new Map<
    string,
    {
      sessionIds: Set<string>;
      usage: Usage;
      usageCoverage: UsageFieldCoverageMap;
    }
  >();
  for (const session of history.sessions) {
    if (session.availability !== "available") continue;
    // R19: the aggregate folds the very rows the session's own projection
    // produced; no report timestamp is walked a second time.
    for (const dated of session.usageByDate) {
      if (!inRange(dated.date, options.dateRange)) continue;
      const row = rows.get(dated.date) ?? {
        sessionIds: new Set<string>(),
        usage: zeroUsage(),
        usageCoverage: usageFieldCoverage([]),
      };
      row.sessionIds.add(session.sessionId);
      row.usage = addUsage(row.usage, datedUsage(dated));
      row.usageCoverage = mergeUsageFieldCoverage([
        row.usageCoverage,
        usageFieldCoverageOf(dated) ?? usageFieldCoverage([dated]),
      ]);
      rows.set(dated.date, row);
    }
  }
  const dates = [...rows]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, row]) =>
      attachUsageFieldCoverage(
        {
          date,
          sessions: row.sessionIds.size,
          usage: row.usage,
        },
        row.usageCoverage,
      ),
    );
  const usage = dates.reduce(
    (total, row) => addUsage(total, row.usage),
    zeroUsage(),
  );
  const usageCoverage = mergeUsageFieldCoverage(
    dates.map(
      (row) => usageFieldCoverageOf(row) ?? usageFieldCoverage([row.usage]),
    ),
  );
  // A direct global load may already be date-filtered, so its economics must
  // use the same dated fold as `usage`, not whole-session coverage. An
  // unavailable session contributes evidence without adding usage totals.
  const economicsParts: (UsageEconomics | undefined)[] = [
    projectUsageEconomics(usage, usageCoverage),
  ];
  for (const session of history.sessions) {
    if (session.availability === "unavailable") economicsParts.push(undefined);
  }
  const usageEconomics = mergeUsageEconomics(usage, economicsParts);
  return {
    availability: history.availability,
    sessions: history.sessions.map(toGlobalSessionRow),
    usage,
    ...(history.availability === "available" && usageEconomics !== undefined
      ? { usageEconomics }
      : {}),
    dates,
    inventory: globalInventory(history.sessions),
    diagnostics: history.diagnostics,
    ...(history.coverage === undefined ? {} : { coverage: history.coverage }),
    ...(options.includeSessionWindows === true
      ? { sessionWindows: history.sessions.map(toGlobalSessionWindow) }
      : {}),
  };
}

/** One scan result as its bounded window: identity plus the partiality inputs. */
function toGlobalSessionWindow(session: SessionScan): GlobalSessionWindow {
  return session.availability === "available"
    ? {
        availability: "available",
        sessionId: session.sessionId,
        usageByDate: session.usageByDate,
        usageByDateTruncated: session.usageByDateTruncated,
      }
    : { availability: "unavailable", sessionId: session.sessionId };
}

/**
 * Sums the canonical resource counts of the same reports. `null` means no
 * discovered session carried evidence for that field, never a fabricated zero;
 * a session that is `unavailable` contributes nothing.
 */
function globalInventory(
  sessions: readonly SessionScan[],
): GlobalReport["inventory"] {
  let commands: number | null = null;
  let skills: number | null = null;
  let resources: number | null = null;
  for (const session of sessions) {
    if (session.availability !== "available") continue;
    const counts = session.report.retainedAggregates?.resources?.counts;
    if (counts?.commands !== undefined) {
      commands = (commands ?? 0) + counts.commands;
    }
    if (counts?.skills !== undefined) {
      skills = (skills ?? 0) + counts.skills;
    }
    // The persisted resource-count aggregate is the canonical count when it
    // exists; otherwise the retained inventory rows are the observed detail.
    if (counts?.resources !== undefined) {
      resources = (resources ?? 0) + counts.resources;
    } else if (session.report.resources.state !== "unavailable") {
      resources = (resources ?? 0) + session.report.resources.items.length;
    }
  }
  return { commands, skills, resources };
}

/**
 * The date rows the canonical session projects, with the truncation verdict R16
 * pairs with them. Both loaders and every renderer read this one projection.
 */
function datedFields(session: CanonicalSession): {
  usageByDate: readonly DateUsageRow[];
  usageByDateTruncated: boolean;
  datedModels: readonly DatedModelRow[];
  modelsTruncated: boolean;
} {
  const dated = sessionDatedUsage(session);
  return {
    usageByDate: dated.dates,
    usageByDateTruncated: dated.truncated,
    datedModels: dated.models,
    modelsTruncated: dated.modelsTruncated,
  };
}

function inRange(date: string, range: DateRange | undefined): boolean {
  return (
    (!range?.from || date >= range.from) && (!range?.to || date <= range.to)
  );
}

/**
 * The usage one dated row carries. The optional producer token breakdown is
 * re-folded here so an aggregate keeps exactly the fields the deleted
 * per-record fold kept, while the dates still come from the one projection.
 */
function datedUsage(row: DateUsageRow): Usage {
  return {
    totalTokens: row.totalTokens,
    cost: row.cost,
    ...(row.costProvenance === undefined
      ? {}
      : { costProvenance: row.costProvenance }),
    ...(row.inputTokens === undefined ? {} : { inputTokens: row.inputTokens }),
    ...(row.outputTokens === undefined
      ? {}
      : { outputTokens: row.outputTokens }),
    ...(row.cacheReadTokens === undefined
      ? {}
      : { cacheReadTokens: row.cacheReadTokens }),
    ...(row.cacheWriteTokens === undefined
      ? {}
      : { cacheWriteTokens: row.cacheWriteTokens }),
    ...(row.reasoningTokens === undefined
      ? {}
      : { reasoningTokens: row.reasoningTokens }),
    ...(row.inputCost === undefined ? {} : { inputCost: row.inputCost }),
    ...(row.outputCost === undefined ? {} : { outputCost: row.outputCost }),
    ...(row.cacheReadCost === undefined
      ? {}
      : { cacheReadCost: row.cacheReadCost }),
    ...(row.cacheWriteCost === undefined
      ? {}
      : { cacheWriteCost: row.cacheWriteCost }),
  };
}

function zeroUsage(): Usage {
  return { totalTokens: 0, cost: 0 };
}
