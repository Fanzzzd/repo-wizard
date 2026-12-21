import { Channel, isTauri } from '@tauri-apps/api/core';
import { Effect, Queue, Schema as S, Stream } from 'effect';
import { Command, Component, Subscription } from 'effect/ui';
import { errorText } from '#lib/errorHandler';
import * as api from '../../services/tauriApi';
import type { TrialEvent, TrialFile, TrialReceipt } from '../../types';
import {
  Agent,
  M,
  type AppMessage,
  type Run,
  type TrialProgress,
} from '../types';
import * as check from '../terminal/check';
import { task } from './commands';
import { engineError } from './trial';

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
        return api.probeAcpAgent(config, rootPath);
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

const STOP_RETRY_MS = 250;
const STOP_RETRIES = 40;
/** Runs whose receipt or error already arrived. A stop for them is a no-op. */
const settled = new Set<string>();
// Explicit cancellation and unmount may close the same turn in the same flush.
const cancellations = new Map<string, Promise<boolean>>();
/**
 * Asks the engine to stop a trial. The engine registers a run a moment after
 * the request leaves, so an early Stop retries until the run is known or over.
 */
function cancelOnce(id: string) {
  if (!api.hasTauriIpc()) return Promise.resolve(false);
  const existing = cancellations.get(id);
  if (existing) return existing;
  const request = (async () => {
    for (let i = 0; i < STOP_RETRIES && !settled.has(id); i++) {
      if (await api.cancelTrial(id).catch(() => false)) return true;
      await new Promise(resolve => setTimeout(resolve, STOP_RETRY_MS));
    }
    return false;
  })().finally(() => cancellations.delete(id));
  cancellations.set(id, request);
  return request;
}
export const CancelAcpRun = Command.make(
  'CancelAcpRun',
  { args: { id: S.String } },
  ({ id }) =>
    Effect.promise(() => cancelOnce(id)).pipe(Effect.as(Component.noop))
);

/** Sends the user's answer to a permission the agent is waiting on. */
export const AnswerPermission = Command.make(
  'AnswerPermission',
  { args: { requestId: S.String, allow: S.Boolean } },
  ({ requestId, allow }) =>
    Effect.promise(() =>
      api.answerTrialPermission(requestId, allow).catch(() => false)
    ).pipe(Effect.as(Component.noop))
);

export const trialIdle = (): TrialProgress => ({
  steps: [],
  pinned: null,
  permissions: [],
  checking: false,
});

/** The request the engine receives. Empty optional text is sent as absent. */
export const trialRequest = (run: Run) => ({
  runId: run.id,
  rootPath: run.rootPath,
  config: run.config,
  prompt: run.prompt,
  modelId: run.modelId || null,
  // With the switch off no command is sent, so nothing runs.
  verifyCmd: run.autoVerify ? run.verifyCmd.trim() || null : null,
  setupCommand: run.autoVerify ? run.setupCommand.trim() || null : null,
  autoVerify: run.autoVerify,
  promptPermissions: run.promptPermissions,
  maxTries: run.maxTries,
  agentTimeoutSecs: run.agentTimeoutSecs,
  checkTimeoutSecs: run.checkTimeoutSecs,
});

// The run ID is immutable. Switching tabs or typing keeps the same stream alive.
// Removing it from the model closes the scope, which stops the native trial.
// Step and permission events are rare and go out at once. Text deltas are
// coalesced into frames on an 80 ms tick.
export const liveTurn = (run: Run) =>
  Subscription.make('acp', run.id, id =>
    Stream.callback<AppMessage>(
      Effect.fnUntraced(function* (queue) {
        // A channel needs the desktop bridge. Without it nothing can run.
        const channel = api.hasTauriIpc() ? new Channel<TrialEvent>() : null;
        const start = performance.now();
        let rawMarkdown = '',
          thought = '',
          streamStatus = 'Preparing a private copy.',
          dirty = true,
          elapsed = 0,
          finished = false,
          transcript = false;
        let progress = trialIdle();
        const frame = () => ({
          rawMarkdown,
          thought,
          streamStatus,
          elapsed: Math.floor((performance.now() - start) / 1000),
        });
        const advance = (changes: Partial<TrialProgress>) => {
          progress = { ...progress, ...changes };
          Queue.offerUnsafe(queue, M.TrialProgressed({ id, progress }));
        };
        const finish = (
          error: string | null,
          receipt: TrialReceipt | null,
          files: TrialFile[] = []
        ) => {
          if (finished) return;
          clearInterval(tick);
          finished = true;
          settled.add(id);
          if (receipt && transcript) check.end(id, receipt.exit_code);
          streamStatus = error ?? receipt?.verdict_sentence ?? 'Complete';
          Queue.offerUnsafe(
            queue,
            M.TrialDone({ id, error, receipt, files, frame: frame() })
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
        const openTranscript = (command: string) => {
          transcript = true;
          check.begin(id, command);
        };
        const receive = (event: TrialEvent) => {
          if (finished) return;
          dirty = true;
          switch (event.type) {
            case 'pinned':
              advance({ pinned: event.data });
              break;
            case 'step': {
              streamStatus = event.data;
              // Each attempt streams a fresh answer.
              if (event.data.startsWith('Agent attempt')) {
                rawMarkdown = '';
                thought = '';
              }
              const setup = event.data.startsWith('Setup in');
              if (setup || event.data.startsWith('Check in'))
                openTranscript(
                  (setup ? run.setupCommand : progress.pinned?.command) ||
                    'check'
                );
              advance({
                steps: [...progress.steps, event.data],
                checking: false,
              });
              break;
            }
            case 'check':
              if (!transcript)
                openTranscript(progress.pinned?.command || 'check');
              check.write(id, event.data);
              if (!progress.checking) advance({ checking: true });
              break;
            case 'permission':
              Queue.offerUnsafe(
                queue,
                M.PermissionAsked({
                  id,
                  requestId: event.data.request_id,
                  title: event.data.title,
                })
              );
              break;
            case 'agent': {
              const agent = event.data;
              if (agent.type === 'textDelta') rawMarkdown += agent.data;
              else if (agent.type === 'thoughtDelta') thought += agent.data;
              else if (agent.type === 'status') streamStatus = agent.data;
              else if (agent.type === 'error')
                streamStatus = agent.data || 'The agent reported an error.';
              else if (typeof agent.data?.fullText === 'string')
                rawMarkdown = agent.data.fullText || rawMarkdown;
              break;
            }
          }
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            clearInterval(tick);
            if (channel) channel.onmessage = () => {};
            if (!finished) void cancelOnce(id);
            finished = true;
          })
        );
        if (!channel)
          return finish('Open Repo Wizard on desktop to run an agent.', null);
        channel.onmessage = receive;
        settled.delete(id);
        const req = trialRequest(run);
        void (
          run.refineOf
            ? api.refineTrial(req, run.refineOf, channel)
            : api.runTrial(req, channel)
        )
          .then(async receipt => {
            // The diff text comes from the engine's own copy of the change.
            const files = receipt.operations.length
              ? await api.trialFiles(run.rootPath, receipt.run_id)
              : [];
            finish(null, receipt, files);
          })
          .catch(error =>
            finish(engineError(error) || 'The run failed.', null)
          );
      })
    )
  );
