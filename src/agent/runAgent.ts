import { promises as fs } from 'node:fs';
import { STATE_FILE } from '../config/defaults.js';
import { dedupKey, findExistingPR, type DedupCache } from '../github/deduplication.js';
import { ensureFork } from '../github/forkRepo.js';
import type { Octokit } from '../github/octokit.js';
import { priceFor } from '../reporter/costs.js';
import type { AgentRunResult, IssueRef, TokenUsage } from '../types.js';
import { atomicWriteFile } from '../util/atomicWrite.js';
import { buildPrompt, loadSkillContent } from './buildPrompt.js';
import type { CursorClient, CursorEvent, RunSnapshot } from './cursorClient.js';
import { detectTestCommands } from './detectTests.js';
import { parseResult } from './parseResult.js';

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_POLL_TIMEOUT_MS = 30 * 60_000;
/** Grace period to drain token events after terminal status; avoids hanging forever. */
const EVENT_DRAIN_MS = 2_000;
const BRANCH_SLUG_MAX = 40;
const STALE_IN_FLIGHT_MS = 24 * 60 * 60 * 1000;

export interface RunAgentTarget {
  model: string;
  max_tokens_per_issue: number;
}

export interface RunAgentDeps {
  cursor: CursorClient;
  octokit: Octokit;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  statePath?: string;
  dedupCache?: DedupCache;
  sleep?: (ms: number) => Promise<void>;
  onResume?: (info: { issue: IssueRef; runId: string }) => void;
}

export async function runAgent(
  issue: IssueRef,
  target: RunAgentTarget,
  deps: RunAgentDeps,
): Promise<AgentRunResult> {
  const startedAt = new Date().toISOString();
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pollTimeoutMs = deps.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const statePath = deps.statePath ?? STATE_FILE;
  const sleep = deps.sleep ?? defaultSleep;

  const tokens: TokenUsage = { input: 0, output: 0, cacheRead: 0 };

  const existing = await findExistingPR(deps.octokit, issue, deps.dedupCache);
  if (existing.exists) {
    await clearState(statePath, issue);
    return finish(issue, target.model, {
      kind: 'skip',
      reason: `PR already exists: ${existing.url ?? 'unknown'}`,
    }, tokens, startedAt, '', issue.repo, '');
  }

  const fork = await ensureFork(deps.octokit, issue.repo);
  const boundRepo = { owner: fork.owner, name: fork.name };
  const repoUrl = `https://github.com/${boundRepo.owner}/${boundRepo.name}`;
  const branch = `patchwork/issue-${issue.number}-${slugify(issue.title)}`;

  const testHints = await detectTestCommands({
    octokit: deps.octokit,
    owner: issue.repo.owner,
    name: issue.repo.name,
  });
  const testingNotes =
    testHints.length > 0
      ? `Test runner detected but environment availability unverified: ${testHints.join(', ')}`
      : 'No test commands detected.';

  const issueKey = dedupKey(issue);
  const persisted = await readState(statePath);
  let checkpointed = persisted.inFlight[issueKey];

  if (checkpointed) {
    if (!boundReposMatch(checkpointed.boundRepo, boundRepo)) {
      console.warn(
        `Stale in-flight state for ${issueKey}: bound repo changed ` +
          `(${checkpointed.boundRepo.owner}/${checkpointed.boundRepo.name} → ` +
          `${boundRepo.owner}/${boundRepo.name}). Starting a fresh agent run.`,
      );
      await clearState(statePath, issue);
      checkpointed = undefined;
    } else if (isStaleInFlight(checkpointed.startedAt)) {
      console.warn(
        `Stale in-flight state for ${issueKey} (started ${checkpointed.startedAt}). ` +
          'Starting a fresh agent run.',
      );
      await clearState(statePath, issue);
      checkpointed = undefined;
    } else if (!checkpointed.agentId) {
      console.warn(
        `In-flight state for ${issueKey} is missing agentId (legacy checkpoint). ` +
          'Starting a fresh agent run.',
      );
      await clearState(statePath, issue);
      checkpointed = undefined;
    }
  }

  let runId: string;
  let agentId: string;
  let eventStream: AsyncIterable<CursorEvent>;
  let lastCursor: string | null = null;

  if (checkpointed) {
    runId = checkpointed.runId;
    agentId = checkpointed.agentId;
    lastCursor = checkpointed.lastCursor;
    deps.onResume?.({ issue, runId });
    await deps.cursor.attachRun(runId, agentId);
    eventStream = deps.cursor.resumeEvents(runId, lastCursor ?? undefined);
  } else {
    const repoMeta = await deps.octokit.repos.get({ owner: boundRepo.owner, repo: boundRepo.name });
    const defaultBranch = repoMeta.data.default_branch;
    const skillContent = await loadSkillContent();
    const prompt = buildPrompt(issue, { repoUrl, testHints, skillContent });

    const start = await deps.cursor.startRun({
      repoUrl,
      startingRef: defaultBranch,
      prompt,
      model: target.model,
      autoCreatePR: false,
    });
    runId = start.runId;
    agentId = start.agentId;
    eventStream = start.events;
  }

  let stateWrites: Promise<void> = Promise.resolve();
  let acceptCheckpoints = true;
  const enqueueWrite = (op: () => Promise<void>): Promise<void> => {
    if (!acceptCheckpoints) return stateWrites;
    stateWrites = stateWrites.then(op, op);
    return stateWrites;
  };
  const enqueueTerminalWrite = (op: () => Promise<void>): Promise<void> => {
    stateWrites = stateWrites.then(op, op);
    return stateWrites;
  };
  if (!checkpointed) {
    await enqueueWrite(() =>
      checkpointState(statePath, issue, runId, agentId, lastCursor, target.model, boundRepo),
    );
  }

  let stop = false;
  let activeIterator: AsyncIterator<CursorEvent> | null = null;
  const stopListeners = new Set<() => void>();

  const interruptPendingNext = (): void => {
    for (const listener of stopListeners) listener();
    stopListeners.clear();
  };

  const abortEventStream = async (): Promise<void> => {
    const it = activeIterator;
    if (it?.return) {
      try {
        await it.return();
      } catch {
        // Best-effort — cooperative SDK iterators exit promptly.
      }
    }
  };

  const trackEventStream = (stream: AsyncIterable<CursorEvent>): AsyncIterable<CursorEvent> => ({
    [Symbol.asyncIterator]() {
      const inner = stream[Symbol.asyncIterator]();
      activeIterator = inner;
      return {
        next: () => {
          let releaseWait: (() => void) | null = null;
          const interrupted = new Promise<IteratorResult<CursorEvent>>(resolve => {
            releaseWait = () => resolve({ done: true, value: undefined });
            stopListeners.add(releaseWait);
          });
          return Promise.race([inner.next(), interrupted]).finally(() => {
            if (releaseWait) stopListeners.delete(releaseWait);
          });
        },
        return: value =>
          inner.return?.(value) ?? Promise.resolve({ done: true, value: undefined }),
      };
    },
  });

  let activeStream: AsyncIterable<CursorEvent> = trackEventStream(eventStream);

  let eventTaskDone = false;
  const eventTask = (async () => {
    while (!stop) {
      try {
        for await (const ev of activeStream) {
          tokens.input += ev.tokens.input;
          tokens.output += ev.tokens.output;
          tokens.cacheRead += ev.tokens.cacheRead;
          lastCursor = ev.cursor;
          await enqueueWrite(() =>
            checkpointState(statePath, issue, runId, agentId, lastCursor, target.model, boundRepo),
          );
          if (stop) return;
        }
        return;
      } catch {
        if (stop) return;
        activeStream = trackEventStream(deps.cursor.resumeEvents(runId, lastCursor ?? undefined));
      }
    }
  })().finally(() => {
    eventTaskDone = true;
  });

  let terminal: RunSnapshot | null = null;
  let timedOut = false;
  const deadline = Date.now() + pollTimeoutMs;

  while (Date.now() <= deadline) {
    await sleep(pollIntervalMs);
    const snap = await deps.cursor.getRun(runId);
    if (snap.status === 'completed' || snap.status === 'failed') {
      terminal = snap;
      break;
    }
  }
  if (!terminal) timedOut = true;
  stop = true;
  await abortEventStream();
  await Promise.race([eventTask.catch(() => {}), sleep(EVENT_DRAIN_MS)]);
  if (!eventTaskDone) {
    interruptPendingNext();
    await abortEventStream();
    await Promise.race([eventTask.catch(() => {}), sleep(100)]);
  }
  // After the consumer stops, reject late checkpoints so clearState cannot be overwritten.
  acceptCheckpoints = false;
  await stateWrites;

  if (timedOut) {
    await safeCancel(deps.cursor, runId);
    await enqueueTerminalWrite(() => clearState(statePath, issue));
    return finish(
      issue,
      target.model,
      { kind: 'error', message: 'agent run timed out' },
      tokens,
      startedAt,
      runId,
      boundRepo,
      testingNotes,
    );
  }

  const snap = terminal!;

  if (snap.status === 'failed') {
    await enqueueTerminalWrite(() => clearState(statePath, issue));
    return finish(
      issue,
      target.model,
      { kind: 'error', message: snap.error ?? 'agent run failed' },
      tokens,
      startedAt,
      runId,
      boundRepo,
      testingNotes,
    );
  }

  const parsed = parseResult({ output: snap.parseOutput ?? snap.output, diff: snap.diff });
  await enqueueTerminalWrite(() => clearState(statePath, issue));

  if (parsed.kind === 'skip') {
    return finish(
      issue,
      target.model,
      { kind: 'skip', reason: parsed.reason },
      tokens,
      startedAt,
      runId,
      boundRepo,
      testingNotes,
    );
  }
  if (parsed.kind === 'no_diff') {
    return finish(
      issue,
      target.model,
      { kind: 'no_diff' },
      tokens,
      startedAt,
      runId,
      boundRepo,
      testingNotes,
    );
  }
  const successBranch = snap.branch ?? branch;
  const commitSha = await fetchHeadSha(deps.octokit, boundRepo, successBranch);
  return finish(
    issue,
    target.model,
    {
      kind: 'success',
      branch: successBranch,
      diff: snap.diff ?? '',
      commitSha,
      agentSummary: parsed.agentSummary,
    },
    tokens,
    startedAt,
    runId,
    boundRepo,
    testingNotes,
  );
}

async function fetchHeadSha(
  octokit: Octokit,
  boundRepo: { owner: string; name: string },
  branch: string,
): Promise<string> {
  try {
    const res = await octokit.repos.getBranch({
      owner: boundRepo.owner,
      repo: boundRepo.name,
      branch,
    });
    return res.data.commit.sha ?? '';
  } catch {
    return '';
  }
}

function finish(
  issue: IssueRef,
  model: string,
  outcome: AgentRunResult['outcome'],
  tokens: TokenUsage,
  startedAt: string,
  cursorRunId: string,
  boundRepo: { owner: string; name: string },
  testingNotes: string,
): AgentRunResult {
  return {
    issue,
    outcome,
    model,
    tokens,
    costUsd: priceFor(model, tokens),
    startedAt,
    endedAt: new Date().toISOString(),
    cursorRunId,
    boundRepo,
    testingNotes,
  };
}

function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, BRANCH_SLUG_MAX);
}

function boundReposMatch(
  a: { owner: string; name: string },
  b: { owner: string; name: string },
): boolean {
  return a.owner === b.owner && a.name === b.name;
}

function isStaleInFlight(startedAt: string): boolean {
  const started = Date.parse(startedAt);
  if (Number.isNaN(started)) return true;
  return Date.now() - started > STALE_IN_FLIGHT_MS;
}

async function safeCancel(cursor: CursorClient, runId: string): Promise<void> {
  try {
    await cursor.cancelRun(runId);
  } catch {
    // Best-effort.
  }
}

interface StateRecord {
  runId: string;
  agentId: string;
  lastCursor: string | null;
  startedAt: string;
  model: string;
  boundRepo: { owner: string; name: string };
}

interface StateFile {
  inFlight: Record<string, StateRecord>;
}

async function checkpointState(
  statePath: string,
  issue: IssueRef,
  runId: string,
  agentId: string,
  lastCursor: string | null,
  model: string,
  boundRepo: { owner: string; name: string },
): Promise<void> {
  const key = dedupKey(issue);
  const existing = await readState(statePath);
  const prior = existing.inFlight[key];
  const startedAt = prior?.startedAt ?? new Date().toISOString();
  existing.inFlight[key] = {
    runId,
    agentId: agentId || prior?.agentId || '',
    lastCursor,
    startedAt,
    model,
    boundRepo,
  };
  await writeStateAtomic(statePath, existing);
}

async function clearState(statePath: string, issue: IssueRef): Promise<void> {
  const key = dedupKey(issue);
  const existing = await readState(statePath);
  if (key in existing.inFlight) {
    delete existing.inFlight[key];
    await writeStateAtomic(statePath, existing);
  }
}

async function readState(statePath: string): Promise<StateFile> {
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw) as StateFile;
    if (parsed && typeof parsed === 'object' && parsed.inFlight) return parsed;
    return { inFlight: {} };
  } catch {
    return { inFlight: {} };
  }
}

async function writeStateAtomic(statePath: string, state: StateFile): Promise<void> {
  await atomicWriteFile(statePath, JSON.stringify(state, null, 2));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
