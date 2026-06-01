# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-06-01

First feature-complete release (phases 0–6 per `PLAN.md`).

### Added

- CLI commands: `run`, `triage`, `review`, `cost`
- Human terminal review gate; PR creation only on explicit approve
- Haiku triage scoring, three-stage deduplication, fork binding for non-upstream owners
- Deferred review queue (`patchwork review`) for async approval sessions
- Run artifacts under `.patchwork/`: `SUMMARY.md`, `TRIAGE.md`, and `state.json` checkpoint for in-flight agents
- `[T]est locally` review shortcut with honest AI disclosure (`testedLocally` on approve)
- Inlined OSS contributor skill in agent prompts (`buildPrompt` + `loadSkillContent`)
- Structured `<summary>` block for PR-body extraction with heuristic fallback
- `cost unknown` labeling when Cursor SDK token telemetry is unavailable

### Security

- Single `octokit.pulls.create` entrypoint (`src/github/createPR.ts`), CI-grepped
- `autoCreatePR: false` type-locked on Cursor SDK `startRun`
- Issue body treated as untrusted input in triage and agent prompts (`sanitizeUntrusted`)

### Known limitations

- Agent USD may display as **cost unknown** when the Cursor SDK does not surface token usage on stream messages
- `cost_limit_usd` enforces against accumulated `totalCostUsd`; while agent telemetry is zero, the cap effectively applies to **Haiku triage spend** only — use `patchwork cost` for a pre-run estimate
- Cross-process resume reattaches via `.patchwork/state.json` when you re-run `patchwork run` with the same config; stale checkpoints (>24h, repo mismatch, missing `agentId`) are cleared automatically

### Dependencies

- `@cursor/sdk` pinned to **1.0.17** (exact; verified with `npm test` on this release)

[0.1.0]: https://github.com/DavidSolanas/patchwork/releases/tag/v0.1.0
