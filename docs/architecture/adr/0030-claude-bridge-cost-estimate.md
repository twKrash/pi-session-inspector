# ADR 0030: claude-bridge API-equivalent cost estimate

## Status

Accepted. Supersedes, for zero-cost claude-bridge turns only, the rule that Pi persisted cost is the billing authority ([ADR 0002](0002-pi-native-source-of-truth.md), [ADR 0020](0020-token-economics-and-cache-accounting.md) "Pi remains the authority"). Every other usage record keeps Pi as the authority.

## Context

pi-claude-bridge serves Claude through a Claude Code subscription and registers its models with zero prices. Pi therefore persists full token buckets but `cost.total: 0` (`totalFromProvider: false`) for every bridge turn, and reports show $0 for subscription-only usage.

## Decision

When Inspector reads usage for a session's assistant turn or Pi 1.8 `usage` entry, and the owner's `provider` is `claude-bridge`, the persisted total is 0, `totalTokens` is above 0, all four token buckets are present, and the model id is in `src/core/claude-bridge-pricing.ts`, it replaces the zero costs with the API-equivalent estimate: per-bucket cost = tokens × USD per 1M token rate, total = their sum, labelled `catalog-estimate`. The rates and tier rule mirror pi-ai `calculateCost`; the table is copied from the pi-ai anthropic catalog, and a unit test against the pinned pi-ai devDependency fails when they drift. Pi session JSONL is never written.

## Consequences

- Reports stay deterministic for the same input ([ADR 0001](0001-deterministic-local-analytics.md)); a table update is a release.
- The estimate is not a bill. All cache writes use the 5-minute rate because the bridge does not persist the 1-hour split, so the estimate can undercount.
- Gated models absent from the catalog, and new models until the table is updated, stay at $0.
- Agent-run costs are not estimated: neither pi-subagents run totals nor replayed child sessions ([ADR 0028](0028-explicit-child-session-replay.md)). Agent-run usage carries no cost provenance and a persisted run total wins field by field, so an estimate there would be unlabelled or would contradict that total.
- Existing checkpoints keep their old `totalCost` until the next maintenance pass; reports do not read it.
