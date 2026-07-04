import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import nock from 'nock';
import { Octokit } from '@octokit/rest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as atomicWrite from '../../util/atomicWrite.js';
import { runAgent } from '../runAgent.js';
import type { CursorClient, CursorEvent, RunSnapshot, StartRunInput } from '../cursorClient.js';
import type { IssueRef } from '../../types.js';

const TOKEN = 'ghp_test_token';
const makeTestOctokit = () => new Octokit({ auth: TOKEN });

function makeIssue(overrides: Partial<IssueRef> = {}): IssueRef {
  return {
    repo: { owner: 'upstream', name: 'repo' },
    number: 42,
    title: 'crash on empty input',
    body: 'When foo runs with no args, it crashes.',
    labels: ['bug'],
    commentsCount: 1,
    assignees: [],
    htmlUrl: 'https://github.com/upstream/repo/issues/42',
    createdAt: '2026-05-01T00:00:00Z',
    ...overrides,
  };
}

interface MockCursorOptions {
  events?: CursorEvent[];
  /** Snapshot returned by every getRun call. Pass a function to compute it dynamically. */
  snapshot: RunSnapshot | (() => RunSnapshot);
  /** If set, throws on the n-th event (0-indexed) to simulate a network drop. */
  throwOnEvent?: number;
}

function mockCursor(opts: MockCursorOptions): CursorClient & {
  startCalls: StartRunInput[];
  attachCalls: Array<{ runId: string; agentId: string }>;
  getCalls: number;
  cancelCalls: number;
  resumeCalls: number;
} {
  const startCalls: StartRunInput[] = [];
  const attachCalls: Array<{ runId: string; agentId: string }> = [];
  let getCalls = 0;
  let cancelCalls = 0;
  let resumeCalls = 0;
  const events = opts.events ?? [];

  async function* makeEvents(skip = 0, throwAt?: number): AsyncGenerator<CursorEvent, void> {
    for (let i = skip; i < events.length; i++) {
      if (throwAt !== undefined && i === throwAt) {
        throw new Error('network drop');
      }
      yield events[i]!;
    }
  }

  return {
    startCalls,
    attachCalls,
    get getCalls() {
      return getCalls;
    },
    get cancelCalls() {
      return cancelCalls;
    },
    get resumeCalls() {
      return resumeCalls;
    },
    startRun: async (input: StartRunInput) => {
      startCalls.push(input);
      return {
        runId: 'run-1',
        agentId: 'agent-1',
        events: makeEvents(0, opts.throwOnEvent),
      };
    },
    attachRun: async (runId, agentId) => {
      attachCalls.push({ runId, agentId });
    },
    getRun: async () => {
      getCalls += 1;
      return typeof opts.snapshot === 'function' ? opts.snapshot() : opts.snapshot;
    },
    resumeEvents: (_runId, fromCursor) => {
      resumeCalls += 1;
      const skip = fromCursor ? Number(fromCursor) : 0;
      return makeEvents(skip);
    },
    cancelRun: async () => {
      cancelCalls += 1;
    },
  };
}

function mockNoExistingPR(times = 1) {
  return nock('https://api.github.com')
    .get('/search/issues')
    .times(times)
    .query(true)
    .reply(200, { total_count: 0, incomplete_results: false, items: [] });
}

function mockUserOwnsUpstream() {
  nock('https://api.github.com').get('/user').reply(200, { login: 'upstream' });
}

function mockNoTestFiles() {
  for (const p of ['package.json', 'pytest.ini', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Makefile']) {
    nock('https://api.github.com').get(`/repos/upstream/repo/contents/${p}`).reply(404, {});
  }
}

function mockNpmTestDetected() {
  nock('https://api.github.com')
    .get('/repos/upstream/repo/contents/package.json')
    .reply(200, {
      type: 'file',
      encoding: 'base64',
      content: Buffer.from(JSON.stringify({ scripts: { test: 'vitest run' } })).toString('base64'),
    });
  for (const p of ['pytest.ini', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Makefile']) {
    nock('https://api.github.com').get(`/repos/upstream/repo/contents/${p}`).reply(404, {});
  }
}

function mockDefaultBranch(owner = 'upstream', name = 'repo', branch = 'main') {
  nock('https://api.github.com')
    .get(`/repos/${owner}/${name}`)
    .reply(200, { default_branch: branch });
}

let tmpStateDir: string;

beforeAll(() => nock.disableNetConnect());
beforeEach(async () => {
  tmpStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'patchwork-state-'));
});
afterEach(async () => {
  nock.cleanAll();
  vi.restoreAllMocks();
  await fs.rm(tmpStateDir, { recursive: true, force: true });
});
afterAll(() => nock.enableNetConnect());

const target = { model: 'composer-2', max_tokens_per_issue: 100_000 };
const noSleep = (ms: number) => {
  void ms;
  return Promise.resolve();
};
const statePath = () => path.join(tmpStateDir, 'state.json');

describe('runAgent', () => {
  it('skips immediately when a PR already exists (pre-agent dedup, invariant #7)', async () => {
    nock('https://api.github.com')
      .get('/search/issues')
      .query(true)
      .reply(200, {
        total_count: 1,
        items: [{ html_url: 'https://github.com/upstream/repo/pull/9' }],
      });

    const cursor = mockCursor({ snapshot: { status: 'completed', output: '' } });
    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 1_000,
      statePath: statePath(),
      sleep: noSleep,
    });

    expect(result.outcome.kind).toBe('skip');
    if (result.outcome.kind === 'skip') {
      expect(result.outcome.reason).toContain('PR already exists');
    }
    expect(cursor.startCalls).toHaveLength(0);
  });

  it('reports a SKIP outcome when the agent emits SKIP: <reason>', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();

    const cursor = mockCursor({
      events: [{ type: 'delta', cursor: '1', tokens: { input: 10, output: 5, cacheRead: 0 } }],
      snapshot: { status: 'completed', output: 'preamble\nSKIP: ambiguous request' },
    });
    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 5_000,
      statePath: statePath(),
      sleep: noSleep,
    });

    expect(result.outcome.kind).toBe('skip');
    if (result.outcome.kind === 'skip') {
      expect(result.outcome.reason).toBe('ambiguous request');
    }
    expect(result.tokens).toEqual({ input: 10, output: 5, cacheRead: 0 });
    // Type-locked literal flows through.
    expect(cursor.startCalls[0]?.autoCreatePR).toBe(false);
  });

  it('reports no_diff when the agent finishes without producing a diff', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();

    const cursor = mockCursor({
      snapshot: { status: 'completed', output: 'I looked but did not change anything.' },
    });
    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 1_000,
      statePath: statePath(),
      sleep: noSleep,
    });

    expect(result.outcome.kind).toBe('no_diff');
  });

  it('builds a success outcome when the agent completes with a diff', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();
    // commitSha is now fetched post-hoc via repos.getBranch (the SDK does not
    // expose the run's HEAD SHA). The other success-path tests rely on the
    // best-effort fallback to '' in fetchHeadSha and don't need this stub.
    nock('https://api.github.com')
      .get('/repos/upstream/repo/branches/patchwork%2Fissue-42-crash-on-empty-input')
      .reply(200, { commit: { sha: 'abc123' } });

    const cursor = mockCursor({
      snapshot: {
        status: 'completed',
        output: 'preamble\n\nFixed it by handling the empty case.',
        diff: 'diff --git a/x b/x\n+ok\n',
        branch: 'patchwork/issue-42-crash-on-empty-input',
      },
    });
    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 5_000,
      statePath: statePath(),
      sleep: noSleep,
    });

    expect(result.outcome.kind).toBe('success');
    if (result.outcome.kind === 'success') {
      expect(result.outcome.branch).toBe('patchwork/issue-42-crash-on-empty-input');
      expect(result.outcome.diff).toContain('diff --git');
      expect(result.outcome.commitSha).toBe('abc123');
      expect(result.outcome.agentSummary).toContain('Fixed it');
    }
    expect(result.boundRepo).toEqual({ owner: 'upstream', name: 'repo' });
  });

  it('cancels the run and returns an error outcome on poll timeout', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();

    const cursor = mockCursor({
      snapshot: { status: 'running', output: '' },
    });
    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 5,
      statePath: statePath(),
      sleep: noSleep,
    });

    expect(result.outcome.kind).toBe('error');
    if (result.outcome.kind === 'error') {
      expect(result.outcome.message).toBe('agent run timed out');
    }
    expect(cursor.cancelCalls).toBe(1);
  });

  it('resumes the event stream from lastCursor on iterator throw', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();

    // Stay 'running' until the event task has thrown + resumed. The mock's
    // resumeEvents bumps `cursor.resumeCalls`; we gate the transition to
    // 'completed' on that. A real (small) sleep is used so the event task
    // gets fs-I/O time between polls.
    const cursor: ReturnType<typeof mockCursor> = mockCursor({
      events: [
        { type: 'delta', cursor: '1', tokens: { input: 1, output: 1, cacheRead: 0 } },
        { type: 'delta', cursor: '2', tokens: { input: 2, output: 2, cacheRead: 0 } },
        { type: 'delta', cursor: '3', tokens: { input: 3, output: 3, cacheRead: 0 } },
      ],
      throwOnEvent: 2,
      snapshot: () =>
        cursor.resumeCalls > 0
          ? { status: 'completed', output: 'done', diff: 'diff --git a/x b/x\n+ok' }
          : { status: 'running', output: '' },
    });
    const realSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 5,
      pollTimeoutMs: 5_000,
      statePath: statePath(),
      sleep: realSleep,
    });

    expect(result.outcome.kind).toBe('success');
    expect(cursor.resumeCalls).toBeGreaterThanOrEqual(1);
    // First two events accumulated before the throw, third event after resume.
    expect(result.tokens.input).toBe(1 + 2 + 3);
  });

  it('serializes clearState after a delayed checkpoint on success', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();
    nock('https://api.github.com')
      .get('/repos/upstream/repo/branches/patchwork%2Fissue-42-crash-on-empty-input')
      .reply(200, { commit: { sha: 'abc123' } });

    const issueKey = 'upstream/repo#42';
    let releaseCheckpoint!: () => void;
    const checkpointGate = new Promise<void>(resolve => {
      releaseCheckpoint = resolve;
    });
    let checkpointBlocked = false;
    const writeBodies: string[] = [];
    const originalWrite = atomicWrite.atomicWriteFile;
    vi.spyOn(atomicWrite, 'atomicWriteFile').mockImplementation(async (p, body) => {
      const str = String(body);
      const parsed = JSON.parse(str) as { inFlight: Record<string, unknown> };
      const rec = parsed.inFlight[issueKey];
      if (rec && 'lastCursor' in rec && rec.lastCursor === '1') {
        checkpointBlocked = true;
        await checkpointGate;
      }
      await originalWrite(p, str);
      writeBodies.push(str);
    });

    const cursor = mockCursor({
      events: [{ type: 'delta', cursor: '1', tokens: { input: 1, output: 0, cacheRead: 0 } }],
      snapshot: {
        status: 'completed',
        output: 'done',
        diff: 'diff --git a/x b/x\n+ok\n',
        branch: 'patchwork/issue-42-crash-on-empty-input',
      },
    });
    const sp = statePath();
    const runPromise = runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 5_000,
      statePath: sp,
      sleep: noSleep,
    });

    await vi.waitFor(() => expect(checkpointBlocked).toBe(true));
    releaseCheckpoint();
    await runPromise;

    expect(writeBodies.at(-1)).not.toContain(`"${issueKey}"`);
    expect(JSON.parse(writeBodies.at(-1)!).inFlight).toEqual({});
    const raw = await fs.readFile(sp, 'utf8');
    expect(JSON.parse(raw).inFlight).toEqual({});
  });

  it('checkpoints state on startup and clears it on terminal outcome', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();

    const cursor = mockCursor({
      snapshot: { status: 'completed', output: 'done', diff: 'diff' },
    });
    const sp = statePath();
    await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 5_000,
      statePath: sp,
      sleep: noSleep,
    });

    const raw = await fs.readFile(sp, 'utf8');
    const parsed = JSON.parse(raw);
    expect(parsed.inFlight).toEqual({});
  });

  it('returns an error outcome when the run finishes in failed status', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();

    const cursor = mockCursor({
      snapshot: { status: 'failed', output: '', error: 'compile error' },
    });
    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 1_000,
      statePath: statePath(),
      sleep: noSleep,
    });

    expect(result.outcome.kind).toBe('error');
    if (result.outcome.kind === 'error') {
      expect(result.outcome.message).toBe('compile error');
    }
  });

  it('sets testingNotes to unverified-runner wording when test commands are detected', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNpmTestDetected();

    const cursor = mockCursor({
      snapshot: { status: 'completed', output: 'done', diff: 'diff' },
    });
    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 5_000,
      statePath: statePath(),
      sleep: noSleep,
    });

    expect(result.testingNotes).toBe(
      'Test runner detected but environment availability unverified: npm test',
    );
  });

  it('sets testingNotes when no test commands are detected', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();

    const cursor = mockCursor({
      snapshot: { status: 'completed', output: 'done', diff: 'diff' },
    });
    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 5_000,
      statePath: statePath(),
      sleep: noSleep,
    });

    expect(result.testingNotes).toBe('No test commands detected.');
  });

  it('reattaches from checkpointed state without calling startRun', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockNoTestFiles();

    const sp = statePath();
    const issueKey = 'upstream/repo#42';
    await fs.mkdir(path.dirname(sp), { recursive: true });
    await fs.writeFile(
      sp,
      JSON.stringify({
        inFlight: {
          [issueKey]: {
            runId: 'run-existing',
            agentId: 'agent-existing',
            lastCursor: '1',
            startedAt: new Date().toISOString(),
            model: 'composer-2',
            boundRepo: { owner: 'upstream', name: 'repo' },
          },
        },
      }),
      'utf8',
    );

    const onResume = vi.fn();
    const cursor = mockCursor({
      events: [{ type: 'delta', cursor: '2', tokens: { input: 0, output: 0, cacheRead: 0 } }],
      snapshot: { status: 'completed', output: 'done', diff: 'diff --git a/x b/x\n+ok\n' },
    });
    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 5_000,
      statePath: sp,
      sleep: noSleep,
      onResume,
    });

    expect(cursor.startCalls).toHaveLength(0);
    expect(cursor.attachCalls).toEqual([{ runId: 'run-existing', agentId: 'agent-existing' }]);
    expect(cursor.resumeCalls).toBeGreaterThanOrEqual(1);
    expect(onResume).toHaveBeenCalledWith({
      issue: expect.objectContaining({ number: 42 }),
      runId: 'run-existing',
    });
    expect(result.outcome.kind).toBe('success');
    expect(JSON.parse(await fs.readFile(sp, 'utf8')).inFlight).toEqual({});
  });

  it('clears stale in-flight state and starts a fresh run', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sp = statePath();
    const issueKey = 'upstream/repo#42';
    await fs.mkdir(path.dirname(sp), { recursive: true });
    await fs.writeFile(
      sp,
      JSON.stringify({
        inFlight: {
          [issueKey]: {
            runId: 'run-old',
            agentId: 'agent-old',
            lastCursor: null,
            startedAt: '2020-01-01T00:00:00.000Z',
            model: 'composer-2',
            boundRepo: { owner: 'upstream', name: 'repo' },
          },
        },
      }),
      'utf8',
    );

    const cursor = mockCursor({
      snapshot: { status: 'completed', output: 'done', diff: 'diff' },
    });
    await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 5_000,
      statePath: sp,
      sleep: noSleep,
    });

    expect(cursor.startCalls).toHaveLength(1);
    expect(cursor.attachCalls).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('clears in-flight state when pre-agent dedup finds an existing PR', async () => {
    const sp = statePath();
    const issueKey = 'upstream/repo#42';
    await fs.mkdir(path.dirname(sp), { recursive: true });
    await fs.writeFile(
      sp,
      JSON.stringify({
        inFlight: {
          [issueKey]: {
            runId: 'run-existing',
            agentId: 'agent-existing',
            lastCursor: null,
            startedAt: new Date().toISOString(),
            model: 'composer-2',
            boundRepo: { owner: 'upstream', name: 'repo' },
          },
        },
      }),
      'utf8',
    );

    nock('https://api.github.com')
      .get('/search/issues')
      .query(true)
      .reply(200, {
        total_count: 1,
        items: [{ html_url: 'https://github.com/upstream/repo/pull/9' }],
      });

    const cursor = mockCursor({ snapshot: { status: 'completed', output: '' } });
    await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 1_000,
      statePath: sp,
      sleep: noSleep,
    });

    expect(JSON.parse(await fs.readFile(sp, 'utf8')).inFlight).toEqual({});
    expect(cursor.startCalls).toHaveLength(0);
  });

  it('returns success when getRun is terminal but the event stream never ends', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();
    nock('https://api.github.com')
      .get('/repos/upstream/repo/branches/patchwork%2Fissue-42-crash-on-empty-input')
      .reply(200, { commit: { sha: 'abc123' } });

    const hung = (): AsyncGenerator<CursorEvent, void> => ({
      async next() {
        await new Promise<void>(() => {});
        return { value: undefined as never, done: true };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    });
    const cursor: CursorClient = {
      startRun: async () => ({ runId: 'run-1', agentId: 'agent-1', events: hung() }),
      attachRun: async () => {},
      getRun: async () => ({
        status: 'completed',
        output: 'done',
        diff: 'diff --git a/x b/x\n+ok\n',
        branch: 'patchwork/issue-42-crash-on-empty-input',
      }),
      resumeEvents: () => hung(),
      cancelRun: async () => {},
    };

    const result = await Promise.race([
      runAgent(makeIssue(), target, {
        cursor,
        octokit: makeTestOctokit(),
        pollIntervalMs: 1,
        pollTimeoutMs: 100,
        statePath: statePath(),
        sleep: noSleep,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('runAgent hung waiting on event stream')), 3_000),
      ),
    ]);

    expect(result.outcome.kind).toBe('success');
  });

  it('aborts a hung event stream so the CLI can exit after terminal status', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();
    nock('https://api.github.com')
      .get('/repos/upstream/repo/branches/patchwork%2Fissue-42-crash-on-empty-input')
      .reply(200, { commit: { sha: 'abc123' } });

    let streamReturnCalled = false;
    const hung = (): AsyncGenerator<CursorEvent, void> => ({
      async next() {
        await new Promise<void>(() => {});
        return { value: undefined as never, done: true };
      },
      async return() {
        streamReturnCalled = true;
        return { done: true, value: undefined };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    });
    const cursor: CursorClient = {
      startRun: async () => ({ runId: 'run-1', agentId: 'agent-1', events: hung() }),
      attachRun: async () => {},
      getRun: async () => ({
        status: 'completed',
        output: 'done',
        diff: 'diff --git a/x b/x\n+ok\n',
        branch: 'patchwork/issue-42-crash-on-empty-input',
      }),
      resumeEvents: () => hung(),
      cancelRun: async () => {},
    };

    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 100,
      statePath: statePath(),
      sleep: noSleep,
    });

    expect(result.outcome.kind).toBe('success');
    expect(streamReturnCalled).toBe(true);
  });

  it('detects terminal status on resume when getRun transitions from running to completed', async () => {
    mockNoExistingPR();
    mockUserOwnsUpstream();
    mockDefaultBranch();
    mockNoTestFiles();
    nock('https://api.github.com')
      .get('/repos/upstream/repo/branches/patchwork%2Fissue-42-crash-on-empty-input')
      .reply(200, { commit: { sha: 'abc123' } });

    const sp = statePath();
    await fs.writeFile(
      sp,
      JSON.stringify({
        inFlight: {
          'upstream/repo#42': {
            runId: 'run-1',
            agentId: 'agent-1',
            lastCursor: '1',
            startedAt: new Date().toISOString(),
            model: 'composer-2',
            boundRepo: { owner: 'upstream', name: 'repo' },
          },
        },
      }),
    );

    let getCalls = 0;
    const cursor: CursorClient = {
      startRun: async () => {
        throw new Error('startRun should not be called on resume');
      },
      attachRun: async () => {},
      getRun: async () => {
        getCalls += 1;
        if (getCalls < 2) {
          return { status: 'running', output: '' };
        }
        return {
          status: 'completed',
          output: 'done',
          diff: 'diff --git a/x b/x\n+ok\n',
          branch: 'patchwork/issue-42-crash-on-empty-input',
        };
      },
      resumeEvents: () =>
        (async function* () {
          yield { type: 'delta', cursor: '2', tokens: { input: 0, output: 0, cacheRead: 0 } };
        })(),
      cancelRun: async () => {},
    };

    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 5_000,
      statePath: sp,
      sleep: noSleep,
    });

    expect(result.outcome.kind).toBe('success');
    expect(getCalls).toBeGreaterThanOrEqual(2);
  });

  it('forks the repo when the user does not own upstream', async () => {
    mockNoExistingPR();
    nock('https://api.github.com').get('/user').reply(200, { login: 'alice' });
    nock('https://api.github.com')
      .get('/repos/alice/repo')
      .reply(200, { parent: { full_name: 'upstream/repo' } });
    mockDefaultBranch('alice', 'repo');
    mockNoTestFiles();

    const cursor = mockCursor({
      snapshot: { status: 'completed', output: 'done', diff: 'diff' },
    });
    const result = await runAgent(makeIssue(), target, {
      cursor,
      octokit: makeTestOctokit(),
      pollIntervalMs: 1,
      pollTimeoutMs: 5_000,
      statePath: statePath(),
      sleep: noSleep,
    });

    expect(result.boundRepo).toEqual({ owner: 'alice', name: 'repo' });
    expect(cursor.startCalls[0]?.repoUrl).toBe('https://github.com/alice/repo');
  });
});
