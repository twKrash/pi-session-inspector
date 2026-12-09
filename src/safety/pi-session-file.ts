import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

const HEADER_BYTES = 16 * 1_024;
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

async function isSession(path: string, followLink: boolean): Promise<boolean> {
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
