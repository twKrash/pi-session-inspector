# ADR format

Each ADR contains **Context**, **Decision**, **Alternatives considered**, and **Consequences**. Normative requirements live in [v1 spec](../../specs/pi-session-inspector-v1.md); ADRs record why architecture boundaries exist.

Amend an ADR only to correct it. Add a superseding ADR for a changed decision.

## Index

| ADR | Decision |
| --- | --- |
| [0001](0001-deterministic-local-analytics.md) | Deterministic local analytics |
| [0002](0002-pi-native-source-of-truth.md) | Pi-native source of truth |
| [0003](0003-derived-ledger.md) | Derived ledger |
| [0004](0004-per-writer-wal.md) | Per-writer WAL |
| [0005](0005-checkpoints-and-reconciliation.md) | Checkpoints and reconciliation |
| [0006](0006-branch-scope-semantics.md) | Branch scope semantics |
| [0007](0007-subagent-rollup.md) | Subagent roll-up |
| [0008](0008-harness-adapter.md) | Harness adapter |
| [0009](0009-hybrid-integrations.md) | Hybrid integrations |
| [0010](0010-telemetry-protocol-v1.md) | Telemetry protocol v1 |
| [0011](0011-local-only-privacy.md) | Local-only privacy |
| [0012](0012-hot-retention.md) | Maximum 14-day detailed retention |
| [0013](0013-manifest-source-locator.md) | Manifest source locator |
| [0014](0014-durable-live-integration-evidence.md) | Durable live integration evidence |
| [0015](0015-resource-inventory-and-offline-ui-bundle.md) | Resource inventory, presence model, and subagent discovery |
| [0016](0016-evidence-foundation-and-canonical-session-model.md) | Evidence foundation and canonical session model |
| [0017](0017-report-coverage-attribution-and-navigation.md) | Report coverage, attribution, and navigation authority |
| [0018](0018-ephemeral-localhost-ui-and-immutable-snapshots.md) | Ephemeral localhost UI and immutable snapshot exports |
| [0019](0019-integration-adapter-registry.md) | Integration adapter registry, settings precedence, and debug-log privacy |
| [0020](0020-token-economics-and-cache-accounting.md) | Token economics and cache accounting |
| [0021](0021-agent-run-effort-and-coverage.md) | Agent-run effort and coverage |
| [0022](0022-pi-subagents-observability-contract-and-reconciliation-boundary.md) | pi-subagents observability contract and reconciliation boundary |
| [0023](0023-detached-foreground-terminal-history.md) | Detached foreground terminal enrichment |
| [0027](0027-localhost-live-websocket-deltas.md) | Same-process WebSocket deltas for the localhost UI |
| [0028](0028-explicit-child-session-replay.md) | Explicit child-session replay for persisted async and workflow subagents |
| [0029](0029-pi-supplied-session-file-locator.md) | Pi-supplied session file locator |
| [0030](0030-claude-bridge-cost-estimate.md) | claude-bridge API-equivalent cost estimate |
