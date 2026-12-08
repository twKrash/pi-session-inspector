# ADR 0029: Pi-supplied session file locator

## Status

Accepted. Supersedes [ADR 0013](0013-manifest-source-locator.md) for session source location only.

## Context

Pi 1.8.0 can report a session directory different from the directory of the file opened by `SessionManager.open(path)`. The basename-only locator in ADR 0013 cannot replay such a session after restart.

## Decision

Inspector may track and replay the exact local session file returned by Pi's public `sessionManager.getSessionFile()`, even when it is outside `getSessionDir()`. It must not discover other files by scanning that file's directory. Existing basename manifests retain their original resolution semantics.

A durable locator may contain the absolute source path. It is private Inspector state and must not appear in reports, exports, or diagnostics. Capture must revalidate the session identity and source file before committing tracking state. Replay must reject invalid paths, symlink source files and non-regular files, and must validate the session identity and tracking marker. Failures are unavailable and never alter Pi execution. Pi session JSONL remains read-only except for the existing Pi `appendEntry` tracking marker.

Tracking refuses a session file that is, or resolves into, the Inspector root, whether or not it exists yet (a missing tail is resolved through its nearest existing ancestor) and even when only its basename is recorded, because automatic writers (manifests, inventory snapshot, WAL, report cache) would replace it. Refusal happens before the Pi marker is appended and again before promotion.

Report writes and cache cleanup must protect the current session and every source in committed or pending tracking manifests. If the manifest set cannot be read, exports fail closed. A basename manifest is resolved against the current Pi session directory only when that file is a regular file whose Pi header carries the manifest's session ID; otherwise its location is unknown, as it may belong to another project. Pathless legacy manifests and basename manifests with an unknown location leave the source set incomplete: only exclusive creation of an explicit output outside the report cache is allowed, and cache cleanup is skipped. Cleanup may remove only files whose identity Inspector recorded as generated; legacy cache files without such a record remain untouched. A session directory with no manifest records no source and does not make the set incomplete; manifests are read pending-before-final so a concurrent promotion cannot hide both.

Accepted residual: a source first recorded between the source scan and the final rename of an export is not protected, and Inspector cannot identify a session path it has never seen. Closing this needs cross-process coordination with Pi and is out of scope.

## Alternatives considered

Keeping the basename-only rule avoids storing absolute paths but excludes Pi-opened external sessions. A configured trusted root narrows replay to that root but does not support arbitrary paths Pi can open without additional setup.

## Consequences

The manifest can reveal local directory names to someone with access to Inspector storage, and a tampered manifest can direct a read outside Pi's current session directory before session and marker validation. The locator does not authorize directory enumeration. Cross-project discovery and reporting are separate future decisions.
