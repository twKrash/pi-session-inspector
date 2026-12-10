import {
  lstat,
  opendir,
  readFile,
  realpath,
  rename,
  stat,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { debugLog } from "../debug/log.ts";
import { refusePiSessionFile } from "../safety/pi-session-file.ts";
import { acquireMaintenanceLease } from "./lease.js";
import {
  isTrackingSessionId,
  isTrackingSourceFile,
  isTrackingSourcePath,
  parseTrackingMetadata,
  type TrackingMetadata,
  trackingMetadataPaths,
} from "./tracking.js";

const MAX_HISTORY_SESSIONS = 206;

export type HistoryDiagnostic =
  | "history-limit-reached"
  | "history-unavailable"
  | "manifest-unavailable"
  | "marker-unavailable";

/** Bounded cause of an unavailable session row; never a producer string. */
export type CoverageReason =
  | "no-manifest" // neither metadata nor a pending manifest was readable
  | "manifest-unavailable" // source missing/unresolvable/rejected, lease unavailable, promotion threw
  | "marker-unavailable" // source readable but the tracking-marker check failed
  | "session-unreadable" // parse failure, malformed JSON, no header, id mismatch
  | "replay-failed"; // provider, canonical builder or report projection failed

export type HistorySession = {
  sessionId: string;
  availability: "available" | "unavailable";
  reason?: CoverageReason;
  /** Internal manifest locator; deliberately non-enumerable on returned rows. */
  sourceFile?: string;
};

export type HistoryDiscoveryResult = {
  availability: "available" | "unavailable";
  sessions: HistorySession[];
  diagnostics: HistoryDiagnostic[];
  discoveryLimited: boolean;
};

type MaintenanceOptions = {
  writerId: string;
  now: () => Date;
  isPidAlive: (pid: number) => boolean;
};

/**
 * Resolves an Inspector manifest's source basename only within Pi's public
 * session directory. A source symlink or a non-direct/non-file source is not
 * trusted for history replay.
 */
export async function resolveManifestSourceFile({
  sourceFile,
  sessionDirectory,
}: {
  sourceFile: string;
  sessionDirectory: string;
}): Promise<string | undefined> {
  const local = isTrackingSourceFile(sourceFile);
  if (!local && !isTrackingSourcePath(sourceFile)) return undefined;
  try {
    const candidate = local ? join(sessionDirectory, sourceFile) : sourceFile;
    const candidateInfo = await lstat(candidate, { bigint: false });
    if (!candidateInfo.isFile()) return undefined;
    const resolvedCandidate = await realpath(candidate);
    if (
      local &&
      dirname(resolvedCandidate) !== (await realpath(sessionDirectory))
    ) {
      return undefined;
    }
    return resolvedCandidate;
  } catch {
    return undefined;
  }
}

/**
 * Discovers only Inspector-owned manifests. Pending metadata is promoted only
 * after the caller supplies positive native marker evidence while holding the
 * session maintenance lease. Source filenames remain internal to discovery.
 */
export async function discoverHistory({
  root,
  sessionDirectory,
  markerEvidence,
  maintenance,
  maxSessions = MAX_HISTORY_SESSIONS,
}: {
  root: string;
  sessionDirectory(): string;
  markerEvidence(sessionId: string, sourceFile: string): Promise<boolean>;
  maintenance: MaintenanceOptions;
  /** Null explicitly requests complete manifest enumeration. */
  maxSessions?: number | null;
}): Promise<HistoryDiscoveryResult> {
  if (
    maxSessions !== null &&
    (!Number.isSafeInteger(maxSessions) || maxSessions < 0)
  ) {
    throw new RangeError(
      "maxSessions must be a non-negative safe integer or null",
    );
  }
  const diagnostics = new Set<HistoryDiagnostic>();
  let discoveryLimited = false;
  const sessionsDirectory = join(root, "sessions");
  const sessionIds = await readSessionIds(sessionsDirectory, maxSessions);
  if (sessionIds === undefined) {
    return {
      availability: "unavailable",
      sessions: [],
      diagnostics: ["history-unavailable"],
      discoveryLimited: false,
    };
  }
  if (maxSessions !== null && sessionIds.length > maxSessions) {
    discoveryLimited = true;
    debugLog("history", "discovery-limited", { records: maxSessions });
    diagnostics.add("history-limit-reached");
    sessionIds.length = maxSessions;
  }

  const sessions: HistorySession[] = [];
  for (const sessionId of sessionIds) {
    const inspected = await inspectManifest({
      root,
      sessionId,
      sessionDirectory,
      markerEvidence,
      maintenance,
      diagnostics,
    });
    sessions.push(historySessionRow(sessionId, inspected));
  }
  return {
    availability: "available",
    sessions,
    diagnostics: [...diagnostics].sort(),
    discoveryLimited,
  };
}

/** Looks up one manifest directory without enumerating sibling sessions. */
export async function discoverHistorySession({
  root,
  sessionDirectory,
  sessionId,
  markerEvidence,
  maintenance,
}: {
  root: string;
  sessionDirectory(): string;
  sessionId: string;
  markerEvidence(sessionId: string, sourceFile: string): Promise<boolean>;
  maintenance: MaintenanceOptions;
}): Promise<HistorySession | undefined> {
  if (!isTrackingSessionId(sessionId)) return undefined;
  try {
    if (!(await lstat(join(root, "sessions", sessionId))).isDirectory()) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  const diagnostics = new Set<HistoryDiagnostic>();
  const inspected = await inspectManifest({
    root,
    sessionId,
    sessionDirectory,
    markerEvidence,
    maintenance,
    diagnostics,
  });
  return historySessionRow(sessionId, inspected);
}

function historySessionRow(
  sessionId: string,
  inspected: Pick<HistorySession, "availability" | "sourceFile" | "reason">,
): HistorySession {
  const row: HistorySession = {
    sessionId,
    availability: inspected.availability,
    ...(inspected.reason === undefined ? {} : { reason: inspected.reason }),
  };
  if (inspected.sourceFile !== undefined) {
    Object.defineProperty(row, "sourceFile", {
      value: inspected.sourceFile,
      enumerable: false,
    });
  }
  return row;
}

async function inspectManifest({
  root,
  sessionId,
  sessionDirectory,
  markerEvidence,
  maintenance,
  diagnostics,
}: {
  root: string;
  sessionId: string;
  sessionDirectory(): string;
  markerEvidence(sessionId: string, sourceFile: string): Promise<boolean>;
  maintenance: MaintenanceOptions;
  diagnostics: Set<HistoryDiagnostic>;
}): Promise<Pick<HistorySession, "availability" | "sourceFile" | "reason">> {
  const paths = trackingMetadataPaths(root, sessionId);
  const metadata = await readMetadata(paths.metadataPath, sessionId);
  if (metadata !== undefined) {
    return availableManifest(
      metadata,
      sessionDirectory,
      sessionId,
      markerEvidence,
      diagnostics,
    );
  }

  const pending = await readMetadata(paths.pendingPath, sessionId);
  if (pending === undefined) {
    diagnostics.add("manifest-unavailable");
    return { availability: "unavailable", reason: "no-manifest" };
  }
  const pendingSource = await availableManifest(
    pending,
    sessionDirectory,
    sessionId,
    markerEvidence,
    diagnostics,
  );
  if (pendingSource.availability !== "available") return pendingSource;

  const lease = await acquireMaintenanceLease({
    directory: paths.sessionDirectory,
    ...maintenance,
  });
  if (lease === undefined)
    return { availability: "unavailable", reason: "manifest-unavailable" };
  try {
    const promoted = await readMetadata(paths.metadataPath, sessionId);
    if (promoted !== undefined) {
      return availableManifest(
        promoted,
        sessionDirectory,
        sessionId,
        markerEvidence,
        diagnostics,
      );
    }
    const currentPending = await readMetadata(paths.pendingPath, sessionId);
    if (currentPending === undefined) {
      diagnostics.add("manifest-unavailable");
      return { availability: "unavailable", reason: "no-manifest" };
    }
    const current = await availableManifest(
      currentPending,
      sessionDirectory,
      sessionId,
      markerEvidence,
      diagnostics,
    );
    if (current.availability !== "available") return current;
    await refusePiSessionFile(paths.pendingPath);
    await refusePiSessionFile(paths.metadataPath);
    await rename(paths.pendingPath, paths.metadataPath);
    return current;
  } catch {
    return { availability: "unavailable", reason: "manifest-unavailable" };
  } finally {
    await lease.release();
  }
}

async function availableManifest(
  metadata: TrackingMetadata,
  sessionDirectory: () => string,
  sessionId: string,
  markerEvidence: (sessionId: string, sourceFile: string) => Promise<boolean>,
  diagnostics: Set<HistoryDiagnostic>,
): Promise<Pick<HistorySession, "availability" | "sourceFile" | "reason">> {
  if (!(await hasAvailableSource(metadata, sessionDirectory, diagnostics))) {
    return { availability: "unavailable", reason: "manifest-unavailable" };
  }
  if (
    !(await hasMarkerEvidence(
      sessionId,
      metadata.sourceFile,
      markerEvidence,
      diagnostics,
    ))
  ) {
    return { availability: "unavailable", reason: "marker-unavailable" };
  }
  return { availability: "available", sourceFile: metadata.sourceFile };
}

async function hasAvailableSource(
  metadata: TrackingMetadata,
  sessionDirectory: () => string,
  diagnostics: Set<HistoryDiagnostic>,
): Promise<boolean> {
  try {
    if (
      (await resolveManifestSourceFile({
        sourceFile: metadata.sourceFile,
        sessionDirectory: sessionDirectory(),
      })) !== undefined
    ) {
      return true;
    }
  } catch {
    // Public session directory access is best-effort.
  }
  diagnostics.add("manifest-unavailable");
  return false;
}

async function readSessionIds(
  sessionsDirectory: string,
  maxSessions: number | null,
): Promise<string[] | undefined> {
  try {
    const directory = await opendir(sessionsDirectory, { encoding: "utf8" });
    const sessionIds: string[] = [];
    for await (const entry of directory) {
      if (!entry.isDirectory() || !isTrackingSessionId(entry.name)) continue;
      sessionIds.push(entry.name);
      if (maxSessions !== null && sessionIds.length > maxSessions) break;
    }
    return sessionIds.sort();
  } catch {
    return undefined;
  }
}

async function readMetadata(
  path: string,
  sessionId: string,
): Promise<ReturnType<typeof parseTrackingMetadata> | undefined> {
  try {
    const metadata = await stat(path);
    if (!metadata.isFile() || metadata.size > 32768) return undefined;
    const text = await readFile(path, "utf8");
    const size = Buffer.byteLength(text, "utf8");
    if (size > 32768) return undefined;
    const parsed = parseTrackingMetadata(JSON.parse(text), sessionId);
    if (parsed?.schemaVersion === 2 && size > 1024) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

async function hasMarkerEvidence(
  sessionId: string,
  sourceFile: string,
  markerEvidence: (sessionId: string, sourceFile: string) => Promise<boolean>,
  diagnostics: Set<HistoryDiagnostic>,
): Promise<boolean> {
  try {
    return (await markerEvidence(sessionId, sourceFile)) === true;
  } catch {
    diagnostics.add("marker-unavailable");
    return false;
  }
}
