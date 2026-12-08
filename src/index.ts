import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { completeInspectorCommand } from "./commands/completions.ts";
import {
  type InspectorCommand,
  parseInspectorCommand,
} from "./commands/grammar.ts";
import { createInspectorHelpComponent } from "./commands/help.ts";
import {
  type InspectorSettings,
  type ResolvedConfig,
  readSettings,
  readSettingsSync,
  resolveConfig,
} from "./config/settings.ts";
import type { Scope, SessionEntry } from "./core/events.ts";
import {
  type FoldedAggregateEvidence,
  isBoundedIsoInstant,
  type L0Evidence,
  type LiveTimingObservation,
} from "./core/evidence.ts";
import {
  foldedFromCheckpointAggregates,
  mergeFoldedCounters,
} from "./core/live-counter-fold.ts";
import { presenceKeys } from "./core/presence.ts";
import { createDebugFileSink } from "./debug/file.ts";
import { configureDebugLog, debugLog, debugLogEnabled } from "./debug/log.ts";
import { reportIntegrations } from "./integrations/catalog.ts";
import { readCanonicalContributions } from "./integrations/contributions.ts";
import { integrations } from "./integrations/index.ts";
import type { InventorySnapshot } from "./integrations/inventory.ts";
import {
  type LiveCounterApi,
  type LiveCounterRegistration,
  type LiveCounterWriter,
  liveCounterIdentity,
  registerLiveCounters as registerLiveCounterProducers,
} from "./integrations/live-counters.ts";
import { readPresence } from "./integrations/presence.ts";
import { readSkillInvocations } from "./integrations/skill-invocations.ts";
import {
  readSubagentEvidenceWithArchives,
  type SubagentSourceEvidence,
} from "./integrations/subagents.ts";
import { readChildSessionProjections } from "./pi/child-sessions.ts";
import type { LiveObserverApi } from "./pi/live.ts";
import {
  type LiveWalRegistration,
  type LiveWalWriter,
  registerLiveWal,
} from "./pi/live-wal.ts";
import {
  readSessionInventory,
  refreshSessionInventory,
  registerSessionShutdown,
  registerSessionStartTracking,
} from "./pi/session-start.ts";
import { setupSessionWal } from "./pi/session-wal.ts";
import { trackPiSession } from "./pi/tracking-pi.ts";
import { type Checkpoint, readCheckpoint } from "./storage/checkpoint.ts";
import {
  boundInventorySnapshot,
  readInventorySnapshot,
  refreshInventorySnapshot,
} from "./storage/inventory-snapshot.ts";
import { maintainSession, scheduleMaintenance } from "./storage/maintenance.ts";
import { type RecoveredWalRecord, recoverSession } from "./storage/recovery.ts";
import { protectedSessionSources } from "./storage/report-sources.ts";
import { createWalWriter } from "./storage/wal.ts";
import { loadCurrentView, loadInspectorBundle } from "./ui/bundle.ts";
import { createCurrentTuiComponent } from "./ui/current-tui.ts";
import { sessionInvalidationSignal } from "./ui/invalidation.ts";
import { loadHistorySessionPage } from "./ui/history-page.ts";
import { renderJson } from "./ui/json.ts";
import { loadCurrentSessionReport } from "./ui/load-current.ts";
import {
  loadGlobalReport,
  loadHistoryReports,
  loadHistorySessionReport,
  type SessionEvidenceProvider,
} from "./ui/load-history.ts";
import type { SessionObservation } from "./ui/observation.ts";
import {
  generatedReportPath,
  generatedSnapshotPath,
  isExplicitReportOutput,
  writeReportOutput,
} from "./ui/report-output.ts";
import type { InspectorServerContext } from "./ui/server.ts";
import type { SnapshotDto } from "./ui/snapshot.ts";
import {
  projectCurrentView,
  projectGlobalReport,
  projectHistoricalSession,
  projectHistoryReport,
  projectHistorySessionPage,
  projectInspectorUi,
} from "./ui/ui-projection.ts";

type SessionStartTrackingApi = Parameters<
  typeof registerSessionStartTracking
>[0];
type ReportInventoryApi = Parameters<typeof refreshSessionInventory>[0]["api"];
type SessionTracker = Parameters<typeof registerSessionStartTracking>[2];
type SessionWalSetup = (input: {
  root: string;
  sessionId: string;
  sessionFile: string;
  api: unknown;
  /** Identity of the runtime that owns the setup being performed. */
  runtimeId: string;
}) => Promise<void>;

const description = "Open Pi Session Inspector reports";

/** Bounded refusal for a snapshot of a session no manifest declares. */
const SESSION_SNAPSHOT_UNAVAILABLE =
  "Inspector session snapshot is unavailable.";

/** Bounded refusal for a JSON export of a session no manifest declares. */
const SESSION_JSON_UNAVAILABLE =
  "Inspector session JSON report is unavailable.";

/**
 * Bounded refusal for an explicit snapshot destination that is not a
 * user-owned HTML export outside Pi's session directory. It names the
 * constraint, never the rejected path.
 */
const SNAPSHOT_OUTPUT_REFUSED =
  "Inspector snapshot output must be a user-owned .html file outside the Pi session directory.";

/**
 * Bounded refusal for an explicit JSON export destination that could name a
 * Pi session source. It names the constraint, never the rejected path.
 */
const JSON_OUTPUT_REFUSED =
  "Inspector JSON output must be a user-owned .json file, never a Pi session source.";

/**
 * Live observer state kept per tracked session so a repeated promotion cannot
 * overwrite another session's writer/readiness/inventory, and so a second
 * registration for the same session never adds a duplicate listener set.
 */
type LiveSessionState = {
  writer?: LiveWalWriter;
  /** Bounded live-producer state (R29); its overflow count reaches L1. */
  live?: LiveWalRegistration;
  /**
   * Integration keys observed live in this process. Generic: the live hook
   * reports a sighting for its own key and nothing here names an integration.
   */
  observedPresence: string[];
  inventory?: InventorySnapshot;
  /**
   * The observation instant of `inventory`, captured once per successful
   * observation (spec §14.2). Threaded into checkpoint `resourceCounts` so the
   * counts' observation time is never the checkpoint write clock (R52).
   */
  inventoryObservedAt?: string;
  inventoryNames: ReadonlySet<string>;
};
const liveSessions = new Map<string, LiveSessionState>();
/** Latest promoted session location, used to refresh the snapshot on reload. */
let liveInventoryScope: { root: string; sessionId: string } | undefined;

function liveSession(sessionId: string): LiveSessionState {
  let state = liveSessions.get(sessionId);
  if (state === undefined) {
    state = { observedPresence: [], inventoryNames: new Set<string>() };
    liveSessions.set(sessionId, state);
  }
  return state;
}

function rememberInventory(
  inventory: InventorySnapshot,
  scope: { root: string; sessionId: string },
  observedAt: string,
): void {
  // The persisted bound is applied once, at capture: every consumer of the
  // in-memory snapshot (reports, presence, counter allowlists) then sees the
  // same bounded rows the writer publishes, never the unbounded producer read.
  const bounded = boundInventorySnapshot(inventory);
  const state = liveSession(scope.sessionId);
  // R57: the in-memory snapshot carries the same observation instant its
  // persisted sibling is stamped with, so the report's inventory observation
  // time is the instant these rows were observed rather than absent. The
  // producer read stays payload-only (`readSessionInventory` never infers a
  // time); only a capture that genuinely observed the inventory stamps one.
  state.inventory = { ...bounded, observedAt };
  // The counts and their observation time stay paired in one state update, so
  // maintenance can never stamp the counts with another observation's clock.
  state.inventoryObservedAt = observedAt;
  state.inventoryNames = new Set(bounded.skills.map((skill) => skill.name));
  liveInventoryScope = scope;
}

/**
 * Live counter registrations owned by one session runtime, keyed by that
 * runtime's identity. Pi replaces a session runtime (and removes its listeners)
 * while this module stays cached, so ownership is per runtime and released in
 * `session_shutdown`: a registration can only ever be reused by the runtime
 * that created it (see ADR 0014).
 */
const runtimeLiveCounters = new Map<
  string,
  Map<string, LiveCounterRegistration>
>();

/**
 * Runtimes whose `session_shutdown` already ran. Pi ends a runtime while a
 * detached `session_start` pass may still be attaching listeners, and a
 * registration that arrives afterwards must be dropped rather than owned or
 * installed: it would supersede a live runtime's registration (silently losing
 * that runtime's telemetry) and its own listeners no longer exist. Bounded like
 * the fold-boundary memo: the oldest id is forgotten at the cap.
 */
const endedRuntimes = new Set<string>();
const MAX_ENDED_RUNTIMES = 64;

function markRuntimeEnded(runtimeId: string): void {
  if (endedRuntimes.size >= MAX_ENDED_RUNTIMES) {
    const oldest = endedRuntimes.values().next().value;
    if (oldest !== undefined) endedRuntimes.delete(oldest);
  }
  endedRuntimes.add(runtimeId);
}

/** Whether the runtime's `session_shutdown` already ran. */
function runtimeEnded(runtimeId: string): boolean {
  return endedRuntimes.has(runtimeId);
}

function ownRuntimeLiveRegistration(input: {
  runtimeId: string;
  root: string;
  sessionId: string;
  registration: LiveCounterRegistration;
}): void {
  if (runtimeEnded(input.runtimeId)) {
    // The runtime ended while this registration was being built.
    try {
      input.registration.dispose();
    } catch {
      // Disposal failures are observer-only.
    }
    return;
  }
  let owned = runtimeLiveCounters.get(input.runtimeId);
  if (owned === undefined) {
    owned = new Map<string, LiveCounterRegistration>();
    runtimeLiveCounters.set(input.runtimeId, owned);
  }
  owned.set(
    liveCounterIdentity(input.root, input.sessionId),
    input.registration,
  );
}

/** Disposes every registration a runtime owns; idempotent and observer-only. */
function disposeRuntimeLiveCounters(runtimeId: string): void {
  markRuntimeEnded(runtimeId);
  const owned = runtimeLiveCounters.get(runtimeId);
  if (owned === undefined) return;
  runtimeLiveCounters.delete(runtimeId);
  for (const registration of owned.values()) {
    try {
      registration.dispose();
    } catch {
      // Disposal failures are observer-only.
    }
  }
}

/** Flushes live evidence before a report read; failures never affect Pi. */
export async function flushLiveEvidence(): Promise<void> {
  const writers = [...liveSessions.values()]
    .map((state) => state.writer)
    .filter((writer): writer is LiveWalWriter => writer !== undefined);
  for (const writer of writers) {
    try {
      await writer.flush();
    } catch {
      // Flush failures must not affect reports or Pi.
    }
  }
}

const NO_PI_SOURCE_CURSOR = { lineCount: 0, revision: "0".repeat(64) };

/** The Inspector-owned settings file inside the Pi agent directory. */
function settingsPath(agentDir: string): string {
  return join(agentDir, "session-inspector", "settings.json");
}

/** A bounded file-name token for a debug log; never a path or producer text. */
function debugFileName(sessionId: string | undefined): string {
  return sessionId !== undefined &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)
    ? sessionId
    : "session-unknown";
}

/**
 * Reads settings and installs the debug sink for one resolved configuration.
 * Debug logging is off unless settings or an explicit CLI option enabled it,
 * and every failure mode degrades to "no debug output" rather than breaking
 * the command (ADR 0019).
 */
async function configureDebug(input: {
  agentDir: string;
  root: string;
  sessionId: string | undefined;
  cli: { theme?: "dark" | "light"; debug?: boolean };
}): Promise<ResolvedConfig> {
  let settings: InspectorSettings = {};
  let read: Awaited<ReturnType<typeof readSettings>> = {
    settings: {},
    diagnostics: [],
  };
  try {
    read = await readSettings(settingsPath(input.agentDir));
    settings = read.settings;
  } catch {
    // An unreadable settings file is simply no settings.
  }
  const config = resolveConfig({ settings, cli: input.cli });
  try {
    installDebugSink({
      root: input.root,
      sessionId: input.sessionId,
      config,
    });
  } catch {
    // A sink that cannot be installed leaves debug logging off.
  }
  logResolvedConfig(read.diagnostics, config);
  return config;
}

/**
 * Installs the session-scoped debug sink from settings at session start, before
 * any live observation can emit an event. The read is synchronous and bounded
 * on purpose: the session-start callback must not reorder Pi's lifecycle.
 */
function startSessionDebugLogging(input: {
  agentDir: string;
  sessionId: string;
}): void {
  try {
    const read = readSettingsSync(settingsPath(input.agentDir));
    const config = resolveConfig({ settings: read.settings, cli: {} });
    installDebugSink({
      root: join(input.agentDir, "session-inspector", "v1"),
      sessionId: input.sessionId,
      config,
    });
    logResolvedConfig(read.diagnostics, config);
  } catch {
    // Debug configuration is diagnostic and never blocks session tracking.
  }
}

/** Installs (or clears) the debug sink for one resolved configuration. */
function installDebugSink(input: {
  root: string;
  sessionId: string | undefined;
  config: ResolvedConfig;
}): void {
  configureDebugLog({
    enabled: input.config.debug,
    ...(input.config.debug
      ? {
          sink: createDebugFileSink(
            join(
              input.root,
              "debug",
              `${debugFileName(input.sessionId)}.jsonl`,
            ),
          ),
        }
      : {}),
  });
}

/** Emits the bounded startup events when debug logging is on. */
function logResolvedConfig(
  diagnostics: readonly string[],
  config: ResolvedConfig,
): void {
  if (!debugLogEnabled()) return;
  debugLog("settings", "loaded", {
    found: diagnostics.length === 0,
    code: diagnostics[0] ?? "ok",
  });
  debugLog("settings", "resolved", {
    source: config.themeSource,
    presence: config.debug ? "on" : "off",
    reason: config.debugSource,
  });
  debugLog("registry", "initialized", {
    counters: reportIntegrations(integrations).length,
  });
}

/** Wires Pi session-start observation to the Inspector tracking root. */
export function registerTracking(
  api: SessionStartTrackingApi,
  {
    agentDir,
    track,
    setupSessionWal: setup,
    schedule = scheduleProductionMaintenance,
    runtimeId = randomUUID(),
  }: {
    agentDir: string;
    track: SessionTracker;
    setupSessionWal: SessionWalSetup;
    /**
     * Identity of this session runtime. Pi re-runs this registration for every
     * session runtime while the module stays cached, so the id separates the
     * runtime that owns a live registration from the one it replaced.
     */
    runtimeId?: string;
    schedule?(input: {
      root: string;
      sessionId: string;
      sessionFile: string;
    }): void;
  },
): void {
  const promotedSessions = new Set<string>();
  registerSessionStartTracking(
    api,
    join(agentDir, "session-inspector", "v1"),
    async (input) => {
      const tracked = await track(input);
      if (tracked) {
        // Debug configuration is resolved (and its sink installed) as soon as
        // this session is tracked, so live observation is loggable too. It
        // stays off unless settings or a CLI flag asked for it.
        startSessionDebugLogging({ agentDir, sessionId: input.sessionId });
        // Build synchronously so the counter allowlist is ready before WAL
        // setup; persistence is detached and observer-only. An unreadable
        // inventory stays absent so no fabricated zero counts are reported.
        const scope = { root: input.root, sessionId: input.sessionId };
        liveInventoryScope = scope;
        const snapshot = readSessionInventory(api);
        if (snapshot === undefined) {
          liveSession(input.sessionId).inventory = undefined;
          liveSession(input.sessionId).inventoryObservedAt = undefined;
          liveSession(input.sessionId).inventoryNames = new Set<string>();
        } else {
          // R52: the observation instant is captured once and shared by the
          // persisted snapshot and the in-memory counts, so checkpoint
          // `resourceCounts.observedAt` is this snapshot's own observation
          // time, never a later maintenance write clock.
          const observedAt = new Date().toISOString();
          rememberInventory(snapshot, scope, observedAt);
          // R37: the session-start capture is a successful observation, so it
          // carries the observation time the retention/§14.2 contract needs.
          void refreshInventorySnapshot({
            directory: join(input.root, "sessions", input.sessionId),
            snapshot,
            observedAt,
          }).catch(() => undefined);
        }
        // Promotions are idempotent per session: a second `session_start` for
        // the same session must never register a second writer/listener set
        // (which would double-count the same bus events in the cursor fold).
        if (!promotedSessions.has(input.sessionId)) {
          promotedSessions.add(input.sessionId);
          try {
            schedule({
              root: input.root,
              sessionId: input.sessionId,
              sessionFile: input.sessionFile,
            });
          } catch {
            // Detached maintenance must not affect tracking or Pi.
          }
          await setup({
            root: input.root,
            sessionId: input.sessionId,
            sessionFile: input.sessionFile,
            api,
            runtimeId,
          });
        }
      }
      return tracked;
    },
  );
  // The runtime ends with `session_shutdown` (quit, reload, new, resume, or
  // fork); disposal here is what keeps a replaced runtime's inert registration
  // out of the runtime that replaces it.
  registerSessionShutdown(api, () => {
    disposeRuntimeLiveCounters(runtimeId);
    void import("./ui/server.ts")
      .then(({ closeInspectorServer }) => closeInspectorServer(runtimeId))
      .catch(() => {});
  });
}

function scheduleProductionMaintenance({
  root,
  sessionId,
  sessionFile,
}: {
  root: string;
  sessionId: string;
  sessionFile: string;
}): void {
  const state = liveSessions.get(sessionId);
  const inventory = state?.inventory;
  const observedAt = state?.inventoryObservedAt;
  scheduleMaintenance({
    root,
    sessionId,
    sessionFile,
    writerId: randomUUID(),
    ...(inventory === undefined
      ? {}
      : {
          inventoryCounts: {
            commands: inventory.commands.length,
            skills: inventory.skills.length,
            // R52: the snapshot's own observation time or nothing - never the
            // maintenance/checkpoint write time.
            ...(observedAt === undefined ? {} : { observedAt }),
          },
        }),
  });
}

function setupProductionSessionWal(input: {
  root: string;
  sessionId: string;
  sessionFile: string;
  api: unknown;
  runtimeId: string;
}): Promise<void> {
  return setupSessionWal(input, {
    createWriter: async ({ root, onSegmentRotation }) => {
      const writer = await createWalWriter({
        root,
        now: () => new Date(),
        onSegmentRotation,
        onFlushed: () =>
          sessionInvalidationSignal.notify({
            runtimeId: input.runtimeId,
            sessionId: input.sessionId,
          }),
      });
      // Keyed by session so a concurrent/repeated promotion never clobbers
      // another session's writer handle.
      liveSession(input.sessionId).writer = writer;
      return writer;
    },
    registerLive: (api, writer) => {
      // Keep the bounded registration: its saturating overflow count is the
      // live-source partiality signal L0 threads into L1 (R29).
      liveSession(input.sessionId).live = registerLiveWal(
        api as LiveObserverApi,
        writer as LiveWalWriter,
        {
          sessionId: input.sessionId,
          now: () => new Date(),
          randomId: randomUUID,
        },
      );
    },
    registerLiveCounters: (api, writer, context) => {
      // A registration arriving after this runtime ended is dropped: its
      // listeners are gone, and installing it would supersede the live runtime
      // that already took over this session.
      if (runtimeEnded(input.runtimeId)) return;
      const registration = registerLiveCounterProducers(
        api as LiveCounterApi,
        writer as LiveCounterWriter,
        {
          root: input.root,
          sessionId: context.sessionId,
          // The runtime that owns this registration; a later runtime disposes
          // it instead of reusing listeners Pi already removed.
          runtimeId: input.runtimeId,
          inventoryNames: context.inventoryNames,
          now: () => new Date(),
          // A live sighting is presence evidence for this process; the
          // subscribing integration owns the signal and the live subsystem owns
          // the key it reported.
          markPresence: (integration) => {
            const observed = liveSession(input.sessionId).observedPresence;
            if (!observed.includes(integration)) observed.push(integration);
          },
        },
      );
      // This runtime owns the registration until `session_shutdown` releases
      // it, so the returned disposer is never discarded.
      ownRuntimeLiveRegistration({
        runtimeId: input.runtimeId,
        root: input.root,
        sessionId: context.sessionId,
        registration,
      });
    },
    readInventoryNames: () => liveSession(input.sessionId).inventoryNames,
    scheduleMaintenance: scheduleProductionMaintenance,
  });
}

/**
 * Sessions this process already gave a fold-boundary attempt, keyed by the
 * Inspector root as well as the session id: the same id can name a session in
 * another root (a different agent directory), and one root's attempt must never
 * suppress another's. The runtime identity is part of the key too: a session
 * resumed by a later runtime gets its own bounded attempt instead of inheriting
 * the replaced runtime's failed one. Bounded: a process observes a handful of
 * sessions and runtimes, and a session that cannot be folded (untracked, or a
 * maintenance failure) must not be retried on every read.
 */
const foldBoundaryAttempts = new Set<string>();
const MAX_FOLD_BOUNDARY_ATTEMPTS = 64;

/**
 * Creates the durable fold boundary for a tracked session that has none yet.
 * The pass is the same maintenance the session-start trigger schedules, run to
 * completion here so the read that found no boundary can publish the bounded
 * counters that boundary is required for (R50) instead of withholding them.
 * Observer-only: it writes Inspector's own derived state, never Pi's session,
 * and every failure leaves the read untouched.
 */
async function ensureFoldBoundary(input: {
  root: string;
  sessionId: string;
  sessionFile: string | undefined;
  /** Identity of the runtime performing the read (see ADR 0014). */
  runtimeId: string;
}): Promise<void> {
  const { root, sessionFile, sessionId } = input;
  if (sessionFile === undefined) return;
  const attemptKey = `${input.runtimeId}\u0000${root}\u0000${sessionId}`;
  if (foldBoundaryAttempts.has(attemptKey)) return;
  // Bounded memory that still attempts every session once: at the cap the
  // oldest attempt is forgotten, so a long-lived process keeps folding new
  // sessions instead of silently stopping at the bound.
  if (foldBoundaryAttempts.size >= MAX_FOLD_BOUNDARY_ATTEMPTS) {
    const oldest = foldBoundaryAttempts.values().next().value;
    if (oldest !== undefined) foldBoundaryAttempts.delete(oldest);
  }
  foldBoundaryAttempts.add(attemptKey);
  try {
    await maintainSession({
      root,
      sessionId,
      sessionFile,
      writerId: randomUUID(),
    });
  } catch {
    // Inspector maintenance is observer-only.
  }
}

function readSessionId(sessionManager: unknown): string | undefined {
  try {
    const id = (
      sessionManager as { getSessionId?(): unknown } | undefined
    )?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Re-reads the sanitized inventory when a report is loaded, the third refresh
 * trigger, so runtime registrations (commands/agents added after start, a
 * late-connecting MCP server) are captured at the next report load at the
 * latest. `refreshSessionInventory` hash-compares against the persisted
 * snapshot, so an unchanged row set writes nothing. Observer-only: an
 * unreadable producer keeps the last readable in-memory snapshot instead of
 * fabricating an empty one, and no failure reaches the report path or Pi.
 */
async function refreshReportInventory(
  api: ReportInventoryApi,
  scope: { root: string; sessionId: string },
): Promise<void> {
  try {
    // One instant serves both the persisted snapshot and the in-memory counts,
    // so the observation time and the rows it produced never disagree (R52).
    const observedAt = new Date().toISOString();
    const snapshot = await refreshSessionInventory({
      api,
      root: scope.root,
      sessionId: scope.sessionId,
      now: () => new Date(observedAt),
    });
    if (snapshot !== undefined) rememberInventory(snapshot, scope, observedAt);
  } catch {
    // Inventory refresh must never affect reports or Pi.
  }
}

/**
 * One session read's evidence: the unreconciled L0 bundle the canonical
 * builder consumes, the process-local observation older call sites still use,
 * and the live signals L1 needs (R29/R41).
 */
type SessionEvidenceRead = {
  evidence: L0Evidence;
  observation: SessionObservation;
  walRecords: RecoveredWalRecord[];
  liveOverflow: number;
};

/**
 * Reads one session's Inspector-owned evidence exactly once: the sanitized
 * inventory is refreshed, the checkpoint and WAL are read through their
 * validated readers, and the result is the *unreconciled* L0 bundle (atomic
 * skill invocations + live timings, folded checkpoint aggregates/resources)
 * plus the process-local observation and the retained WAL records. L1 owns
 * every merge, join and fold; nothing here reconciles, and no prompt, response,
 * tool payload, path, or secret can enter a fact. The checkpoint read is never
 * written back.
 */
async function readSessionEvidence(input: {
  api: ReportInventoryApi;
  root: string;
  sessionId: string | undefined;
  /** The Pi session file this read belongs to; `undefined` skips the boundary pass. */
  sessionFile?: string | undefined;
  /** Identity of the runtime performing the read. */
  runtimeId: string;
}): Promise<SessionEvidenceRead | undefined> {
  if (input.sessionId === undefined) return undefined;
  try {
    // Report-load refresh before any snapshot is read or projected.
    await refreshReportInventory(input.api, {
      root: input.root,
      sessionId: input.sessionId,
    });
    const directory = join(input.root, "sessions", input.sessionId);
    let checkpoint = await readCheckpoint({ directory });
    if (checkpoint === undefined) {
      // R50 withholds every counter total without a fold boundary, so a tracked
      // session whose evidence has never been folded reports `unavailable` even
      // though its durable WAL holds the observations. One bounded pass creates
      // that boundary from the same durable inputs the session-start trigger
      // uses; a failure leaves the read exactly as it was.
      await ensureFoldBoundary({
        root: input.root,
        sessionId: input.sessionId,
        sessionFile: input.sessionFile,
        runtimeId: input.runtimeId,
      });
      checkpoint = await readCheckpoint({ directory });
    }
    const recovered = await recoverSession({
      directory,
      // Only the WAL-derived delta is consumed below; the checkpoint is its own
      // Pi-source baseline and `recovered.aggregates` is deliberately ignored.
      piCursor: checkpoint?.cursors.pi ?? NO_PI_SOURCE_CURSOR,
    });
    const state = liveSessions.get(input.sessionId);
    const inventory = state?.inventory;
    // The observation keeps its documented contract (`counters` is always the
    // effective folded bucket, so durable permission presence survives a
    // previous process); the report DTO's counters come from L1's retained
    // aggregates instead, and only the L0 evidence below is unreconciled.
    const counters = mergeFoldedCounters(
      foldedFromCheckpointAggregates(checkpoint?.aggregates),
      recovered.deltaCounters,
    );
    return {
      evidence: {
        atomic: [
          ...readSkillInvocations({
            sessionId: input.sessionId,
            records: recovered.records,
          }),
          ...readLiveTimings({
            sessionId: input.sessionId,
            records: recovered.records,
            running: recovered.running,
          }),
        ],
        folded: foldedCheckpointEvidence(input.sessionId, checkpoint),
      },
      observation: {
        presence: readPresence({
          // Only `source === "extension"` rows may signal extension presence; a
          // skill sharing the name must never be reported as the extension.
          extensionCommands:
            inventory === undefined
              ? []
              : inventory.commands
                  .filter((row) => row.source === "extension")
                  .map((row) => row.name),
          tools:
            inventory === undefined ? [] : Object.keys(inventory.toolSources),
          // Generic observations: the in-process sighting plus every durable
          // sighting the fold carries (a previous process may have seen it).
          observed: [
            ...(state?.observedPresence ?? []),
            ...Object.entries(counters.presence)
              .filter(([, seen]) => seen === true)
              .map(([key]) => key),
          ],
          inventoryAvailable: inventory !== undefined,
        }).presence,
        counters,
        ...(inventory === undefined ? {} : { inventory }),
      },
      walRecords: recovered.records,
      liveOverflow: state?.live?.liveOverflow() ?? 0,
    };
  } catch {
    return undefined;
  }
}

/**
 * Derives the L0 live-timing family from recovery's validated retained records
 * (R48) at the composition root, so no L2 module reads storage for it. Each
 * validated record yields at most one fact: the WAL's paired `unknown` status
 * is the completed state, `unsupported` categories stay unsupported, and any
 * record without a validated timing yields nothing — never a fabricated fact.
 *
 * P1.3/design §15.1 rule 6: a start boundary is `running` evidence only while it
 * has no complete partner, which is exactly what `recovery.running` reports; a
 * paired start's boundary is already carried by its complete record, so
 * re-emitting it as `running` would mark a fully paired WAL incomplete forever.
 *
 * Exported for its L0 derivation test; production calls it from the read path.
 */
export function readLiveTimings(input: {
  sessionId: string;
  records: readonly RecoveredWalRecord[];
  running: readonly { eventId: string }[];
}): LiveTimingObservation[] {
  const open = new Set(input.running.map((record) => record.eventId));
  const facts: LiveTimingObservation[] = [];
  for (const record of input.records) {
    const timing = record.kind === "live_timing" ? record.timing : undefined;
    if (timing === undefined) continue;
    if (timing.status === "running" && !open.has(record.eventId)) continue;
    facts.push({
      factId: `live-timing:${record.eventId}`,
      sessionId: input.sessionId,
      kind: "live-timing",
      category: timing.category,
      status: timing.status === "unknown" ? "complete" : timing.status,
      ...(timing.subjectId === undefined
        ? {}
        : { subjectId: timing.subjectId }),
      ...(timing.startedAt === undefined
        ? {}
        : { startedAt: timing.startedAt }),
      ...(timing.endedAt === undefined ? {} : { endedAt: timing.endedAt }),
      ...(timing.durationMs === undefined
        ? {}
        : { durationMs: timing.durationMs }),
      provenance: {
        source: "inspector-wal",
        authority: "live",
        recordId: record.eventId,
        schemaVersion: 1,
      },
      // Recovery accepted this timestamp with `Date.parse` + a length bound,
      // which also admits non-ISO forms. An L0 time is a normative instant, so
      // a value outside the ISO grammar yields `unavailable` rather than an
      // invalid instant (the fact itself is still real live evidence).
      time: isBoundedIsoInstant(record.timestamp)
        ? { state: "known", at: record.timestamp, basis: "wal-observer" }
        : { state: "unavailable" },
    });
  }
  return facts;
}

/**
 * Translates a validated checkpoint into folded L0 evidence: the aggregates
 * plus their exact cursor/seal boundary and observation times. A checkpoint is
 * its own Pi-source baseline, so the read never advances or rewrites it, and a
 * session without one carries no folded evidence (absence is never zero).
 */
function foldedCheckpointEvidence(
  sessionId: string,
  checkpoint: Checkpoint | undefined,
): FoldedAggregateEvidence[] {
  if (checkpoint === undefined) return [];
  const at = checkpoint.evidence?.checkpointedAt;
  const sealedThrough =
    checkpoint.sealingVersion === 1 ? { ...(checkpoint.sealedWal ?? {}) } : {};
  const detailExpiredBefore =
    checkpoint.evidence?.detailCoverage?.walDetailExpiredBefore;
  const time: FoldedAggregateEvidence["checkpointedAt"] =
    at === undefined
      ? { state: "unavailable" }
      : { state: "known", at, basis: "checkpoint-observer" };
  const evidence: FoldedAggregateEvidence[] = [
    {
      kind: "checkpoint-wal-aggregates",
      sessionId,
      foldedThrough: { ...checkpoint.cursors.wal },
      sealedThrough,
      ...(checkpoint.aggregates.integrationCounters === undefined
        ? {}
        : { integrationCounters: checkpoint.aggregates.integrationCounters }),
      ...(checkpoint.aggregates.skillInvocations === undefined
        ? {}
        : { skillInvocations: checkpoint.aggregates.skillInvocations }),
      ...(checkpoint.aggregates.skillOverflowInvocations === undefined
        ? {}
        : {
            skillOverflowInvocations:
              checkpoint.aggregates.skillOverflowInvocations,
          }),
      ...(checkpoint.aggregates.presence?.permission === true
        ? { presence: { permission: true } }
        : {}),
      ...(detailExpiredBefore === undefined ? {} : { detailExpiredBefore }),
      checkpointedAt: time,
      provenance: {
        source: "checkpoint",
        authority: "derived",
        schemaVersion: 1,
      },
    },
  ];
  const counts = checkpoint.aggregates.resourceCounts;
  if (counts !== undefined) {
    const observedAt = counts.observedAt;
    evidence.push({
      kind: "checkpoint-resource-aggregates",
      sessionId,
      resourceCounts: {
        commands: counts.commands,
        skills: counts.skills,
        ...(counts.resources === undefined
          ? {}
          : { resources: counts.resources }),
        ...(counts.toolSources === undefined
          ? {}
          : { toolSources: counts.toolSources }),
      },
      observedAt:
        observedAt === undefined
          ? { state: "unavailable" }
          : { state: "known", at: observedAt, basis: "inventory-observer" },
      checkpointedAt: time,
      provenance: {
        source: "checkpoint",
        authority: "derived",
        schemaVersion: 1,
      },
    });
  }
  return evidence;
}

/**
 * Builds one history/global session's L0 evidence plus its sanitized
 * observation (R51). A history session has no live process state, so the live
 * WAL records/overflow stay absent and counters/aggregates come from the
 * checkpoint alone; the inventory snapshot and its presence model are read
 * here, never by the loader. Observer-only: any failure returns `undefined`,
 * which degrades exactly that session to `unavailable`, never a fabricated
 * zero.
 */
export const readHistorySessionEvidence: SessionEvidenceProvider = async ({
  sessionId,
  directory,
  entries,
  sessionFile,
}) => {
  try {
    const checkpoint = await readCheckpoint({ directory });
    const inventory = await readInventorySnapshot(directory);
    // Retained WAL is durable evidence even when no process is live (R60).
    // Recovery validates and caps it before L1 receives it; no live overflow
    // exists for history because no live registration is consulted here.
    const recovered = await recoverSession({
      directory,
      piCursor: checkpoint?.cursors.pi ?? NO_PI_SOURCE_CURSOR,
    });
    // Durable presence and folded counters come from the same two sources the
    // current-session read uses: the checkpoint fold plus the retained WAL
    // suffix after its cursor. A history read has no process-local sighting to
    // fall back on, so reading only the checkpoint would report `unknown` for a
    // session whose own WAL recorded the sighting (`docs/specs` §6).
    const counters = mergeFoldedCounters(
      foldedFromCheckpointAggregates(checkpoint?.aggregates),
      recovered.deltaCounters,
    );
    return {
      evidence: {
        atomic: [
          ...readSkillInvocations({ sessionId, records: recovered.records }),
          ...readLiveTimings({
            sessionId,
            records: recovered.records,
            running: recovered.running,
          }),
        ],
        folded: foldedCheckpointEvidence(sessionId, checkpoint),
      },
      walRecords: recovered.records,
      subagents: await readSubagentContribution(
        entries,
        sessionId,
        sessionFile,
      ),
      observation: {
        presence: readPresence({
          // Only `source === "extension"` rows may signal extension presence; a
          // skill sharing the name must never be reported as the extension.
          extensionCommands:
            inventory === undefined
              ? []
              : inventory.commands
                  .filter((row) => row.source === "extension")
                  .map((row) => row.name),
          tools:
            inventory === undefined ? [] : Object.keys(inventory.toolSources),
          // Durable presence: a previously recorded sighting survives, whether
          // the fold already carries it or only the WAL does; absence is
          // `unknown`, never `absent`.
          observed: presenceKeys(counters.presence),
          inventoryAvailable: inventory !== undefined,
        }).presence,
        counters,
        ...(inventory === undefined ? {} : { inventory }),
      },
    };
  } catch {
    return undefined;
  }
};

/**
 * The current view's subagent evidence: archives, durable child session files,
 * and the temporary lifecycle artifact. The Pi-layer reader is injected here
 * because integrations must not read Pi session sources themselves.
 */
export const readCurrentSubagentEvidence = (
  entries: readonly SessionEntry[],
  sessionId: string,
  sessionFile?: string,
) =>
  readSubagentEvidenceWithArchives(
    entries,
    sessionId,
    sessionFile,
    readChildSessionProjections,
  );

/**
 * The rich canonical contributions the declared integrations contribute
 * (subagent runs and activity today), reassembled into the shape L1 consumes.
 * A failed contribution falls back to the direct reader so a history row
 * degrades exactly as it did before.
 */
async function readSubagentContribution(
  entries: readonly SessionEntry[],
  sessionId: string,
  sessionFile: string | undefined,
): Promise<SubagentSourceEvidence> {
  try {
    const { contributions } = await readCanonicalContributions({
      entries,
      sessionId,
      sessionFile,
      childSessions: readChildSessionProjections,
    });
    const contribution = contributions.subagents;
    if (contribution?.activity !== undefined) {
      return {
        state: contribution.state,
        observations: contribution.observations ?? [],
        ...(contribution.coverage === "partial"
          ? { coverage: "partial" as const }
          : {}),
        ...(contribution.aliases === undefined
          ? {}
          : { aliases: contribution.aliases }),
        activity: contribution.activity,
        diagnostics: contribution.diagnostics ?? [],
      };
    }
  } catch {
    // Fall through to the direct read; a contribution failure is observer-only.
  }
  return readSubagentEvidenceWithArchives(entries, sessionId);
}

function notifyCurrentUnavailable(ctx: {
  ui: { notify(message: string, level: "info"): void };
}): void {
  notifyInfo(ctx, "Current session Inspector data is unavailable.");
}

function notifyWarning(
  ctx: { ui: { notify(message: string, level: "warning"): void } },
  message: string,
): void {
  try {
    ctx.ui.notify(message, "warning");
  } catch {
    // Command-side UI failures must not affect Pi.
  }
}

function notifyInfo(
  ctx: { ui: { notify(message: string, level: "info"): void } },
  message: string,
): void {
  try {
    ctx.ui.notify(message, "info");
  } catch {
    // Command-side UI failures must not affect Pi.
  }
}

/** Maintenance options every report loader shares; the pid check never throws. */
function productionMaintenance(): {
  writerId: string;
  now: () => Date;
  isPidAlive: (pid: number) => boolean;
} {
  return {
    writerId: randomUUID(),
    now: () => new Date(),
    isPidAlive: (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return !(
          error instanceof Error &&
          "code" in error &&
          error.code === "ESRCH"
        );
      }
    },
  };
}

/** Opens only via Pi's public argv-based execution API; diagnostics omit process output. */
export async function openReport(
  pi: Pick<ExtensionAPI, "exec">,
  output: string,
): Promise<void> {
  const command =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "rundll32"
        : "xdg-open";
  const args =
    process.platform === "win32"
      ? ["url.dll,FileProtocolHandler", output]
      : [output];
  const result = await pi.exec(command, args);
  if (result.code !== 0 || result.killed)
    throw new Error("Report opener unavailable");
}

/**
 * Runs the `ui` command: the one lazy loopback server, whose only output is the
 * tokenized bootstrap URL. A repeated invocation reuses the running server and
 * token while replacing its request-time context, and opening the browser is
 * best effort so a failed opener never hides the URL.
 */
async function startInspectorUi(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  command: Extract<InspectorCommand, { kind: "report" }>,
  root: string,
  config: ResolvedConfig,
  runtimeId: string,
): Promise<void> {
  try {
    // Loaded only for `ui`: the server module owns the browser assets, so no
    // other command loads them.
    const { getInspectorServer } = await import("./ui/server.ts");
    const server = await getInspectorServer(
      createUiServerContext({
        api: pi,
        sessionManager: ctx.sessionManager,
        root,
        runtimeId,
        projectRoot: ctx.cwd,
        // The initial theme is resolved configuration, never browser-local
        // state: an in-page toggle stays ephemeral (ADR 0019).
        theme: config.theme,
        initialScope: command.scope,
      }),
    );
    const url = server.bootstrapUrl();
    // Notified before opening: the URL is the output whether or not a browser
    // is available to receive it.
    notifyInfo(ctx, `Inspector UI available at: ${url}`);
    if (command.noOpen) return;
    try {
      await openReport(pi, url);
    } catch {
      // The URL is already notified; opening is best effort.
    }
  } catch {
    notifyInfo(ctx, "Inspector UI is unavailable.");
  }
}

/**
 * The loopback server's request-time composition. Every callback reads the
 * *current* session-manager values and flushes live evidence before its read,
 * so one long-lived server serves the session as it is now rather than as it
 * was when `ui` ran. All L0 storage/provider reads stay here in the composition
 * root, and the projections receive only their inputs. A callback failure
 * carries no identifier outward: the loaders and the providers degrade
 * internally, so the server's bounded diagnostics never see one.
 */
function createUiServerContext(input: {
  api: ExtensionAPI;
  sessionManager: ExtensionCommandContext["sessionManager"];
  root: string;
  projectRoot: string;
  theme: "light" | "dark";
  initialScope: Scope;
  /** Identity of the runtime that owns this server's reads. */
  runtimeId: string;
}): InspectorServerContext {
  const { api, root, sessionManager, runtimeId } = input;
  const projectName =
    basename(input.projectRoot)
      .replace(/\p{Cc}/gu, " ")
      .trim()
      .slice(0, 80) || "Pi project";
  // Rebuilt per read so each history/global read gets its own maintenance seam.
  const historyRead = () => ({
    root,
    sessionDirectory: () => sessionManager.getSessionDir(),
    maintenance: productionMaintenance(),
    sessionEvidence: readHistorySessionEvidence,
  });
  return {
    runtimeId,
    projectRoot: input.projectRoot,
    // Rendered into the shell so the first paint is the resolved theme, the
    // same value the DTO carries and the snapshot renders.
    theme: input.theme,
    initialScope: input.initialScope,
    async loadPass() {
      await flushLiveEvidence();
      // One synchronous observation of the live session, taken as soon as the
      // required evidence flush resolves: the whole request then reads this one
      // session id, directory, file and leaf, even if Pi replaces the session
      // while the evidence below is being read. No response mixes two.
      const sessionId = readSessionId(sessionManager);
      const sessionDirectory = sessionManager.getSessionDir();
      const sessionFile = sessionManager.getSessionFile();
      const leafId = sessionManager.getLeafId();
      const evidence = await readSessionEvidence({
        api,
        root,
        sessionId,
        sessionFile,
        runtimeId,
      });
      // One bundle load serves the whole request: both current views, history
      // and global, each read from the values captured above.
      return loadInspectorBundle({
        theme: input.theme,
        initialScope: input.initialScope,
        root,
        sessionDirectory: () => sessionDirectory,
        current: {
          sessionFile,
          leafId,
        },
        subagentEvidence: readCurrentSubagentEvidence,
        ...(evidence === undefined
          ? {}
          : {
              observation: evidence.observation,
              currentEvidence: {
                evidence: evidence.evidence,
                walRecords: evidence.walRecords,
                liveOverflow: evidence.liveOverflow,
              },
            }),
        historyEvidence: readHistorySessionEvidence,
        maintenance: productionMaintenance(),
      });
    },
    projectPass(bundle, intent) {
      return projectInspectorUi({ bundle, intent, projectName });
    },
    async loadUi(intent) {
      const loadPass = this.loadPass;
      const projectPass = this.projectPass;
      if (loadPass === undefined || projectPass === undefined) {
        throw new Error("UI pass seam unavailable");
      }
      return projectPass(await loadPass(), intent);
    },
    async loadHistoryPage(cursor, intent) {
      await flushLiveEvidence();
      const page = await loadHistorySessionPage(historyRead(), cursor);
      return projectHistorySessionPage(page, intent);
    },
    async loadSession(sessionId) {
      await flushLiveEvidence();
      // Atomic: one requested session through the bounded discovery/replay
      // path, with no caller scope or range to widen it.
      const session = await loadHistorySessionReport(sessionId, historyRead());
      return session?.availability === "available" ? session.report : undefined;
    },
    async loadGlobal(intent) {
      await flushLiveEvidence();
      // The range-projected aggregate needs this request's own bounded session
      // windows to decide whether a contribution is partial.
      const report = await loadGlobalReport({
        ...historyRead(),
        scope: "tree",
        includeSessionWindows: true,
      });
      return projectGlobalReport(report, intent, report.sessionWindows);
    },
  };
}

export default function registerSessionInspector(pi: ExtensionAPI): void {
  // One identity per session runtime: Pi re-runs this factory for every
  // replacement while the module stays cached, so live registrations and the
  // read-boundary memo are scoped to the runtime that owns them (ADR 0014).
  const runtimeId = randomUUID();
  // SAFETY: Pi's ExtensionAPI carries the wider lifecycle overload set; the
  // structural subset below is the only surface this module uses.
  registerTracking(pi as unknown as SessionStartTrackingApi, {
    agentDir: getAgentDir(),
    track: trackPiSession,
    setupSessionWal: setupProductionSessionWal,
    runtimeId,
  });

  try {
    pi.on("resources_discover", (event) => {
      try {
        if (event.reason !== "reload") return;
        const scope = liveInventoryScope;
        if (scope === undefined) return;
        const observedAt = new Date().toISOString();
        void refreshSessionInventory({
          api: pi,
          root: scope.root,
          sessionId: scope.sessionId,
          now: () => new Date(observedAt),
        })
          .then((snapshot) => {
            // A failed refresh keeps the last readable snapshot rather than
            // substituting an empty one.
            if (snapshot !== undefined)
              rememberInventory(snapshot, scope, observedAt);
          })
          .catch(() => undefined);
      } catch {
        // Inventory refresh is observer-only and must not alter Pi execution.
      }
    });
  } catch {
    // Resource-discovery registration is best-effort.
  }

  for (const name of ["session-inspector", "session-ins"]) {
    pi.registerCommand(name, {
      description,
      getArgumentCompletions: (prefix: string) =>
        completeInspectorCommand(prefix),
      handler: async (args, ctx) => {
        try {
          const parsed = parseInspectorCommand(args);
          if (!parsed.ok) {
            // Invalid syntax never guesses: surface the grammar's usage text.
            notifyWarning(ctx, parsed.message);
            return;
          }
          const command = parsed.command;
          if (command.kind === "help") {
            if (ctx.mode !== "tui") {
              notifyInfo(
                ctx,
                "Session Inspector help is available in the Pi TUI.",
              );
              return;
            }
            await ctx.ui.custom((_tui, theme, _keybindings, done) =>
              createInspectorHelpComponent({
                theme,
                done: () => done(undefined),
              }),
            );
            return;
          }
          const sessionManager = ctx.sessionManager;
          const root = join(getAgentDir(), "session-inspector", "v1");
          const cacheDirectory = join(root, "reports");
          // One resolved configuration per invocation: CLI option > settings.json
          // > product default (ADR 0019).
          const config = await configureDebug({
            agentDir: getAgentDir(),
            root,
            sessionId: readSessionId(sessionManager),
            cli: {
              ...(command.theme === undefined ? {} : { theme: command.theme }),
              ...(command.debug === undefined ? {} : { debug: command.debug }),
            },
          });
          if (command.mode === "ui") {
            await startInspectorUi(ctx, pi, command, root, config, runtimeId);
            return;
          }
          // Flush live evidence before any report read so no observed event is
          // missing from the counters this command renders.
          await flushLiveEvidence();
          const sessionFile = sessionManager.getSessionFile();
          const leafId = sessionManager.getLeafId();
          const target = command.target;
          const evidenceRead =
            target === "current" || target === "ledger"
              ? await readSessionEvidence({
                  api: pi,
                  root,
                  sessionId: readSessionId(sessionManager),
                  sessionFile,
                  runtimeId,
                })
              : undefined;
          // One read serves both the L0 evidence bundle and the existing
          // observation, so every current-session call site stays consistent.
          const currentSession = {
            observation: evidenceRead?.observation,
            ...(evidenceRead === undefined
              ? {}
              : {
                  evidence: evidenceRead.evidence,
                  walRecords: evidenceRead.walRecords,
                  liveOverflow: evidenceRead.liveOverflow,
                }),
          };
          if (command.mode === "tui") {
            if (target !== "current" && target !== "ledger") {
              notifyInfo(
                ctx,
                "History/global TUI is unavailable; use `session-inspector ui` or `session-inspector json`.",
              );
              return;
            }
            if (ctx.mode !== "tui") return notifyCurrentUnavailable(ctx);
            const model = await loadCurrentSessionReport(
              sessionFile,
              command.scope,
              {
                leafId,
                ...currentSession,
                subagentEvidence: readCurrentSubagentEvidence,
              },
            );
            if (!model) return notifyCurrentUnavailable(ctx);
            await ctx.ui.custom((tui, theme, _keybindings, done) =>
              createCurrentTuiComponent({
                model,
                load: (scope) =>
                  loadCurrentSessionReport(sessionFile, scope, {
                    leafId,
                    ...currentSession,
                    subagentEvidence: readCurrentSubagentEvidence,
                  }),
                theme,
                requestRender: () => tui.requestRender(),
                done: () => done(undefined),
                initialTab: target === "ledger" ? "ledger" : "overview",
              }),
            );
            return;
          }
          const maintenance = productionMaintenance();
          const historyRead = {
            root,
            sessionDirectory: () => sessionManager.getSessionDir(),
            maintenance,
            // L2 reads no storage: the composition root supplies each history
            // session's L0 evidence (R51).
            sessionEvidence: readHistorySessionEvidence,
          };
          const protectedSources = await protectedSessionSources(
            root,
            sessionManager.getSessionDir(),
            sessionFile,
          );
          if (protectedSources === undefined)
            return notifyCurrentUnavailable(ctx);
          if (command.mode === "snapshot") {
            // Check the export format and directory before rendering. The
            // writer separately protects current and stored session paths.
            if (
              command.output !== undefined &&
              !isExplicitReportOutput(
                command.output,
                sessionManager.getSessionDir(),
                "html",
              )
            )
              return notifyWarning(ctx, SNAPSHOT_OUTPUT_REFUSED);
            // The renderer (and the ordinary browser assets it shares with the
            // server) is loaded only for a snapshot command.
            const { renderSnapshot } = await import("./ui/snapshot.ts");
            // The snapshot theme is resolved configuration, not a bare default.
            const theme = config.theme;
            // Timestamps show the generating machine's local time; the zone is
            // resolved here, once, and travels in the DTO (ADR 0018).
            const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
            let dto: SnapshotDto;
            if (target === "current") {
              // One scope, loaded exactly for the target being rendered.
              const view = await loadCurrentView(
                (scope) =>
                  loadCurrentSessionReport(sessionFile, scope, {
                    leafId,
                    ...currentSession,
                    subagentEvidence: readCurrentSubagentEvidence,
                  }),
                command.scope,
              );
              dto = {
                kind: "current",
                schemaVersion: 1,
                theme,
                timeZone,
                projection: projectCurrentView(
                  view,
                  command.scope,
                  command.range,
                ),
              };
            } else if (target === "history") {
              dto = {
                kind: "history",
                schemaVersion: 1,
                theme,
                projection: projectHistoryReport(
                  await loadHistoryReports({ ...historyRead, scope: "tree" }),
                  command.range,
                ),
              };
            } else if (target === "global") {
              // The aggregate's partiality verdict needs this request's bounded
              // session windows; ordinary JSON never asks for them.
              const report = await loadGlobalReport({
                ...historyRead,
                scope: "tree",
                includeSessionWindows: true,
              });
              dto = {
                kind: "global",
                schemaVersion: 1,
                theme,
                projection: projectGlobalReport(
                  report,
                  command.range,
                  report.sessionWindows,
                ),
              };
            } else {
              // Atomic: one requested session, no caller scope or range.
              const sessionId = command.sessionId;
              if (sessionId === undefined)
                return notifyInfo(ctx, SESSION_SNAPSHOT_UNAVAILABLE);
              const session = await loadHistorySessionReport(
                sessionId,
                historyRead,
              );
              if (session === undefined)
                return notifyInfo(ctx, SESSION_SNAPSHOT_UNAVAILABLE);
              dto = {
                kind: "session",
                schemaVersion: 1,
                theme,
                timeZone,
                projection: projectHistoricalSession(session, command.range),
              };
            }
            const output = await writeReportOutput({
              path:
                command.output ??
                generatedSnapshotPath(cacheDirectory, {
                  target: dto.kind,
                  ...(dto.kind === "session" && command.sessionId !== undefined
                    ? { sessionId: command.sessionId }
                    : {}),
                  ...(dto.kind === "current" ? { scope: command.scope } : {}),
                  ...(command.range === undefined
                    ? {}
                    : { range: command.range }),
                  theme,
                }),
              content: renderSnapshot(dto),
              cacheDirectory,
              explicit: command.output !== undefined,
              protectedSources: protectedSources.paths,
              sourcePathsComplete: protectedSources.complete,
            });
            if (!output) return notifyCurrentUnavailable(ctx);
            // The artifact path is the output and is notified before opening,
            // so a failed opener can never hide where the document was written.
            notifyInfo(ctx, `Inspector report written: ${output}`);
            if (command.noOpen) return;
            try {
              await openReport(pi, output);
            } catch {
              // Opening is best effort; the artifact is already written.
            }
            return;
          }
          // JSON exports never open a browser. Check the format before rendering;
          // the writer separately protects current and stored session paths.
          if (
            command.output !== undefined &&
            !isExplicitReportOutput(
              command.output,
              sessionManager.getSessionDir(),
              "json",
            )
          )
            return notifyWarning(ctx, JSON_OUTPUT_REFUSED);
          const common = { ...historyRead, scope: "tree" as const };
          let dto: unknown;
          let reportName: string;
          if (target === "history") {
            dto = await loadHistoryReports(common);
            reportName = "history";
          } else if (target === "global") {
            dto = await loadGlobalReport(common);
            reportName = "global";
          } else if (target === "session") {
            // One requested historical session, through the same atomic loader
            // and canonical projection `snapshot session` uses: only the
            // renderer differs, so both exports state the same facts.
            const sessionId = command.sessionId;
            if (sessionId === undefined)
              return notifyInfo(ctx, SESSION_JSON_UNAVAILABLE);
            const session = await loadHistorySessionReport(
              sessionId,
              historyRead,
            );
            if (session === undefined)
              return notifyInfo(ctx, SESSION_JSON_UNAVAILABLE);
            dto = session;
            // The generated cache name is prefixed, so a session's export can
            // never be the file a current-session export wrote.
            reportName = `session-${sessionId}`;
          } else {
            const model = await loadCurrentSessionReport(
              sessionFile,
              command.scope,
              {
                leafId,
                ...currentSession,
                subagentEvidence: readCurrentSubagentEvidence,
              },
            );
            if (!model) return notifyCurrentUnavailable(ctx);
            dto = model.report;
            reportName = model.report.sessionId;
          }
          const generated = generatedReportPath(
            cacheDirectory,
            reportName,
            "json",
            target === "history" || target === "global" ? target : "current",
          );
          const output = await writeReportOutput({
            path: command.output ?? generated,
            content: renderJson(dto),
            cacheDirectory,
            explicit: command.output !== undefined,
            protectedSources: protectedSources.paths,
            sourcePathsComplete: protectedSources.complete,
          });
          if (!output) return notifyCurrentUnavailable(ctx);
          notifyInfo(ctx, `Inspector report written: ${output}`);
        } catch {
          notifyCurrentUnavailable(ctx);
        }
      },
    });
  }
}
