# patchwork

[![version](https://img.shields.io/github/v/release/DavidSolanas/patchwork?label=version)](https://github.com/DavidSolanas/patchwork/releases)

> An autonomous open-source contribution agent. You stay the author. The AI is the tool.

Patchwork scans GitHub repositories for open issues, triages them with a cheap LLM, and dispatches Cursor SDK cloud agents to attempt fixes. Every fix lands in your terminal for review. Only after **you** approve does a PR appear on GitHub — submitted from your account, with a clear AI-disclosure block in the body.

It is built for the contributor who wants leverage over open source, not a black-box bot that posts AI-generated PRs while you sleep.

---

## Why patchwork exists

Most "AI contribution" tools optimise for volume and run unattended. That's a recipe for noise: maintainers get spammed with low-quality PRs, contributors lose track of what they're claiming as their own work, and trust in OSS erodes.

Patchwork inverts the trade-off. The expensive, slow steps — fetching issues, scoring them, running agents — are automated. The cheap, fast step — a human looking at a diff and saying yes or no — is mandatory. The result is fewer, better PRs that you genuinely understand and stand behind.

---

## Core principles

| Principle | What it means in practice |
|---|---|
| **Human review is non-negotiable** | No PR is created without explicit approval of the diff. There is no "auto" mode, even in CI. Non-interactive environments either run in dry-run or refuse to run. |
| **AI involvement is disclosed** | Every PR body contains a standardised disclosure block. There is no flag to suppress it. |
| **Cost is reported and capped** | USD cost is shown per issue when Cursor SDK telemetry is available; otherwise labeled `cost unknown`. A configurable limit aborts the run gracefully (see [Cost controls](#cost-controls)). |
| **Failure mode is SKIP** | When the agent isn't confident, the issue is skipped with a logged reason — never silently retried, never papered over with a low-quality PR. |
| **Models are configurable, not hardcoded** | Pick `composer-2` for batch economics, frontier models for hard issues, all per-target. |

---

## How it works

```
┌──────────────┐    ┌──────────────┐    ┌──────────────┐    ┌──────────────┐
│ Fetch issues │ -> │ Triage with  │ -> │ Run Cursor   │ -> │ Render diff  │
│ from GitHub  │    │ Claude Haiku │    │ cloud agent  │    │ in terminal  │
└──────────────┘    └──────────────┘    └──────────────┘    └──────┬───────┘
                                                                   │
                                                       ┌───────────▼───────────┐
                                                       │  You approve / reject │
                                                       │   / skip / open in    │
                                                       │        browser        │
                                                       └───────────┬───────────┘
                                                                   │ approve
                                                       ┌───────────▼───────────┐
                                                       │  Create PR via your   │
                                                       │  GitHub account, with │
                                                       │  AI disclosure block  │
                                                       └───────────────────────┘
```

1. **Fetch.** Octokit pulls open issues from each configured target, filtered by labels and metadata (no PRs masquerading as issues, no assigned issues, no `wontfix`/`duplicate`/`question`/`needs-design`, no empty bodies, no contentious threads above the comment threshold).
2. **Triage.** Claude Haiku scores each surviving issue 0–10 against a four-axis rubric (clarity, scope, context, viability). Only issues at or above the threshold proceed.
3. **Dedupe.** Patchwork checks for existing open PRs that reference the issue. If one exists, the issue is skipped.
4. **Bind.** If you don't own the upstream repo, patchwork ensures a fork exists in your account and binds the Cursor agent to the fork. Cursor's cloud agent is permanently linked to its target repo, so this happens fresh per issue.
5. **Run.** A Cursor cloud agent attempts the fix on a new branch. Progress and cost are updated from Cursor SDK event streams when token usage is available (otherwise per-issue cost shows as `cost unknown`).
6. **Review.** Patchwork fetches the unified diff, renders it in your terminal with file/line counts and a cost summary, and prompts: approve / reject / skip for later / open in browser / **test locally**. **`[T]est locally`** prints `git fetch` + `git checkout` commands so you can run the agent branch on your machine; it does not auto-approve. **PRs are only created on approve.**
7. **Submit.** Octokit opens the PR from your fork (or directly, if you own upstream) with the standardised disclosure block. The branch already lives in the right place — there is no separate push step.

---

## Quickstart

### Prerequisites

- Node.js 22 or newer
- An interactive terminal (patchwork refuses to run unattended)
- API credentials:
  - `GITHUB_TOKEN` — a personal access token with `repo` scope, from the account you want to author PRs
  - `ANTHROPIC_API_KEY` — for the Haiku triage step
  - `CURSOR_API_KEY` — for the Cursor SDK

### GitHub token setup

Patchwork needs a GitHub Personal Access Token (PAT) to read issues, fork repos, and open PRs under your account. Two token types are supported.

---

#### Option A — Fine-grained PAT (recommended)

Fine-grained tokens are more auditable and follow the principle of least privilege.

1. Go to **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Set an expiration (90 days is a reasonable default).
3. Under **Repository access**, choose **All repositories** (patchwork targets repos you don't own, so you cannot enumerate them upfront).
4. Under **Permissions → Repository permissions**, grant:

| Permission | Access | Why |
|---|---|---|
| **Contents** | Read and write | Read code; push branches to your fork |
| **Issues** | Read-only | Fetch and read issue bodies |
| **Metadata** | Read-only | Required for all fine-grained tokens |
| **Pull requests** | Read and write | Check for existing PRs (dedup); open the final PR |

> **Note on forking.** Forking a repo you don't own creates a new repo in _your_ account. The fork itself is created via the Issues/Contents APIs on the upstream side (read-only) and lands in your account. No extra permission beyond the four above is required.

5. Click **Generate token** and copy the value to `GITHUB_TOKEN`.

---

#### Option B — Classic PAT

Simpler to set up, broader in scope.

1. Go to **GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token**.
2. Choose an expiration.
3. Select scopes:
   - **`public_repo`** — sufficient if you only target public repositories (most open-source contribution workflows).
   - **`repo`** — required if any target is a private repository (grants full read/write on all your repos).
4. Click **Generate token** and copy the value to `GITHUB_TOKEN`.

---

#### Which to use?

Use a fine-grained PAT unless your targets include private repos that belong to organisations where fine-grained tokens are disabled by the org admin. Classic PATs with `repo` scope are equivalent in power to your full GitHub account — treat them accordingly.

---

### Install

```bash
npm install -g patchwork
```

Or, from source:

```bash
git clone https://github.com/<your-org>/patchwork.git
cd patchwork
npm install
npm run build
npm link
```

### Configure

Copy `examples/minimal.yaml` to `config/targets.yaml` and edit:

```yaml
targets:
  - repo: facebook/react
    labels: [bug, "good first issue"]
    max_issues: 3
    model: composer-2

settings:
  min_score: 7
  cost_limit_usd: 1.50
  dry_run: false
```

Set environment variables (a `.env` file in the project root works, or export directly):

```bash
export GITHUB_TOKEN=ghp_...
export ANTHROPIC_API_KEY=sk-ant-...
export CURSOR_API_KEY=...
```

### Run

```bash
# Triage only — score issues, write a report, no agents and no cost beyond Haiku
patchwork triage

# Worst-case cost projection from config (not observed spend)
patchwork cost

# Full run — triage, dispatch agents, prompt for review on each fix
patchwork run

# Limit a run to a single target
patchwork run --repo facebook/react

# Re-review issues you previously chose to skip
patchwork review
```

---

## Configuration reference

### `config/targets.yaml`

```yaml
targets:
  - repo: owner/name              # required
    labels: ["bug"]               # optional; AND logic across labels
    max_issues: 5                 # max issues attempted per target per run (default 5)
    max_tokens_per_issue: 150000  # safety cap on agent run length (default 150k)
    skip_if_comments_gt: 30       # drop contentious threads (default 30)
    model: composer-2    # see "Choosing a model" below

settings:
  mode: sequential                # only sequential in v0.1 (parallel is roadmap)
  dry_run: false                  # true = triage and score, no agents, no PRs
  min_score: 7                    # global triage threshold (0..10, default 7)
  cost_limit_usd: 2.00            # abort run after current issue if exceeded
```

Unknown keys are rejected. Validation errors include the offending path (e.g. `targets[1].max_issues`) and the reason.

### Triage rubric

Claude Haiku scores each issue on:

| Axis | Range | Question |
|---|---|---|
| Clarity | 0–3 | Is the problem clearly described with reproduction steps? |
| Scope | 0–3 | Is this a contained fix, not an architecture or feature ask? |
| Context | 0–2 | Is there enough code context, error output, or repro? |
| Viability | 0–2 | Can this likely be fixed without maintainer input? |

Total is 0–10. Default threshold is 7. Issues are also filtered (regardless of score) if they are: PRs in disguise, assigned, labelled `needs-design` / `wontfix` / `duplicate` / `question`, empty-bodied, or above the comment threshold.

### Choosing a model

Patchwork is a **batch** workflow — every issue is a fresh isolated run, latency is not a constraint, and runs happen in the background while you do something else. That makes Cursor's Standard variant the right default.

| Model | Input / 1M | Output / 1M | Cache read / 1M | When to use |
|---|---|---|---|---|
| `composer-2` | $0.50 | $2.50 | $0.20 | **Default.** Routine bug fixes, batch-friendly. |
| `composer-2-fast` | $1.50 | $7.50 | $0.35 | Latency-sensitive interactive sessions (rare in patchwork). |
| `claude-sonnet-4-6` | $3.00 | $15.00 | $0.30 | Issues triage flags as `escalate` — moderate complexity. |
| `claude-opus-4-7` | $5.00 | $25.00 | $0.50 | High-stakes contributions where you want the strongest reasoning. |

If you write `model: composer-2` (without a variant) in YAML, patchwork warns and resolves it to `composer-2`.

> **Known limitation — agent cost telemetry.** The Cursor SDK v1.x stream does not yet expose token usage on every message, so agent-run USD may display as **`cost unknown`** in the terminal and `SUMMARY.md` even though the run consumed quota. `cost_limit_usd` only enforces against **accumulated `totalCostUsd`**; while agent telemetry is zero, the limit effectively applies to **Haiku triage spend only**. Use `patchwork cost` for a conservative pre-run estimate — it is `max_issues × average tokens` from your YAML, not a receipt.

---

## The PR template

Every patchwork PR body has this shape:

```markdown
Fixes #<N>

## What was changed and why

<agent-generated summary>

## Testing notes

<agent-generated, or "No automated tests were detected or run." if absent>

## Type of change

- [ ] Bug fix (non-breaking)
- [ ] New feature (non-breaking)
- [ ] Breaking change
- [ ] Documentation update

## AI Disclosure

This contribution was developed with AI assistance using the Cursor SDK
(<model> model). All code changes were reviewed and approved by the author
before submission (changes were not run locally).

If you used `[T]est locally` during review, the disclosure instead states that
changes were reviewed, tested locally, and approved by the author before submission.

---
*Submitted via patchwork.*
```

The disclosure block is mandatory and tested for. There is no flag to remove it.

---

## CLI commands

| Command | What it does |
|---|---|
| `patchwork run` | Full pipeline: triage, dispatch agents, prompt for review, create PRs on approval |
| `patchwork triage` | Score issues only. Writes `.patchwork/TRIAGE.md`. No agents, no PRs. |
| `patchwork review` | Re-open the deferred-review queue from previous runs |
| `patchwork cost` | Estimate worst-case cost for the current config |

Common flags:

- `-c, --config <path>` — path to `targets.yaml` (default `config/targets.yaml`)
- `--dry-run` — score only, never call Cursor or create PRs
- `--repo <owner/name>` — limit the run to one target

During review, patchwork prints a one-line intro and this prompt:

```text
[A]pprove / [R]eject / [S]kip for later / [O]pen in browser / [T]est locally / [?] help >
```

- **`?`** — lists every action, disclosure behaviour, and `patchwork review` for deferred items (shown in the terminal, not only in this README).
- **`T`** — step-by-step: git fetch/checkout, run your tests (agent testing notes when present), Enter to return (no PR), then **`A`** when ready. The PR disclosure records whether you used **`[T]`** before approving.

The section [Testing the review flow](#testing-the-review-flow) below is the full manual QA checklist for releases; day-to-day use relies on **`[?]`** and **`[T]`** at the prompt.

---

## Testing the review flow

Use this checklist when validating **`[T]est locally`** and the PR disclosure wording. Run everything in a **real terminal** (iTerm, Terminal.app, Windows Terminal with a TTY) — not CI, not a piped shell, not a non-interactive IDE task.

### 1. Install the branch under test

```bash
git fetch origin cursor/test-locally-review-option-8163
git checkout cursor/test-locally-review-option-8163
npm ci
npm run build
npm link   # optional: `patchwork` on PATH from this checkout
```

### 2. Automated regression (no GitHub / Cursor spend)

```bash
npm test
npm run typecheck
npm run lint
```

Targeted tests for this feature:

```bash
npm test -- src/review/__tests__/humanGate.test.ts
npm test -- src/github/__tests__/prTemplate.test.ts
npm test -- src/github/__tests__/createPR.test.ts
npm test -- src/cli/__tests__/runCommand.test.ts -t testedLocally
```

### 3. Environment and config

```bash
cp .env.example .env
# Fill GITHUB_TOKEN, ANTHROPIC_API_KEY, and CURSOR_API_KEY (CURSOR only needed for full runs)
set -a && source .env && set +a

cp examples/minimal.yaml config/targets.yaml
```

Edit `config/targets.yaml` for a **low-cost smoke run** (one issue, one repo you may open a draft PR against):

```yaml
targets:
  - repo: owner/name        # your fork or a small public repo
    labels: []
    max_issues: 1
    model: composer-2

settings:
  min_score: 7
  cost_limit_usd: 2.00
  dry_run: false
```

Cheap preflight (no agents):

```bash
patchwork cost -c config/targets.yaml
patchwork triage -c config/targets.yaml
```

### 4. Non-interactive guard (must fail)

```bash
echo | patchwork run -c config/targets.yaml
```

**Expect:** an error that a TTY is required — not a hang.

```bash
patchwork run -c config/targets.yaml --dry-run
```

**Expect:** triage/scoring only; no review prompt and no PRs.

### 5. Interactive test cases

Start a full run (dispatches Cursor; costs quota):

```bash
patchwork run -c config/targets.yaml --repo owner/name
```

When the diff review screen appears, walk through these cases:

| # | Steps | Expected result |
|---|--------|-----------------|
| **TC-1** | Read intro + prompt | Intro mentions `[T]` and `[?]`; prompt ends with `/ [?] help >` |
| **TC-1b** | Press `?` | “Review actions” help; mentions disclosure and `patchwork review` |
| **TC-2** | Press `z` (invalid) | Yellow “Invalid choice… **T, or ?**”; prompt returns |
| **TC-3** | Press `T` | Numbered steps: git fetch/checkout, “Run your tests”, Enter does not approve |
| **TC-4** | After **TC-3**, press **Enter** only | Same A/R/S/O/T prompt again; **no PR created** |
| **TC-5** | `T` → Enter → `A` | PR created; body includes *“reviewed, **tested locally**, and approved…”* |
| **TC-6** | On a **fresh** review, press `A` without `T` | PR created; body includes *“reviewed and approved… **(changes were not run locally)**”* |
| **TC-7** | Press `O` then `A` | Browser opens branch URL; approve still works |
| **TC-8** | Press `S` | Issue deferred; queue entry under `.patchwork/deferred.json` |

**TC-5** and **TC-6** need two separate successful agent runs (or one run + `patchwork review` for the second path).

Deferred queue replay:

```bash
patchwork review
```

**Expect:** same prompt with **`[T]`**; **TC-3**–**TC-6** behave the same; approve/reject removes the entry, skip keeps it.

### 6. Run the printed checkout commands (optional)

In a **separate** directory (not necessarily your patchwork clone):

```bash
mkdir -p /tmp/patchwork-local-test && cd /tmp/patchwork-local-test
git init
# Paste the two lines printed by [T] from TC-3, e.g.:
git fetch https://github.com/<owner>/<repo> <branch>
git checkout FETCH_HEAD
# Run your usual test command, e.g. npm test
git checkout -    # return to previous branch if you had one
```

This confirms the fetch URL and branch name from the agent run are valid; patchwork does not verify tests actually ran.

### 7. Verify PR disclosure on GitHub

```bash
gh pr list --repo owner/name --author @me --limit 3
gh pr view <number> --repo owner/name --json body -q .body | grep -Ei 'tested locally|not run locally|AI Disclosure'
```

Or inspect in the browser under **AI Disclosure**.

### 8. Disclosure variants without opening a PR

After `npm run build`:

```bash
node --input-type=module -e "
import { renderPRBody } from './dist/github/prTemplate.js';
const issue = { repo: { owner: 'o', name: 'r' }, number: 1, title: 't', body: '', labels: [], commentsCount: 0, assignees: [], htmlUrl: '', createdAt: '' };
const base = { issue, model: 'composer-2', agentSummary: 'summary', testingNotes: '' };
console.log(renderPRBody({ ...base, testedLocally: false }).includes('not run locally'));
console.log(renderPRBody({ ...base, testedLocally: true }).includes('tested locally'));
"
```

**Expect:** `true` on both lines.

### Merge checklist

- [ ] Section 2: all automated tests pass on your checkout
- [ ] Section 4: non-TTY `run` fails; `--dry-run` skips review
- [ ] Section 5: **TC-1**–**TC-4** (prompt, invalid key, `T` output, re-prompt)
- [ ] Section 5: **TC-5** and **TC-6** (disclosure wording on real PRs)
- [ ] Section 5: **TC-8** + `patchwork review` replays `[T]`
- [ ] GitHub Actions green on the PR

---

## Cost controls

- `cost_limit_usd` is a **hard cap** checked **between issues**, never mid-run (Cursor agents are durable; killing them mid-run is wasteful). When the accumulated total exceeds the limit, the current agent run finishes, then the run aborts. `SUMMARY.md` reports `costLimitHit: true`.
- Haiku triage is included in the budget and is priced from real token usage.
- **Agent runs** may show **`cost unknown`** until the Cursor SDK reports token usage on stream messages. In that case `cost_limit_usd` only counts triage toward the cap; patchwork warns at run start when agent telemetry is unavailable.
- `patchwork cost` prints a **worst-case projection** from `targets.yaml` (`Σ max_issues × conservative token averages`), not observed spend from past runs.
- When telemetry is present, cache-read tokens are billed at their lower rate per `MODEL_PRICES` in `src/reporter/costs.ts`.

---

## Troubleshooting

**`patchwork run requires an interactive terminal …`**
You are running in CI, a Docker container without `-it`, or a non-TTY shell. Use `--dry-run` for non-interactive triage. Full runs intentionally refuse to operate without a human.

**`ForkConflictError: a repo named X already exists in your account but it is not a fork of Y`**
Patchwork won't push agent branches into an unrelated repo of the same name. Rename or archive the conflicting repo, then retry.

**Branches showing up in upstream rather than my fork**
Your `GITHUB_TOKEN` belongs to an account with push access to the upstream repo, so patchwork bound the agent there. For fork-style workflow, use a token from your contributor account, not your maintainer account.

**`Unknown model: <name>` warning**
Cost reporting will show $0 for runs on that model. Add the rate to `src/reporter/costs.ts` or open an issue.

**Agent produced no diff**
Treated as `SKIP`. Logged in `SUMMARY.md`, no review prompt, no PR.

**Network dropped mid-run or CLI exited**
Cursor cloud agents are durable. During a single `patchwork run`, a dropped event stream is retried in-process via `resumeEvents` using the last event cursor. If the CLI exits or crashes, re-run `patchwork run` with the same config: patchwork reads `.patchwork/state.json` and **reattaches** to any in-flight run for the same issue (log line: `Resuming in-flight agent for owner/repo#N … — no new dispatch`) instead of starting a second agent. Stale checkpoints (older than 24 hours, bound-repo mismatch, or missing `agentId`) are cleared with a warning and a fresh run is started.

---

## Project layout

```
patchwork/
├── src/
│   ├── main.ts                 # CLI entrypoint
│   ├── cli/                    # commander commands + preflight
│   ├── config/                 # YAML loader, Zod schema, defaults
│   ├── github/                 # Octokit, fetch, score, dedup, fork, PR creation
│   ├── agent/                  # Cursor SDK wrapper, prompt, run orchestration
│   ├── review/                 # Diff viewer, terminal review surface, deferred queue
│   ├── reporter/               # Cost table, run state, console + markdown reporters
│   └── types.ts                # Shared domain types
├── config/targets.yaml         # User-editable starter config
├── examples/                   # Reference configs
├── .cursor/skills/             # OSS contribution norms taught to the agent
├── PLAN.md                     # Phased implementation plan
└── FUTURE.md                   # Deferred-feature roadmap
```

The implementation plan is in [PLAN.md](./PLAN.md). Read it before contributing — every file path and contract is intentional.

---

## Roadmap

Detailed in [FUTURE.md](./FUTURE.md). High-level shape:

- **v0.2** — web dashboard with kanban and browser diff viewer; parallel agent execution; webhook / CI trigger mode (triage-only, still no auto-PR).
- **v0.3** — multi-repo campaigns; learning loop that feeds merge/close outcomes back into triage; alternative review surfaces (Slack, Telegram).

The v0.1 architecture is built so none of these require core rewrites. `ReviewSurface` is a strategy interface; `RunState` is mutex-safe; the cost table is centralised; the Cursor SDK is isolated behind one client module.

---

## Contributing

Patchwork is itself a small open-source project. Contributions are welcome — and yes, you can use patchwork to contribute to patchwork, provided every PR still goes through the human review gate. Treat the disclosure block as mandatory; do not add flags to suppress it.

Run the test suite locally with `npm test`. **CI** (`.github/workflows/ci.yml`) runs test, lint, and typecheck on pull requests. **Invariant Audit** (`.github/workflows/invariant-audit.yml`) runs the same three invariant greps as `.claude/hooks/invariant-audit.sh` from trusted base-branch workflow logic via `pull_request_target` (optional required check for this repo; patchwork users always review agent output before any PR is created). Keep the hook and workflow greps in sync.

---

## License

MIT. See [LICENSE](./LICENSE).
