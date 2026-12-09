# ADR 0029: Pi-supplied session file locator

## Status

Accepted. Supersedes [ADR 0013](0013-manifest-source-locator.md) for session source location only.

## Context

Pi 1.8.0 can report a session directory different from the directory of the file opened by `SessionManager.open(path)`. The basename-only locator in ADR 0013 cannot replay such a session after restart.

## Decision

Inspector may track and replay the exact local session file returned by Pi's public `sessionManager.getSessionFile()`, even when it is outside `getSessionDir()`. It must not discover other files by scanning that file's directory. Existing basename manifests retain their original resolution semantics.

A durable locator may contain the absolute source path. It is private Inspector state and must not appear in reports, exports, or diagnostics. Capture must revalidate the session identity and source file before committing tracking state. Replay must reject invalid paths, symlink source files and non-regular files, and must validate the session identity and tracking marker. Failures are unavailable and never alter Pi execution. Pi session JSONL remains read-only except for the existing Pi `appendEntry` tracking marker.

Tracking refuses a session file that is, or resolves into, the Inspector root, whether or not it exists yet (a missing tail is resolved through its nearest existing ancestor) and even when only its basename is recorded. Refusal happens before the Pi marker is appended and again before promotion.

Protection from Inspector's own writers is by content, not by a list of known paths. Pi may use any path or extension, and a list of sources is never complete (another project, a moved file, a legacy manifest). So every Inspector write that replaces, removes, appends to or re-modes an existing file first reads up to 16 KiB of it and skips the write when it starts with a Pi session header (`{"type":"session"`): explicit and generated exports, the report cache registry and cleanup, the inventory snapshot, checkpoints, tracking manifests and their recovery promotion, and the debug log and its rotation (`src/safety/pi-session-file.ts`). A rename or unlink does not follow a symlink at the destination, since it replaces the link and leaves the target; an append or chmod does. A hard link to a session cannot be told from the session path itself and is refused. A path that cannot be opened counts as a session, and a failed header read aborts the write. A path that does not exist yet has no header; the tracking-time containment check above covers the session being tracked.

Accepted residual: a Pi file can be created at a destination between the header read and the rename or append, and a session whose header Pi did not write first (or in a different key order) is not recognised.

## Alternatives considered

Keeping the basename-only rule avoids storing absolute paths but excludes Pi-opened external sessions. A configured trusted root narrows replay to that root but does not support arbitrary paths Pi can open without additional setup.

## Consequences

The manifest can reveal local directory names to someone with access to Inspector storage, and a tampered manifest can direct a read outside Pi's current session directory before session and marker validation. The locator does not authorize directory enumeration. Cross-project discovery and reporting are separate future decisions.
