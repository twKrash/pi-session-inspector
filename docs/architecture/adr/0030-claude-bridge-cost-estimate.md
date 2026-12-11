# ADR 0030: claude-bridge API-equivalent cost estimate

## Status

Accepted. Supersedes, for zero-cost claude-bridge turns only, the rule that Pi persisted cost is the billing authority ([ADR 0002](0002-pi-native-source-of-truth.md), [ADR 0020](0020-token-economics-and-cache-accounting.md) "Pi remains the authority"). It also amends [ADR 0028](0028-explicit-child-session-replay.md) "persisted Pi evidence wins" for a persisted agent-run cost of exactly 0. Every other usage record keeps Pi as the authority.

## Context

pi-claude-bridge serves Claude through a Claude Code subscription and registers its models with zero prices. Pi therefore persists full token buckets but `cost.total: 0` (`totalFromProvider: false`) for every bridge turn, and reports show $0 for subscription-only usage.

## Decision

When Inspector reads usage for a session's assistant turn or Pi 1.8 `usage` entry, and the owner's `provider` is `claude-bridge`, the persisted total is 0, `totalTokens` is above 0, all four token buckets are present, and the model id is in `src/core/claude-bridge-pricing.ts`, it replaces the zero costs with the API-equivalent estimate: per-bucket cost = tokens × USD per 1M token rate, total = their sum, labelled `catalog-estimate`. Replayed child-session turns are read the same way.

Pi also persists a foreground pi-subagents run's summed child usage on the parent `subagent` tool-result message (`message.usage`, no `provider`, `cost.total: 0`), and that record counts toward native totals. When every `details.results[]` child carries the same `claude-bridge/<id>[:thinking]` label, that usage is priced per bucket the same way. Mixed or missing labels, more than 256 children, and tiered models stay unpriced, as for run summaries.

Agent runs (pi-subagents) are priced from two sources:

- A run summary (`results[].usage` with all four token buckets and `cost: 0`) whose `model` label is `claude-bridge/<id>[:thinking]` gets its summed buckets priced. Tiered models are skipped, because a sum over a run's turns cannot pick the per-request tier.
- In child-session enrichment, a persisted run cost of exactly 0 does not block a positive cost from the replayed child file; the whole cost group (total, per-bucket costs, provenance) then comes from the child file. A non-zero persisted cost still wins.

Agent-run usage carries the existing `costProvenance` beside `cost`. The rates and tier rule mirror pi-ai `calculateCost`; the table is copied from the pi-ai anthropic catalog, and a unit test against the pinned pi-ai devDependency fails when they drift. Pi session JSONL is never written.

## Consequences

- Reports stay deterministic for the same input ([ADR 0001](0001-deterministic-local-analytics.md)); a table update is a release.
- The estimate is not a bill. All cache writes use the 5-minute rate because the bridge does not persist the 1-hour split, so the estimate can undercount.
- Gated models absent from the catalog, and new models until the table is updated, stay at $0.
- The zero-cost rule in child enrichment is not limited to claude-bridge: for any provider, a producer total of 0 beside positive native cost in the child's own Pi session file is not a price.
- Async lifecycle `status.json` usage has no cache buckets and is not priced: an async or workflow run whose only cost evidence is `status.json` stays at $0, and so does a tiered-model run summary. A `mode: "single"` completion whose lone id-less child carries the usage and the model is a run summary and is priced.
- A lifecycle cost fills only a run with no persisted cost and carries no provenance; a persisted (or estimated) cost keeps its own provenance across later publications.
- Agent-run costs remain a breakdown and are never added to native session totals.
- Existing checkpoints keep their old `totalCost` until the next maintenance pass; reports do not read it.
