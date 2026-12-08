import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { isTrackingSessionId, parseTrackingMetadata } from "./tracking.ts";

/** Returns every known session source, or undefined when the manifest set is incomplete. */
export async function protectedSessionSources(
  root: string,
  sessionDirectory: string,
  currentSessionFile: string | undefined,
): Promise<{ paths: string[]; complete: boolean } | undefined> {
  const sources =
    currentSessionFile === undefined ? [] : [resolve(currentSessionFile)];
  let complete = true;
  const directory = join(root, "sessions");
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !isTrackingSessionId(entry.name))
        return undefined;
      for (const name of ["meta.json.pending", "meta.json"]) {
        const path = join(directory, entry.name, name);
        let metadata: string;
        try {
          const info = await lstat(path);
          if (!info.isFile() || info.size > 32768) return undefined;
          metadata = await readFile(path, "utf8");
        } catch (error) {
          if (isMissing(error)) continue;
          return undefined;
        }
        const value: unknown = JSON.parse(metadata);
        if (isPathlessLegacy(value, entry.name)) {
          complete = false;
          continue;
        }
        const parsed = parseTrackingMetadata(value, entry.name);
        if (parsed === undefined) return undefined;
        sources.push(
          parsed.schemaVersion === 2
            ? resolve(sessionDirectory, parsed.sourceFile)
            : resolve(parsed.sourceFile),
        );
      }
    }
    return { paths: sources, complete };
  } catch (error) {
    return isMissing(error) ? { paths: sources, complete } : undefined;
  }
}

function isPathlessLegacy(value: unknown, sessionId: string): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    "schemaVersion" in value &&
    value.schemaVersion === 1 &&
    "sessionId" in value &&
    value.sessionId === sessionId &&
    "state" in value &&
    value.state === "tracking" &&
    !("sourceFile" in value)
  );
}

function isMissing(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "ENOENT"
  );
}
