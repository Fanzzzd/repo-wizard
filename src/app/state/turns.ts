import { isDemoPath } from '#lib/demo_sentinel';
import type { HarnessRunResult } from '../../types';
import {
  M,
  type AppMessage,
  type AppModel,
  type HarnessProgress,
  type HarnessVerification,
  type Run,
} from '../types';
import {
  agentConfig,
  allAgents,
  checkBusy,
  closedLoop,
  defaultAgentId,
  isIdle,
  getProbe,
  idle,
  isNativeFastAgent,
  pickDefaultModelId,
  reviewCounts,
} from './domain';
import * as acp from './acp';
import * as cmd from './commands';
import * as review from './review';
import { nextRound, siblingWorktreeContention } from './threads';
import type { Transition } from './AppStore';

const DEFAULT_MAX_TURNS = 2;
const verifyCommand = (m: AppModel) => (m.verifyCmd ?? '').trim();
export const autoVerifyOn = (m: AppModel) => m.autoVerify ?? true;
export const maxTurnsOf = (m: AppModel) => m.maxTurns ?? DEFAULT_MAX_TURNS;

const COMPACT_LINES = 40,
  COMPACT_CHARS = 2400;
/** Keep the tail of the check log, where test runners print failures. */
export function compactVerifyOutput(raw: string | null | undefined) {
  const text = (raw ?? '').replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
  const tail = text.split('\n').slice(-COMPACT_LINES).join('\n');
  return tail.length > COMPACT_CHARS ? '…' + tail.slice(-COMPACT_CHARS) : tail;
}
/**
 * The run's facts as the card states them. `checked` is true only when the
 * loop executed a check, so a run without a command stays unchecked.
 */
function verification(
  r: HarnessRunResult,
  progress: HarnessProgress,
  time: number
): HarnessVerification {
  const checked = r.verifyOutput !== null && r.verifyOutput !== undefined;
  return {
    verified: checked && r.verified,
    // The result wins over the command shown before the run.
    verifyCmd: r.verifyCmd ?? '',
    verifyMs: r.verifyMs,
    turns: r.turns,
    promptTokens: r.promptTokens,
    skeletonTokensSaved: r.skeletonTokensSaved,
    compactOutput:
      checked && !r.verified
        ? compactVerifyOutput(r.verifyOutput) ||
          progress.diagnostic ||
          r.error ||
          ''
        : '',
    checked,
    settledAt: time,
    packed: progress.packed,
    maxTurns: progress.maxTurns,
  };
}
/** The frozen loop reports a reply without edits as a failed apply. */
const NO_EDIT = /No edits parsed|No operations in proposal/;
const firstLine = (text: string) =>
  text
    .split('\n')
    .map(line => line.trim())
    .find(Boolean) ?? '';

export function updateTurn(t: Transition, msg: AppMessage) {
  const { model: m, patch, send, issue, notice, sound } = t;
  const { rootPath, runs, serial } = m;
  const busy = !isIdle(m);
  const fail = (title: string) => notice(title, 'warning');
  switch (msg._tag) {
    case 'DiscoverAcp':
      if (isDemoPath(rootPath)) break;
      if (!m.discovering) {
        patch({ discovering: true });
        issue(acp.DiscoverAcp.make());
      }
      break;
    case 'Discovered': {
      const first = msg.agents.find(isNativeFastAgent);
      const selectedAgentId = m.selectedAgentId || first?.id || '';
      patch({ agents: msg.agents, discovering: false, selectedAgentId });
      // Discovering executables must not launch them when opening a folder.
      // An explicit probe or provider selection starts the ACP handshake.
      break;
    }
    case 'ProbeAcp': {
      if (isDemoPath(rootPath)) break;
      const config = agentConfig(m, msg.id);
      if (!config || m.probing.includes(msg.id)) break;
      patch({ probing: [...m.probing, msg.id] });
      issue(
        acp.ProbeAcp.make({ config, rootPath, version: m.workspaceVersion })
      );
      break;
    }
    case 'ConnectAgents': {
      // One explicit press starts the agent the task needs.
      if (isDemoPath(rootPath)) break;
      if (busy) return fail('Wait for the current run to finish.');
      const base = defaultAgentId(m);
      if (!base) {
        send(M.OpenModal({ modal: 'acp' }));
        break;
      }
      if (base !== m.selectedAgentId)
        patch({
          selectedAgentId: base,
          selectedModelId: pickDefaultModelId(getProbe(m, base)),
        });
      if (!getProbe(m, base)?.ok) send(M.ProbeAcp({ id: base }));
      break;
    }
    case 'Probed': {
      if (!m.probing.includes(msg.id)) break;
      if (msg.version !== m.workspaceVersion) break;
      const { probe, id } = msg;
      patch({
        probes: [...m.probes.filter(([k]) => k !== id), [id, probe]],
        probing: m.probing.filter(k => k !== id),
      });
      if (m.preparing) break;
      if (id === m.selectedAgentId)
        patch({
          selectedModelId: probe.models.some(x => x.id === m.selectedModelId)
            ? m.selectedModelId
            : pickDefaultModelId(probe),
        });
      if (!probe.ok) notice(probe.error || 'Agent did not respond', 'error');
      break;
    }
    case 'SelectAgent':
      if (busy) return fail('Wait for the current run to finish.');
      patch({
        selectedAgentId: msg.id,
        selectedModelId: pickDefaultModelId(getProbe(m, msg.id)),
      });
      if (!getProbe(m, msg.id)?.ok) send(M.ProbeAcp({ id: msg.id }));
      break;
    case 'SelectModel':
      if (!busy) patch({ selectedModelId: msg.id });
      break;
    case 'AddAgent': {
      const args =
        m.customCommand
          .match(/"[^"]*"|'[^']*'|\S+/g)
          ?.map(s => s.replace(/^(['"])(.*)\1$/, '$2')) ?? [];
      const command = args.shift(),
        name = m.customName.trim();
      if (!command || !name) return fail('Enter a name and executable.');
      let id = 'custom-' + serial + '-' + name;
      while (allAgents(m).some(x => x.id === id)) id += '-new';
      patch({
        customAcpAgents: [
          ...m.customAcpAgents.filter(a => a.id !== id),
          { name, id, command, args },
        ],
        customName: '',
        customCommand: '',
      });
      break;
    }
    case 'RemoveAgent': {
      if (busy) return fail('Wait for the current run to finish.');
      const id = msg.id;
      patch({
        customAcpAgents: m.customAcpAgents.filter(c => c.id !== id),
        probes: m.probes.filter(([k]) => k !== id),
        probing: m.probing.filter(k => k !== id),
      });
      if (m.selectedAgentId === id)
        send(M.SelectAgent({ id: m.agents.find(isNativeFastAgent)?.id ?? '' }));
      break;
    }
    case 'AskQuestion':
      // The one way into Ask: it switches the task to a question and runs it.
      if (busy || m.review || m.taskMode === 'clipboard') break;
      patch({ composerMode: 'qa', taskMode: 'ask', menu: null });
      send(M.RunAcpSingle());
      break;
    case 'EditGoal':
      // Back to the draft after a run that made no change or stopped.
      if (busy || m.review) break;
      patch({
        harness: null,
        single: idle,
        reviewError: '',
      });
      break;
    case 'RunAgain': {
      if (busy) return fail('A run is already in progress.');
      const session = m.review;
      if (!session) {
        patch({ harness: null, single: idle });
        send(M.RunAcpSingle());
        break;
      }
      // A staged change is replaced, never stacked. Written files stay: the
      // user settles those with Undo or Done first.
      if (reviewCounts(session).applied)
        return fail('Undo or finish the applied change first.');
      if (checkBusy(m)) return fail('Wait for the check to finish.');
      if (isDemoPath(rootPath))
        return fail('Sample: recorded result. Nothing ran here.');
      patch({ reviewBusy: true, reviewError: '', rerunAfterDiscard: true });
      issue(review.FinishReview.make({ backupId: session.backupId }));
      break;
    }
    case 'RunAcpSingle':
    case 'CopyPrompt':
    case 'PreviewPrompt': {
      if (msg._tag === 'CopyPrompt' && !m.legacyClipboardEnabled) break;
      const live = msg._tag === 'RunAcpSingle';
      patch({ menu: null });
      if (live && isDemoPath(rootPath)) {
        // Nothing executes in the browser. Run shows the recording, at once.
        if (busy || m.review)
          return fail('Sample: recorded result. Nothing ran here.');
        if (m.taskMode !== 'single')
          return fail('Sample: questions run in the desktop app.');
        patch({
          reviewBusy: true,
          reviewError: '',
          view: 'workspace',
          ...nextRound(m),
        });
        issue(cmd.SampleRun.make({ instructions: m.instructions }));
        break;
      }
      if (busy) return fail('A run is already in progress.');
      if (m.loading) return fail('The repository is loading.');
      const loop = live && closedLoop(m);
      if (!rootPath) return send(M.OpenFolder());
      if (live && (m.reviewBusy || m.review)) {
        patch({ view: 'workspace' });
        return fail('Accept or discard the current change first.');
      }
      if (live && siblingWorktreeContention(m, rootPath))
        return fail('Another task is working in this folder.');
      if (live && checkBusy(m)) return fail('Wait for the check to finish.');
      if (live && !m.instructions.trim()) {
        patch({ view: 'workspace', panel: 'compose' });
        return fail('Write a goal first.');
      }
      // The closed loop packs its own context, so selection state is irrelevant.
      if (!loop && (m.contextPending || m.contextBusy))
        return fail('Wait for the file selection to finish loading.');
      if (live && (!agentConfig(m, m.selectedAgentId) || !getProbe(m)?.ok))
        return send(M.OpenModal({ modal: 'acp' }));
      if (live)
        patch({
          pendingVerification: null,
          harness: null,
          single: idle,
          reviewError: '',
          ...nextRound(m),
        });
      if (loop) {
        patch({ preparing: 'harness' });
        issue(cmd.RunHarness.make({ prompt: m.instructions }));
        break;
      }
      const input = {
        rootPath,
        fileTree: m.fileTree,
        files: m.context,
        instructions: m.instructions,
        composerMode: m.composerMode,
        customSystemPrompt: m.customSystemPrompt,
        editFormat: m.editFormat,
        uShapedOrdering: m.uShapedOrdering,
        metaPrompts: m.metaPrompts,
        enabledMetaPromptIds: m.enabledMetaPromptIds,
      };
      const action = live
        ? 'single'
        : msg._tag === 'CopyPrompt'
          ? 'copy'
          : 'preview';
      patch({ preparing: action });
      issue(
        {
          single: cmd.RunAcpSingle,
          copy: cmd.CopyPrompt,
          preview: cmd.PreviewPrompt,
        }[action].make({ input })
      );
      break;
    }
    case 'Prepared': {
      if (m.preparing !== msg.action) break;
      patch({ preparing: null });
      if (msg.action === 'copy' && !m.legacyClipboardEnabled) break;
      if (msg.action === 'preview') {
        patch({ preview: msg.prompt, modal: 'preview' });
        break;
      }
      if (m.instructions.trim())
        patch({
          promptHistory: [
            {
              timestamp: msg.time,
              mode: m.composerMode,
              format: m.editFormat,
              id: String(msg.time),
              instructions: m.instructions,
            },
            ...m.promptHistory.filter(h => h.instructions !== m.instructions),
          ].slice(0, m.promptHistoryLimit),
        });
      if (msg.action === 'copy') return send(M.CopyText({ text: msg.prompt }));
      if (siblingWorktreeContention(m, rootPath))
        return fail('Another task is working in this folder.');
      sound('cast');
      const loop = msg.action === 'harness';
      const label =
        getProbe(m)?.models.find(x => x.id === m.selectedModelId)?.name ||
        getProbe(m)?.agentName ||
        'ACP';
      const run: Run = {
        id: 'rw-' + msg.time + '-' + serial + '-single',
        rootPath,
        target: 'single',
        label,
        config: agentConfig(m, m.selectedAgentId)!,
        modelId: m.selectedModelId,
        prompt: msg.prompt,
        mode: loop ? 'edit' : m.composerMode,
        ...(loop
          ? {
              harness: {
                verifyCmd: verifyCommand(m),
                autoVerify: autoVerifyOn(m),
                maxTurns: maxTurnsOf(m),
                settings: {
                  respectGitignore: m.respectGitignore,
                  customIgnorePatterns: m.customIgnorePatterns,
                },
              },
            }
          : {}),
      };
      patch({
        runs: [run],
        harness: loop ? acp.harnessIdle(maxTurnsOf(m)) : null,
        pendingVerification: null,
        view: 'workspace',
        panel: 'compose',
        modal: null,
        singleLabel: label,
        single: { ...idle, streamStatus: 'Connecting…' },
      });
      break;
    }
    case 'AcpChunk':
    case 'AcpDone':
    case 'CancelAcpRun': {
      const run = runs.find(r => r.id === msg.id);
      if (!run) break;
      const cancel = msg._tag === 'CancelAcpRun',
        done = msg._tag !== 'AcpChunk';
      if (cancel) issue(acp.CancelAcpRun.make({ id: run.id }));
      if (cancel) patch({ pendingVerification: null });
      if (cancel && run.harness && m.harness)
        patch({ harness: { ...m.harness, stage: 'canceled' } });
      if (done) patch({ runs: runs.filter(r => r.id !== run.id) });
      patch({
        single: cancel ? { ...idle, streamStatus: 'Canceled' } : msg.frame,
      });
      if (msg._tag === 'AcpDone') {
        if (msg.error) {
          // A stopped question shows the same Failed card as a stopped edit.
          patch({
            harness: {
              ...acp.harnessIdle(1),
              stage: 'failed',
              diagnostic: msg.error,
            },
          });
          return notice(firstLine(msg.error), 'error');
        }
        if (run.mode === 'edit') send(M.ReviewAgentResponse());
        else notice('Answer ready');
      }
      break;
    }
    case 'SetVerifyCmd':
      if (!busy) patch({ verifyCmd: msg.value });
      break;
    case 'ResetVerifyCmd':
      // Back to what detection finds for this folder.
      if (busy || !rootPath || isDemoPath(rootPath)) break;
      patch({ verifyCmd: '', workspaceVersion: serial });
      issue(cmd.DetectVerify.make({ rootPath, version: serial }));
      break;
    case 'ToggleAutoVerify':
      if (!busy) patch({ autoVerify: !autoVerifyOn(m) });
      break;
    case 'SetMaxTurns':
      if (!busy) patch({ maxTurns: msg.value === 1 ? 1 : DEFAULT_MAX_TURNS });
      break;
    case 'HarnessProgressed':
      if (runs.some(r => r.id === msg.id && r.harness))
        patch({ harness: msg.progress });
      break;
    case 'HarnessDone': {
      const run = runs.find(r => r.id === msg.id && r.harness);
      if (!run) break;
      const r = msg.result,
        progress = m.harness ?? acp.harnessIdle(run.harness!.maxTurns);
      patch({ runs: runs.filter(x => x.id !== run.id), single: msg.frame });
      // A failed run is restored natively. Only a change that can be staged
      // survives: operations, or a finished reply that still needs parsing.
      const candidate =
        !!r &&
        (r.operations.length > 0 || (r.success && !!r.finalMarkdown.trim()));
      if (!r || !candidate) {
        const error = msg.error || r?.error || '';
        const empty = !!r && (!error || NO_EDIT.test(error));
        patch({
          harness: {
            ...progress,
            stage: empty ? 'empty' : 'failed',
            diagnostic: empty ? '' : error || 'The run failed.',
          },
          pendingVerification: null,
        });
        return empty
          ? notice('No change was made.', 'info')
          : notice(firstLine(error) || 'The run failed.', 'error');
      }
      const summary = verification(r, progress, Date.now());
      patch({
        harness: {
          ...progress,
          stage: 'done',
          turn: r.turns,
          verified: summary.verified,
          command: summary.verifyCmd,
        },
        pendingVerification: summary,
      });
      // Another task took the folder during the run. The change cannot be
      // staged there, so the run is reported as stopped, never as ready.
      if (
        siblingWorktreeContention(t.model, run.rootPath, t.model.activeThreadId)
      ) {
        patch({
          harness: {
            ...progress,
            stage: 'failed',
            diagnostic:
              'Another task is working in this folder. The change was not kept.',
          },
          pendingVerification: null,
        });
        return fail('Another task is working in this folder.');
      }
      patch({ reviewBusy: true });
      if (summary.verified) sound('victory');
      issue(
        r.operations.length
          ? review.StartReviewFromOps.make({
              rootPath: run.rootPath,
              items: r.operations.map(operation => ({
                operation,
                sourceModel: run.label,
              })),
            })
          : review.StartReviewFromMarkdown.make({
              rootPath: run.rootPath,
              markdown: r.finalMarkdown,
              sourceModel: run.label,
            })
      );
      break;
    }
  }
}
