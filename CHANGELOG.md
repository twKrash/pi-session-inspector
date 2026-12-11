# Changelog

All notable changes will follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.9.0] - 2026-12-11

### Added

- claude-bridge (Claude Code subscription) turns, which Pi records at $0, now
  report an API-equivalent cost estimate from the Anthropic price catalog,
  labelled as a catalog estimate (ADR 0030). Totals, breakdowns and daily
  charts include it.
- Subagent runs on claude-bridge are priced the same way: from the pi-subagents
  run summary, or per turn from the child's own session file when Inspector
  replays it. A run summary for a tiered model (Haiku 5.5), or an async run
  whose only usage is its lifecycle `status.json`, stays at $0.
- The child usage Pi records on a foreground `subagent` tool result is priced
  the same way, so the session total now includes foreground claude-bridge
  subagent cost instead of counting its tokens at $0.
- Subagent run usage in the JSON report now carries `costProvenance` beside
  `cost`, so an estimated run cost is labelled like a native one.
- Limits: all cache writes are priced at the 5-minute rate, so the estimate can
  run low; models missing from the price table (such as gated ones) stay at $0.

## [1.8.1] - 2026-12-10

### Fixed

- The browser UI no longer fails to load a History page, or the current-session
  view, when a session has Pi 1.8 recorded usage. The page validator did not
  know the `recordedUsage` composition part, so one such session made the whole
  page show "The report could not be loaded" even though the server answered
  200.

### Added

- With debug logging on, the local UI server writes one bounded completion
  line per API request (route name, status, approximate bytes written,
  duration; `request-aborted` instead when the browser gives up). A handler
  that throws also writes `request-failed` with the error name, followed by the
  completion line with status 500. The byte count is a socket-write delta, so
  pipelined requests can over-count; the live WebSocket is not traced. History
  writes a page summary (rows, sessions inspected, unavailable count,
  duration) and a `discovery-limited` line when the aggregate session cap is
  reached. Lines carry no session ids, queries, paths, or report content.
- The browser console now names why a page or snapshot was rejected (an HTTP
  status, or the index of the invalid History row) instead of failing silently.

## [1.8.0] - 2026-12-10

### Added

- Count Pi 1.8 standalone usage entries in session, history, and daily reports
  without inventing model generations or double-counting child usage.

### Changed

- Sessions stored outside Pi's default session directory, at any path or
  extension, are tracked from Pi's supplied session file. New tracking records
  a version 3 manifest holding that file's absolute path as private Inspector
  state (ADR 0029); existing version 2 basename manifests keep resolving
  against the current Pi directory. An older Inspector cannot read version 3
  manifests, so downgrading hides those sessions from history.
- A hard link to a Pi session is now refused as an export destination, since
  it cannot be told from the session itself; a symbolic link is still replaced
  as a link. Report-cache cleanup still removes old files by age and never
  removes a Pi session file. Pi's live session path is also reserved for the
  life of the process, so no Inspector writer can create, replace, append
  through or occupy it with a directory before Pi writes the file (ADR 0029).

### Fixed

- Use Pi's supplied session file for current-session tracking and reporting,
  including sessions stored outside the default session directory.

### Security

- Tracking refuses a Pi session file that lives inside Inspector's own
  storage.
- Inspector never replaces, appends to, re-modes or deletes a Pi session
  file, wherever Pi keeps it. Before it replaces or appends to an existing
  file (exports, the report cache, the inventory snapshot, checkpoints,
  tracking manifests, history recovery, the debug log) it reads the file's
  header and skips the write when it is a Pi session. Replacing a symlink
  replaces the link, not its target; a hard link to a session is refused.
- Provider and model labels on recorded usage that look like file paths
  (absolute, relative, home-relative or Windows, including padded or embedded
  ones) are redacted in reports, and the usage entry's `kind` and `note` are
  never reported, so a locally served model cannot expose its path.
- The release workflow checks out `refs/tags/<tag>`, so a manual run that
  names a branch fails before publishing instead of qualifying that branch.

## [1.7.2] - 2026-11-10

### Added

- Completed async subagent runs recover their model, tokens, cost, and tool
  count in the current and history views even after pi-subagents has deleted
  its temporary run directory. The source is the child Pi session file that the
  run's own `subagent-notify` entry explicitly references (`sessionLabel`
  exactly `Session file`; a share URL or a share error is never read as a
  path). Nothing is scanned (ADR 0028).

  Children of a workflow run (for example `oracle` and `scout`) publish no
  path, so each is read from the directory pi-subagents keys by its own run id,
  `<session>/<childRunId>/run-0/session.jsonl`, inside the parent session's
  own directory. Only that one derived path is read, only for a child listed in
  the notice of a workflow this session launched, and the file must pass every
  check below. Attribution there rests on the producer's directory keying, not
  on a path the producer reported (ADR 0028, "Workflow children").

  A child file is attributed to a run only when it proves one dedicated
  execution:

  - its one session header, which must be the first record, names this
    session file as its parent; a second header or a header after other
    records rejects the file, because native Pi trusts only a first-record
    header;
  - it holds exactly one user message, because a resume or follow-up appends
    more;
  - it shares no entry id with this session, because a `context: "fork"` child
    copies the parent's history;
  - every well-formed record forms one connected chain: unique ids, one root,
    no branching, no compaction or branch summary. A well-formed record of an
    extension-defined type takes part in the chain. Any other record the
    parser must drop rejects the file, because it could hide a violation, and
    so does an entry whose id or parent id the graph cannot represent (empty,
    or longer than 128 bytes), because its usage would count while no chain
    rule saw it;
  - no other run in the session claimed the same path, and the run neither
    published a second path nor appeared twice in one notice.

  A resumed, steered, or forked child, and a plain run whose notice carries no
  locator, stays unavailable instead of being guessed. So does a workflow child
  whose file is missing, followed up, or forked. Duration is never derived, so
  it stays unavailable for these runs too.

  Tokens and cost sum only valid native assistant usage, and a missing value is
  partial coverage, never zero. A model is shown only when every assistant
  message reports the same one, and the tool count is the number of distinct
  native tool-call ids. Duration, thinking level, generations, and outcome are
  never derived from the file. Every field filled this way is reported as
  partial coverage, because the child file is a mutable source.

  Native session, model, history, and global totals are unchanged: child usage
  remains a non-additive breakdown. Nothing is written to the WAL, checkpoint,
  or Pi session, and no retention rule changes.

- ADR 0028 (explicit child-session replay) and its v1 specification section
  record the contract, the producer audit of pi-subagents 0.86.0 (spot-checked
  against 0.87.0), the read budgets, and the measured History cost. The audit
  must be repeated when a new pi-subagents release is adopted, because no
  producer version is persisted that the Inspector could check.

### Changed

- The current view applies sources in a fixed order: persisted evidence, then
  the child session file, then the temporary lifecycle `status.json`. The
  lifecycle artifact fills only what is still absent and keeps the component
  token and cost fields the child file supplied. History still never reads the
  lifecycle artifact.
- An async run with an accepted child file reconciles its usage field by field:
  the latest persisted value of each field wins and the child file fills the
  rest. Every observation of the run carries the same merged usage, even when
  the child supplied only a model or a tool count, so a later completion that
  publishes less no longer erases an earlier field or the child's fill. Runs
  without an accepted child file reconcile exactly as before.
- Embedders: `parseSessionJsonl` exposes a bounded `parentSession` header field;
  the History evidence request carries the manifest-verified parent session
  file; the canonical integration context accepts `sessionFile` and an injected
  `childSessions` reader. The reader lives in the Pi layer and the composition
  root injects it, because integrations may not read Pi session sources. No
  report DTO, JSON output, or schema version changes.

### Security

- Child-file reads are confined and bounded. The path must be an absolute,
  normalized `.jsonl` beneath the directory named after the parent session file.
  A symlinked root is rejected (a symlinked ancestor is fine), FIFOs and other
  non-regular files are refused, and the file is opened without following the
  last link and then verified. On Linux the check uses the kernel's own record
  of where the open descriptor lives (`/proc/self/fd`): exactly the expected
  path inside the root, no symlinked component, no "(deleted)" suffix. The
  path is not looked up a second time, so a directory swapped in around the
  open, even one swapped back and forth, cannot redirect the read; a Linux
  without procfs reads nothing. Node has no such record on macOS or Windows,
  so there the path is looked up again and must equal the expected path and
  name the opened inode. A directory swapped back and forth around that lookup
  can defeat it (accepted residual: the header and chain rules are the
  attribution proof). The file's size is checked before and after the read.
- A session reads at most 64 child files serially, 4 MiB and 10,000 lines each
  and 32 MiB in total. A file over the line bound is refused before it is
  parsed, so millions of tiny records cannot be turned into millions of
  objects. Every byte the read returned is spent, including those of a file
  rejected after its read; a file that shrinks before its read costs nothing.
  The History view replays sessions concurrently, so at most four child files
  are read at once across all of them; each session keeps its own budget, and
  there is no request-wide byte total.
- A conflicting claim (one path claimed by several runs, several paths for one
  run, or a run repeated inside one notice, even with identical rows) withholds
  those runs, and a repeated run's path stays claimed. More than 512 distinct
  runs or paths withholds every locator, and more than 512 observations in one
  session withholds every child fill.
- Every read failure is swallowed and leaves the run unchanged. Paths, raw run
  ids, and file contents never reach reports, JSON, diagnostics, or the WAL.
- Accepted residual: a hard link to a file under the directory is
  indistinguishable from the file itself and is accepted; the header and chain
  rules above still apply.

## [1.7.1] - 2026-11-06

### Added

- Usage report DTOs retain Pi 1.5.0 cost provenance: provider-reported,
  catalog-estimated, or mixed; absent provenance means unknown. Provenance
  survives session totals, usage composition, dated rows, per-model rows, and
  the cross-session daily and history/global folds. A record with zero tokens
  and zero cost carries nothing to qualify, so it adds no provenance evidence.

### Fixed

- pi-subagents 0.86.0 configurable `waitTool.name` compatibility is
  handled conservatively. The documented `bg_wait` and `subagent_wait`
  tool names remain supported.

  Custom wait-tool names are not authenticated by persisted Pi session
  records and therefore fail closed: their completion results do not
  contribute AgentRun status, usage, cost, or agent activity.

  A matching run ID identifies the launch, not the producer of the wait
  result. This limitation prevents unrelated tools with matching completion
  metadata from being incorrectly attributed to pi-subagents.

- A persisted `subagent-notify` completion notice for a plain async run now
  resolves that run's terminal status and agent label when its `runId` exactly
  matches a validated async launch. Previously such runs stayed `unknown` in
  history unless a `bg_wait` completion was also persisted. The notice still
  never supplies model, tokens, or cost.

### Tests

- Add compatibility fixtures for Pi 1.5.0 and pi-subagents 0.86.0, including
  exact workflow-child reuse identity and non-additive child usage; retain the
  Pi 1.2.0 baseline replay tests.

## [1.7.0]

### Added

- A column that is Unavailable in every row (two or more rows) folds into one
  footnote that still says so, in the live UI and in snapshots.
- A table whose filter or search hides every row says why and how to see them,
  instead of showing bare headers (Skills with "Invoked only").
- The ledger and the tool-calls timeline start collapsed past 100 rows. The
  live UI builds their rows only when opened; a focused entity (and, for the
  ledger, its own search) opens them and keeps them open. Snapshots use a
  native `<details>`, so every row stays in the file.
- The sidebar names the running build's version (`v1.7.0`) under the product
  name, in the live UI and in snapshots.

### Changed

- Coverage reasons read in plain words ("no Inspector record 1 · session file
  unavailable 146") instead of raw codes; `json` output keeps the codes. A
  capped History/Global set also states how many sessions were unavailable.
- Timestamps show local time with its offset, `YYYY-MM-DD HH:MM:SS UTC+2`
  (the browser's zone in the live UI, the generating machine's in a snapshot),
  with the persisted ISO instant in the `<time>` element and its tooltip;
  headers say "(local)". Only a full ISO instant is converted; any other value
  is shown as persisted. A snapshot's zone is resolved once by the command and
  carried in its input, so the same input renders the same bytes anywhere.
- The light theme is warmer and the dark theme is a blue slate instead of
  green-grey, in the UI, snapshots and the chart; text and control contrast
  stay at or above WCAG AA.
- Confidence badges use one casing and tone rule on both surfaces; a known
  source reads plain, as in the snapshot.
- Tighter table cells, wrapping column headers and bounded message columns;
  Copy ID appears on row hover or focus instead of on every row; the page
  heading no longer shows a focus ring after navigation; the scope and date
  panel is more compact on phones.

### Fixed

- History and Global cards no longer show a label in place of a value: with no
  available session they read "Native cost: Unavailable" instead of "Known
  native cost: Known native cost", in the live UI and in snapshots. Both pages
  show the shared cards in one order (cost, tokens, observed days), then their
  own (Generations; Tracked sessions with its unavailable count).
- An empty Errors, LLM or Tools tab with a known range says "Observed zero."
  instead of "Unavailable, not zero."; snapshots use the same kickers as the
  live UI.
- The History pager has the card's padding, and "Available only" has a gap
  before its row count.
- History and Global state "History & Global use full tree." once instead of
  twice, and their context line shows the session coverage line instead of a
  bare count beside "All tracked branches in this session".
- Wide tables no longer stretch the report wider than the window: report
  sections may shrink, so tables scroll inside their card. Large static
  snapshots were the most visible case.
- Input, select and button borders now meet the 3:1 non-text contrast minimum
  in both themes.
- Dark-theme secondary text is dimmer, so it reads as secondary next to
  primary text again.
- The theme switch is a plain action button: it no longer carries
  `aria-pressed` beside a label that already names the action, and no longer
  looks permanently pressed in the dark theme.
- The accent top border marks only the report's lead metric, not the first
  card of every metric group (Environment, Agents).
- Warning badges and the custom-range error use their own warning and danger
  colors instead of the accent tint. The chart's default Cost and Tokens lines
  use clearly different hues: Tokens is blue, and Generations takes the gold.
- Live updates no longer loop on "Reconnecting live updates…" for large
  projects. A revision bigger than the 4 MiB live-message budget (a 16.7 MB
  report was observed) used to terminate the socket on every send; the server
  now sends a small `resync` and the page reads that revision over HTTP, then
  resubscribes at its ETag (ADR 0027).

## [1.6.3]

### Changed

- Live WebSocket refresh passes load one range-independent bundle and project it
  independently for each captured range, avoiding repeated report loads for
  multi-range subscribers without caching across passes.

## [1.6.2]

### Fixed

- History pages accept bounded manifest diagnostics, so an unavailable manifest
  no longer hides an otherwise valid page behind the generic load error.

## [1.6.1]

### Changed

- History sources are read and parsed once per load instead of twice: the parse
  marker validation already produced is handed to replay, and one
  current-session parse feeds the independent active and tree builds. On the
  fixed-seed 100-session corpus, JSONL reads and parses per refresh drop from
  202 to 101 (7.74 MB to 3.87 MB); the current session is still read once as
  itself and once as a history row. Reuse is scoped to a single load, so
  nothing is cached across requests or refreshes. History ordering is
  unchanged: a marked session whose source contains a malformed line still
  sorts after readable sessions.

## [1.6.0]

### Added

- The localhost UI streams authenticated, bounded same-process WebSocket DTO
  deltas after successful Inspector WAL flushes; stale clients resynchronize from
  canonical snapshots. Static snapshots remain unchanged, and cross-process
  updates plus incremental report computation remain deferred.

## [1.5.5]

### Fixed

- History now hides known sessions outside the selected date range instead of
  listing older sessions alongside in-range results. Unknown/unavailable
  sessions remain available through the existing availability filter.

## [1.5.4]

### Fixed

- Pi 1.2.0 and `pi-subagents` 0.78.0 terminal workflow notifications retain
  child runs when successful summaries omit a complete inventory. Source
  coverage remains `partial` instead of implying child inventory completeness.

## [1.5.3]

### Fixed

- UI History and Global now derive from one historical scan per `/api/v1/ui`
  response, avoiding duplicate source/evidence work without adding cross-request
  caching or changing report DTO semantics.
- Reapplying the same range during an in-flight request reuses that request;
  explicit Refresh still fetches fresh data.
- Request-level UI failures remain in bounded HTTP responses instead of being
  mirrored to Pi stderr; startup and runtime-listener diagnostics remain.

## [1.5.2]

### Fixed

- Current-session async subagent runs now include validated lifecycle outcome,
  agent/thinking labels, token/cost usage, and reported duration. History remains
  persisted-source-only, and child usage stays non-additive.

## [1.5.1]

### Fixed

- Detached foreground subagent runs settle their terminal status from the
  documented per-child `_meta.json` referenced by the persisted result
  (`artifactPaths.metadataPath`) instead of the private producer
  `foreground-history.json` index, which Inspector no longer reads. Missing or
  disabled metadata leaves the proven row `detached` + `unknown`.

## [1.5.0]

### Added

- Every AgentRun now carries bounded effort beside its outcome: duration, tool
  calls, and usage/cost, each with independent coverage. A run that spent work
  before failing, being stopped, or staying incomplete is visible without
  inventing a semantic score, and native generations plus error counts remain
  `unavailable` because no supported producer publishes them.
- The Agents view gained duration sorting and duration-coverage filtering, and a
  workflow child's own progress and usage are attributed to the row its producer
  keyed rather than to a neighbouring row.
- Persisted pi-subagents async work is visible: a validated single-run `subagent`
  launch and `bg_wait`/`subagent_wait` terminal completions stay visible as
  AgentRuns with opaque IDs and `executionKind: "async"`, and one logical run
  keeps one public ID from launch through completion.
- A current session may fill a proven async launch's missing `toolCalls` and a
  completed step's `model` from the explicitly referenced v3 `status.json`.
  Persisted values win, history reports never read it, and the artifact can
  disappear without changing a row.
- Detached foreground launches report the `Detached` disposition separately from
  their outcome: the launch sentinel `-2` never means failure, and only the
  bounded `foreground-history.json` compatibility bridge may settle the terminal
  status.
- A persisted single-run async completion that publishes one child without a run
  id of its own now attributes that child's validated usage group to the run, so
  current and history reports show the run's tokens and cost instead of
  `Unavailable`. Any other completion shape attributes nothing.
- The browser Agents view discloses native subagent tool activity beside the
  runs, including when no runs are materialized, so a failed or interrupted call
  whose producer published no child identity is not hidden by an empty runs view.
- In the localhost UI, tool and skill affordances navigate to the surface that
  holds their evidence.
- A validated pi-subagents RPC `ping` capability contract and its sanitized
  fixtures are pinned for future live enrichment. Inspector does not call it, so
  no report depends on a running producer process.

### Changed

- The `AgentRun` row gains `effortCoverage`, optional `durationMs` and
  `toolCalls`, optional `executionDisposition: "detached"`, and per-field usage
  and cost coverage. TUI, immutable snapshot, browser, and JSON report the same
  DTO, so effort reads identically on every surface.
- Persisted subagent evidence is reconciled through a normalized seam: adapters
  emit ordered observations with private opaque source identities and canonical
  reconciliation merges only exact identities and explicit aliases (ADR 0022).
  Existing public AgentRun IDs keep their values.

### Fixed

- Historical session projections retain optional token and per-bucket cost
  values alongside their existing coverage, keeping selected-session breakdowns
  and cache reuse consistent without fabricating unavailable values.
- Exact launch/completion aliases survive history projection, and an async run
  keeps one public ID when completion evidence arrives after a launch-only
  report was already produced.
- Detached foreground disposition and its terminal outcome survive canonical
  projection into every report surface.

### Removed

- Superseded pi-subagents producer reconstruction. A producer row's `isError`
  field is no longer read as run status — that field belongs to the persisted Pi
  tool result, and a row with no producer status evidence now fails closed — and
  the dead unscoped public-ID digest is gone. No supported producer behavior,
  identity, or accounting changes.

## [1.4.0]

### Added

- Native token economics now flow through current, history, global, JSON, HTML,
  browser, chart, and TUI reports: input, output, reasoning, cache-read, and
  cache-write tokens, plus native per-bucket costs.
- Cache reuse is exposed with its documented denominator and explicit coverage;
  unavailable evidence remains unavailable and observed zero stays zero.

### Fixed

- Dated, daily, history, global, and selected-range folds now preserve exact
  per-field coverage evidence, including usage-less native owners and
  date-filtered global reports. Totals and costs remain Pi-native authority.

## [1.3.1]

### Fixed

- The `mcp` row counts invocations of the `pi-mcp-adapter` tool surface —
  `mcp`, `mcpScript`, and the `mcp__<server>` proxies — as `calls`. A session
  with adapter-mediated MCP calls but no approval decisions previously showed
  the integration as `Present / Unavailable` with no counters at all, while the
  Tools tab counted the same calls; the row now publishes `calls` and reports
  `evidence-supported`. Only counters with evidence are published, so an
  approval class nobody decided stays absent rather than `0`, and `calls`
  counts adapter-mediated invocations rather than MCP round-trips (a script call
  can reach several servers). The count is aggregate and adds no connector
  identity: the approval record's server name, tool name, and hashes stay
  validated-and-discarded, and a call's name is never read for which server it
  names.

## [1.3.0]

### Added

- The localhost UI paints the configured theme before any report data arrives.
  The shell is served with the resolved `theme` already in effect — the same
  value the report DTO carries and the static snapshot renders — so the first
  paint is the reader's own theme instead of the product default, and the theme
  control starts in the state the document is already in. The theme is still
  never a route, a report field, or persisted browser state, and the in-page
  toggle still switches only the document it is on.
- The loading state is a window rather than a bare line: it reuses the notice
  the rest of the page uses, states what is loading, and speaks through the one
  live region, announcing once per request — the request first, then the view
  that answered it.

### Fixed

- A parent session inside an approved root is resolved even when the root's
  lexical path and its canonical path differ. The containment check compared a
  canonical root against a lexical candidate, so on macOS — where `/var`
  resolves to `/private/var` — a parent under the same physical root was judged
  outside it and reported `unavailable`. Lexical containment now uses the
  lexical pair and canonical containment the canonical pair, with the component
  walk and its symlink rejection unchanged.

### Changed

- The retained-precision cost rounding has one home (`src/core/rounding.ts`)
  instead of six byte-identical private copies across the canonical fold, the
  report builder, the live reducer, the subagent roll-up, and both UI
  projections. No accounting value changes.
- Discovery metadata: the package description and keywords, the GitHub
  repository description, homepage, and topics, and the integration names in the
  README now say what the project does and link each supported producer to its
  own project page.

## [1.2.1]

### Changed

- The README opens with the product instead of the architecture: a one-line
  value statement, a local/privacy statement, badges (npm version, CI, latest
  release, license, Node engines), and the global-report screenshot as the hero
  image. Install now sits directly under the opening description. The
  deterministic, local-only framing and every accounting, integration, security
  and guarantee statement are unchanged, only reordered.
- The package-gallery preview (`pi.image`) is now that same global-report
  capture, so the gallery and the README hero show the same view. Both
  screenshots moved from the `v0.13.3` release assets to the `v1.2.0` ones, and
  the tracked gallery copy replaced `overview-current-dark.png` with
  `overview-global-dark.png`.

### Fixed

- The TUI scope-toggle test no longer waits a fixed 20 ms for the asynchronous
  scope reload, which asserted the stale report on a slower runner; it waits for
  the rendered report. The same fixed-delay pattern is gone from the
  promoted-writer, WAL debounce/rollover, and subscription-disposal tests, which
  now assert the condition they were guessing at through one shared helper
  (`tests/helpers/wait.ts`). Tests only — the shipped artifact is unchanged.

## [1.2.0]

### Added

- The daily activity chart takes a metric selection. Every metric the view's own
  daily rows publish is offered as a toggle, `cost` and `tokens` are pressed by
  default, and each selected metric is drawn as its own series. A chart of more
  than one metric splits by unit — cost on the right axis, the count metrics on
  the left one — while a single metric keeps the left axis. The selection is
  remembered per view and survives a tab switch.

### Changed

- A day that does not publish a metric is a gap in its line, and its cell in the
  chart data table reads Unavailable. That cell previously rendered `NaN`, or for
  a cost a bound such as `< $0.0001`. A metric whose rows carry no value at all
  is named under the chart instead of dropping out of the drawing.

## [1.1.0]

### Added

- `mcp` semantic integration for `pi-mcp-adapter`: the report gains one `mcp`
  row with `toolApprovals`, `iframeApprovals`, and `iframeDenials` counters read
  from the versioned `mcp-approval-v1` session entries, plus presence evidence
  from the `pi-mcp-adapter/status/v1` runtime snapshot. Server names, tool names,
  and approval hashes are validated in place and discarded, and the runtime
  snapshot stays a presence sighting rather than an activity counter.

### Changed

- The README integration matrix and `docs/integrations.md` describe the `mcp`
  integration, and the integration-authoring checklist now names the adapter
  re-export line next to the registration line.

## [1.0.3]

### Changed

- `pi.image` now points at a repository copy of the gallery preview served by
  `raw.githubusercontent.com`. GitHub serves release assets as an attachment
  with `application/octet-stream` and `x-content-type-options: nosniff`, which a
  strict consumer can refuse to render; the tracked copy is served as
  `image/png`.

## [1.0.2]

### Added

- `pi.image` points the [Pi package gallery](https://pi.dev/packages) at an
  Overview screenshot, so the listing carries a preview once the gallery
  indexes this package.

### Changed

- `keywords` also carry `pi-extension` and `pi-coding-agent`, the terms the
  other Pi packages are found by.
- The README states that a Pi package runs with full system access and shows the
  version-pinned install form.

## [1.0.1]

### Changed

- `peerDependencies` now match the Pi documentation: `@earendil-works/pi-tui`
  accepts `*`, like `@earendil-works/pi-coding-agent`.

## [1.0.0]

First public release. Only `0.1.0` was ever published, so the `0.13.x` sections
below are the pre-release development record and every change they describe is
included here.

### Added

- The in-Pi TUI now bounds long tab content to 12 rendered lines per page and
  supports `↑` / `↓` page navigation. Tab and scope changes return to the first
  page, while short views remain unchanged and show no pagination noise.

### Fixed

- Agent rows in the TUI now use the same semantic parent verdicts as the
  browser/snapshot projection instead of exposing producer parent IDs.
- Agent usage coverage is explicit in the TUI, and an empty ledger is reported
  as an observed empty result rather than unavailable evidence.

## [0.13.3]

### Fixed

- A missing Inspector `wal/` directory is no longer indistinguishable from a
  healthy empty store when a valid checkpoint still declares retained WAL
  cursors: recovery reports the bounded `wal-directory-missing` code in
  `RecoveryResult.diagnostics` (never a fabricated record, cursor, or
  aggregate), while a never-initialized store, which declares nothing, stays
  healthy empty. Availability, cursors, records, and folded counters are
  unchanged in both cases, and recovery still never creates, repairs, or
  deletes storage.

### Changed

- Storage failure-path contracts are pinned by tests. An interrupted pass
  between recovery and checkpoint publication replays to the same canonical
  result and folds each record exactly once; a checkpoint replacement exposes
  either the previous or the new complete checkpoint to concurrent readers,
  never a partial or mixed one; a dropped seal, a seal/cursor regression, and a
  seal ahead of its own WAL cursor are all rejected instead of becoming
  authoritative; and a WAL shorter than a sealed checkpoint cursor is accepted
  without rewinding the cursor, re-folding the sealed prefix, or inventing
  missing records. ADR 0005 now states the durability scope explicitly: the
  targeted failure is process crash, and no `fsync` or power-loss guarantee is
  added.

## [0.13.2]

### Fixed

- The LLM tab names each usage scope, so its figures can no longer be read as
  one total. Pi records a child agent's own usage on the parent's subagent tool
  result, which makes the session root (all persisted native usage) larger than
  the model table (generation usage only) by exactly the child figure; the model
  table's note now states that scope, the session root carries its own "Session
  total" line, and the child card states that its figure is a breakdown inside
  the session's tool-result usage. No arithmetic changed: the root was, and
  remains, the report's native usage, never `native + child`.
- A session runtime that Pi replaced can no longer leave a live registration
  behind. Inspector's live counter registration is owned per runtime and
  disposed when that runtime ends (`session_shutdown`, every reason), and a
  registration owned by a replaced runtime is disposed instead of reused, so a
  resumed session subscribes afresh. `A -> B -> A` therefore keeps counting
  permission and skill telemetry instead of silently reporting nothing.
- The read-boundary attempt memo is scoped to the session runtime as well, so a
  session that failed its one bounded fold attempt before Pi replaced its
  runtime gets a fresh attempt when it is resumed, while a healthy runtime still
  folds at most once and never re-runs maintenance on every read.

## [0.13.1]

### Fixed

- A deep link to a command or a source no longer pins the Environment subview.
  The focused entity used to decide the subview on every render, so clicking
  Commands or Sources after following such a link did nothing: the subview is
  now route state (`panel=commands`, `panel=sources`), a link names the subview
  its own entity belongs to, the reader's next click supersedes it, and a route
  naming an incompatible pair (a source entity under `panel=commands`) is
  canonicalized by dropping the entity. Back/Forward restores the panel and its
  focus together, and no focus can pin a panel it does not belong to.

### Changed

- The LLM tab states its two subjects: model usage stays above a labelled
  **Agent execution** section, and the child-run summary cards and the Agents
  panel sit inside it. The boundary is a heading plus the surface's own border
  token — no decorative rule — and it holds at narrow widths.

## [0.13.0]

### Added

- The Agents panel opens on the execution tree instead of a flat table, and the
  flat table stays one click away behind a Tree | Table switch. The tree shows
  what executed and who launched whom: a UI-only **Primary session** root with
  the session's own figures for the selected range, materialized agent runs
  nested under the run that produced them, and a neutral **Run container** group
  for the children one run container published (flattened into the run itself
  when it would wrap a single child). A run container is not an agent, so it
  carries no status, model, or usage, and neither it nor the session root ever
  becomes an `AgentRun`.
- Each tree row states the run's role, status, model, thinking level, known
  tokens and cost, artifact state, and any usage it could not publish, plus what
  a collapsed branch hides (`4 descendants · 1 failed`). With several session
  models the root says so (`2 models used`) and lists each model's own
  generations; no model is promoted to "primary" and no run claims that a model
  launched it.
- Search, status, and model filters keep the ancestors a match needs and mark
  them as `context` instead of detaching a nested result from its topology, and
  an active filter holds the hierarchy open rather than hiding its own matches
  behind a collapsed branch.
- The offline snapshot prints the same hierarchy in full, expanded, with no
  control it cannot honour.
- A route that focuses a nested agent opens the branches holding it, and the
  presentation is part of the route, so Back/Forward and deep links restore both
  the view and the focused row.

### Fixed

- A known non-zero cost is never rendered as `$0.00`. `toFixed(2)` alone turned
  a persisted cost such as `0.004893924` into a different figure that was also
  indistinguishable from a real zero; one shared rule now renders zero as
  `$0.00`, one cent or more with two decimals, below one cent with four
  (`$0.0049`), and below `0.0001` as the stated bound `< $0.0001`. The browser
  bundle and the snapshot resolve that rule from the same module.
- The entry-scope note says when Active path and Full session tree carry the
  same report data, instead of leaving an inert scope switch unexplained.

## [0.12.1]

### Fixed

- A subagent child whose parent identity is the publishing run container no
  longer renders `Parent: Unavailable`. pi-subagents identifies a child as a
  member of the run that produced it (`details.runId` with `results[].index`),
  and that container is never itself an agent row, so the parent cell now
  states the known relationship (`Parent: orchestration run`) instead of
  claiming the identity is missing. The distinct verdicts stay distinct: no
  parent identity, an in-range parent link, a parent outside the selected
  range, and a value that is not an Inspector-owned identity. A range selection
  still cannot change which parent a row has; it only decides whether that
  parent is in the selected rows.

## [0.12.0]

**Browser UI plus one additive command target (`json session <sessionId>`), a
post-UAT correctness and diagnostics pass, and one tab vocabulary change
(`models`/`agents` deep links coerce to the section default, and Skills is a
tab of its own); no report, DTO, or persisted-schema change.**

### Added

- A grouped Tools row now carries duration and usage **with their coverage**: a
  name whose calls correlated to live durations publishes the total and the
  mean plus `{withDuration} of {calls}`, and a name whose calls persisted native
  usage publishes the sum plus `{withUsage} of {calls}`. A figure that is
  incomplete never reads as complete, and a name with no correlated duration or
  no persisted usage shows Unavailable rather than `0`.

### Fixed

- A durable presence sighting survives a session becoming history. The history
  read derived presence from the checkpoint alone, so a session whose own WAL
  recorded `permissions:ready` reported `present` to a live reader and `unknown`
  once replayed; both projections now read the checkpoint fold plus the retained
  WAL suffix and agree. Presence that comes from the **inventory** signal (an
  extension command or a tool the environment reports) can still differ between
  the two: the live read uses the process-local inventory and a history read
  uses the persisted snapshot. That is environment state, not session evidence,
  and it predates this change.
- A read that finds no fold boundary folds the retained WAL once (the pass the
  session-start trigger schedules, bounded to one attempt per session and root)
  before it publishes counters. Previously a live session with WAL evidence but
  no checkpoint reported every counter as unavailable and left a policy-denied
  command uncounted, even though the producer published `permissions:decision`
  and the WAL retained it.
- The debug log reports a healthy replay and a healthy duration correlation once
  per operation (`replay-summary`, `correlation-summary`) instead of one line
  per record and per correlated call. A malformed/unavailable replay and an
  uncorrelated call keep their own bounded anomaly events.

### Changed

- The browser's top-level navigation is Overview, **LLM**, Tools, **Skills**,
  Integrations, **Environment**, Errors, Ledger. Skills is a tab of its own,
  Environment keeps Commands and **Sources** (the user-facing name for the
  capability providers the DTO still calls `resources`), and the Sources table's
  last column reads "Tools" because the figure is the tools that source
  supplies.
- Models, tools, skills, integrations, sources, commands, and errors render as
  real links to their own view when the payload publishes the id: navigation
  always has an href, a local action is a button, and anything else is text.
- Integrations, Skills, and History carry a default-on availability filter
  stated in each view's own terms — telemetry evidence, an observed invocation
  ("Invoked only"), and a replayed session — with the shown/hidden counts always
  visible and a control that reveals the hidden rows. Tools and Models are
  unchanged: they already represent observed activity.
- The browser's Models and Agents tabs are one **LLM** tab: the scope's model
  table, and below it the child-run breakdown of the same scope. The route id is
  `llm`, so an old `#/current/models` or `#/current/agents` link coerces to the
  section default with the bounded "not available here" notice. The TUI keeps
  its own fixed tab list.

### Added

- A refresh control in the page header that re-reads the report from the running
  Inspector (`/api/v1/ui`, the same request the route already makes) and renders
  the new payload without moving the reader off their tab, scope, or table state.
- `json session <sessionId>`: one requested historical session exported as JSON,
  with the same `--output` and `--debug` options as the other JSON targets and
  the same atomic, scope-free, range-free rules as `snapshot session`. It loads
  that session through the same historical-session seam `snapshot session` uses
  and writes the canonical report DTO itself, where the snapshot resolves its
  own projection of that DTO; no JSON-specific session parser or data path
  exists. The generated cache name
  is `session-<sessionId>.json`, so it can never be the file a `json current`
  export wrote.

## [0.11.0]

**Additive: integration descriptors with typed hooks, Inspector-owned settings,
and a bounded local debug log. No public report or persisted-schema break; see
ADR 0019.**

### Added

- Integrations describe themselves as a descriptor plus optional typed hooks
  (`presence`, `persisted`, `live`, `telemetry`, `canonical`). One explicit
  array in `src/integrations/index.ts` declares which integrations Inspector
  supports and in what report order; each subsystem iterates that list and
  invokes the hook it owns, and the catalog validates definitions and answers
  lookups only. Adding an ordinary integration is one definition file, one
  registration line, focused tests, and one `docs/integrations.md` row.
- `docs/integrations.md`: the supported-integration matrix, how to add an
  integration, and the integration vs skill vs tool/MCP distinction.
- Inspector-owned `settings.json` at
  `<agentDir>/session-inspector/settings.json` with `theme` and `debug`,
  resolved as `CLI option > settings.json > product default`; a missing file is
  the default configuration, and malformed, unreadable, or oversized settings
  degrade to the defaults with a bounded diagnostic.
- `--debug` on `ui`, `snapshot`, `tui`, and `json`, plus a local, bounded
  `0o600` JSONL debug log under `session-inspector/v1/debug/` that never
  reaches a report, a counter, or a snapshot. One event is capped, the file
  rotates, the footprint stays under two files plus one line, and the sink fails
  closed if its private modes cannot be enforced.
- Registry-shaped regressions: fixture integrations prove presence, persisted
  evidence, telemetry folding (with no cross-integration contamination), live
  registration/disposal, and rich canonical contribution flow through the
  generic subsystems; 64 declared integrations plus a legacy row publish all 65
  rows while hostile adapter input stays independently capped.

### Changed

- Integration keys are validated by catalog membership, so the trusted key set
  can no longer drift from runtime validation. The scattered `IntegrationKey`
  union, `SIGNALS` table, `COUNTER_KEYS` table, observation-default list, and
  report key/order tables are gone (`integrations/presence.ts`,
  `integrations/pi-entries.ts`, `integrations/registry.ts`, and
  `core/integration-counter-allowlists.ts` are deleted).
- Live and durable presence is one generic keyed map: the live subsystem reports
  sightings by key, the fold applies telemetry under the key the registry stamped
  from the integration that produced it, and the checkpoint v1 shape
  (`presence: { permission?: boolean }`, ADR 0014) stays isolated in
  `core/presence.ts` at the storage-compatibility boundary.
- Skills stay generic discovered resources with inventory plus `/skill:`
  invocation counting, and MCP servers stay tool sources; neither gains an
  integration without a semantic telemetry contract.
- Debug diagnostics are local and non-canonical: they never enter a report,
  counter, evidence record, or snapshot, and any logger failure is swallowed.
- The pre-M8.5 executable reconciliation and property gate, the esbuild-bundled
  browser client with a shared i18n catalog, and the Chart.js chart adapter ship
  in this release.

### Fixed

- Lens evidence counted only a bare `lens` tool name while presence accepted
  the `lens_*`, `pi_lens_*`, `lsp_*`, and `ast_grep*` vocabulary, so a session
  that called `lens_diagnostics` reported `Present / Unavailable`. Presence and
  evidence now share the integration's one tool vocabulary.
- The subagents row reported `unavailable` while the Agents view already showed
  native subagent evidence. The row now publishes a counters-free `supported`
  state from the integration's own persisted read, and its schema declares no
  counters.
- Real-session UAT explained the remaining `Present / Unavailable` rows
  (ponytail had no mode change; caveman's only mode entry precedes the tracking
  marker) and localized persisted `durationMs: 0` records to sub-millisecond
  tools measured by the live millisecond clock - an honest floor, not a
  persistence, recovery, or projection defect.

- Pre-M8.5 executable reconciliation and property gate covering canonical
  usage, dated attribution, projections, privacy, availability, and bounded
  `fast-check` checks.
- Build-time esbuild bundling for one deterministic classic browser client,
  with readable route/range/client sources retained under `scripts/web/`.
- One shared local i18n catalog and synchronous Inspector-owned i18next adapter
  with explicit English fallback and no detector, backend, or persistence.
- Chart.js `4.5.1` behind the thin `scripts/web/chart.ts` adapter: the daily
  chart gains date-labelled axes, hover tooltips, multiple series, independent
  Y axes, legend visibility, and responsive sizing, while the exact-value table
  stays the accessible representation and the browser owns no range, aggregate,
  or unavailable-versus-zero rule.

### Changed

- The interactive server now serves shell, stylesheet, and generated client
  assets; browser behavior and report semantics remain unchanged.
- dependency-cruiser cruises `scripts/` as well and enforces that only
  `scripts/web/chart.ts` imports `chart.js`.
- `publint` is pinned dev tooling with an explicit `npm run publint` script, so
  `knip` and the pre-commit hook pass again.
- Shipped-asset gates assert capabilities instead of substrings: a parsed check
  for module loading, host loaders, `import.meta`, and dynamic code evaluation,
  a calendar rule scoped to Inspector's own sources, and a render test that
  poisons `Date` and requires the chart to draw anyway.
- `benchmark/browser.ts` tracks the browser surface: bundle evaluation, startup,
  refresh, chart create, and chart update, with behavior invariants asserted on
  every sample and an accepted baseline in `benchmark/baselines/browser.json`
  (`npm run benchmark:browser:check`).

### Removed

- `/route.js` and `/range.js` are no longer served as runtime assets; their
  readable sources are bundled into `/client.js` at build time.
- The custom SVG chart renderer is replaced by the chart adapter; the exact
  values remain available in the retained data table.

### Fixed

- `ui` now bootstraps its browser client on page load, so the authenticated
  report request and in-memory theme control work in ordinary browsers.
- `ui` answers browser favicon probes with an empty `204` response, avoiding
  misleading 404 diagnostics without expanding its known asset surface.

## [0.10.0]

**Breaking (Pre-M8.4 ephemeral localhost UI and immutable snapshots; see ADR 0018 and the v1 spec).**

### Added

- `ui`: the interactive application, served by one lazy loopback server bound
  to `127.0.0.1` on an OS-chosen port, whose per-instance token is delivered
  once in the URL fragment and held in memory only. The browser navigates,
  requests, formats and renders; every scope, range, partiality, evidence and
  unavailable-versus-zero decision stays in the server projection.
- `snapshot current|history|global|session <sessionId>`: one resolved
  self-contained `file://` HTML artifact per target, with no executable
  JavaScript, no network access, and byte-identical output for equal inputs.
- Generated snapshot cache under `session-inspector/v1/reports/` with opaque
  identities, 14-day expiry and a 100 MiB cap; explicit outputs stay user-owned.

### Changed

- Command grammar is now `/session-inspector [ui|snapshot|tui|json] [target]
  [options]`; `--output` is valid for `snapshot` and `json`, never `ui`.
- Snapshot range options are strict: presets resolve against each projection's
  own latest observed date, custom ranges are inclusive real dates, and invalid,
  mixed, duplicate or unsupported range input is rejected instead of clamped.
- `snapshot session <sessionId>` is atomic: scope and range options are
  rejected.
- One request-time projection serves `/api/v1/ui`, and one bundle load happens
  per response, so a response can never mix two sessions.

### Removed

- `--format tui|html|json` and the bare `current|history|global|ledger` first
  token form; `--subagents-artifact` (subagent runs are auto-discovered from
  persisted tool results).
- The legacy inline-script HTML document, its static route and range modules,
  and the module inlining they relied on. Browser behaviour moved to the five
  ordinary files under `src/ui/web/`, and archived output to the snapshot
  renderer.

### Fixed

- Explicit `snapshot` and `json` outputs never name Pi's authoritative session
  JSONL: a direct session-source destination (any `.jsonl` path, or for
  `snapshot` anything inside the Pi session directory) is refused before any
  read or write, while a destination that is a hard or symbolic link to a
  session source is replaced atomically instead of followed, so the source
  keeps its own bytes and inode.

## [0.9.3]

- Pre-M8.3 architecture, invariant, and reconciliation audit: added deterministic dependency boundaries, centralized canonical report projection, and removed duplicate loader-side reconciliation.

## [0.9.2]

- Pre-M8.2 static inventory cleanup: validated Knip dispositions, removed stale internal exports/types, and retained intentional report/type contracts.
- Developer workflow: tracked pre-commit hook runs Knip automatically; repository installs configure `.githooks/` without adding a hook dependency.

## [0.9.1]

- Pre-M8.1 repository and documentation hygiene: promoted durable milestone history, removed obsolete tracked execution artifacts, and clarified the pre-M8 release path.

## [0.9.0]

- Coverage: session coverage with bounded per-session reasons, capped-discovery honesty, and `Known`/`Unavailable` wording instead of unqualified totals.
- Range: one shared range projection for every tab, per-view ranges, validated custom-range hash round-trips, logical-call timestamp attribution.
- Agents/Tools/Errors: child-run metrics separated from native agent tool activity, the child usage fraction derived from the rendered runs, `Related child run(s)` joins, errors led by tool identity.
- Projection: agent role, artifact state, observation time, tool timestamps and per-date model/composition rows reach the browser through one canonical projection.
- Navigation: authoritative hash route with Back/Forward, deep links, capability-filtered tabs, entity focus.
- Environment/Integrations: inventory grouped as environment; detection, telemetry, activity and version shown independently.
- Completion: `/session-inspector` completion preserves every preceding argument, quoted values included.

## [0.8.0]

Evidence Foundation: every report now comes from one canonical session pipeline, so current, history, global, TUI, HTML, and JSON cannot disagree about scope, counters, or joins.

### Added

- **Canonical session pipeline.** Source adapters produce validated L0 evidence, one L1 canonical session reconciles the entry graph, call/result joins, child runs, usage, and retained aggregates, and L2 emits the bounded DTOs rendered by TUI, HTML, and JSON. Loaders no longer re-derive scope or re-fold checkpoint counters.
- **Evidence health** (`evidenceHealth`, always present on a report): bounded per-source state, join counts, usage/dated coverage, aggregate detail state (`full`/`aggregate-only`/`expired`), and code-only diagnostics. Unavailable, unsupported, partial, and expired never render as zero.
- **Retained aggregates** (`retainedAggregates`, present only with a checkpoint boundary): the exact fold/seal cursor maps, the instant before which pruned WAL detail no longer exists (`detailExpiredBefore`), and only the aggregate values that survived pruning, labelled `aggregate-only`.
- **Richer agent rows:** `observedAt` (publication time of the result that observed the run, never a run start/end), `evidenceToolId` (the canonical `tool:<toolCallId>` that published it), bounded `model`/`thinking`, and a bounded `failure` reason with an exit code or signal token.
- Explicit `/skill:<name>` invocations are first-class evidence while their WAL detail is retained; after pruning the exact named and overflow counts survive as labelled aggregate-only values and never fabricate invocation rows.
- Hardened parent-session resolution (approved-root containment, symlink and regular-file checks, bounded v3 header read; every failure is `unavailable` with no path leakage) and one domain-separated opaque-ID helper for live-tool, permission-request, and subagent-run identities.

### Changed

- Public subagent agent IDs keep the `subagent-<64hex>` shape but change value: the digest is now session-scoped instead of process-global. All links are regenerated from the same report; generation/tool/compaction ID values are unchanged.
- Checkpoint `aggregates.resourceCounts` is extended in place with `resources`, `toolSources`, and `observedAt`, and one additive `evidence` object records materialization time and detail coverage (its `usageCoverage` slot is schema-reserved but currently unwritten; no writer fabricates it). Inventory snapshots now carry `observedAt` (the latest successful observation; mtime is never evidence time).
- Skill invocation counts are projected from L1 `effectiveCounters`/retained skill facts and never re-folded in L2; the report state vocabulary (`supported`/`unavailable`) is unchanged.

### Fixed

- Inventory `observedAt` is consistent everywhere it appears: the snapshot file, the in-memory mirror handed to the builder, and `aggregates.resourceCounts.observedAt` carry the same observation instant, and `inventory-observation-time-missing` now fires only when no observation instant genuinely exists.
- Current/history/global reconcile retained atomic telemetry against the checkpoint fold/seal boundary exactly once, so folded, retained, and pruned contributions can no longer double count or contradict their own health.

### Migration

- A 0.8.0 checkpoint adds the extended `resourceCounts` keys and the `evidence` object; `schemaVersion` stays `1`. Older readers ignore them and their next maintenance write drops them, degrading affected totals to `unavailable` (never `0`); Pi data is untouched.
- A checkpoint sealed by an older version can never gain `walDetailExpiredBefore` (or `inventoryDetailExpiredAt`): those fields are written only by the prune path, in the same write that publishes a new seal and only when a prune actually removed detail. Pre-0.8.0 sealed sessions keep reporting WAL detail as `expired` without an exact instant rather than a backfilled one.

### Security

- Permission telemetry may now carry exactly one hashed producer identity, `attribution.request` = `permission-request-<canonicalOpaqueDigest("permission-request", sessionId, rawRequestId)>`. It is additive envelope metadata only: never folded, never a join key, never paired with a decision, and the raw request ID, its preimage, and every other producer field (`origin`, `value`, `matchedPattern`, `agentName`, `forwarding`) remain prohibited. ADR 0016 partially supersedes ADR 0014 for this one form; the v1 spec was amended in the same change.

## [0.7.0]

### Added

- Evidence coverage for Ponytail and Caveman (schema-less `ponytail-mode`/`caveman-level` custom entries, split into independent integration rows), the Permission System (public `permissions:ready|ui_prompt|decision` bus counters), and pi-subagents (automatic discovery from persisted tool results).
- Durable live evidence: permission counters, explicit `/skill:<name>` invocation counts (one bounded `input` observation), and presence fold cursor-based into checkpoint aggregates, so they survive `/resume`, history/global within retention, and WAL detail expiry.
- Commands, skills, and generic resource-source inventory from `getCommands()` + `getAllTools()`, with a sanitized, hash-refreshed `inventory.json`, per-tool source attribution, and explicit "inventory ≠ invocation" copy.
- pi-subagents auto-discovery: native tool activity always shown, rich runs from `details.completions[]`/`details.results[]`, and archive references followed only from the completion surface after strict validation.
- Bounded, redacted `errorMessage` evidence on Errors rows (single line, ≤200 bytes; secret/path/URL redaction).
- Offline `ui` bundle: one self-contained document containing Current (both precomputed scopes), History, and Global, with offline scope switching and 7D/14D/30D/Custom ranges.
- Positional command surface (`ui|tui|json`) with targets/options, initial theme (`--theme dark|light`), token-aware completions, and a help panel.

### Changed

- The single `mode` integration key is split into `ponytail` and `caveman` report rows; legacy `mode` v1 evidence is still accepted by the projection.
- The Agents tab shows native subagent tool activity above the rich runs and is never empty when native activity exists.
- `ui` now emits one bundle covering Current, History, and Global instead of a per-section export; `--scope` selects only the initially displayed current view.
- Integration rows distinguish `not observed`, `unavailable`, and `unsupported` with an evidence-based presence model.

### Removed

- `--format tui|html|json` and the `current|history|global|ledger` first-token targets; use positional `ui|tui|json` modes and their targets. Removed syntax now returns usage help instead of the generic failure message.
- `--subagents-artifact` and its `{version:1, runs:[…]}` reader. No pinned producer wrote that shape; subagent runs are auto-discovered.

### Migration

- A 0.7.0 checkpoint may carry the additive aggregate fields (`integrationCounters`, `skillInvocations`, `skillOverflowInvocations`, `presence`, `resourceCounts`). Downgrading to 0.6.x makes its next maintenance write drop them, so folded counters and skill counts degrade to `unavailable` (never `0`) until WAL detail expires; Pi data is untouched. `schemaVersion` stays `1` because a bump would make 0.6.x discard the whole checkpoint, including sealed-cursor knowledge.

## [0.6.1]

### Changed

- Legacy shards with no usable owner record (missing, empty, or unparseable `.owner`) are no longer unconditionally unprunable. They may expire once their segment mtime precedes the cutoff day and its exact size, mtime, device and inode are re-verified immediately before unlink, so a delayed append or path swap aborts the deletion. A live owner PID, an `ESRCH`-only death proof, and a genuinely unreadable owner record all keep preserving detail.
- ADR 0012 and the spec retention paragraph now describe exactly what the code guarantees, including the residual non-atomic window between the final recheck and unlink.

### Added

- Crash-injection tests for every seal phase (interrupted validation, mid-stream validation failure, checkpoint-publication failure, unlink failure, orphaned closed marker, repeated maintenance passes) and an end-to-end cold-detail notice test asserting the state reaches the DTO, JSON and the embedded HTML report data.

## [0.6.0]

### Added

- Usage composition now reconciles visibly: total usage equals generations + tool results + compactions + branch summaries, each shown as its own component so the gap against the Models summary is explained rather than implied.
- Per-usage input, output, cache-read and cache-write token fields (absent when Pi did not persist them) and correct labeling instead of presenting the total as "Input".
- Bounded error evidence (allowlisted kinds only, never raw messages) so the Errors tab reports real rows.
- Session-span duration from native first/last records plus per-tool duration when the DTO provides it; otherwise explicitly unavailable. Anonymous live WAL timings are never guessed into per-record durations.
- Context Mode integration evidence from `ctx_*` tool calls, counted once when also observed through custom entries.
- Daily activity line chart for current, history and global reports, with daily rows computed in TypeScript rather than in browser JavaScript.
- History drill-down from the session table into the shared detail sections, and a shared `LedgerItem` projection consumed by both TUI and HTML.

### Changed

- HTML ledger renders the shared core ledger projection verbatim instead of re-deriving rows in the browser.
- "Evidence, not estimates" is driven by real evidence state for every report kind.
- Tool usage distinguishes observed values, observed zero and missing evidence: missing now renders Unavailable instead of 0.
- The tools, models, agents, errors, integrations and ledger tabs render real data; commands and skills state explicitly that no Pi-persisted evidence exists.
- Filters (7D/14D/30D/custom) apply to the chart, totals and history table, and scroll position is preserved across re-renders.
- Usage arithmetic is bounded: out-of-range or non-finite inputs are treated as invalid rather than propagated, and duplicate tool results accumulate usage at most once.

### Fixed

- `ctx_*` tool calls no longer leave Context Mode integration evidence empty.
- A tool result without usage no longer fabricates a zero value.

## [0.5.0]

### Added

- M7 sealed-detail retention: versioned contiguous-prefix seal evidence (`sealingVersion: 1`), closed-segment markers, and a strict 14-calendar-day cutoff for detailed Inspector records.
- Daily immutable WAL segment rotation, including clock rollback, with bounded intra-day fragments so large days stay replayable, checkpointable, and prunable.
- Retention runs incrementally under the maintenance lease on rotation and after startup, independently of full replay budgets; unversioned legacy seals degrade to unavailable instead of guessing.
- Fixed-seed benchmark corpus (10k records, ~100 MiB session, 1,000 checkpoints) with `benchmark:smoke`/`benchmark:release` scripts and published measurements in `docs/benchmarks/m7-baseline.md`.

### Changed

- Missing WAL is authorized only by validated sealed evidence; ordinary checkpoint cursors are no longer deletion authority.
- Cold-detail expiry is preserved across maintenance passes and surfaces as `walDetail: "expired"` in JSON and HTML reports; the current TUI carries the state in its report DTO without a dedicated visible row.
- Stale lease and cache-lock reclamation requires a conclusively dead owner (`ESRCH`) plus an age threshold.

## [0.4.0]

### Added

- M6 self-contained offline HTML and deterministic JSON exports for current, history, and global report DTOs, with cache expiry/size maintenance and argv-safe HTML opening.
- Current command supports HTML/JSON exports with the same bounded public `--subagents-artifact` evidence as TUI; `/ledger` opens directly on the lazy Ledger tab.

### Changed

- History and global reports accept only durable full-tree scope; malformed persisted JSONL is unavailable rather than partially counted.
- Explicit `--output` files are user-owned and are preserved even when written within the generated-report cache.
- Global chart controls expose only backed native daily cost and token data.

## [0.3.0]

### Added

- Current-session commands accept `--subagents-artifact PATH` to read one bounded local public pi-subagents artifact; its path and raw contents are never persisted or rendered, and read failures remain unavailable.

## [0.2.0]

### Added

- Local, versioned evidence adapters for Context Mode, RTK, mode entries, Permission System, public pi-subagents artifacts, and generic Lens tool use.
- Bounded agent and integration report/TUI rows with non-additive child-agent usage breakdown; Pi-native parent usage remains billing authority.
- Current-session full-screen TUI with fixed analytics tabs, active/tree scope selection, narrow-terminal layout, and lazy Ledger materialization.

### Security

- Integration evidence uses no private API or runtime integration import and excludes raw producer content from reports.

### Migration

- 0.2.0 rejects malformed RTK v1 compaction metadata as unsupported instead of reporting zero-filled counters.

### Changed

- Deferred history UI selection and drill-down to the next web UI milestone; the current TUI intentionally covers only the current session.

## [0.1.0]

### Added

- M3 checkpoint, recovery, maintenance lease, and manifest-only history support.
- Per-writer WAL lifecycle timing with clock-rollback-safe recovery.

### Changed

- Released the approved v1 product, research, architecture, and implementation baseline.

## Versioning policy

Before `1.0.0`, a minor release may change public or persisted schemas only with migration support, fixture proof, and a migration note. Security/privacy and data-loss fixes may ship patch releases.
