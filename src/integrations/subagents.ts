import { Buffer } from "node:buffer";
import { isAbsolute, normalize } from "node:path";
import {
  type ClaudeBridgeTokens,
  estimateClaudeBridgeRunCost,
} from "../core/claude-bridge-pricing.ts";
import type {
  AgentFailure,
  AgentRun,
  AgentRunIdentityAlias,
  AgentRunSourceObservation,
  AgentRunUsage,
  AgentToolActivity,
  ChildSessionLocator,
  ChildSessionReader,
  SessionEntry,
  SubagentSourceEvidence,
  Usage,
} from "../core/events.ts";
import { MAX_AGENT_RUN_TOOL_CALLS } from "../core/events.ts";
import { boundedProducerLabel } from "../core/evidence.ts";
import { canonicalOpaqueDigest } from "../core/opaque-id.ts";
import { REDACTED, secretLikeValue } from "../core/redact.ts";
import { roundCost } from "../core/rounding.ts";
import { readPublishedArchiveState } from "./subagent-archive.ts";
import { applyChildSessionProjections } from "./subagent-child-enrichment.ts";
import {
  selectChildSessionLocators,
  workflowChildSessionFile,
} from "./subagent-child-locators.ts";
import {
  type ForegroundTerminalFields,
  readForegroundTerminalFields,
} from "./subagent-foreground-metadata.ts";
import { readReferencedLifecycleEnrichment } from "./subagent-lifecycle.ts";

/** Fixed documented tool names in report order; custom wait names are unauthenticated. */
const SUBAGENT_TOOL_NAMES = [
  "subagent",
  "subagent_wait",
  "bg_wait",
  "subagent_supervisor",
] as const;
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(SUBAGENT_TOOL_NAMES);
const ASYNC_WAIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bg_wait",
  "subagent_wait",
]);
/** Producer run ids are hashed before they leave this adapter. */
const RAW_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const WORKFLOW_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Bounded agent label token; an unusable producer value stays absent. */
const AGENT_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,63}$/;
const MAX_RUNS = 256;
// Keep lifecycle materialization within reconciler's two sources per run.
const MAX_LIFECYCLE_OBSERVATIONS = MAX_RUNS * 2;
const MAX_WORKFLOW_ID_BYTES = 4096;
const WORKFLOW_SUMMARY_FIELDS: ReadonlySet<string> = new Set([
  "version",
  "parentToolCallId",
  "workflowRunId",
  "inventoryComplete",
  "workflowState",
  "children",
]);
const WORKFLOW_SUMMARY_STATES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "completed",
  "failed",
  "paused",
  "stopped",
]);
const WORKFLOW_CHILD_FIELDS: ReadonlySet<string> = new Set([
  "childId",
  "runId",
  "agent",
  "sessionName",
  "model",
  "thinking",
  "state",
  "activity",
]);
const WORKFLOW_CHILD_STATES: ReadonlySet<string> = new Set([
  "pending",
  "running",
  "completed",
  "failed",
  "paused",
  "stopped",
  "rejected",
  "detached",
]);
const WORKFLOW_ACTIVITY_COUNTERS: ReadonlySet<string> = new Set([
  "currentToolStartedAt",
  "lastActivityAt",
  "durationMs",
  "toolCount",
  "turnCount",
  "tokens",
  "inputTokens",
  "outputTokens",
]);
const WORKFLOW_CHILD_TEXT_LIMITS = {
  runId: 256,
  agent: 256,
  sessionName: 256,
  model: 256,
  thinking: 32,
} as const;
const MAX_TOTAL_TOKENS = 1_000_000_000;
/** Bound on a published archive path so a corrupt session cannot retain an arbitrarily large string. */
const MAX_ARCHIVE_PATH = 4096;
/** Bound on a published per-child metadata reference; it never enters a report. */
const MAX_METADATA_PATH = 4096;
const MAX_COST = 1_000_000_000;
/** Exit-code detail bound, shared with the report projection (R24). */
const MAX_EXIT_CODE = 2_147_483_647;
const MAX_DURATION_MS = 86_400_000_000;
/** Bounded native tool-call id used to name the publishing result. */
const TOOL_CALL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Persisted Pi entry timestamps are ISO instants, never free text. */
const ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/**
 * Closed POSIX signal vocabulary. A producer value outside it is not evidence
 * and leaves the failure detail absent rather than copying an unknown token.
 */
const PROCESS_SIGNALS: ReadonlySet<string> = new Set([
  "SIGABRT",
  "SIGALRM",
  "SIGBUS",
  "SIGCHLD",
  "SIGCLD",
  "SIGCONT",
  "SIGEMT",
  "SIGIOT",
  "SIGPWR",
  "SIGSTKFLT",
  "SIGFPE",
  "SIGHUP",
  "SIGILL",
  "SIGINT",
  "SIGKILL",
  "SIGPIPE",
  "SIGPOLL",
  "SIGPROF",
  "SIGQUIT",
  "SIGSEGV",
  "SIGSTOP",
  "SIGSYS",
  "SIGTERM",
  "SIGTRAP",
  "SIGTSTP",
  "SIGTTIN",
  "SIGTTOU",
  "SIGURG",
  "SIGUSR1",
  "SIGUSR2",
  "SIGVTALRM",
  "SIGXCPU",
  "SIGXFSZ",
]);

/** Canonical agent DTOs owned by core (see ADR 0007 and ADR 0019). */
export type {
  AgentToolActivity,
  SubagentSourceEvidence,
} from "../core/events.ts";

/**
 * Archive-aware source evidence. Archive paths and raw run ids stay in this
 * adapter; only bounded verdicts are added to observations.
 */
export async function readSubagentEvidenceWithArchives(
  entries: readonly SessionEntry[],
  sessionId: string,
  sessionFile?: string,
  childSessions?: ChildSessionReader,
): Promise<SubagentSourceEvidence> {
  const evidence = readSubagentEvidence(entries, sessionId);
  if (evidence.state !== "supported") return evidence;
  let references: Map<string, { path: string; runId: string }>;
  try {
    references = collectArchiveReferences(entries, sessionId);
  } catch {
    references = new Map();
  }
  if (references.size === 0) {
    return sessionFile === undefined
      ? evidence
      : enrichCurrentSession(
          entries,
          sessionId,
          sessionFile,
          evidence,
          childSessions,
        );
  }

  const artifactsBySource = new Map<string, "available" | "missing">();
  try {
    await Promise.all(
      [...references].map(async ([sourceIdentity, reference]) => {
        try {
          return artifactsBySource.set(
            sourceIdentity,
            await readPublishedArchiveState(reference.path, reference.runId),
          );
        } catch {
          return artifactsBySource.set(sourceIdentity, "missing");
        }
      }),
    );
  } catch {
    return evidence;
  }

  const archivedEvidence: SubagentSourceEvidence = {
    ...evidence,
    observations: {
      *[Symbol.iterator]() {
        for (const observation of evidence.observations) {
          const artifacts = artifactsBySource.get(observation.sourceIdentity);
          yield artifacts === undefined
            ? observation
            : { ...observation, run: { ...observation.run, artifacts } };
        }
      },
    },
  };
  return sessionFile === undefined
    ? archivedEvidence
    : enrichCurrentSession(
        entries,
        sessionId,
        sessionFile,
        archivedEvidence,
        childSessions,
      );
}

/**
 * Archive-aware evidence enriched from durable child Pi session files (ADR
 * 0028) but never from temporary lifecycle artifacts, so a history read and a
 * current read agree on every durable fact.
 */
export async function readDurableSubagentEvidence(
  entries: readonly SessionEntry[],
  sessionId: string,
  sessionFile: string,
  childSessions: ChildSessionReader | undefined,
): Promise<SubagentSourceEvidence> {
  const evidence = await readSubagentEvidenceWithArchives(entries, sessionId);
  return evidence.state === "supported"
    ? enrichFromChildSessions(
        entries,
        sessionId,
        sessionFile,
        evidence,
        childSessions,
      )
    : evidence;
}

/**
 * A forked child inherits the parent path up to its launch entry, and a run
 * only qualifies when that launch is among `entries`, so the scoped entry ids
 * are enough to detect inherited history. The Pi-layer reader is injected by the
 * composition root, since integrations must not read Pi session sources.
 */
async function enrichFromChildSessions(
  entries: readonly SessionEntry[],
  sessionId: string,
  sessionFile: string,
  evidence: SubagentSourceEvidence,
  childSessions: ChildSessionReader | undefined,
): Promise<SubagentSourceEvidence> {
  try {
    if (childSessions === undefined) return evidence;
    const locators = readChildSessionLocators(entries, sessionId, sessionFile);
    if (locators.length === 0) return evidence;
    const projections = await childSessions(locators, {
      sessionFile,
      entryIds: new Set(entries.map((entry) => entry.id)),
    });
    return applyChildSessionProjections(
      evidence,
      new Map(
        [...projections].flatMap(([runId, projection]) =>
          // A locator names a run id; whether it is a plain async run or a
          // workflow child, only the row that exists takes the projection.
          (["async", "workflow"] as const).map(
            (kind) =>
              [
                opaqueSubagentSourceIdentity(sessionId, runId, kind),
                projection,
              ] as const,
          ),
        ),
      ),
    );
  } catch {
    return evidence;
  }
}

async function enrichCurrentSession(
  entries: readonly SessionEntry[],
  sessionId: string,
  sessionFile: string,
  evidence: SubagentSourceEvidence,
  childSessions: ChildSessionReader | undefined,
): Promise<SubagentSourceEvidence> {
  // Durable child files first: a filled field then counts as persisted, so the
  // temporary lifecycle artifact only fills what is still absent.
  const durable = await enrichFromChildSessions(
    entries,
    sessionId,
    sessionFile,
    evidence,
    childSessions,
  );
  const lifecycle = await enrichCurrentLifecycle(
    entries,
    sessionId,
    sessionFile,
    durable,
  );
  return enrichCurrentForegroundMetadata(entries, sessionId, lifecycle);
}

async function enrichCurrentForegroundMetadata(
  entries: readonly SessionEntry[],
  sessionId: string,
  evidence: SubagentSourceEvidence,
): Promise<SubagentSourceEvidence> {
  try {
    const observations = [...evidence.observations];
    const terminalSources = new Set(
      observations
        .filter(({ run }) => run.status !== "unknown")
        .map(({ sourceIdentity }) => sourceIdentity),
    );
    const detachedSources = new Set(
      observations
        .filter(
          ({ run, sourceIdentity }) =>
            run.executionDisposition === "detached" &&
            run.status === "unknown" &&
            !terminalSources.has(sourceIdentity),
        )
        .map(({ sourceIdentity }) => sourceIdentity),
    );
    if (detachedSources.size === 0) return evidence;
    const references = collectDetachedForegroundReferences(
      entries,
      sessionId,
      detachedSources,
    );
    if (references.size === 0) return evidence;
    const pendingByReference = new Map<
      string,
      Promise<ForegroundTerminalFields | undefined>
    >();
    const outcomes = new Map<string, AgentRun["status"]>();
    for (const [sourceIdentity, reference] of references) {
      const metadataPath = reference.metadataPath;
      if (metadataPath === undefined) continue;
      // The cached read is keyed by both identity parts: a shared path must never
      // let one run's exact runId validation satisfy another run.
      const cacheKey = `${metadataPath}\u0000${reference.runId}`;
      let pending = pendingByReference.get(cacheKey);
      if (pending === undefined) {
        pending = readForegroundTerminalFields(metadataPath, reference.runId);
        pendingByReference.set(cacheKey, pending);
      }
      const fields: ForegroundTerminalFields | undefined = await pending;
      const outcome =
        fields === undefined ? undefined : mapForegroundMetadataOutcome(fields);
      if (outcome !== undefined) outcomes.set(sourceIdentity, outcome);
    }
    return {
      ...evidence,
      observations: observations.map((observation) => {
        const outcome = outcomes.get(observation.sourceIdentity);
        return outcome === undefined
          ? observation
          : { ...observation, run: { ...observation.run, status: outcome } };
      }),
    };
  } catch {
    return evidence;
  }
}

/**
 * Terminal outcome for a documented metadata record. The producer's detached
 * launch sentinel (-2) and any other non-POSIX exit value prove nothing; a valid
 * signaled termination without an exit code is an existing Inspector
 * interruption, never a guessed success or failure.
 */
function mapForegroundMetadataOutcome(
  fields: ForegroundTerminalFields,
): AgentRun["status"] | undefined {
  if (fields.exitCode !== undefined) {
    return fields.exitCode < 0
      ? undefined
      : fields.exitCode === 0
        ? "succeeded"
        : "failed";
  }
  return isProcessSignal(fields.processSignal) ? "interrupted" : undefined;
}

/** A detached foreground reference stays adapter-private. */
type DetachedForegroundReference = {
  runId: string;
  metadataPath?: string;
};

/** Bounded exact metadata reference published in the same persisted result. */
function readMetadataReference(value: unknown): string | undefined {
  const metadataPath = snapshotRecord(value)?.metadataPath;
  if (
    typeof metadataPath !== "string" ||
    metadataPath.length === 0 ||
    metadataPath.includes("\0") ||
    Buffer.byteLength(metadataPath) > MAX_METADATA_PATH ||
    !isAbsolute(metadataPath) ||
    normalize(metadataPath) !== metadataPath
  ) {
    return undefined;
  }
  return metadataPath;
}

function collectDetachedForegroundReferences(
  entries: readonly SessionEntry[],
  sessionId: string,
  detachedSources: ReadonlySet<string>,
): Map<string, DetachedForegroundReference> {
  const calls = new Set<string>();
  for (const entry of entries) {
    const message = snapshotRecord(entry.message);
    if (message?.role !== "assistant" || !Array.isArray(message.content))
      continue;
    for (const value of message.content) {
      const call = snapshotRecord(value);
      if (
        call?.type !== "toolCall" ||
        call.name !== "subagent" ||
        typeof call.id !== "string" ||
        call.id.length === 0
      )
        continue;
      calls.add(call.id);
      if (calls.size > MAX_RUNS) return new Map();
    }
  }

  const results = new Map<string, JoinedResult>();
  entries.forEach((entry, ordinal) => {
    const message = snapshotRecord(entry.message);
    const callId = message?.toolCallId;
    if (
      message?.role !== "toolResult" ||
      typeof callId !== "string" ||
      !calls.has(callId) ||
      results.has(callId)
    )
      return;
    results.set(callId, {
      message,
      ordinal,
      timestamp: entry.timestamp,
    });
  });

  const references = new Map<string, DetachedForegroundReference>();
  for (const callId of calls) {
    const result = results.get(callId)?.message;
    const details = snapshotRecord(result?.details);
    const runId = readRawRunId(details?.runId);
    if (
      result?.toolName !== "subagent" ||
      details === undefined ||
      runId === undefined ||
      !Array.isArray(details.results)
    )
      continue;
    for (const value of details.results.slice(0, MAX_RUNS)) {
      const record = snapshotRecord(value);
      if (
        record === undefined ||
        record.detached !== true ||
        record.runId !== undefined
      )
        continue;
      const index = readChildIndex(record.index);
      if (index === undefined) continue;
      const sourceIdentity = opaqueSubagentSourceIdentity(
        sessionId,
        `${runId}#${index}`,
        "foreground",
      );
      if (!detachedSources.has(sourceIdentity)) continue;
      if (!references.has(sourceIdentity)) {
        if (references.size === MAX_RUNS) return new Map();
        const metadataPath = readMetadataReference(record.artifactPaths);
        references.set(sourceIdentity, {
          runId,
          ...(metadataPath === undefined ? {} : { metadataPath }),
        });
      }
    }
  }
  return references;
}

async function enrichCurrentLifecycle(
  entries: readonly SessionEntry[],
  sessionId: string,
  sessionFile: string,
  evidence: SubagentSourceEvidence,
): Promise<SubagentSourceEvidence> {
  try {
    const references = collectAsyncLifecycleReferences(entries, sessionId);
    if (references === undefined) return evidence;
    const observations: AgentRunSourceObservation[] = [];
    for (const observation of evidence.observations) {
      if (observations.length >= MAX_LIFECYCLE_OBSERVATIONS) return evidence;
      observations.push(observation);
    }
    const publicIdBySource = new Map(
      (evidence.aliases ?? []).map(({ sourceIdentity, publicId }) => [
        sourceIdentity,
        publicId,
      ]),
    );
    const persistedModels = new Set<string>();
    const persistedToolCalls = new Set<string>();
    const persistedAgents = new Set<string>();
    const persistedThinking = new Set<string>();
    const persistedStatuses = new Set<string>();
    const persistedDuration = new Set<string>();
    // Preserve latest reported token/cost field across partial publications.
    const persistedUsageByRunId = new Map<
      string,
      Pick<AgentRunUsage, "totalTokens" | "cost" | "costProvenance">
    >();
    for (const observation of observations) {
      const runId =
        publicIdBySource.get(observation.sourceIdentity) ?? observation.run.id;
      if (observation.run.model !== undefined) persistedModels.add(runId);
      if (observation.run.toolCalls !== undefined)
        persistedToolCalls.add(runId);
      if (observation.run.agent !== undefined) persistedAgents.add(runId);
      if (observation.run.thinking !== undefined) persistedThinking.add(runId);
      if (observation.run.status !== "unknown") persistedStatuses.add(runId);
      if (observation.run.durationMs !== undefined)
        persistedDuration.add(runId);
    }
    for (const observation of [...observations].sort(
      (left, right) => left.order - right.order,
    )) {
      const runId =
        publicIdBySource.get(observation.sourceIdentity) ?? observation.run.id;
      const current = persistedUsageByRunId.get(runId);
      const usage = observation.run.usage;
      if (usage === undefined) continue;
      // Provenance travels with the cost it qualifies.
      const costSource = usage.cost === undefined ? current : usage;
      persistedUsageByRunId.set(runId, {
        totalTokens: usage.totalTokens ?? current?.totalTokens,
        cost: costSource?.cost,
        costProvenance: costSource?.costProvenance,
      });
    }
    const logicalRunIdBySource = new Map(
      observations.map((observation) => [
        observation.sourceIdentity,
        publicIdBySource.get(observation.sourceIdentity) ?? observation.run.id,
      ]),
    );
    const enrichmentByRunId = new Map<
      string,
      Awaited<ReturnType<typeof readReferencedLifecycleEnrichment>>
    >();
    for (const [sourceIdentity, reference] of references) {
      const logicalRunId = logicalRunIdBySource.get(sourceIdentity);
      if (logicalRunId === undefined) continue;
      enrichmentByRunId.set(
        logicalRunId,
        await readReferencedLifecycleEnrichment(
          reference.asyncDir,
          reference.runId,
          sessionFile,
        ),
      );
    }

    return {
      ...evidence,
      observations: observations.map((observation) => {
        const logicalRunId =
          logicalRunIdBySource.get(observation.sourceIdentity) ??
          observation.run.id;
        const enrichment = enrichmentByRunId.get(logicalRunId);
        if (enrichment === undefined) return observation;
        const persistedUsage = persistedUsageByRunId.get(logicalRunId);
        const model =
          observation.run.model ??
          (persistedModels.has(logicalRunId) ? undefined : enrichment.model);
        const toolCalls =
          observation.run.toolCalls ??
          (persistedToolCalls.has(logicalRunId)
            ? undefined
            : enrichment.toolCalls);
        const agent =
          observation.run.agent ??
          (persistedAgents.has(logicalRunId) ? undefined : enrichment.agent);
        const thinking =
          observation.run.thinking ??
          (persistedThinking.has(logicalRunId)
            ? undefined
            : enrichment.thinking);
        const status =
          observation.run.status !== "unknown"
            ? observation.run.status
            : persistedStatuses.has(logicalRunId)
              ? observation.run.status
              : (enrichment.status ?? observation.run.status);
        const totalTokens =
          observation.run.usage?.totalTokens ??
          persistedUsage?.totalTokens ??
          enrichment.usage?.totalTokens;
        const cost =
          observation.run.usage?.cost ??
          persistedUsage?.cost ??
          enrichment.usage?.cost;
        // Lifecycle `status.json` cost carries no provenance.
        const costProvenance =
          observation.run.usage?.cost !== undefined
            ? observation.run.usage.costProvenance
            : persistedUsage?.cost !== undefined
              ? persistedUsage.costProvenance
              : undefined;
        const usage: AgentRunUsage | undefined =
          totalTokens === undefined && cost === undefined
            ? undefined
            : {
                // Keep component fields a durable source already filled.
                ...observation.run.usage,
                ...(totalTokens === undefined ? {} : { totalTokens }),
                ...(cost === undefined ? {} : { cost }),
              };
        if (usage !== undefined) {
          if (costProvenance === undefined) delete usage.costProvenance;
          else usage.costProvenance = costProvenance;
        }
        const durationMs =
          observation.run.durationMs ??
          (persistedDuration.has(logicalRunId)
            ? undefined
            : enrichment.durationMs);
        if (
          model === observation.run.model &&
          toolCalls === observation.run.toolCalls &&
          agent === observation.run.agent &&
          thinking === observation.run.thinking &&
          status === observation.run.status &&
          usage?.totalTokens === observation.run.usage?.totalTokens &&
          usage?.cost === observation.run.usage?.cost &&
          usage?.costProvenance === observation.run.usage?.costProvenance &&
          durationMs === observation.run.durationMs
        )
          return observation;
        return {
          ...observation,
          run: {
            ...observation.run,
            ...(agent === undefined ? {} : { agent }),
            ...(model === undefined ? {} : { model }),
            ...(thinking === undefined ? {} : { thinking }),
            ...(status === undefined ? {} : { status }),
            ...(usage === undefined ? {} : { usage }),
            ...(durationMs === undefined ? {} : { durationMs }),
            ...(toolCalls === undefined ? {} : { toolCalls }),
            effortCoverage: {
              ...observation.run.effortCoverage,
              ...(observation.run.durationMs === undefined &&
              durationMs !== undefined
                ? { duration: "partial" as const }
                : {}),
              ...(observation.run.usage?.totalTokens === undefined &&
              usage?.totalTokens !== undefined
                ? { usage: "partial" as const }
                : {}),
              ...(observation.run.usage?.cost === undefined &&
              usage?.cost !== undefined
                ? { cost: "partial" as const }
                : {}),
              ...(observation.run.toolCalls === undefined &&
              toolCalls !== undefined
                ? { tools: "partial" as const }
                : {}),
            },
          },
        };
      }),
    };
  } catch {
    return evidence;
  }
}

/** A successful `subagent` tool result and its record of details. */
type SubagentLaunch = {
  result: Readonly<Record<string, unknown>>;
  details: Readonly<Record<string, unknown>>;
};

/**
 * The successful `subagent` tool results of a session, each joined to its
 * persisted call by call id. `undefined` once more than `MAX_RUNS` calls exist.
 */
function readSubagentLaunchResults(
  entries: readonly SessionEntry[],
): SubagentLaunch[] | undefined {
  const callIds = collectSubagentCallIds(entries);
  if (callIds === undefined) return undefined;
  const results = new Map<string, JoinedResult>();
  for (const [ordinal, entry] of entries.entries()) {
    const message = snapshotRecord(entry.message);
    if (
      message?.role === "toolResult" &&
      typeof message.toolCallId === "string" &&
      callIds.has(message.toolCallId)
    ) {
      collectResult(message, entry.timestamp, ordinal, results);
    }
  }
  const launches: SubagentLaunch[] = [];
  for (const callId of callIds) {
    const launch = readSuccessfulLaunch(results.get(callId)?.message);
    if (launch !== undefined) launches.push(launch);
  }
  return launches;
}

/** The distinct, non-empty call ids of `subagent` calls; `undefined` past `MAX_RUNS`. */
function collectSubagentCallIds(
  entries: readonly SessionEntry[],
): Set<string> | undefined {
  const callIds = new Set<string>();
  for (const entry of entries) {
    const message = snapshotRecord(entry.message);
    if (message?.role !== "assistant" || !Array.isArray(message.content))
      continue;
    for (const value of message.content) {
      const call = snapshotRecord(value);
      if (
        call?.type !== "toolCall" ||
        call.name !== "subagent" ||
        typeof call.id !== "string" ||
        call.id.length === 0 ||
        callIds.has(call.id)
      ) {
        continue;
      }
      if (callIds.size >= MAX_RUNS) return undefined;
      callIds.add(call.id);
    }
  }
  return callIds;
}

function readSuccessfulLaunch(
  result: Readonly<Record<string, unknown>> | undefined,
): SubagentLaunch | undefined {
  if (
    result === undefined ||
    result.toolName !== "subagent" ||
    result.isError !== false
  ) {
    return undefined;
  }
  const details = snapshotRecord(result.details);
  return details === undefined ? undefined : { result, details };
}

function collectAsyncLifecycleReferences(
  entries: readonly SessionEntry[],
  sessionId: string,
): Map<string, { asyncDir: unknown; runId: string }> | undefined {
  const launches = readSubagentLaunchResults(entries);
  return launches === undefined
    ? undefined
    : asyncLifecycleReferences(launches, sessionId);
}

function asyncLifecycleReferences(
  launches: readonly SubagentLaunch[],
  sessionId: string,
): Map<string, { asyncDir: unknown; runId: string }> | undefined {
  const byRunId = new Map<string, { asyncDir: unknown; conflicted: boolean }>();
  for (const { result, details } of launches) {
    const runId = readAsyncLaunchRunId("subagent", result, details);
    if (runId === undefined) continue;
    const previous = byRunId.get(runId);
    if (previous === undefined) {
      if (byRunId.size >= MAX_RUNS) return undefined;
      byRunId.set(runId, { asyncDir: details.asyncDir, conflicted: false });
    } else if (previous.asyncDir !== details.asyncDir) {
      previous.conflicted = true;
    }
  }

  const references = new Map<string, { asyncDir: unknown; runId: string }>();
  for (const [runId, reference] of byRunId) {
    if (!reference.conflicted) {
      references.set(opaqueSubagentSourceIdentity(sessionId, runId, "async"), {
        asyncDir: reference.asyncDir,
        runId,
      });
    }
  }
  return references;
}

/** Bounded label grammar shared with the report projection. */
export function isAgentLabel(value: unknown): value is string {
  return typeof value === "string" && AGENT_LABEL.test(value);
}

/** Closed POSIX signal vocabulary shared with the report projection. */
export function isProcessSignal(value: unknown): value is string {
  return typeof value === "string" && PROCESS_SIGNALS.has(value);
}

/**
 * Derives subagent evidence from persisted Pi entries only: native tool
 * activity joined by `toolCallId`, plus cooperative rich runs read from the
 * documented tool-result projections and exact terminal workflow notifications.
 *
 * Child usage is a breakdown of the parent session's own tool-result usage and
 * is never added to session totals. Malformed or unknown input yields no rows;
 * nothing is ever guessed and no raw producer id, path, or task text leaves.
 */
export function readSubagentEvidence(
  entries: readonly SessionEntry[],
  sessionId: string,
): SubagentSourceEvidence {
  try {
    return deriveEvidence(entries, sessionId);
  } catch {
    return unavailableEvidence();
  }
}

/** A joined result plus the publishing entry's ordinal and timestamp. */
type JoinedResult = {
  message: Readonly<Record<string, unknown>>;
  ordinal: number;
  timestamp: string | undefined;
};

/** Publication provenance carried by one persisted result. */
type RunPublication = {
  observedAt?: string;
  evidenceToolId?: string;
};

type ObservationCursor = { value: number };

function deriveEvidence(
  entries: readonly SessionEntry[],
  sessionId: string,
): SubagentSourceEvidence {
  const calls: { name: string; callId?: string }[] = [];
  const resultsByCallId = new Map<string, JoinedResult>();
  entries.forEach((entry, ordinal) => {
    const message = snapshotRecord(entry.message);
    if (message === undefined) return;
    if (message.role === "assistant") collectCalls(message.content, calls);
    else if (message.role === "toolResult") {
      collectResult(message, entry.timestamp, ordinal, resultsByCallId);
    }
  });

  const asyncLaunchRunIds = new Set<string>();
  for (const call of calls) {
    const joined =
      call.callId === undefined ? undefined : resultsByCallId.get(call.callId);
    if (joined === undefined) continue;
    const launchRunId = readAsyncLaunchRunId(
      call.name,
      joined.message,
      snapshotRecord(joined.message.details) ?? {},
    );
    if (launchRunId !== undefined && asyncLaunchRunIds.size < MAX_RUNS) {
      asyncLaunchRunIds.add(launchRunId);
    }
  }
  // Pi session history preserves tool names and tool-result payloads, but not
  // which extension registered a tool or the effective waitTool.name setting.
  // Thus the exact launch runId cannot authenticate `details.completions[]`
  // under an arbitrary configured name. Only the fixed documented names above
  // are classified; custom configured names fail closed as ordinary tools.
  const recognizedCalls = calls;
  const countsByTool = new Map<string, number>();
  const publications: {
    result: Readonly<Record<string, unknown>>;
    publication: RunPublication;
    ordinal: number;
    toolName: string;
    callId?: string;
    isAsyncWait: boolean;
    successfulMatchingResult: boolean;
  }[] = [];
  let succeeded = 0;
  let failed = 0;
  let interrupted = 0;
  let totalTokens = 0;
  let cost = 0;
  let hasUsage = false;
  const usageCountedCallIds = new Set<string>();

  for (const call of recognizedCalls) {
    countsByTool.set(call.name, (countsByTool.get(call.name) ?? 0) + 1);
    const joined =
      call.callId === undefined ? undefined : resultsByCallId.get(call.callId);
    if (joined === undefined) {
      interrupted++;
      continue;
    }
    const result = joined.message;
    if (result.isError === true) failed++;
    else succeeded++;

    // Tool-result usage is already part of `usageComposition.toolResults` and
    // is counted once per call id, so an activity sum can never double count.
    const counted =
      call.callId !== undefined && usageCountedCallIds.has(call.callId);
    const usage = counted ? undefined : readPersistedUsage(result.usage);
    if (usage !== undefined && call.callId !== undefined) {
      usageCountedCallIds.add(call.callId);
      const nextTokens = totalTokens + usage.totalTokens;
      const nextCost = roundCost(cost + usage.cost);
      if (isBoundedTokens(nextTokens) && isBoundedCost(nextCost)) {
        totalTokens = nextTokens;
        cost = nextCost;
        hasUsage = true;
      }
    }
    publications.push({
      result,
      publication: publicationOf(joined),
      ordinal: joined.ordinal,
      toolName: call.name,
      ...(call.callId === undefined ? {} : { callId: call.callId }),
      isAsyncWait: ASYNC_WAIT_TOOL_NAMES.has(call.name),
      successfulMatchingResult:
        result.toolName === call.name && result.isError === false,
    });
  }

  // Persisted entry order, then producer row order, defines precedence.
  publications.sort((a, b) => a.ordinal - b.ordinal);
  const asyncCompletionRunIds = new Set<string>();
  const workflowLaunchRunIds = new Set<string>();
  let incompleteWorkflowInventory = false;
  for (const {
    result,
    toolName,
    isAsyncWait,
    successfulMatchingResult,
  } of publications) {
    const details = snapshotRecord(result.details);
    if (details === undefined) continue;
    if (
      successfulMatchingResult &&
      toolName === "subagent" &&
      details.mode === "workflow"
    ) {
      const workflowChildren = snapshotRecord(details.workflowChildren);
      if (workflowChildren?.inventoryComplete !== true) {
        incompleteWorkflowInventory = true;
      }
      const workflowRunId = readRawRunId(details.runId);
      if (workflowRunId !== undefined && workflowLaunchRunIds.size < MAX_RUNS) {
        workflowLaunchRunIds.add(workflowRunId);
      }
    }
    if (
      successfulMatchingResult &&
      isAsyncWait &&
      Array.isArray(details.completions)
    ) {
      for (const value of details.completions.slice(0, MAX_RUNS)) {
        const completion = snapshotRecord(value);
        if (
          completion === undefined ||
          isSuppressedAsyncWaitContainer(isAsyncWait, completion)
        ) {
          continue;
        }
        const completionRunId = readRawRunId(completion.runId);
        if (
          completionRunId !== undefined &&
          asyncCompletionRunIds.size < MAX_RUNS
        ) {
          asyncCompletionRunIds.add(completionRunId);
        }
      }
    }
  }
  for (const entry of entries) {
    for (const note of readAsyncNotificationRuns(entry, asyncLaunchRunIds)) {
      if (asyncCompletionRunIds.size < MAX_RUNS) {
        asyncCompletionRunIds.add(note.runId);
      }
    }
  }
  const aliases: AgentRunIdentityAlias[] = [];
  for (const runId of [...asyncLaunchRunIds].sort()) {
    if (!asyncCompletionRunIds.has(runId) || aliases.length >= MAX_RUNS * 2) {
      continue;
    }
    const canonicalIdentity =
      "subagent-canonical-" +
      canonicalOpaqueDigest(
        "subagent-run",
        sessionId,
        `canonical:async:${runId}`,
      );
    const publicId = opaqueSubagentId(sessionId, runId, "completion");
    aliases.push(
      {
        sourceIdentity: opaqueSubagentSourceIdentity(sessionId, runId, "async"),
        canonicalIdentity,
        publicId,
      },
      {
        sourceIdentity: opaqueSubagentSourceIdentity(
          sessionId,
          runId,
          "completion",
        ),
        canonicalIdentity,
        publicId,
      },
    );
  }
  const observationSources = [
    ...publications.map((publication) => ({
      ...publication,
      kind: "tool" as const,
    })),
    ...entries.flatMap((entry, ordinal) =>
      isSubagentNotification(entry)
        ? [{ kind: "notification" as const, ordinal, entry }]
        : [],
    ),
  ].sort((a, b) => a.ordinal - b.ordinal);
  const observations: Iterable<AgentRunSourceObservation> = {
    *[Symbol.iterator]() {
      const cursor = { value: 0 };
      for (const source of observationSources) {
        if (source.kind === "tool") {
          yield* collectRuns(
            source.result,
            source.publication,
            sessionId,
            cursor,
            source.toolName,
            source.successfulMatchingResult,
            source.isAsyncWait,
          );
        } else {
          yield* collectWorkflowNotificationRows(
            source.entry,
            workflowLaunchRunIds,
            sessionId,
            cursor,
          );
          yield* collectAsyncNotificationRows(
            source.entry,
            asyncLaunchRunIds,
            sessionId,
            cursor,
          );
        }
      }
    },
  };
  const hasObservations = !observations[Symbol.iterator]().next().done;

  const toolCounts = new Map<string, number>();
  for (const name of SUBAGENT_TOOL_NAMES) {
    const calls = countsByTool.get(name) ?? 0;
    if (calls === 0) continue;
    const shown = secretLikeValue(name) ? REDACTED : name;
    toolCounts.set(shown, (toolCounts.get(shown) ?? 0) + calls);
  }
  const activity: AgentToolActivity = {
    state: recognizedCalls.length > 0 ? "supported" : "unavailable",
    calls: recognizedCalls.length,
    succeeded,
    failed,
    interrupted,
    tools: [...toolCounts].map(([name, calls]) => ({ name, calls })),
    ...(hasUsage ? { usage: { totalTokens, cost } } : {}),
  };
  return {
    activity,
    observations: hasObservations ? observations : [],
    ...(aliases.length === 0 ? {} : { aliases }),
    state: hasObservations ? "supported" : "unavailable",
    ...(incompleteWorkflowInventory ? { coverage: "partial" as const } : {}),
    diagnostics: [],
  };
}

/** Publication provenance: publishing result timestamp and canonical tool id. */
function publicationOf(joined: JoinedResult): RunPublication {
  const observedAt = readObservedAt(joined.timestamp);
  const toolCallId = joined.message.toolCallId;
  const evidenceToolId =
    typeof toolCallId === "string" && TOOL_CALL_ID.test(toolCallId)
      ? `tool:${toolCallId}`
      : undefined;
  return {
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(evidenceToolId === undefined ? {} : { evidenceToolId }),
  };
}

function readObservedAt(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 35) return undefined;
  if (!ISO_INSTANT.test(value) || Number.isNaN(Date.parse(value))) {
    return undefined;
  }
  return value;
}

function collectCalls(
  content: unknown,
  calls: { name: string; callId?: string }[],
): void {
  if (!Array.isArray(content)) return;
  for (const value of content) {
    const call = snapshotRecord(value);
    if (call === undefined || call.type !== "toolCall") continue;
    if (typeof call.name !== "string" || !SUBAGENT_TOOLS.has(call.name))
      continue;
    calls.push({
      name: call.name,
      ...(typeof call.id === "string" && call.id.length > 0
        ? { callId: call.id }
        : {}),
    });
  }
}

function collectResult(
  message: Readonly<Record<string, unknown>>,
  timestamp: string | undefined,
  ordinal: number,
  results: Map<string, JoinedResult>,
): void {
  const callId = message.toolCallId;
  if (typeof callId !== "string" || callId.length === 0) return;
  // The first result wins the join, so a duplicate can never overwrite status.
  if (!results.has(callId))
    results.set(callId, { message, ordinal, timestamp });
}

function readAsyncLaunchRunId(
  toolName: string,
  result: Readonly<Record<string, unknown>>,
  details: Readonly<Record<string, unknown>>,
): string | undefined {
  if (
    toolName !== "subagent" ||
    result.toolName !== toolName ||
    result.isError !== false ||
    details.mode !== "single" ||
    !Array.isArray(details.results) ||
    details.results.length !== 0
  ) {
    return undefined;
  }
  const runId = readRawRunId(details.runId);
  return runId !== undefined && readRawRunId(details.asyncId) === runId
    ? runId
    : undefined;
}

function isSuppressedAsyncWaitContainer(
  isAsyncWait: boolean,
  completion: Readonly<Record<string, unknown>>,
): boolean {
  return (
    isAsyncWait &&
    (completion.mode === "workflow" || completion.mode === "parallel")
  );
}

/**
 * A wait completion declared `mode: "single"` publishes exactly one child for
 * one exact validated run id. When that child declares no `runId` key at all it
 * materializes no row of its own, so its validated usage group is the only
 * usage the run published and may ride on the completion row. Any other shape
 * attributes nothing: a missing, `parallel` or `workflow` mode, more than one
 * child, a child that declares a `runId` (usable or not — a present but
 * unusable claim is never re-read as an id-less child), or an unusable usage
 * group. Names, order, position, and parentage never establish this
 * attribution.
 */
function readSingleCompletionChild(
  completion: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  if (
    completion.mode !== "single" ||
    !Array.isArray(completion.results) ||
    completion.results.length !== 1
  ) {
    return undefined;
  }
  const child = snapshotRecord(completion.results[0]);
  if (child === undefined || Object.hasOwn(child, "runId")) {
    return undefined;
  }
  return readChildUsage(child.usage) === undefined ? undefined : child;
}

/** Reads documented `details.results[]`/`details.completions[]` rows. */
function* collectRuns(
  result: Readonly<Record<string, unknown>>,
  publication: RunPublication,
  sessionId: string,
  cursor: ObservationCursor,
  toolName: string,
  successfulMatchingResult: boolean,
  isAsyncWait: boolean,
  configuredWaitCompletionRunIds?: ReadonlySet<string>,
): Generator<AgentRunSourceObservation> {
  const details = snapshotRecord(result.details);
  if (details === undefined) return;
  const isConfiguredWait = configuredWaitCompletionRunIds !== undefined;
  // Aggregate run id used to parent rows that carry no run id of their own.
  // Producer semantics (pi-subagents `Details`, extension-api.md): this is the
  // identity of the run container that published the result - a foreground
  // fan-out run or a workflow run - whose children are its `(runId, index)`
  // members. It is a real parent relationship, but the container is not itself
  // an agent run and is never materialized as an AgentRun row, so the UI states
  // that distinction (L2's `orchestration-run` verdict) rather than reporting a
  // missing parent.
  const aggregateRunId = readRawRunId(details.runId);
  const aggregateParentId =
    aggregateRunId === undefined
      ? undefined
      : opaqueSubagentId(sessionId, aggregateRunId, "foreground-parent");
  const workflowParentId =
    aggregateRunId === undefined
      ? undefined
      : opaqueSubagentId(sessionId, aggregateRunId, "workflow-parent");

  // §8.5 replacement stays scoped to one publication surface. Workflow
  // result keys below attribute evidence to child rows; they never deduplicate
  // the result and workflow AgentRun identities.
  const workflowChildren = isConfiguredWait
    ? undefined
    : snapshotRecord(details.workflowChildren);
  const workflowChildRows = workflowChildren?.children;
  const workflowResultsByKey = readWorkflowResultMatches(
    details,
    workflowChildren,
  );
  const asyncLaunchRunId = readAsyncLaunchRunId(toolName, result, details);
  if (asyncLaunchRunId !== undefined) {
    // One producer async run id owns one public identity for its whole
    // lifecycle: the launch-only row already carries the settled `completion`
    // public id, which is exactly the canonical id the launch/completion
    // aliases below pin, so arriving completion evidence never renames the
    // row. The source identity keeps its distinct `async` surface, so the two
    // publications stay exact and separately addressable in private state.
    yield* pushRun(
      {},
      publication,
      opaqueSubagentId(sessionId, asyncLaunchRunId, "completion"),
      opaqueSubagentSourceIdentity(sessionId, asyncLaunchRunId, "async"),
      undefined,
      "disabled",
      cursor,
      "async",
    );
  }
  if (!isConfiguredWait && Array.isArray(details.results)) {
    for (const value of details.results.slice(0, MAX_RUNS)) {
      const record = snapshotRecord(value);
      if (record === undefined) continue;
      // A published `results[]` row may carry its own run id (an async or
      // completion-replayed run). Only foreground children without one fall
      // back to the aggregate run id plus the launch-order `index`; without
      // either the row is unidentifiable and skipped rather than collapsed
      // onto the parent (which would drop every child after the first).
      const rowRunId = readRawRunId(record.runId);
      const index = readChildIndex(record.index);
      const effortMode =
        rowRunId === undefined &&
        aggregateRunId !== undefined &&
        index !== undefined
          ? "enabled"
          : "disabled";
      const observationRawId =
        rowRunId !== undefined
          ? rowRunId
          : aggregateRunId === undefined || index === undefined
            ? undefined
            : `${aggregateRunId}#${index}`;
      const id =
        observationRawId === undefined
          ? undefined
          : opaqueSubagentId(sessionId, observationRawId, "foreground");
      const sourceIdentity =
        observationRawId === undefined
          ? undefined
          : opaqueSubagentSourceIdentity(
              sessionId,
              observationRawId,
              "foreground",
            );
      yield* pushRun(
        record,
        publication,
        id,
        sourceIdentity,
        aggregateParentId,
        effortMode,
        cursor,
        undefined,
        toolName === "subagent" && record.detached === true
          ? "detached"
          : undefined,
      );
    }
  }

  if (
    Array.isArray(details.completions) &&
    (!isAsyncWait || successfulMatchingResult)
  ) {
    for (const value of details.completions.slice(0, MAX_RUNS)) {
      const completion = snapshotRecord(value);
      if (completion === undefined) continue;
      const completionRunId = readRawRunId(completion.runId);
      if (
        configuredWaitCompletionRunIds !== undefined &&
        (completionRunId === undefined ||
          !configuredWaitCompletionRunIds.has(completionRunId))
      ) {
        continue;
      }
      const completionId =
        completionRunId === undefined
          ? undefined
          : opaqueSubagentId(sessionId, completionRunId, "completion");
      const completionSourceIdentity =
        completionRunId === undefined
          ? undefined
          : opaqueSubagentSourceIdentity(
              sessionId,
              completionRunId,
              "completion",
            );
      if (!isSuppressedAsyncWaitContainer(isAsyncWait, completion)) {
        // A single-run completion's lone id-less child carries the run's own
        // validated usage; every other completion shape stays unavailable.
        // Its model too, when the completion names none: pricing needs it.
        const singleChild = readSingleCompletionChild(completion);
        yield* pushRun(
          singleChild === undefined
            ? completion
            : {
                ...completion,
                usage: singleChild.usage,
                model: completion.model ?? singleChild.model,
              },
          publication,
          completionId,
          completionSourceIdentity,
          undefined,
          "disabled",
          cursor,
          isAsyncWait ? "async" : undefined,
        );
      }
      if (!Array.isArray(completion.results)) continue;
      for (const child of completion.results.slice(0, MAX_RUNS)) {
        const record = snapshotRecord(child);
        if (record === undefined) continue;
        // Nested completion children retain their own identity, but their
        // parent is the exact outer completion identity and domain. This is
        // parentage, not cross-surface correlation.
        const childRunId = readRawRunId(record.runId);
        const childId =
          childRunId === undefined
            ? undefined
            : opaqueSubagentId(sessionId, childRunId, "completion-child");
        const childSourceIdentity =
          childRunId === undefined
            ? undefined
            : opaqueSubagentSourceIdentity(
                sessionId,
                childRunId,
                "completion-child",
              );
        yield* pushRun(
          record,
          publication,
          childId,
          childSourceIdentity,
          completionRunId === undefined
            ? undefined
            : opaqueSubagentId(sessionId, completionRunId, "completion"),
          "disabled",
          cursor,
        );
      }
    }
  }

  // Workflow summaries remain a distinct publication surface. Parse them
  // after other arrays for deterministic output order; correlated evidence
  // does not replace a row from another surface.
  if (!isConfiguredWait && Array.isArray(workflowChildRows)) {
    for (const value of workflowChildRows.slice(0, MAX_RUNS)) {
      const record = snapshotRecord(value);
      if (record === undefined) continue;
      const workflowKey = readWorkflowKey(record.childId);
      const matchedResult =
        workflowKey === undefined
          ? undefined
          : workflowResultsByKey.get(workflowKey);
      const hasCorrelatedEffort =
        matchedResult !== undefined &&
        !Object.hasOwn(record, "progressSummary") &&
        Object.hasOwn(matchedResult, "progressSummary");
      const hasCorrelatedUsage =
        matchedResult !== undefined &&
        !Object.hasOwn(record, "usage") &&
        Object.hasOwn(matchedResult, "usage");
      // Workflow child summaries carry identity/state only; usage comes from
      // an exact-key-matched result row.
      const attributedRecord =
        matchedResult === undefined
          ? { ...record, usage: undefined }
          : {
              ...record,
              usage: hasCorrelatedUsage ? matchedResult.usage : undefined,
              ...(hasCorrelatedEffort
                ? { progressSummary: matchedResult.progressSummary }
                : {}),
            };
      const rowRunId = readRawRunId(record.runId);
      const index = readChildIndex(record.index);
      const observationRawId =
        rowRunId !== undefined
          ? rowRunId
          : aggregateRunId === undefined || index === undefined
            ? undefined
            : `${aggregateRunId}#${index}`;
      const id =
        observationRawId === undefined
          ? undefined
          : opaqueSubagentId(sessionId, observationRawId, "workflow");
      const sourceIdentity =
        observationRawId === undefined
          ? undefined
          : opaqueSubagentSourceIdentity(
              sessionId,
              observationRawId,
              "workflow",
            );
      yield* pushRun(
        attributedRecord,
        publication,
        id,
        sourceIdentity,
        workflowParentId,
        hasCorrelatedEffort ? "enabled" : "disabled",
        cursor,
      );
    }
  }
}

/**
 * A `subagent-notify` row for a plain async run (no `workflowRunId`) whose
 * `runId` exactly equals a validated async launch in the same session. Only
 * the bounded `agent` label and terminal `status` are consumed; duration,
 * paths, ids of other runs and every other field are ignored. A run id that
 * appears twice in one notice is withheld, like repeated workflow children.
 */
function readAsyncNotificationRuns(
  entry: SessionEntry,
  asyncLaunchRunIds: ReadonlySet<string>,
): { runId: string; record: Readonly<Record<string, unknown>> }[] {
  return [...readAsyncNotificationRows(entry, asyncLaunchRunIds)]
    .filter((row) => !row.claimOnly && !row.repeated)
    .map(({ runId, record }) => ({ runId, record }));
}

type NotificationRow = {
  runId: string;
  record: Readonly<Record<string, unknown>>;
  /** The notice publishes this run id more than once. */
  repeated: boolean;
  /** A workflow row or a run this session does not prove: it may only claim a path. */
  claimOnly: boolean;
};

/**
 * Every row a notice publishes, repeats included and flagged, so a consumer
 * that must treat a repeated claim as ambiguity can still see it. A plain
 * async row of a launch-proven run is a full row; any other row with a usable
 * run id is `claimOnly`, which status consumers skip.
 */
function* readAsyncNotificationRows(
  entry: SessionEntry,
  asyncLaunchRunIds: ReadonlySet<string>,
): Generator<NotificationRow> {
  if (!isSubagentNotification(entry)) return;
  const details = snapshotRecord(entry.details);
  if (
    details === undefined ||
    !Array.isArray(details.runs) ||
    details.runs.length > MAX_RUNS
  ) {
    return;
  }
  const rows: {
    runId: string;
    record: Readonly<Record<string, unknown>>;
    claimOnly: boolean;
  }[] = [];
  for (const value of details.runs) {
    const run = snapshotRecord(value);
    const runId = readRawRunId(run?.runId);
    if (run === undefined || runId === undefined) continue;
    const claimOnly =
      Object.hasOwn(run, "workflowRunId") || !asyncLaunchRunIds.has(runId);
    rows.push({ runId, record: run, claimOnly });
  }
  const counts = new Map<string, number>();
  for (const { runId, claimOnly } of rows) {
    if (!claimOnly) counts.set(runId, (counts.get(runId) ?? 0) + 1);
  }
  for (const row of rows) {
    yield { ...row, repeated: (counts.get(row.runId) ?? 0) > 1 };
  }
}

/**
 * ADR 0028: the run ids of the workflows this session launched successfully, or
 * `undefined` past the call bound. Only their notices may name child runs.
 */
function collectWorkflowLaunchRunIds(
  launches: readonly SubagentLaunch[],
): Set<string> {
  const runIds = new Set<string>();
  for (const { details } of launches) {
    const runId =
      details.mode === "workflow" ? readRawRunId(details.runId) : undefined;
    // At most `MAX_RUNS` launches exist (`readSubagentLaunchResults`), so the set is bounded.
    if (runId !== undefined) runIds.add(runId);
  }
  return runIds;
}

/**
 * Plain async rows (each publishes its own path) and workflow children (the
 * producer's directory keyed by the child run id), in persisted notice order.
 */
function* locatorNotices(
  entries: readonly SessionEntry[],
  asyncRunIds: ReadonlySet<string>,
  workflowRunIds: ReadonlySet<string>,
  parentSessionFile: string,
) {
  for (const entry of entries) {
    yield* readAsyncNotificationRows(entry, asyncRunIds);
    for (const { runId, repeated } of readWorkflowNoticeChildren(
      entry,
      workflowRunIds,
    )) {
      const path = workflowChildSessionFile(parentSessionFile, runId);
      if (path !== undefined) yield { runId, record: {}, path, repeated };
    }
  }
}

/**
 * ADR 0028: child-session locators for runs whose launch this session proves:
 * the path a plain async notice publishes, or the producer's directory for a
 * workflow child. Selection withholds ambiguous claims.
 */
export function readChildSessionLocators(
  entries: readonly SessionEntry[],
  sessionId: string,
  parentSessionFile: string,
): ChildSessionLocator[] {
  try {
    const results = readSubagentLaunchResults(entries);
    if (results === undefined) return [];
    const launches = asyncLifecycleReferences(results, sessionId);
    if (launches === undefined) return [];
    const workflowRunIds = collectWorkflowLaunchRunIds(results);
    const asyncRunIds = new Set(
      [...launches.values()].map(({ runId }) => runId),
    );
    return selectChildSessionLocators(
      locatorNotices(entries, asyncRunIds, workflowRunIds, parentSessionFile),
    );
  } catch {
    return [];
  }
}

/** The only entry kind whose `details.runs[]` this adapter reads. */
function isSubagentNotification(entry: SessionEntry): boolean {
  return (
    entry.type === "custom_message" && entry.customType === "subagent-notify"
  );
}

function* collectAsyncNotificationRows(
  entry: SessionEntry,
  asyncLaunchRunIds: ReadonlySet<string>,
  sessionId: string,
  cursor: ObservationCursor,
): Generator<AgentRunSourceObservation> {
  const observedAt = readObservedAt(entry.timestamp);
  const publication: RunPublication =
    observedAt === undefined ? {} : { observedAt };
  for (const { runId, record } of readAsyncNotificationRuns(
    entry,
    asyncLaunchRunIds,
  )) {
    const status = record.status;
    yield* pushRun(
      {
        // New persisted-string surface: drop a secret-shaped label, keep the run.
        ...(isAgentLabel(record.agent) && !secretLikeValue(record.agent)
          ? { agent: record.agent }
          : {}),
        ...(typeof status === "string" && status.length <= 32
          ? { state: status }
          : {}),
      },
      publication,
      opaqueSubagentId(sessionId, runId, "completion"),
      opaqueSubagentSourceIdentity(sessionId, runId, "completion"),
      undefined,
      "disabled",
      cursor,
      "async",
    );
  }
}

type WorkflowNoticeChild = {
  workflowRunId: string;
  record: Readonly<Record<string, unknown>>;
  runId: string;
  /** The same workflow publishes this child run id more than once. */
  repeated: boolean;
};

/**
 * Every well-formed child a notice publishes for a workflow whose launch this
 * session proves, repeats included and flagged. The notice row must be the
 * workflow's own (`workflowRunId` equal to `runId`).
 */
function* readWorkflowNoticeChildren(
  entry: SessionEntry,
  workflowLaunchRunIds: ReadonlySet<string>,
): Generator<WorkflowNoticeChild> {
  if (!isSubagentNotification(entry)) return;
  const details = snapshotRecord(entry.details);
  if (
    details === undefined ||
    !Array.isArray(details.runs) ||
    details.runs.length > MAX_RUNS
  ) {
    return;
  }
  for (const value of details.runs) {
    const run = snapshotRecord(value);
    const runId = readRawRunId(run?.runId);
    const workflowRunId = readRawRunId(run?.workflowRunId);
    if (
      run === undefined ||
      runId === undefined ||
      workflowRunId !== runId ||
      !workflowLaunchRunIds.has(workflowRunId) ||
      !Array.isArray(run.childRuns) ||
      run.childRuns.length > MAX_RUNS
    ) {
      continue;
    }
    const children: {
      record: Readonly<Record<string, unknown>>;
      runId: string;
    }[] = [];
    const counts = new Map<string, number>();
    for (const childValue of run.childRuns) {
      const child = snapshotRecord(childValue);
      const childRunId = readRawRunId(child?.runId);
      if (
        child === undefined ||
        childRunId === undefined ||
        childRunId === "unavailable"
      ) {
        continue;
      }
      children.push({ record: child, runId: childRunId });
      counts.set(childRunId, (counts.get(childRunId) ?? 0) + 1);
    }
    for (const { record, runId: childRunId } of children) {
      yield {
        workflowRunId,
        record,
        runId: childRunId,
        repeated: counts.get(childRunId) !== 1,
      };
    }
  }
}

function* collectWorkflowNotificationRows(
  entry: SessionEntry,
  workflowLaunchRunIds: ReadonlySet<string>,
  sessionId: string,
  cursor: ObservationCursor,
): Generator<AgentRunSourceObservation> {
  const observedAt = readObservedAt(entry.timestamp);
  const publication: RunPublication =
    observedAt === undefined ? {} : { observedAt };
  for (const {
    workflowRunId,
    record,
    runId: childRunId,
    repeated,
  } of readWorkflowNoticeChildren(entry, workflowLaunchRunIds)) {
    if (repeated) continue;
    const parentId = opaqueSubagentId(
      sessionId,
      workflowRunId,
      "workflow-parent",
    );
    const status = record.status;
    const runRecord = {
      ...(isAgentLabel(record.agent) ? { agent: record.agent } : {}),
      ...(typeof status === "string" && status.length <= 32
        ? { state: status }
        : {}),
    };
    yield* pushRun(
      runRecord,
      publication,
      opaqueSubagentId(sessionId, childRunId, "workflow"),
      opaqueSubagentSourceIdentity(sessionId, childRunId, "workflow"),
      parentId,
      "disabled",
      cursor,
    );
  }
}

function* pushRun(
  record: Readonly<Record<string, unknown>>,
  publication: RunPublication,
  id: string | undefined,
  sourceIdentity: string | undefined,
  parentId: string | undefined,
  effortMode: "enabled" | "disabled",
  cursor: ObservationCursor,
  executionKind?: "async",
  executionDisposition?: "detached",
): Generator<AgentRunSourceObservation> {
  if (id === undefined || sourceIdentity === undefined) return;
  yield {
    sourceIdentity,
    order: cursor.value++,
    run: toAgentRun(
      record,
      publication,
      id,
      parentId,
      effortMode,
      executionKind,
      executionDisposition,
    ),
  };
}

function readEffort(record: Readonly<Record<string, unknown>>): {
  durationMs?: number;
  toolCalls?: number;
} {
  const progress = snapshotRecord(record.progressSummary);
  const durationMs = progress?.durationMs;
  const toolCalls = progress?.toolCount;
  return {
    ...(typeof durationMs === "number" &&
    Number.isSafeInteger(durationMs) &&
    durationMs >= 0 &&
    durationMs <= MAX_DURATION_MS
      ? { durationMs }
      : {}),
    ...(typeof toolCalls === "number" &&
    Number.isSafeInteger(toolCalls) &&
    toolCalls >= 0 &&
    toolCalls <= MAX_AGENT_RUN_TOOL_CALLS
      ? { toolCalls }
      : {}),
  };
}

/**
 * Bounded failure derived only from closed producer evidence: a non-zero exit
 * code, a known POSIX signal, an explicit completion failure, or an absent
 * output state. Free-text reasons never become evidence.
 */
function readAgentFailure(
  record: Readonly<Record<string, unknown>>,
): AgentFailure | undefined {
  // R21 precedence: signal first (it carries the process cause), then exit
  // code, then an explicit failure, then absent output.
  const signal = record.processSignal;
  if (isProcessSignal(signal)) {
    return { reason: "process-signal", detail: signal };
  }
  const exitCode = record.exitCode;
  if (
    typeof exitCode === "number" &&
    Number.isSafeInteger(exitCode) &&
    exitCode >= 0 &&
    exitCode <= MAX_EXIT_CODE &&
    exitCode !== 0
  ) {
    return { reason: "exit-nonzero", detail: exitCode };
  }
  if (record.success === false) return { reason: "completion-failed" };
  if (record.outputState === "absent") return { reason: "output-absent" };
  return undefined;
}

function toAgentRun(
  record: Readonly<Record<string, unknown>>,
  publication: RunPublication,
  id: string,
  parentId: string | undefined,
  effortMode: "enabled" | "disabled",
  executionKind?: "async",
  executionDisposition?: "detached",
): AgentRun {
  const agent = isAgentLabel(record.agent) ? record.agent : undefined;
  const model = boundedProducerLabel(record.model);
  const thinking = boundedProducerLabel(record.thinking);
  const failure = readAgentFailure(record);
  const usage = readChildUsage(record.usage, record.model);
  const effort = effortMode === "enabled" ? readEffort(record) : {};
  const hasTokens = usage?.totalTokens !== undefined;
  const hasCost = usage?.cost !== undefined;
  return {
    id,
    ...(parentId === undefined ? {} : { parentId }),
    ...(executionKind === undefined ? {} : { executionKind }),
    ...(executionDisposition === undefined ? {} : { executionDisposition }),
    ...(agent === undefined ? {} : { agent }),
    status: mapRunStatus(record, executionDisposition),
    confidence: "cooperative",
    ...(usage === undefined ? {} : { usage }),
    ...(publication.observedAt === undefined
      ? {}
      : { observedAt: publication.observedAt }),
    ...(publication.evidenceToolId === undefined
      ? {}
      : { evidenceToolId: publication.evidenceToolId }),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(failure === undefined ? {} : { failure }),
    ...(effort.durationMs === undefined
      ? {}
      : { durationMs: effort.durationMs }),
    ...(effort.toolCalls === undefined ? {} : { toolCalls: effort.toolCalls }),
    effortCoverage: {
      duration: effort.durationMs === undefined ? "unavailable" : "partial",
      generations: "unavailable",
      tools: effort.toolCalls === undefined ? "unavailable" : "partial",
      errors: "unavailable",
      usage: hasTokens ? "partial" : "unavailable",
      cost: hasCost ? "partial" : "unavailable",
    },
  };
}

/**
 * Closed status vocabulary from the documented producer fields. An unknown
 * term resolves to `unknown`; it is never guessed from unrelated fields.
 */
function mapRunStatus(
  record: Readonly<Record<string, unknown>>,
  executionDisposition?: "detached",
): AgentRun["status"] {
  if (
    record.interrupted === true ||
    record.timedOut === true ||
    record.stopped === true
  ) {
    return "interrupted";
  }
  if (record.success === true) return "succeeded";
  if (record.success === false) return "failed";
  if (typeof record.state === "string") {
    switch (record.state) {
      case "complete":
      case "completed":
      case "succeeded":
        return "succeeded";
      case "failed":
      case "error":
        return "failed";
      case "running":
      case "queued":
      case "pending":
      case "started":
        return executionDisposition === "detached" ? "unknown" : "running";
      case "cancelled":
      case "canceled":
      case "interrupted":
      case "stopped":
      case "aborted":
      case "killed":
        return "interrupted";
      default:
        return "unknown";
    }
  }
  if (
    typeof record.exitCode === "number" &&
    Number.isSafeInteger(record.exitCode)
  ) {
    return executionDisposition === "detached" && record.exitCode === -2
      ? "unknown"
      : record.exitCode === 0
        ? "succeeded"
        : "failed";
  }
  return "unknown";
}

/**
 * Validates a persisted tool-result usage record. A missing or malformed
 * record stays absent so unknown never becomes a fabricated zero.
 */
function readPersistedUsage(value: unknown): Usage | undefined {
  const usage = snapshotRecord(value);
  if (usage === undefined) return undefined;
  const totalTokens = isBoundedTokens(usage.totalTokens)
    ? usage.totalTokens
    : undefined;
  const cost = readCostTotal(usage.cost);
  if (totalTokens === undefined || cost === undefined) return undefined;
  return { totalTokens, cost };
}

/**
 * Reads a child usage group only when it is complete: all four token parts and
 * a numeric cost must be present, and the total is their sum. Partial groups
 * yield no usage rather than a zero-filled row. A zero cost under a
 * claude-bridge `model` label is priced (ADR 0030).
 */
function readChildUsage(
  value: unknown,
  model?: unknown,
): AgentRunUsage | undefined {
  const usage = snapshotRecord(value);
  if (usage === undefined) return undefined;
  const tokens = readChildTokens(usage);
  const totalTokens =
    tokens === undefined
      ? undefined
      : tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  const boundedTotalTokens = isBoundedTokens(totalTokens)
    ? totalTokens
    : undefined;
  const cost = readChildCost(usage.cost, tokens, model);
  if (boundedTotalTokens === undefined && cost === undefined) return undefined;
  return {
    ...(boundedTotalTokens === undefined
      ? {}
      : { totalTokens: boundedTotalTokens }),
    ...cost,
  };
}

function readChildTokens(
  usage: Readonly<Record<string, unknown>>,
): ClaudeBridgeTokens | undefined {
  const { input, output, cacheRead, cacheWrite } = usage;
  return isBoundedTokens(input) &&
    isBoundedTokens(output) &&
    isBoundedTokens(cacheRead) &&
    isBoundedTokens(cacheWrite)
    ? { input, output, cacheRead, cacheWrite }
    : undefined;
}

function readChildCost(
  value: unknown,
  tokens: ClaudeBridgeTokens | undefined,
  model: unknown,
): Pick<AgentRunUsage, "cost" | "costProvenance"> | undefined {
  if (!isBoundedCost(value)) return undefined;
  const estimate =
    value === 0 && tokens !== undefined
      ? estimateClaudeBridgeRunCost(tokens, model)
      : undefined;
  // A zero-token run prices to 0 and stays an unlabelled persisted zero.
  return estimate === undefined || estimate === 0
    ? { cost: roundCost(value) }
    : { cost: roundCost(estimate), costProvenance: "catalog-estimate" };
}

function readCostTotal(value: unknown): number | undefined {
  if (isBoundedCost(value)) return roundCost(value);
  const cost = snapshotRecord(value);
  if (cost === undefined) return undefined;
  return isBoundedCost(cost.total) ? roundCost(cost.total) : undefined;
}

/**
 * Reads documented `details.completions[]` rows keyed by the opaque identity
 * of the run that published the reference. The raw path and raw run id are
 * held only long enough to validate them, then discarded.
 *
 * Archive references are followed only from `details.completions[]` because
 * that is the only surface the pinned producer publishes `archivePath` on
 * (`WaitCompletion` in pi-subagents). Child-row references are deliberately
 * not followed: the archive records the aggregate run's own `runId`, while a
 * foreground child is identified as `opaque("<aggregate>#<index>")`, so
 * validating a child-level reference would require weakening the exact-runId
 * check that makes the archive adapter trustworthy. A `details.results[]` row
 * that happens to publish `archivePath` is therefore deliberately ignored —
 * the run keeps `artifacts` absent (not `"missing"`).
 */
function collectArchiveReferences(
  entries: readonly SessionEntry[],
  sessionId: string,
): Map<string, { path: string; runId: string }> {
  const references = new Map<string, { path: string; runId: string }>();
  for (const entry of entries) {
    const message = snapshotRecord(entry.message);
    if (message === undefined || message.role !== "toolResult") continue;
    if (
      typeof message.toolName !== "string" ||
      !SUBAGENT_TOOLS.has(message.toolName)
    ) {
      continue;
    }
    const details = snapshotRecord(message.details);
    if (details === undefined || !Array.isArray(details.completions)) continue;
    for (const value of details.completions.slice(0, MAX_RUNS)) {
      const completion = snapshotRecord(value);
      if (completion === undefined) continue;
      const runId = readRawRunId(completion.runId);
      const path = readArchivePath(completion.archivePath);
      if (runId === undefined || path === undefined) continue;
      const sourceIdentity = opaqueSubagentSourceIdentity(
        sessionId,
        runId,
        "completion",
      );
      if (!references.has(sourceIdentity) && references.size < MAX_RUNS) {
        references.set(sourceIdentity, { path, runId });
      }
    }
  }
  return references;
}

/**
 * A published reference must be a non-empty string no longer than
 * `MAX_ARCHIVE_PATH`; `isAbsolute` is checked at read.
 */
function readArchivePath(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ARCHIVE_PATH
    ? value
    : undefined;
}

function readRawRunId(value: unknown): string | undefined {
  return typeof value === "string" && RAW_RUN_ID.test(value)
    ? value
    : undefined;
}

function readWorkflowKey(value: unknown): string | undefined {
  return typeof value === "string" && WORKFLOW_KEY.test(value)
    ? value
    : undefined;
}

function readWorkflowResultMatches(
  details: Readonly<Record<string, unknown>>,
  workflowChildren: Readonly<Record<string, unknown>> | undefined,
): Map<string, Readonly<Record<string, unknown>>> {
  const results = details.results;
  const children = workflowChildren?.children;
  if (
    details.mode !== "workflow" ||
    workflowChildren === undefined ||
    Object.keys(workflowChildren).some(
      (field) => !WORKFLOW_SUMMARY_FIELDS.has(field),
    ) ||
    workflowChildren.version !== 1 ||
    !isBoundedWorkflowText(details.runId, MAX_WORKFLOW_ID_BYTES) ||
    !isBoundedWorkflowText(
      workflowChildren.parentToolCallId,
      MAX_WORKFLOW_ID_BYTES,
    ) ||
    workflowChildren.workflowRunId !== details.runId ||
    workflowChildren.inventoryComplete !== true ||
    typeof workflowChildren.workflowState !== "string" ||
    !WORKFLOW_SUMMARY_STATES.has(workflowChildren.workflowState) ||
    !Array.isArray(results) ||
    !Array.isArray(children) ||
    results.length > MAX_RUNS ||
    children.length > MAX_RUNS
  ) {
    return new Map();
  }

  const resultsByKey = new Map<string, Readonly<Record<string, unknown>>>();
  const duplicateResultKeys = new Set<string>();
  for (const value of results) {
    const record = snapshotRecord(value);
    const key = readWorkflowKey(record?.workflowKey);
    if (record === undefined || key === undefined) continue;
    if (resultsByKey.has(key)) duplicateResultKeys.add(key);
    else resultsByKey.set(key, record);
  }

  const childCounts = new Map<string, number>();
  for (const value of children) {
    const record = snapshotRecord(value);
    if (!isSupportedWorkflowChild(record)) return new Map();
    const key = readWorkflowKey(record.childId);
    if (key === undefined) return new Map();
    childCounts.set(key, (childCounts.get(key) ?? 0) + 1);
  }
  for (const key of resultsByKey.keys()) {
    if (duplicateResultKeys.has(key) || childCounts.get(key) !== 1) {
      resultsByKey.delete(key);
    }
  }
  return resultsByKey;
}

function isBoundedWorkflowText(
  value: unknown,
  maxBytes: number,
): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    Buffer.byteLength(value, "utf8") <= maxBytes
  );
}

function isSupportedWorkflowChild(
  value: Readonly<Record<string, unknown>> | undefined,
): value is Readonly<Record<string, unknown>> {
  if (
    value === undefined ||
    Object.keys(value).some((field) => !WORKFLOW_CHILD_FIELDS.has(field)) ||
    readWorkflowKey(value.childId) === undefined ||
    typeof value.state !== "string" ||
    !WORKFLOW_CHILD_STATES.has(value.state)
  ) {
    return false;
  }
  for (const [field, maxBytes] of Object.entries(WORKFLOW_CHILD_TEXT_LIMITS)) {
    if (
      value[field] !== undefined &&
      !isBoundedWorkflowText(value[field], maxBytes)
    ) {
      return false;
    }
  }
  return (
    value.activity === undefined ||
    (value.state === "running" && isSupportedWorkflowActivity(value.activity))
  );
}

function isSupportedWorkflowActivity(value: unknown): boolean {
  const activity = snapshotRecord(value);
  if (activity === undefined) return false;
  return Object.entries(activity).every(([field, counter]) =>
    field === "currentTool"
      ? isBoundedWorkflowText(counter, 256)
      : WORKFLOW_ACTIVITY_COUNTERS.has(field) &&
        typeof counter === "number" &&
        Number.isFinite(counter) &&
        counter >= 0,
  );
}

/** A foreground child's stable identity within its aggregate run. Only a safe
 * non-negative integer is usable; anything else leaves the row unidentifiable.
 */
function readChildIndex(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Producer run ids are producer-controlled metadata. Hash them session-scoped
 * through the canonical opaque-id binding before they leave this adapter, so
 * reports retain explicit parentage without copying or cross-session-colliding
 * IDs. Every identity is surface-scoped: the pre-ADR-0022 unscoped digest is
 * not reachable from this adapter.
 */
function opaqueSubagentId(
  sessionId: string,
  id: string,
  surface: string,
): string {
  return `subagent-${canonicalOpaqueDigest("subagent-run", sessionId, `${surface}:${id}`)}`;
}

function opaqueSubagentSourceIdentity(
  sessionId: string,
  id: string,
  surface: string,
): string {
  return `subagent-source-${canonicalOpaqueDigest(
    "subagent-run",
    sessionId,
    `source:${surface}:${id}`,
  )}`;
}

function isBoundedTokens(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_TOTAL_TOKENS
  );
}

function isBoundedCost(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_COST
  );
}

function snapshotRecord(
  value: unknown,
): Readonly<Record<string, unknown>> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;

  const descriptors = Object.getOwnPropertyDescriptors(value);
  const snapshot: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string") return undefined;
    const descriptor = descriptors[key];
    if (descriptor?.enumerable !== true || !("value" in descriptor)) {
      return undefined;
    }
    snapshot[key] = descriptor.value;
  }
  return Object.freeze(snapshot);
}

function unavailableEvidence(): SubagentSourceEvidence {
  return {
    activity: {
      state: "unavailable",
      calls: 0,
      succeeded: 0,
      failed: 0,
      interrupted: 0,
      tools: [],
    },
    observations: [],
    state: "unavailable",
    diagnostics: [],
  };
}
