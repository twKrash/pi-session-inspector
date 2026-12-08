import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

import { readSessionHeaderId } from "../pi/parent-session.ts";
import { resolveManifestSourceFile } from "./history.ts";
import { isTrackingSessionId, parseTrackingMetadata } from "./tracking.ts";

/**
 * Returns every known session source, or undefined when the manifest cannot be
 * read. `complete` is false when some source's location is unknown: a pathless
 * legacy manifest, or a basename manifest that the current Pi session directory
 * does not resolve to that same session (it may belong to another project).
 */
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
      const known = await sessionManifestSources(
        join(directory, entry.name),
        sessionDirectory,
      );
      if (known === undefined) return undefined;
      sources.push(...known.paths);
      complete &&= known.located;
    }
    return { paths: sources, complete };
  } catch (error) {
    return isMissing(error) ? { paths: sources, complete } : undefined;
  }
}

/** Every source one session directory's manifests protect; undefined when one cannot be trusted. */
async function sessionManifestSources(
  directory: string,
  sessionDirectory: string,
): Promise<{ paths: string[]; located: boolean } | undefined> {
  const sessionId = basename(directory);
  const paths: string[] = [];
  let located = true;
  for (const name of ["meta.json.pending", "meta.json"]) {
    const manifest = await readManifest(join(directory, name));
    if (manifest === undefined) return undefined;
    if (manifest === "missing") continue;
    const source = await manifestSource(
      manifest.value,
      sessionId,
      sessionDirectory,
    );
    if (source === undefined) return undefined;
    if (source.path !== undefined) paths.push(source.path);
    located &&= source.located;
  }
  return { paths, located };
}

/** Reads one manifest file; undefined means it cannot be trusted at all. */
async function readManifest(
  path: string,
): Promise<{ value: unknown } | "missing" | undefined> {
  let metadata: string;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 32768) return undefined;
    metadata = await readFile(path, "utf8");
  } catch (error) {
    return isMissing(error) ? "missing" : undefined;
  }
  return { value: JSON.parse(metadata) as unknown };
}

/** The protected path of one manifest and whether its location is known. */
async function manifestSource(
  value: unknown,
  sessionId: string,
  sessionDirectory: string,
): Promise<{ path?: string; located: boolean } | undefined> {
  if (isPathlessLegacy(value, sessionId)) return { located: false };
  const parsed = parseTrackingMetadata(value, sessionId);
  if (parsed === undefined) return undefined;
  if (parsed.schemaVersion !== 2)
    return { path: resolve(parsed.sourceFile), located: true };
  return {
    path: resolve(sessionDirectory, parsed.sourceFile),
    located: await holdsSession(sessionDirectory, parsed.sourceFile, sessionId),
  };
}

async function holdsSession(
  sessionDirectory: string,
  sourceFile: string,
  sessionId: string,
): Promise<boolean> {
  try {
    const resolved = await resolveManifestSourceFile({
      sourceFile,
      sessionDirectory,
    });
    return (
      resolved !== undefined &&
      (await readSessionHeaderId(resolved)) === sessionId
    );
  } catch {
    return false;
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
