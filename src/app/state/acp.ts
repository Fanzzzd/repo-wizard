import { isDemoPath } from '#lib/demo_sentinel';
import { Channel, isTauri } from '@tauri-apps/api/core';
import { Effect, Queue, Schema as S, Stream } from 'effect';
import { Command, Component, Subscription } from 'effect/ui';
import { errorText } from '#lib/errorHandler';
import * as api from '../../services/tauriApi';
import type {
  AcpStreamEvent,
  HarnessRunResult,
  HarnessStreamEvent,
} from '../../types';
import {
  Agent,
  M,
  type AppMessage,
  type HarnessProgress,
  type Run,
} from '../types';
import { task } from './commands';

const COMPLETION_GRACE_MS = 200;
const POST_DONE_SETTLE_MS = 80;
const ACCEPTED_STOP_REASONS = new Set([
  'end_turn',
  'stop_sequence',
  'completed',
]);

function validateDoneReason(reason: string | null): string | null {
  const normalized = reason?.trim().toLowerCase();
  if (!normalized)
    return 'Incomplete ACP turn. The done event omitted the stop reason.';
  return ACCEPTED_STOP_REASONS.has(normalized)
    ? null
    : `Incomplete ACP turn. The agent stopped with “${normalized}”.`;
}

export const DiscoverAcp = Command.make('DiscoverAcp', {}, () =>
  task('discover', async () =>
    M.Discovered({ agents: isTauri() ? await api.discoverAcpAgents() : [] })
  )
);
export const ProbeAcp = Command.make(
  'ProbeAcp',
  { args: { config: Agent, rootPath: S.String, version: S.Number } },
  ({ config, rootPath, version }) =>
    Effect.tryPromise({
      try: async () => {
        if (!api.hasTauriIpc())
          throw Error(
            'Open Repo Wizard on desktop to probe local ACP providers.'
          );
        return api.probeAcpAgent(config, rootPath || '.');
      },
      catch: errorText,
    }).pipe(
      Effect.match({
        onSuccess: probe => M.Probed({ version, id: config.id, probe }),
        onFailure: error =>
          M.Probed({
            version,
            id: config.id,
            probe: {
              ok: false,
              models: [],
              protocolVersion: 1,
              agentName: config.name,
              error,
            },
          }),
      })
    )
);
export const AnalyzeArenaMarkdown = Command.make(
  'AnalyzeArenaMarkdown',
  {
    args: {
      rootPath: S.String,
      markdown: S.String,
      id: S.String,
      revision: S.Number,
    },
  },
  ({ id, rootPath, markdown, revision }) =>
    Effect.tryPromise({
      try: async () => {
        if (isDemoPath(rootPath)) {
          const { analyzeSampleResponse } = await import('#lib/demo_workspace');
          return analyzeSampleResponse(markdown, id);
        }
        if (!api.hasTauriIpc())
          throw Error(
            'Open Repo Wizard on desktop to analyze patches against local files.'
          );
        return api.analyzeMarkdownResponse(markdown, rootPath);
      },
      catch: errorText,
    }).pipe(
      Effect.match({
        onSuccess: analysis => M.Analyzed({ id, revision, analysis }),
        onFailure: error => M.AnalysisFailed({ id, revision, error }),
      })
    )
);
// Explicit cancellation and unmount may close the same turn in the same flush.
const cancellations = new Map<string, Promise<boolean>>();
function cancelOnce(id: string) {
  if (!api.hasTauriIpc()) return Promise.resolve(false);
  const existing = cancellations.get(id);
  if (existing) return existing;
  // A cancellation can start during the grace period, after prompt IPC settled.
  const request = api.cancelAcpRun(id).finally(() => cancellations.delete(id));
  cancellations.set(id, request);
  return request;
}
export const CancelAcpRun = Command.make(
  'CancelAcpRun',
  { args: { id: S.String } },
  ({ id }) =>
    Effect.promise(() => cancelOnce(id)).pipe(Effect.as(Component.noop))
);

// The run ID is immutable. Switching tabs or typing keeps the same stream alive.
// Removing it from the model closes the scope, including the timer and native turn.
export const liveTurn = (run: Run) =>
  run.harness ? harnessTurn(run) : acpTurn(run);

const acpTurn = (run: Run) =>
  Subscription.make('acp', run.id, id =>
    Stream.callback<AppMessage>(
      Effect.fnUntraced(function* (queue) {
        const channel = new Channel<AcpStreamEvent>();
        const start = performance.now();
        let rawMarkdown = '',
          thought = '',
          streamStatus = 'Connecting…',
          dirty = true,
          elapsed = 0,
          finished = false;
        let sawDone = false;
        let ipcResolved = false;
        let completionTimer: ReturnType<typeof setTimeout> | null = null;
        const clearCompletionTimer = () => {
          if (completionTimer !== null) clearTimeout(completionTimer);
          completionTimer = null;
        };
        const frame = () => ({
          rawMarkdown,
          thought,
          streamStatus,
          elapsed: Math.floor((performance.now() - start) / 1000),
        });
        const finish = (error: string | null) => {
          if (finished) return;
          clearCompletionTimer();
          clearInterval(tick);
          finished = true;
          streamStatus = error ?? 'Complete';
          Queue.offerUnsafe(queue, M.AcpDone({ id, error, frame: frame() }));
          Queue.endUnsafe(queue);
        };
        // The channel can still deliver an error after both success signals.
        const settle = () => {
          clearCompletionTimer();
          completionTimer = setTimeout(() => finish(null), POST_DONE_SETTLE_MS);
        };
        const tick = setInterval(() => {
          if (
            finished ||
            (!dirty &&
              Math.floor((performance.now() - start) / 1000) === elapsed)
          )
            return;
          const next = frame();
          elapsed = next.elapsed;
          dirty = false;
          Queue.offerUnsafe(queue, M.AcpChunk({ id, frame: next }));
        }, 80);
        channel.onmessage = event => {
          if (finished) return;
          dirty = true;
          switch (event.type) {
            case 'textDelta':
              streamStatus = 'Streaming response…';
              rawMarkdown += event.data;
              break;
            case 'thoughtDelta':
              streamStatus = 'Thinking…';
              thought += event.data;
              break;
            case 'status':
              streamStatus = event.data;
              break;
            case 'done': {
              const { fullText, stopReason } = event.data ?? {};
              if (typeof fullText === 'string')
                rawMarkdown = fullText || rawMarkdown;
              const agentError = validateDoneReason(
                typeof stopReason === 'string' ? stopReason : null
              );
              if (agentError !== null) return finish(agentError);
              if (sawDone) break;
              sawDone = true;
              if (ipcResolved) settle();
              break;
            }
            case 'error':
              finish(event.data || 'The ACP agent reported an error.');
              break;
          }
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            clearInterval(tick);
            clearCompletionTimer();
            channel.onmessage = () => {};
            if (!finished && !ipcResolved) void cancelOnce(id);
            finished = true;
          })
        );
        void api
          .runAcpPrompt({
            runId: id,
            config: run.config,
            rootPath: run.rootPath,
            prompt: run.prompt,
            modelId: run.modelId || null,
            stagingGuard: true,
            onEvent: channel,
          })
          .then(text => {
            if (finished) return;
            rawMarkdown = text || rawMarkdown;
            ipcResolved = true;
            if (sawDone) return settle();
            completionTimer = setTimeout(
              () =>
                finish(
                  'Incomplete ACP turn. Agent stream ended without a valid completion confirmation.'
                ),
              COMPLETION_GRACE_MS
            );
          })
          .catch(error => finish(errorText(error) || 'ACP request failed.'));
      })
    )
  );

export const harnessIdle = (maxTurns: number): HarnessProgress => ({
  stage: 'pack',
  turn: 0,
  maxTurns,
  files: 0,
  skeletonFiles: 0,
  promptTokens: 0,
  skeletonTokensSaved: 0,
  command: '',
  repairStage: null,
  diagnostic: '',
  verified: null,
});

// Stage events are rare and go out immediately. Text deltas are coalesced
// into frames on the same 80 ms tick as single-shot ACP turns.
const harnessTurn = (run: Run) =>
  Subscription.make('acp', run.id, id =>
    Stream.callback<AppMessage>(
      Effect.fnUntraced(function* (queue) {
        const spec = run.harness!;
        const channel = new Channel<HarnessStreamEvent>();
        const start = performance.now();
        let rawMarkdown = '',
          thought = '',
          streamStatus = 'Packing context…',
          dirty = true,
          elapsed = 0,
          finished = false,
          failure: string | null = null;
        let progress = harnessIdle(spec.maxTurns);
        const frame = () => ({
          rawMarkdown,
          thought,
          streamStatus,
          elapsed: Math.floor((performance.now() - start) / 1000),
        });
        const advance = (changes: Partial<HarnessProgress>) => {
          progress = { ...progress, ...changes };
          Queue.offerUnsafe(queue, M.HarnessProgressed({ id, progress }));
        };
        const finish = (
          error: string | null,
          result: HarnessRunResult | null
        ) => {
          if (finished) return;
          clearInterval(tick);
          finished = true;
          if (result?.finalMarkdown) rawMarkdown = result.finalMarkdown;
          streamStatus =
            error ?? (result?.verified ? 'Candidate passed' : 'Complete');
          Queue.offerUnsafe(
            queue,
            M.HarnessDone({ id, error, result, frame: frame() })
          );
          Queue.endUnsafe(queue);
        };
        const tick = setInterval(() => {
          if (
            finished ||
            (!dirty &&
              Math.floor((performance.now() - start) / 1000) === elapsed)
          )
            return;
          const next = frame();
          elapsed = next.elapsed;
          dirty = false;
          Queue.offerUnsafe(queue, M.AcpChunk({ id, frame: next }));
        }, 80);
        channel.onmessage = event => {
          if (finished) return;
          dirty = true;
          switch (event.type) {
            case 'packing':
              streamStatus = 'Packing context…';
              advance({ stage: 'pack' });
              break;
            case 'packed': {
              const files = event.data.files ?? [];
              streamStatus = 'Packed ' + files.length + ' files';
              advance({
                files: files.length,
                skeletonFiles: files.filter(f => f.mode === 'skeleton').length,
                promptTokens: event.data.promptTokens,
                skeletonTokensSaved: event.data.skeletonTokensSaved,
              });
              break;
            }
            case 'prompting':
              // Each turn streams a fresh candidate patch.
              rawMarkdown = '';
              thought = '';
              streamStatus = `Turn ${event.data.turn}/${event.data.maxTurns} · prompting…`;
              advance({
                stage: 'patch',
                turn: event.data.turn,
                maxTurns: event.data.maxTurns,
              });
              break;
            case 'chunk':
              streamStatus = 'Streaming patch…';
              rawMarkdown += event.data;
              break;
            case 'thought':
              streamStatus = 'Thinking…';
              thought += event.data;
              break;
            case 'applying':
              streamStatus = 'Applying patch in a guarded snapshot…';
              advance({ stage: 'patch', turn: event.data.turn });
              break;
            case 'verifying':
              streamStatus = 'Running ' + event.data.command + '…';
              advance({
                stage: 'verify',
                turn: event.data.turn,
                command: event.data.command,
              });
              break;
            case 'repairing':
              streamStatus =
                'Repairing after ' + event.data.stage + ' failure…';
              advance({
                turn: event.data.turn,
                repairStage: event.data.stage,
                diagnostic: event.data.diagnostic,
              });
              break;
            case 'done':
              streamStatus = event.data.verified
                ? 'Candidate passed'
                : 'Verify failed';
              advance({
                stage: 'done',
                turn: event.data.turns,
                verified: event.data.verified,
              });
              break;
            case 'failed':
              // The IPC result follows with the same error and any candidate.
              failure = event.data || 'Run & Verify failed.';
              streamStatus = failure;
              advance({ stage: 'failed' });
              break;
          }
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            clearInterval(tick);
            channel.onmessage = () => {};
            if (!finished) void cancelOnce(id);
            finished = true;
          })
        );
        void api
          .runHarnessLoop(
            {
              runId: id,
              rootPath: run.rootPath,
              prompt: run.prompt,
              config: run.config,
              modelId: run.modelId || null,
              settings: spec.settings,
              packMode: 'autoCast',
              tokenBudget: null,
              maxFull: null,
              maxSkeleton: null,
              maxTurns: spec.maxTurns,
              verifyCmd: spec.verifyCmd,
              verifyTimeoutSecs: null,
              autoVerify: true,
              keepChanges: false,
              keepFailed: false,
            },
            channel
          )
          .then(result =>
            finish(
              result.success
                ? null
                : result.error || failure || 'Run & Verify failed.',
              result
            )
          )
          .catch(error =>
            finish(errorText(error) || failure || 'Run & Verify failed.', null)
          );
      })
    )
  );
