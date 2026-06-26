import { Agent } from '@cursor/sdk';
import type { GetRunOptions, SDKAgent } from '@cursor/sdk';
import type { TokenUsage } from '../types.js';

/**
 * Patchwork-internal Cursor SDK boundary.
 *
 * The real SDK surface is large and evolving (see `@cursor/sdk`'s
 * `Agent.create` / `agent.send` / `Run.stream` / `Agent.getRun`).
 * This file is the *only* place those calls happen — every other module
 * depends on the `CursorClient` interface below. PLAN.md's risk register
 * for Phase 3 explicitly relies on this isolation: "All SDK calls live
 * behind `cursorClient.ts`".
 *
 * Cross-process resume: `makeCursorClient` keeps run handles in an
 * in-memory map keyed by run id. After a CLI restart the map is empty;
 * `attachRun` hydrates a handle via `Agent.getRun` (cloud runtime) so
 * `getRun` / `resumeEvents` / `cancelRun` work against durable cloud runs
 * without calling `startRun` again.
 */

export interface StartRunInput {
  repoUrl: string;
  startingRef: string;
  prompt: string;
  model: string;
  /**
   * Invariant #2: type-locked to the literal `false`. Setting this to
   * `true` is a compile error throughout the codebase. Patchwork creates
   * PRs only via `src/github/createPR.ts` after explicit human approval.
   */
  autoCreatePR: false;
  // skillFiles is intentionally absent: the SDK has no such parameter.
  // Cursor cloud agents discover .cursor/skills/ from the bound repo automatically.
  // maxTokens is intentionally absent: the SDK has no token-cap parameter.
  // Budget enforcement is handled by RunState.shouldAbortBeforeNextRun() (invariant #9).
}

export interface RunSnapshot {
  status: 'queued' | 'running' | 'completed' | 'failed';
  /** Agent output with structured blocks removed. */
  output: string;
  /** Patch-stripped agent text; retains `<summary>` for parseResult. */
  parseOutput?: string;
  /** Unified diff extracted from the agent's `<patch>...</patch>` block, if present. */
  diff?: string;
  branch?: string;
  // commitSha is intentionally absent: the SDK does not expose the run's HEAD
  // SHA, so runAgent fetches it post-hoc via `octokit.repos.getBranch`.
  error?: string;
}

export type CursorEvent =
  | { type: 'step'; cursor: string; tokens: TokenUsage }
  | { type: 'delta'; cursor: string; tokens: TokenUsage };

export interface CursorClient {
  startRun(input: StartRunInput): Promise<{ runId: string; agentId: string; events: AsyncIterable<CursorEvent> }>;
  /**
   * Rehydrate an in-flight cloud run after CLI restart. Required before
   * `getRun` / `resumeEvents` when the handle is not already in memory.
   */
  attachRun(runId: string, agentId: string): Promise<void>;
  getRun(runId: string): Promise<RunSnapshot>;
  resumeEvents(runId: string, fromCursor?: string): AsyncIterable<CursorEvent>;
  cancelRun(runId: string): Promise<void>;
}

export function makeCursorClient(apiKey: string): CursorClient {
  if (!apiKey || apiKey.trim() === '') {
    throw new Error('CURSOR_API_KEY is missing or empty.');
  }

  const runs = new Map<string, RunHandle>();

  const getRunOptions = (agentId: string): GetRunOptions => ({
    runtime: 'cloud',
    agentId,
    apiKey,
  });

  const resolveHandle = async (runId: string): Promise<RunHandle> => {
    const handle = runs.get(runId);
    if (handle) return handle;
    throw new Error(`Unknown runId: ${runId} — call attachRun after CLI restart`);
  };

  return {
    async startRun(input) {
      const agent = await Agent.create({
        apiKey,
        model: { id: input.model },
        cloud: {
          repos: [{ url: input.repoUrl, startingRef: input.startingRef }],
          autoCreatePR: false,
        },
      });

      const run = await agent.send(input.prompt);
      const handle: RunHandle = { agent, run, output: run.result ?? '', cursor: 0 };
      runs.set(run.id, handle);
      return { runId: run.id, agentId: run.agentId, events: streamEvents(handle) };
    },

    async attachRun(runId, agentId) {
      if (runs.has(runId)) return;
      const run = await Agent.getRun(runId, getRunOptions(agentId));
      const handle: RunHandle = {
        agent: null,
        run,
        output: run.result ?? '',
        cursor: 0,
        attachedAgentId: agentId,
      };
      runs.set(runId, handle);
    },

    async getRun(runId) {
      const handle = await resolveHandle(runId);
      if (handle.agent === null && handle.attachedAgentId) {
        handle.run = await Agent.getRun(runId, getRunOptions(handle.attachedAgentId));
        const latest = handle.run.result;
        if (latest !== undefined) handle.output = latest;
      }
      return snapshotOf(handle);
    },

    resumeEvents(runId, fromCursor) {
      void fromCursor;
      return resumeEventStream(resolveHandle(runId));
    },

    async cancelRun(runId) {
      const handle = runs.get(runId);
      if (!handle) return;
      await handle.run.cancel();
    },
  };
}

interface RunHandle {
  agent: SDKAgent | null;
  run: Awaited<ReturnType<SDKAgent['send']>>;
  output: string;
  cursor: number;
  /** Present after cross-process attach; refreshed on each getRun poll. */
  attachedAgentId?: string;
}

async function* streamEvents(handle: RunHandle): AsyncGenerator<CursorEvent, void> {
  for await (const message of handle.run.stream()) {
    handle.cursor += 1;
    if (message.type === 'assistant') {
      for (const block of message.message.content) {
        if (block.type === 'text') handle.output += block.text;
      }
    }
    yield {
      type: 'delta',
      cursor: String(handle.cursor),
      tokens: { input: 0, output: 0, cacheRead: 0 },
    };
  }
}

async function* resumeEventStream(
  handlePromise: Promise<RunHandle>,
): AsyncGenerator<CursorEvent, void> {
  const handle = await handlePromise;
  yield* streamEvents(handle);
}

const PATCH_BLOCK = /<patch>([\s\S]*?)<\/patch>/;
const SUMMARY_BLOCK = /<summary>([\s\S]*?)<\/summary>/;

async function snapshotOf(handle: RunHandle): Promise<RunSnapshot> {
  const status = mapStatus(handle.run.status);
  const branch = handle.run.git?.branches?.[0]?.branch;
  const result = handle.run.result;
  const raw = handle.output || (result ?? '');
  const m = PATCH_BLOCK.exec(raw);
  const diff = m ? m[1]!.trim() : undefined;
  const parseOutput = (diff !== undefined ? raw.replace(PATCH_BLOCK, '') : raw).trim();
  const output = parseOutput.replace(SUMMARY_BLOCK, '').trim();
  return {
    status,
    output,
    parseOutput,
    branch,
    diff,
    error: status === 'failed' ? output || 'agent run failed' : undefined,
  };
}

function mapStatus(s: string): RunSnapshot['status'] {
  switch (s) {
    case 'running':
      return 'running';
    case 'finished':
      return 'completed';
    case 'error':
    case 'cancelled':
      return 'failed';
    default:
      return 'queued';
  }
}
