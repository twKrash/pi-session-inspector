import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  lstat,
  link,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import type { Scope } from "../core/events.ts";
import { serializeRangeQuery, type RangeIntent } from "./range.ts";

const MAX_CACHE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_CACHE_BYTES = 100 * 1024 * 1024;
const EXPLICIT_OUTPUTS_FILE = ".explicit-outputs";
const GENERATED_OUTPUTS_FILE = ".generated-outputs";
const CACHE_LOCK_DIRECTORY = ".report-output.lock";
const CACHE_LOCK_OWNER_FILE = "owner.json";
const CACHE_LOCK_STALE_MS = 30_000;
const CACHE_LOCK_RETRY_MS = 10;
const CACHE_LOCK_RETRIES = 100;

type CacheLockOwner = {
  schemaVersion: 1;
  lockId: string;
  pid: number;
  acquiredAt: number;
};

/** Removes only generated cache files, oldest-first, never caller-owned exports. */
export async function cleanReportCache(
  directory: string,
  now = new Date(),
  protectedSources: readonly string[] = [],
): Promise<void> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    const explicitNames = await readExplicitOutputNames(directory);
    const generated = await readGeneratedOutputs(directory);
    const files = (
      await Promise.all(
        entries
          .filter((entry) => entry.isFile() && !explicitNames.has(entry.name))
          .map(async (entry) => {
            const path = join(directory, entry.name);
            if (await isProtectedReportPath(path, protectedSources))
              return undefined;
            const info = await stat(path);
            const identity = generated[entry.name];
            if (identity !== `${info.dev}:${info.ino}`) return undefined;
            return { path, mtimeMs: info.mtimeMs, size: info.size };
          }),
      )
    ).filter((file) => file !== undefined);
    files.sort(
      (left, right) =>
        left.mtimeMs - right.mtimeMs || left.path.localeCompare(right.path),
    );
    let total = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files) {
      if (
        now.getTime() - file.mtimeMs > MAX_CACHE_AGE_MS ||
        total > MAX_CACHE_BYTES
      ) {
        await unlink(file.path);
        total -= file.size;
      }
    }
  } catch {
    // Generated-report maintenance is best effort and must not affect Pi commands.
  }
}

/** Uses a bounded portable basename, with an opaque fallback for unsafe identities. */
export function generatedReportPath(
  cacheDirectory: string,
  reportIdentity: string,
  extension: "html" | "json",
  kind: "current" | "ledger" | "history" | "global" = "current",
): string {
  if (kind === "history" || kind === "global")
    return join(cacheDirectory, `${kind}.${extension}`);
  if (
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(reportIdentity) &&
    !/^(global|history|session-[a-f0-9]{64})$/i.test(reportIdentity) &&
    !reportIdentity.endsWith(".") &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(reportIdentity)
  )
    return join(cacheDirectory, `${reportIdentity}.${extension}`);
  const digest = createHash("sha256").update(reportIdentity).digest("hex");
  return join(cacheDirectory, `session-${digest}.${extension}`);
}

/**
 * One generated snapshot's identity: the target plus everything that shapes the
 * document it renders. `sessionId`/`scope`/`range` are present only for the
 * targets and modes that accept them.
 */
export type SnapshotIdentity = {
  target: "current" | "history" | "global" | "session";
  sessionId?: string;
  scope?: Scope;
  range?: RangeIntent;
  theme: "light" | "dark";
};

/**
 * The deterministic cache path of one generated snapshot. The name hashes a
 * fixed-order identity (target, session, scope, the intent's own serialized
 * query pairs, theme) so equal identities always resolve to the same bounded
 * `snapshot-<sha256>.html` file and different documents never share one. Only
 * generated cache files are named here; an explicit output path is the
 * caller's and stays user-owned.
 */
export function generatedSnapshotPath(
  cacheDirectory: string,
  identity: SnapshotIdentity,
): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        identity.target,
        identity.sessionId ?? null,
        identity.scope ?? null,
        identity.range === undefined
          ? null
          : serializeRangeQuery(identity.range),
        identity.theme,
      ]),
    )
    .digest("hex");
  return join(cacheDirectory, `snapshot-${digest}.html`);
}

/**
 * Whether one explicit report destination may be written: a user-owned file
 * that carries the report's own `extension` and never names Pi's persisted
 * session source (AGENTS.md invariant 1). Extension and session-directory
 * checks are lexical; writeReportOutput also checks known session sources
 * before writing because Pi can use arbitrary session filenames.
 */
export function isExplicitReportOutput(
  output: string,
  sessionDirectory: string,
  extension: "html" | "json",
): boolean {
  const resolved = resolve(output);
  if (!resolved.toLowerCase().endsWith(`.${extension}`)) return false;
  // Snapshots also stay outside Pi's session directory.
  if (extension === "json") return true;
  const inside = relative(resolve(sessionDirectory), resolved);
  if (inside === "") return false;
  const outsideSessionDirectory =
    inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
  return outsideSessionDirectory;
}

/** Writes a generated cache or explicit user-owned export and returns its path. */
export async function writeReportOutput({
  path,
  content,
  cacheDirectory,
  explicit,
  protectedSources = [],
  sourcePathsComplete = true,
}: {
  path: string;
  content: string;
  cacheDirectory: string;
  explicit: boolean;
  protectedSources?: readonly string[];
  sourcePathsComplete?: boolean;
}): Promise<string | undefined> {
  try {
    const resolvedCacheDirectory = resolve(cacheDirectory);
    const resolvedPath = resolve(path);
    const isCacheFile = dirname(resolvedPath) === resolvedCacheDirectory;
    if (isCacheFile && !sourcePathsComplete) return undefined;
    if (
      isCacheFile &&
      [EXPLICIT_OUTPUTS_FILE, GENERATED_OUTPUTS_FILE].includes(
        basename(resolvedPath),
      )
    )
      return undefined;
    if (
      !explicit &&
      (!isCacheFile || !isSafeFileName(basename(resolvedPath)))
    ) {
      return undefined;
    }

    const write = async (): Promise<string | undefined> => {
      if (await isProtectedReportPath(path, protectedSources)) return undefined;
      if (
        isCacheFile &&
        (await isProtectedReportPath(
          join(
            cacheDirectory,
            explicit ? EXPLICIT_OUTPUTS_FILE : GENERATED_OUTPUTS_FILE,
          ),
          protectedSources,
        ))
      )
        return undefined;
      if (!explicit) {
        if (
          (await readExplicitOutputNames(cacheDirectory)).has(basename(path))
        ) {
          return undefined;
        }
        const generated = await readGeneratedOutputs(cacheDirectory);
        try {
          const info = await lstat(path);
          if (
            !info.isFile() ||
            generated[basename(path)] !== `${info.dev}:${info.ino}`
          )
            return undefined;
        } catch (error) {
          if (!isMissingPath(error)) return undefined;
        }
      }
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      if (explicit && isCacheFile)
        await rememberExplicitOutput(cacheDirectory, path);
      await writeFileAtomically(path, content, !sourcePathsComplete);
      if (!explicit) {
        const generated = await readGeneratedOutputs(cacheDirectory);
        const info = await stat(path);
        generated[basename(path)] = `${info.dev}:${info.ino}`;
        await writeFileAtomically(
          join(cacheDirectory, GENERATED_OUTPUTS_FILE),
          JSON.stringify(generated),
        );
        await cleanReportCache(cacheDirectory, new Date(), protectedSources);
      }
      return resolvedPath;
    };

    if (!isCacheFile) return await write();
    return await withCacheLock(cacheDirectory, write);
  } catch {
    return undefined;
  }
}

/**
 * Writes one report as a fresh sibling temporary file and renames it over the
 * destination, so only the destination's directory entry is replaced. A plain
 * `writeFile` follows an existing symlink or hard link that names Pi's session
 * JSONL and would truncate the authoritative inode (AGENTS.md invariant 1);
 * `rename` never opens the destination. `wx` keeps the temporary file itself
 * fresh, and a failed write leaves no temporary behind.
 */
async function writeFileAtomically(
  destination: string,
  content: string,
  exclusive = false,
): Promise<void> {
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    if (exclusive) {
      await link(temporary, destination);
      await unlink(temporary);
    } else {
      await rename(temporary, destination);
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function isProtectedReportPath(
  path: string,
  sources: readonly string[],
): Promise<boolean> {
  const destination = resolve(path);
  if (sources.some((source) => resolve(source) === destination)) return true;
  let parent: string;
  try {
    parent = await realpath(dirname(destination));
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw error;
  }
  const target = join(parent, basename(destination));
  for (const source of sources) {
    // Each route is judged alone: a source that does not exist yet still
    // aliases the destination through its resolved parent directory.
    if (await resolvesTo(() => realpath(source), target)) return true;
    if (
      basename(source) === basename(destination) &&
      (await resolvesTo(() => realpath(dirname(source)), parent))
    )
      return true;
  }
  return false;
}

async function resolvesTo(
  resolveRoute: () => Promise<string>,
  expected: string,
): Promise<boolean> {
  try {
    return (await resolveRoute()) === expected;
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw error;
  }
}

async function readGeneratedOutputs(
  directory: string,
): Promise<Record<string, string>> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(directory, GENERATED_OUTPUTS_FILE), "utf8"),
    );
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      return Object.create(null);
    const result: Record<string, string> = Object.create(null);
    for (const [name, identity] of Object.entries(parsed)) {
      if (isSafeFileName(name) && typeof identity === "string")
        result[name] = identity;
    }
    return result;
  } catch {
    return Object.create(null);
  }
}

async function readExplicitOutputNames(
  directory: string,
): Promise<Set<string>> {
  try {
    const source = await readFile(
      join(directory, EXPLICIT_OUTPUTS_FILE),
      "utf8",
    );
    return new Set(source.split("\n").filter(isSafeFileName));
  } catch {
    return new Set();
  }
}

async function rememberExplicitOutput(
  directory: string,
  path: string,
): Promise<void> {
  const names = await readExplicitOutputNames(directory);
  names.add(basename(path));
  const registry = join(directory, EXPLICIT_OUTPUTS_FILE);
  const temporary = `${registry}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${[...names].sort().join("\n")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, registry);
}

/** Serializes registry reads and writes across Inspector processes. */
async function withCacheLock<T>(
  directory: string,
  operation: () => Promise<T>,
): Promise<T | undefined> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockDirectory = join(directory, CACHE_LOCK_DIRECTORY);
  for (let attempt = 0; attempt < CACHE_LOCK_RETRIES; attempt += 1) {
    const owner = createCacheLockOwner();
    if (owner === undefined) return undefined;
    if (await publishCacheLock(lockDirectory, owner)) {
      try {
        return await operation();
      } finally {
        await removeOwnedCacheLock(lockDirectory, owner);
      }
    }

    await recoverStaleCacheLock(directory, lockDirectory);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, CACHE_LOCK_RETRY_MS);
    });
  }
  return undefined;
}

function createCacheLockOwner(): CacheLockOwner | undefined {
  const acquiredAt = Date.now();
  if (!Number.isSafeInteger(acquiredAt) || acquiredAt < 0) return undefined;
  return {
    schemaVersion: 1,
    lockId: randomUUID(),
    pid: process.pid,
    acquiredAt,
  };
}

/** Publishes a complete owner record with a single atomic directory rename. */
async function publishCacheLock(
  lockDirectory: string,
  owner: CacheLockOwner,
): Promise<boolean> {
  const stagingDirectory = `${lockDirectory}.pending-${randomUUID()}`;
  let published = false;
  try {
    await mkdir(stagingDirectory, { mode: 0o700 });
    await writeFile(
      join(stagingDirectory, CACHE_LOCK_OWNER_FILE),
      JSON.stringify(owner),
      { encoding: "utf8", mode: 0o600 },
    );
    await rename(stagingDirectory, lockDirectory);
    published = true;
    return true;
  } catch {
    return false;
  } finally {
    if (!published) {
      await rm(stagingDirectory, { force: true, recursive: true }).catch(
        () => undefined,
      );
    }
  }
}

/** Reclaims only an old lock whose recorded PID is conclusively dead. */
async function recoverStaleCacheLock(
  directory: string,
  lockDirectory: string,
): Promise<void> {
  const ownerPath = join(lockDirectory, CACHE_LOCK_OWNER_FILE);
  let observedOwner: string;
  let owner: CacheLockOwner;
  try {
    observedOwner = await readFile(ownerPath, "utf8");
    owner = parseCacheLockOwner(observedOwner);
  } catch {
    return;
  }
  if (!isStaleDeadCacheLock(owner)) return;

  const claimDirectory = join(
    directory,
    `.report-output.reclaim-${createHash("sha256").update(observedOwner).digest("hex")}`,
  );
  const ownedClaimDirectory = await acquireCacheReclaimClaim(
    claimDirectory,
    claimDirectory,
  );
  if (ownedClaimDirectory === undefined) return;

  try {
    if ((await readFile(ownerPath, "utf8")) !== observedOwner) return;
    if (!isStaleDeadCacheLock(parseCacheLockOwner(observedOwner))) return;
    // Never rename away a lock directory that holds anything but the owner record.
    if (
      (await readdir(lockDirectory)).some(
        (name) => name !== CACHE_LOCK_OWNER_FILE,
      )
    )
      return;
    const staleDirectory = `${lockDirectory}.stale-${randomUUID()}`;
    await rename(lockDirectory, staleDirectory);
    await removeLockDirectory(staleDirectory);
  } catch {
    // A changed, malformed, or inaccessible lock is never removed.
  } finally {
    await removeLockDirectory(ownedClaimDirectory).catch(() => undefined);
  }
}

/** Claims reclamation atomically; a live claimant is never displaced. */
async function acquireCacheReclaimClaim(
  claimDirectory: string,
  claimRootDirectory: string,
): Promise<string | undefined> {
  const claimant = createCacheLockOwner();
  if (claimant === undefined) return undefined;
  if (await publishCacheLock(claimDirectory, claimant)) return claimDirectory;

  try {
    const existing = parseCacheLockOwner(
      await readFile(join(claimDirectory, CACHE_LOCK_OWNER_FILE), "utf8"),
    );
    if (!isStaleDeadCacheLock(existing)) return undefined;
    return await acquireCacheReclaimClaim(
      `${claimRootDirectory}.handoff-${createHash("sha256")
        .update(JSON.stringify(existing))
        .digest("hex")}`,
      claimRootDirectory,
    );
  } catch {
    return undefined;
  }
}

async function removeOwnedCacheLock(
  lockDirectory: string,
  owner: CacheLockOwner,
): Promise<void> {
  try {
    const ownerPath = join(lockDirectory, CACHE_LOCK_OWNER_FILE);
    if ((await readFile(ownerPath, "utf8")) !== JSON.stringify(owner)) return;
    await removeLockDirectory(lockDirectory);
  } catch {
    // Cache cleanup is best effort and must never surface through a Pi command.
  }
}

/** Lock directories hold only the owner record; any other content is not ours and is left in place. */
async function removeLockDirectory(directory: string): Promise<void> {
  await rm(join(directory, CACHE_LOCK_OWNER_FILE), { force: true });
  await rmdir(directory);
}

function isStaleDeadCacheLock(owner: CacheLockOwner): boolean {
  return (
    Date.now() - owner.acquiredAt >= CACHE_LOCK_STALE_MS &&
    !isPidAlive(owner.pid)
  );
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isPidMissing(error);
  }
}

function parseCacheLockOwner(value: string): CacheLockOwner {
  const parsed: unknown = JSON.parse(value);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("invalid cache lock owner");
  }
  const owner = parsed as Partial<CacheLockOwner>;
  if (
    owner.schemaVersion !== 1 ||
    typeof owner.lockId !== "string" ||
    owner.lockId.length === 0 ||
    !isPid(owner.pid) ||
    !isTimestamp(owner.acquiredAt)
  ) {
    throw new TypeError("invalid cache lock owner");
  }
  return owner as CacheLockOwner;
}

function isPid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isMissingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isPidMissing(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "ESRCH"
  );
}

function isSafeFileName(value: string): boolean {
  return value.length > 0 && !value.includes("/") && !value.includes("\\");
}
