import { isDemoPath } from '#lib/demo_sentinel';
import { M, type AppMessage, type AppModel, type Run } from '../types';
import {
  agentConfig,
  allAgents,
  closedLoop,
  defaultAgentId,
  taskTimeouts,
  isIdle,
  getProbe,
  idle,
  isNativeFastAgent,
  pickDefaultModelId,
  unique,
} from './domain';
import * as acp from './acp';
import * as cmd from './commands';
import * as results from './results';
import { nextRound, siblingWorktreeContention } from './threads';
import type { Transition } from './AppStore';
import { toneOf, trialId, fileStat, fileKind } from './trial';
import { locate, pendingReplay, repeatStep, stoppedFollowUp } from './steps';
import { holderMessage } from './sheet';

const DEFAULT_MAX_TRIES = 2;
const STOPPING = 'Stopping…';
const verifyCommand = (m: AppModel) => (m.verifyCmd ?? '').trim();
export const autoVerifyOn = (m: AppModel) => m.autoVerify ?? true;
export const maxTurnsOf = (m: AppModel) => m.maxTurns ?? DEFAULT_MAX_TRIES;
/** Permission prompts are on unless the user turned them off. */
export const promptsOn = (m: AppModel) => m.promptPermissions ?? true;
const firstLine = (text: string) =>
  text
    .split('\n')
    .map(line => line.trim())
    .find(Boolean) ?? '';

function start(
  t: Transition,
  operation = 'run',
  source: string | null = null,
  replayIfStale?: string | null
) {
  const m = t.model,
    edit = closedLoop(m) || !!m.task?.pointer;
  const probe = getProbe(m);
  const label =
    probe?.models.find(x => x.id === m.selectedModelId)?.name ||
    probe?.agentName ||
    'ACP';
  const time = Date.now();
  const run: Run = {
    id: trialId(),
    rootPath: m.rootPath,
    target: 'single',
    label,
    config: agentConfig(m, m.selectedAgentId)!,
    modelId: m.selectedModelId,
    prompt:
      source && m.task ? (locate(m.task, source)?.ask ?? '') : m.instructions,
    taskId: m.activeThreadId ?? trialId(),
    ...(m.task ? { generation: m.task.generation } : {}),
    operation,
    source,
    ...(replayIfStale ? { replayIfStale } : {}),
    mode: edit ? 'edit' : 'qa',
    // A question changes nothing, so it has nothing to check.
    verifyCmd: edit ? verifyCommand(m) : '',
    setupCommand: edit ? (m.setupCommand ?? '').trim() : '',
    autoVerify: edit && autoVerifyOn(m),
    ...taskTimeouts(m),
    maxTries: edit ? maxTurnsOf(m) : 1,
    promptPermissions: promptsOn(m),
  };
  if (!source)
    t.patch({
      promptHistory: [
        {
          timestamp: time,
          mode: m.composerMode,
          format: m.editFormat,
          id: String(time),
          instructions: m.instructions,
        },
        ...m.promptHistory.filter(h => h.instructions !== m.instructions),
      ].slice(0, m.promptHistoryLimit),
      ...nextRound(m),
    });
  t.sound('cast');
  t.patch({
    runs: [run],
    menu: null,
    recheck: 'idle',
    instructions: source ? m.instructions : '',
    activeStep: null,
    preparing: null,
    trustPrompt: null,
    harness: acp.trialIdle(),
    view: 'workspace',
    panel: 'compose',
    modal: null,
    reviewError: '',
    singleLabel: label,
    single: { ...idle, streamStatus: 'Preparing a private copy.' },
  });
}

/**
 * The first agent run in a folder waits for the trust notice. The engine
 * keeps the record, so it is asked before anything starts.
 */
function begin(t: Transition) {
  const m = t.model;
  if ((m.trusted ?? []).includes(m.rootPath)) return start(t);
  t.patch({ preparing: 'single', pendingProbe: null, reviewError: '' });
  t.issue(results.CheckTrust.make({ rootPath: m.rootPath, run: true }));
}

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
      // A Connect pressed before any folder was open named its agent. The
      // folder opened since keeps that choice over its own saved one.
      const waiting = rootPath ? m.chosenAgent : null;
      const chosen =
        waiting && agentConfig({ ...m, agents: msg.agents }, waiting)
          ? waiting
          : '';
      const selectedAgentId = chosen || m.selectedAgentId || first?.id || '';
      patch({ agents: msg.agents, discovering: false, selectedAgentId });
      if (chosen)
        patch({ selectedModelId: pickDefaultModelId(getProbe(m, chosen)) });
      if (waiting) patch({ chosenAgent: null });
      // Discovering executables must not launch them when opening a folder.
      // An explicit probe or provider selection starts the ACP handshake.
      break;
    }
    case 'ProbeAcp': {
      if (isDemoPath(rootPath)) break;
      const config = agentConfig(m, msg.id);
      if (!config || busy || m.probing.includes(msg.id)) break;
      if (!rootPath) {
        // Connecting needs a folder. The choice waits for the one opened next.
        patch({ chosenAgent: msg.id });
        return send(M.OpenFolder());
      }
      if (!m.trusted?.includes(rootPath)) {
        patch({
          preparing: 'connect',
          pendingProbe: msg.id,
          modal: null,
          menu: null,
          drawer: null,
          panel: 'compose',
          view: 'workspace',
        });
        issue(results.CheckTrust.make({ rootPath, run: true }));
        break;
      }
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
        chosenAgent: null,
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
      if (!busy) patch({ reviewError: '', trustPrompt: null });
      break;
    case 'RunAgain': {
      if (busy || m.viewing) break;
      if (isDemoPath(rootPath))
        return fail(
          'Only recorded edits replay here. Real agents run in the desktop app.'
        );
      const task = m.task;
      if (task && (!m.instructions.length || pendingReplay(task))) {
        const repeat = repeatStep(task, m.review?.receipt);
        if (repeat) return send(M.RunStep(repeat));
        if (task.last_attempt?.ask && task.pointer)
          return send(M.RunStep({ operation: 'run', source: task.pointer }));
      }
      patch({
        instructions:
          m.instructions ||
          task?.last_attempt?.ask ||
          m.promptHistory[0]?.instructions ||
          '',
      });
      send(M.RunAcpSingle());
      break;
    }
    case 'RunStep': {
      const resumingReplay =
        msg.operation === 'replay' && pendingReplay(m.task)?.id === msg.source;
      if (
        busy ||
        (m.instructions.length && !resumingReplay) ||
        !msg.source ||
        !m.task ||
        !locate(m.task, msg.source)
      )
        break;
      if (isDemoPath(rootPath))
        return fail(
          'Only recorded edits replay here. Real agents run in the desktop app.'
        );
      if (!m.trusted?.includes(rootPath) || !getProbe(m)?.ok)
        return send(M.ConnectAgents());
      if (siblingWorktreeContention(m, rootPath)) return fail(holderMessage(m));
      if (m.viewing)
        patch({
          review: m.storedReview ?? null,
          viewing: null,
          storedReview: null,
        });
      const resume = msg.operation === 'run';
      if (resume) patch({ instructions: m.task.last_attempt?.ask ?? '' });
      start(
        t,
        msg.operation,
        resume ? null : msg.source,
        m.task.last_attempt && msg.operation !== 'replay'
          ? m.task.pointer
          : null
      );
      if (msg.operation === 'replay' && msg.source === m.task.pointer)
        patch({ instructions: stoppedFollowUp(m.task) ?? '' });
      break;
    }
    case 'FollowUpDeferred':
      if (m.task && !m.instructions && runs.some(r => r.id === msg.id))
        patch({ instructions: stoppedFollowUp(m.task) ?? '' });
      break;
    case 'TaskStarted':
      if (
        runs.some(r => r.id === msg.id) &&
        (!m.activeStep || m.activeStep.generation < msg.active.generation)
      )
        patch({
          activeStep: msg.active,
          harness: acp.trialIdle(),
          single: idle,
        });
      break;
    case 'AmendmentSent':
      if (runs.some(r => r.id === msg.id) && m.instructions === msg.text)
        patch({ instructions: '' });
      break;
    case 'RunAcpSingle':
    case 'CopyPrompt':
    case 'PreviewPrompt': {
      if (msg._tag === 'CopyPrompt' && !m.legacyClipboardEnabled) break;
      const live = msg._tag === 'RunAcpSingle';
      patch({ menu: null });
      if (live && m.viewing) return fail('Return to the current step first.');
      if (live && !busy && pendingReplay(m.task)) return send(M.RunAgain());
      if (
        live &&
        runs.length &&
        m.instructions.trim() &&
        !isDemoPath(rootPath)
      ) {
        const step = m.activeStep;
        if (!step || step.checking)
          return fail('Wait for the agent to start or the check to finish.');
        issue(
          acp.Amend.make({
            id: runs[0].id,
            taskId: runs[0].taskId ?? '',
            rootPath,
            expectedGeneration: step.generation,
            stepId: step.step_id,
            text: m.instructions,
          })
        );
        break;
      }
      if (live && isDemoPath(rootPath)) {
        if (runs.length && m.activeStep && m.instructions.trim()) {
          const amended = [...(m.activeStep.amendments ?? []), m.instructions];
          patch({
            activeStep: { ...m.activeStep, amendments: amended },
            instructions: '',
          });
          return notice(
            'Sample only. The amended step starts again from its parent.',
            'info'
          );
        }
        const task = m.task,
          next = task?.pointer ? Number(task.pointer) - 1 : -1;
        const recorded = m.recordings?.[next + 1];
        const ask = recorded && 'ask' in recorded ? recorded.ask : undefined;
        if (
          !busy &&
          task &&
          recorded &&
          typeof ask === 'string' &&
          ask === m.instructions &&
          task.folder_line.epoch === 0 &&
          !task.last_attempt &&
          (!m.review || m.review.receipt.verdict_id === 'passed')
        ) {
          const ordinal = next + 2;
          const step = task.steps.find(s => s.ordinal === ordinal) ?? {
            id: String(ordinal),
            ordinal,
            parent: task.pointer,
            epoch: 0,
            ask,
            amendments: [],
            bundle_id: recorded.receipt.run_id,
            diff_sha256: recorded.receipt.diff_sha256,
            verdict_at_publish: recorded.receipt.verdict_id,
            touched: (recorded.delta ?? []).map(f => ({
              path: f.path,
              kind: fileKind(f),
              ...fileStat(f),
            })),
            state: 'published' as const,
            omitted: 0,
            replayed: [],
          };
          patch({
            task: {
              ...task,
              steps: task.steps.includes(step)
                ? task.steps
                : [...task.steps, step],
              next_ordinal: Math.max(task.next_ordinal, ordinal + 1),
              pointer: step.id,
              redo: [],
              generation: task.generation + 1,
            },
            review: recorded,
            instructions: '',
            reviewError: '',
          });
          break;
        }
        return fail(
          'Only recorded edits replay here. Real agents run in the desktop app.'
        );
      }
      if (busy) return fail('A run is already in progress.');
      if (m.loading) return fail('The repository is loading.');
      if (!rootPath) return send(M.OpenFolder());
      if (live && siblingWorktreeContention(m, rootPath))
        return fail(holderMessage(m));
      if (live && !m.instructions.trim()) {
        patch({ view: 'workspace', panel: 'compose' });
        return fail('Write a goal first.');
      }
      if (live) {
        if (!agentConfig(m, m.selectedAgentId) || !getProbe(m)?.ok)
          return send(M.OpenModal({ modal: 'acp' }));
        patch({ harness: null, single: idle, reviewError: '' });
        begin(t);
        break;
      }
      // Copy and Preview build the legacy prompt from the selected files.
      if (m.contextPending || m.contextBusy)
        return fail('Wait for the file selection to finish loading.');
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
      const action = msg._tag === 'CopyPrompt' ? 'copy' : 'preview';
      patch({ preparing: action });
      issue(
        (action === 'copy' ? cmd.CopyPrompt : cmd.PreviewPrompt).make({ input })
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
      if (msg.action === 'copy') {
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
        send(M.CopyText({ text: msg.prompt }));
      }
      break;
    }
    case 'TrustChecked': {
      const known = m.trusted ?? [];
      patch({
        trusted: msg.trusted
          ? unique([...known, msg.rootPath])
          : known.filter(path => path !== msg.rootPath),
        ...(msg.notice ? { trustNotice: msg.notice } : {}),
      });
      if (
        !msg.run ||
        msg.rootPath !== rootPath ||
        (m.preparing !== 'single' && m.preparing !== 'connect')
      )
        break;
      patch({ preparing: null });
      // No agent starts until the engine holds the acknowledgment.
      if (!msg.trusted) patch({ trustPrompt: rootPath });
      else if (m.preparing === 'connect') {
        patch({ trustPrompt: null, pendingProbe: null });
        if (m.pendingProbe) send(M.ProbeAcp({ id: m.pendingProbe }));
      } else start(t);
      break;
    }
    case 'TrustFolder':
      if (busy || m.trustPrompt !== rootPath) break;
      patch({ preparing: m.pendingProbe ? 'connect' : 'single' });
      issue(results.AcknowledgeTrust.make({ rootPath }));
      break;
    case 'DeclineTrust':
      if (!busy) patch({ trustPrompt: null, pendingProbe: null });
      break;
    case 'AcpChunk': {
      if (!runs.some(r => r.id === msg.id)) break;
      // Stop was pressed: the status says so until the engine answers.
      patch({
        single:
          m.single.streamStatus === STOPPING
            ? { ...msg.frame, streamStatus: STOPPING }
            : msg.frame,
      });
      break;
    }
    case 'CancelAcpRun': {
      const run = runs.find(r => r.id === msg.id);
      if (!run) break;
      if (isDemoPath(run.rootPath)) {
        // The sample shows a frozen frame. Stop closes it.
        patch({
          runs: [],
          activeStep: null,
          harness: null,
          single: idle,
          ...(m.task && m.activeStep
            ? {
                task: {
                  ...m.task,
                  steps: m.task.steps.filter(s => s.state !== 'running'),
                  next_ordinal: m.task.next_ordinal - 1,
                },
              }
            : {}),
        });
        return notice('Sample: the frame is closed. Nothing ran here.', 'info');
      }
      // The run stays on screen until the engine answers with its receipt.
      for (const asked of m.harness?.permissions ?? [])
        issue(
          acp.AnswerPermission.make({
            requestId: asked.requestId,
            allow: false,
          })
        );
      issue(acp.CancelAcpRun.make({ id: run.id }));
      patch({
        single: { ...m.single, streamStatus: STOPPING },
        ...(m.harness ? { harness: { ...m.harness, permissions: [] } } : {}),
      });
      break;
    }
    case 'TrialProgressed':
      if (runs.some(r => r.id === msg.id))
        patch({
          harness: {
            ...msg.progress,
            // The model owns the queue: answered prompts must not come back.
            permissions: m.harness?.permissions ?? [],
          },
        });
      break;
    case 'PermissionAsked': {
      if (!runs.some(r => r.id === msg.id)) break;
      const progress = m.harness ?? acp.trialIdle();
      patch({
        harness: {
          ...progress,
          permissions: [
            ...progress.permissions,
            { requestId: msg.requestId, title: msg.title },
          ],
        },
      });
      notice('The agent is asking for permission.', 'info');
      break;
    }
    case 'AnswerPermission': {
      const asked = m.harness?.permissions[0];
      if (!asked || !m.harness) break;
      issue(
        acp.AnswerPermission.make({
          requestId: asked.requestId,
          allow: msg.allow,
        })
      );
      patch({
        harness: {
          ...m.harness,
          permissions: m.harness.permissions.slice(1),
        },
      });
      break;
    }
    case 'TrialDone': {
      const run = runs.find(r => r.id === msg.id);
      if (!run) break;
      const receipt = msg.receipt;
      patch({
        runs: runs.filter(x => x.id !== run.id),
        single: msg.frame,
        harness: null,
        activeStep: null,
      });
      if (!receipt) {
        const error = msg.error || 'The run failed.';
        patch({
          reviewError: error,
          instructions: m.instructions || (run.source ? '' : run.prompt),
        });
        if (run.taskId)
          issue(results.OpenTask.make({ owner: run.taskId, rootPath, error }));
        return notice(firstLine(error), 'error');
      }
      const task = msg.task ?? m.task;
      const step = task && !task.last_attempt ? task.pointer : null;
      patch({
        task: task ?? null,
        review: {
          ...results.freshReview(
            receipt,
            msg.files,
            msg.frame.rawMarkdown.trim()
          ),
          delta: msg.delta ?? msg.files,
        },
        ...(step
          ? { marks: { ...m.marks, [step]: receipt.verdict_sentence } }
          : {}),
        instructions:
          m.instructions ||
          (['no_change', 'refused'].includes(receipt.verdict_id) &&
          !(
            receipt.verdict_id === 'no_change' &&
            task &&
            repeatStep(task, receipt)
          )
            ? (task?.last_attempt?.ask ?? run.prompt)
            : ''),
        reviewError: '',
        view: 'workspace',
        modal: null,
        drawer: null,
      });
      const tone = toneOf(receipt);
      notice(
        receipt.verdict_sentence,
        tone === 'good' ? 'success' : tone === 'bad' ? 'error' : 'warning'
      );
      if (receipt.green) sound('victory');
      break;
    }
    case 'SetVerifyCmd':
      if (!busy) patch({ verifyCmd: msg.value });
      break;
    case 'ResetVerifyCmd':
      // Back to what the engine detects for this folder.
      if (busy || !rootPath || isDemoPath(rootPath)) break;
      patch({ verifyCmd: '' });
      issue(cmd.DetectCheck.make({ rootPath }));
      break;
    case 'ToggleAutoVerify':
      if (!busy) patch({ autoVerify: !autoVerifyOn(m) });
      break;
    case 'SetMaxTurns':
      if (!busy) patch({ maxTurns: msg.value === 1 ? 1 : DEFAULT_MAX_TRIES });
      break;
    case 'TogglePermissionPrompts':
      if (!busy) patch({ promptPermissions: !promptsOn(m) });
      break;
  }
}
