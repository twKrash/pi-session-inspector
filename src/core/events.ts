export type Scope = "active" | "tree";

export type EvidenceState = "supported" | "unavailable" | "unsupported";

export type Confidence =
  | "native"
  | "live"
  | "cooperative"
  | "inferred"
  | "unavailable"
  | "unsupported";

export type IntegrationPresence = "present" | "absent" | "unknown";

/**
 * Integration row identity. The trusted key set is the declared integration
 * catalog (`src/integrations/index.ts`), not a union duplicated here: producer
 * values are untrusted, so every boundary re-validates a key against that
 * declaration instead of trusting a type annotation.
 */
export type IntegrationRowKey = string;

/** Adapter/report-input row; presence is resolved during report projection. */
export type IntegrationObservationInput = {
  integration: IntegrationRowKey;
  presence?: IntegrationPresence;
  state: EvidenceState;
  version?: number;
  counters?: Readonly<Record<string, number | boolean>>;
};

/** Emitted report row: presence is always explicit. */
export type IntegrationObservation = IntegrationObservationInput & {
  presence: IntegrationPresence;
};

/**
 * Bounded failure classification for one cooperative run. `reason` is a closed
 * enum and `detail` is a bounded exit code or signal token; free text is never
 * carried.
 */
export type AgentFailure = {
  reason:
    | "exit-nonzero"
    | "process-signal"
    | "completion-failed"
    | "output-absent";
  detail?: number | string;
};

export type AgentRunCoverage = "complete" | "partial" | "unavailable";

export type AgentRunEffortCoverage = {
  duration: AgentRunCoverage;
  generations: AgentRunCoverage;
  tools: AgentRunCoverage;
  errors: AgentRunCoverage;
  usage: AgentRunCoverage;
  cost: AgentRunCoverage;
};

export type AgentRunUsage = {
  totalTokens?: number;
  cost?: number;
  /** Source of `cost`; absent when unknown. */
  costProvenance?: CostProvenance;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  inputCost?: number;
  outputCost?: number;
  cacheReadCost?: number;
  cacheWriteCost?: number;
};

export const MAX_AGENT_RUN_TOOL_CALLS = 1_000_000_000;

export type AgentRun = {
  id: string;
  parentId?: string;
  /** Present only when persisted producer evidence proves async execution. */
  executionKind?: "async";
  /** Present only when a proven foreground launch detached from its caller. */
  executionDisposition?: "detached";
  /** Bounded agent label token; absent when the producer value is unusable. */
  agent?: string;
  status: "running" | "succeeded" | "failed" | "interrupted" | "unknown";
  confidence: Confidence;
  /**
   * Presence of the run's published archive, validated against the opaque run
   * identity. Absent when the run published no reference; never a path.
   */
  artifacts?: "available" | "missing";
  /**
   * Publication time of the persisted result that observed this run. This is
   * observation time only: it is never a run start, end, or duration claim.
   */
  observedAt?: string;
  /**
   * Canonical `tool:<toolCallId>` of the persisted result that published the
   * row. One result may publish many runs; the relation is one-to-many.
   */
  evidenceToolId?: string;
  /** Bounded model label; absent when the producer value is unusable. */
  model?: string;
  /** Bounded thinking/reasoning-effort label. */
  thinking?: string;
  failure?: AgentFailure;
  usage?: AgentRunUsage;
  durationMs?: number;
  generations?: number;
  toolCalls?: number;
  errorCount?: number;
  effortCoverage: AgentRunEffortCoverage;
};

/** One validated run row observed from one exact source identity. */
export type AgentRunSourceObservation = {
  /** Bounded opaque digest, never a raw producer identity or filesystem path. */
  sourceIdentity: string;
  /** Persisted precedence; never inferred from iterable position. */
  order: number;
  run: AgentRun;
};

/** Explicit exact-key mapping between source observations. */
export type AgentRunIdentityAlias = {
  /** Exact bounded private source identity. */
  sourceIdentity: string;
  /** Exact bounded private canonical identity. */
  canonicalIdentity: string;
  /** An existing public run ID, selected without rewriting it. */
  publicId: string;
};

/** Native subagent tool activity; usage is a breakdown, never a session total. */
export type AgentToolActivity = {
  state: EvidenceState;
  calls: number;
  succeeded: number;
  failed: number;
  interrupted: number;
  tools: readonly { name: string; calls: number }[];
  usage?: Usage;
};

/** Only a closed conflict code is emitted; a count carries the occurrence. */
export type SubagentEvidenceDiagnostic = {
  code: "cooperative-evidence-conflict";
  count: number;
};

/**
 * Rich cooperative subagent evidence: native tool activity plus the validated
 * runs read from persisted tool results. It is a canonical DTO (see ADR 0007),
 * not an adapter-private shape, so the composition root and the report seams can
 * name it without importing an adapter implementation.
 */
export type SubagentEvidence = {
  activity: AgentToolActivity;
  runs: readonly AgentRun[];
  state: EvidenceState;
  coverage?: "partial";
  /**
   * Bounded, closed-code diagnostics. Repeated observations of one run that
   * disagree on identity or regress a terminal status are counted here.
   */
  diagnostics: readonly SubagentEvidenceDiagnostic[];
};

/**
 * The bounded facts a dedicated child Pi session file proves for one async run
 * (ADR 0028). Child usage is a non-additive breakdown, never a parent total.
 */
export type ChildSessionProjection = {
  /** Sum of valid native assistant usage; absent when none is usable. */
  usage?: Usage;
  /** `complete` only when every assistant message supplied summable usage. */
  usageCoverage: "complete" | "partial" | "unavailable";
  /** Present only when every assistant message reports the same bounded model. */
  model?: string;
  /** Distinct native tool-call ids; absent when there is no assistant message. */
  toolCalls?: number;
};

/** One run id and the producer-published path of its child session file. */
export type ChildSessionLocator = { runId: string; path: string };

/** Reads child session files for a parent; the Pi layer implements it. */
export type ChildSessionReader = (
  locators: readonly ChildSessionLocator[],
  parent: ChildSessionParent,
) => Promise<ReadonlyMap<string, ChildSessionProjection>>;

export type ChildSessionParent = {
  /** Exact parent Pi session-file path the child header must name. */
  sessionFile: string;
  /** Entry ids of the parent session, to detect inherited (forked) history. */
  entryIds: ReadonlySet<string>;
};

/** L0-only input. Private source identities stop at the canonical boundary. */
export type SubagentSourceEvidence = {
  activity: AgentToolActivity;
  observations: Iterable<AgentRunSourceObservation>;
  /** Private exact aliases consumed by L1; never part of public SubagentEvidence. */
  aliases?: readonly AgentRunIdentityAlias[];
  state: EvidenceState;
  /** Workflow child inventory is not known complete for every publication. */
  coverage?: "partial";
  diagnostics: readonly SubagentEvidenceDiagnostic[];
};

export type UsageCoverageState = "complete" | "partial" | "unavailable";

export type UsageField =
  | "inputTokens"
  | "outputTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens"
  | "reasoningTokens"
  | "inputCost"
  | "outputCost"
  | "cacheReadCost"
  | "cacheWriteCost";

export type UsageFieldCoverage = {
  state: UsageCoverageState;
  owners: number;
  ownersWithValue: number;
};

export type UsageFieldCoverageMap = Record<UsageField, UsageFieldCoverage>;

export type CostProvenance = "provider" | "catalog-estimate" | "mixed";
/** Missing provenance means the persisted producer did not identify its cost source. */
export type Usage = {
  totalTokens: number;
  cost: number;
  costProvenance?: CostProvenance;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  inputCost?: number;
  outputCost?: number;
  cacheReadCost?: number;
  cacheWriteCost?: number;
};

const USAGE_FIELDS: readonly UsageField[] = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "inputCost",
  "outputCost",
  "cacheReadCost",
  "cacheWriteCost",
];

export function usageFieldCoverage(
  owners: readonly (Usage | undefined)[],
): UsageFieldCoverageMap {
  return Object.fromEntries(
    USAGE_FIELDS.map((field) => {
      const ownersWithValue = owners.filter(
        (usage) => usage?.[field] !== undefined,
      ).length;
      const state: UsageCoverageState =
        ownersWithValue === 0
          ? "unavailable"
          : ownersWithValue === owners.length
            ? "complete"
            : "partial";
      return [field, { state, owners: owners.length, ownersWithValue }];
    }),
  ) as UsageFieldCoverageMap;
}

/** Bounded token/cost subtotals whose parts sum to the session total. */
export type UsageComposition = {
  generations: Usage;
  toolResults: Usage;
  compactions: Usage;
  branchSummaries: Usage;
  recordedUsage?: Usage;
};

export type SessionEntry = {
  id: string;
  parentId: string | null;
  timestamp: string;
  type: string;
  message?: Record<string, unknown>;
  provider?: string;
  modelId?: string;
  usage?: unknown;
  [key: string]: unknown;
};

export type Generation = {
  id: string;
  timestamp: string;
  provider: string;
  model: string;
  usage: Usage;
};

export type RecordedUsage = {
  id: string;
  timestamp: string;
  provider: string;
  model: string;
  usage?: Usage;
};

export type Tool = {
  id: string;
  timestamp: string;
  name: string;
  status: "succeeded" | "failed" | "interrupted";
  /** Absent until a matching tool result supplies usage evidence. */
  usage?: Usage;
  /** Present only when live timing correlates to this native tool-call ID. */
  durationMs?: number;
};

export type Compaction = {
  id: string;
  timestamp: string;
  kind: "compaction" | "branch_summary";
  usage: Usage;
};

/** Bounded error classification; never a raw stop reason or payload. */
export type ErrorKind =
  | "generation-error"
  | "generation-aborted"
  | "generation-length"
  | "tool-error"
  | "unknown";

export type ErrorRecord = {
  id: string;
  timestamp: string;
  kind: ErrorKind;
  confidence: Confidence;
  /**
   * Bounded, single-line, path/URL/secret-redacted persisted assistant
   * `errorMessage` or text from an errored tool result. Absent for older data
   * or when nothing safe remains.
   */
  message?: string;
};

export type ReducedSession = {
  sessionId: string;
  usage: Usage;
  usageComposition: UsageComposition;
  usageFieldCoverage?: UsageFieldCoverageMap;
  generations: Generation[];
  recordedUsage?: RecordedUsage[];
  tools: Tool[];
  compactions: Compaction[];
  errors: ErrorRecord[];
};
