import { randomUUID } from "node:crypto";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";

import { isSafeSessionId } from "../core/session-id.ts";
import type { TrackingStorage } from "../pi/tracking.ts";
import {
  refusePiSessionAncestor,
  refusePiSessionFile,
} from "../safety/pi-session-file.ts";

export { isSafeSessionId as isTrackingSessionId } from "../core/session-id.ts";

const MAX_SOURCE_FILE_LENGTH = 255;

export type TrackingMetadata = {
  schemaVersion: 2 | 3;
  sessionId: string;
  sourceFile: string;
  state: "tracking";
};

/** Returns whether a Pi source filename is a bounded direct JSONL basename. */
export function isTrackingSourceFile(sourceFile: string): boolean {
  return (
    sourceFile.length > ".jsonl".length &&
    sourceFile.length <= MAX_SOURCE_FILE_LENGTH &&
    sourceFile.endsWith(".jsonl") &&
    !sourceFile.includes("/") &&
    !sourceFile.includes("\\") &&
    !sourceFile.includes("\0")
  );
}

/** Accepts a bounded absolute path supplied by Pi, without path normalization. */
export function isTrackingSourcePath(sourceFile: string): boolean {
  return (
    sourceFile.length <= 4096 &&
    isAbsolute(sourceFile) &&
    normalize(sourceFile) === sourceFile &&
    !sourceFile.includes("\0") &&
    sourceFile !== parse(sourceFile).root
  );
}

/** Parses supported Inspector tracking manifest formats. */
export function parseTrackingMetadata(
  value: unknown,
  sessionId: string,
): TrackingMetadata | undefined {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return undefined;
  }
  const metadata = value as Partial<TrackingMetadata>;
  if (
    (metadata.schemaVersion !== 2 && metadata.schemaVersion !== 3) ||
    metadata.sessionId !== sessionId ||
    typeof metadata.sourceFile !== "string" ||
    !(metadata.schemaVersion === 2
      ? isTrackingSourceFile(metadata.sourceFile)
      : isTrackingSourcePath(metadata.sourceFile)) ||
    metadata.state !== "tracking" ||
    !isSafeSessionId(sessionId)
  ) {
    return undefined;
  }
  return {
    schemaVersion: metadata.schemaVersion,
    sessionId,
    sourceFile: metadata.sourceFile,
    state: "tracking",
  };
}

/** Returns the Inspector-owned manifest paths for a validated session ID. */
export function trackingMetadataPaths(
  root: string,
  sessionId: string,
): {
  sessionDirectory: string;
  pendingPath: string;
  metadataPath: string;
} {
  validateSessionId(sessionId);
  const sessionDirectory = join(root, "sessions", sessionId);
  return {
    sessionDirectory,
    pendingPath: join(sessionDirectory, "meta.json.pending"),
    metadataPath: join(sessionDirectory, "meta.json"),
  };
}

function validateSessionId(sessionId: string): void {
  if (!isSafeSessionId(sessionId)) {
    throw new TypeError("sessionId must be a path-safe ASCII token");
  }
}

function validateSourceFile(sourceFile: string): void {
  if (!isTrackingSourceFile(sourceFile) && !isTrackingSourcePath(sourceFile)) {
    throw new TypeError(
      "sourceFile must be a direct .jsonl basename or absolute path",
    );
  }
}

/**
 * Everything under the Inspector root is Inspector-owned and rewritten by
 * automatic writers (manifests, inventory snapshot, WAL, report cache), so a
 * Pi source inside it could be replaced. Each location is judged lexically and
 * by its resolved form, where a missing tail is resolved through its nearest
 * existing ancestor so an alias into the root is caught before the source
 * exists. It runs again before promotion, because the marker append can
 * create the source in between.
 */
async function refuseSourceInsideInspectorRoot(
  locations: readonly string[],
  root: string,
): Promise<void> {
  const roots = [resolve(root), await resolveThroughExistingAncestor(root)];
  for (const location of locations) {
    if (!isAbsolute(location)) continue;
    const candidates = [
      location,
      await resolveThroughExistingAncestor(location),
    ];
    if (
      roots.some((directory) =>
        candidates.some((candidate) => isInside(directory, candidate)),
      )
    )
      throw new TypeError("sourceFile is inside Inspector storage");
  }
}

async function resolveThroughExistingAncestor(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    return join(await resolveThroughExistingAncestor(parent), basename(path));
  }
}

function isInside(directory: string, path: string): boolean {
  const relation = relative(directory, path);
  return (
    relation === "" ||
    (relation !== ".." &&
      !relation.startsWith(`..${sep}`) &&
      !isAbsolute(relation))
  );
}

/** Creates Inspector-owned metadata storage for one Pi session. */
export function createTrackingStorage({
  root,
  sessionId,
  sourceFile,
  sessionFile,
  appendEntry,
}: {
  root: string;
  sessionId: string;
  sourceFile: string;
  /** The absolute file Pi opened; `sourceFile` may record only its basename. */
  sessionFile?: string;
  appendEntry(type: string, data: unknown): void;
}): TrackingStorage {
  const { sessionDirectory, pendingPath, metadataPath } = trackingMetadataPaths(
    root,
    sessionId,
  );
  validateSourceFile(sourceFile);
  const owned =
    sessionFile === undefined ? [sourceFile] : [sourceFile, sessionFile];
  const metadata = `${JSON.stringify({
    schemaVersion: isTrackingSourceFile(sourceFile) ? 2 : 3,
    sessionId,
    sourceFile,
    state: "tracking",
  } satisfies TrackingMetadata)}\n`;

  const validateBoundSessionId = (candidate: string): void => {
    validateSessionId(candidate);
    if (candidate !== sessionId) {
      throw new TypeError("sessionId does not match this tracking storage");
    }
  };

  return {
    async writePending(candidateSessionId): Promise<void> {
      validateBoundSessionId(candidateSessionId);
      await refuseSourceInsideInspectorRoot(owned, root);
      refusePiSessionAncestor(sessionDirectory);
      await mkdir(sessionDirectory, { recursive: true, mode: 0o700 });
      // Rename replaces the pending entry itself, so a symlink or hard link
      // there can never redirect the write onto a Pi session file.
      const temporary = `${pendingPath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, metadata, {
          encoding: "utf8",
          mode: 0o600,
          flag: "wx",
        });
        await refusePiSessionFile(pendingPath);
        await rename(temporary, pendingPath);
      } catch (error) {
        await rm(temporary).catch(() => undefined);
        throw error;
      }
    },
    appendMarker(): void {
      appendEntry("session-inspector:tracking-start", { schemaVersion: 1 });
    },
    async promote(candidateSessionId): Promise<void> {
      validateBoundSessionId(candidateSessionId);
      await refuseSourceInsideInspectorRoot(owned, root);
      await refusePiSessionFile(pendingPath);
      await refusePiSessionFile(metadataPath);
      await rename(pendingPath, metadataPath);
    },
  };
}
