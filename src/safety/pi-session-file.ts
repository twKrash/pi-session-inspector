import { constants, lstatSync, readlinkSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, sep } from "node:path";

const HEADER_BYTES = 16 * 1_024;
const MAX_LINK_HOPS = 40;
// shortcut: Pi writes `type` first in its header; a reordered header is not recognised, upgrade to a JSON parse of the first line if Pi ever changes that.
const SESSION_HEADER = /^\s*\{\s*"type"\s*:\s*"session"/;

/**
 * Whether `path` currently holds a Pi session file, judged by content: a regular
 * file (symlinks followed) whose first line is a Pi session header. Pi may use any
 * path and extension, so every Inspector write that replaces or appends to an
 * existing file calls this right before the write and skips it when true
 * (AGENTS.md invariant 1). This form follows symlinks, for reads and writes in
 * place. A missing path is not a session; a path that cannot be opened counts
 * as one, and a failed read rejects, so the write is skipped either way.
 */
export function isPiSessionFile(path: string): Promise<boolean> {
  return isSession(path, true);
}

// Pi's current session file(s). The file may not exist yet, so no header can
// mark it, and Pi reopens this exact path for every append: Inspector must not
// create, replace or remove anything at it, even a symlink Pi opened.
// shortcut: one entry per session this process has seen, never evicted.
// `reservedEntries` guard rename/unlink (the opened entry, its target and every
// link on its chain); `reservedTargets` guard writes in place and directory creation.
const reservedEntries = new Set<string>();
const reservedTargets = new Set<string>();

// A relative path keeps its `..` so resolution can follow links before them.
const absolute = (path: string): string =>
  isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;

/**
 * Resolves every symlink in `path` component by component, so `..` after a link
 * follows the link's target. A dangling link is followed to its target and a
 * missing tail is kept as written.
 */
function resolveLoose(path: string, links?: string[]): string {
  const root = parse(path).root;
  let current = root;
  const queue = path.slice(root.length).split(sep);
  let hops = 0;
  for (let part = queue.shift(); part !== undefined; part = queue.shift()) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    let target: string | undefined;
    try {
      if (lstatSync(next).isSymbolicLink() && hops++ < MAX_LINK_HOPS) {
        target = readlinkSync(next);
        links?.push(next);
      }
    } catch {
      // Missing component: keep it as written.
    }
    if (target === undefined) {
      current = next;
      continue;
    }
    const targetRoot = parse(target).root;
    if (targetRoot !== "") current = targetRoot;
    queue.unshift(...target.slice(targetRoot.length).split(sep));
  }
  return current;
}

/** The directory entry itself: its parent fully resolved, its last name kept. */
function entryForm(path: string): string {
  const full = absolute(path);
  return join(resolveLoose(dirname(full)), basename(full));
}

// The paths Pi opened. A parent alias or link on one can be retargeted later,
// so every check re-resolves them and adds what they now point at; earlier
// identities stay protected.
const opened = new Set<string>();

function reserveCurrent(path: string): void {
  const links: string[] = [];
  const target = resolveLoose(path, links);
  reservedTargets.add(target);
  reservedTargets.add(entryForm(path));
  for (const entry of [entryForm(path), target, ...links])
    reservedEntries.add(entry);
}

export function reservePiSessionPath(path: string | undefined): void {
  if (path === undefined || !isAbsolute(path)) return;
  opened.add(path);
  reserveCurrent(path);
}

const refreshReservations = (): void => {
  for (const path of opened) reserveCurrent(path);
};

// A rename or unlink acts on the entry, so only the entry Pi opened, its target
// and the links between them are protected; an unrelated link to the target is not.
function isReservedEntry(path: string): boolean {
  refreshReservations();
  return reservedEntries.has(entryForm(path));
}

// A write in place or a directory creation follows links to the target.
// The opened entry stays reserved if it is later replaced by a link elsewhere,
// including when that entry is only traversed on the way to the target.
function isReservedTarget(path: string): boolean {
  refreshReservations();
  const links: string[] = [];
  const target = resolveLoose(absolute(path), links);
  return [target, entryForm(path), ...links].some((entry) =>
    reservedTargets.has(entry),
  );
}

/**
 * Throws when `directory` or an ancestor is a reserved Pi session path, so
 * creating it would turn the file Pi is about to write into a directory.
 */
export function refusePiSessionAncestor(directory: string): void {
  for (let path = absolute(directory); ; path = dirname(path)) {
    if (isReservedTarget(path))
      throw new TypeError(
        "refusing to create a Pi session path as a directory",
      );
    if (dirname(path) === path) return;
  }
}

async function isSession(path: string, followLink: boolean): Promise<boolean> {
  if (followLink ? isReservedTarget(path) : isReservedEntry(path)) return true;
  // Replacing a symlink never touches its target, so a rename-style write
  // replaces the link and leaves its target alone; detect it by lstat so this holds on every platform.
  if (
    !followLink &&
    (await lstat(path).catch(() => undefined))?.isSymbolicLink()
  )
    return false;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
  try {
    if (!(await handle.stat()).isFile()) return false;
    const buffer = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);
    return SESSION_HEADER.test(buffer.toString("utf8", 0, bytesRead));
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Throws when `path` holds a Pi session file that a rename or unlink there would
 * replace or remove. A symlink is not followed: replacing the link leaves its
 * target alone. Inspector writers swallow the error and skip the write.
 */
export async function refusePiSessionFile(path: string): Promise<void> {
  if (await isSession(path, false))
    throw new TypeError("refusing to replace a Pi session file");
}
