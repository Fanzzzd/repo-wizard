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
import {
  canAccept,
  isApplied,
  sampleRefineReason,
  toneOf,
  trialId,
} from './trial';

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

/** The unaccepted result a typed follow-up would continue from. */
const refineTarget = (m: AppModel) =>
  m.review &&
  !m.review.sample &&
  canAccept(m.review.receipt) &&
  (m.refine ?? '').trim()
    ? m.review.receipt.run_id
    : null;

/** Starts the trial. Every guard has passed and the folder is trusted. */
function start(t: Transition, refineOf: string | null) {
  const m = t.model,
    edit = closedLoop(m) || !!refineOf;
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
    prompt: (refineOf ? (m.refine ?? '') : m.instructions).trim(),
    mode: edit ? 'edit' : 'qa',
    // A question changes nothing, so it has nothing to check.
    verifyCmd: edit ? verifyCommand(m) : '',
    setupCommand: edit ? (m.setupCommand ?? '').trim() : '',
    autoVerify: edit && autoVerifyOn(m),
    ...taskTimeouts(m),
    maxTries: edit ? maxTurnsOf(m) : 1,
    promptPermissions: promptsOn(m),
    refineOf,
  };
  if (!refineOf)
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
function begin(t: Transition, refineOf: string | null) {
  const m = t.model;
  if ((m.trusted ?? []).includes(m.rootPath)) return start(t, refineOf);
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
      const selectedAgentId = m.selectedAgentId || first?.id || '';
      patch({ agents: msg.agents, discovering: false, selectedAgentId });
      // Discovering executables must not launch them when opening a folder.
      // An explicit probe or provider selection starts the ACP handshake.
      break;
    }
    case 'ProbeAcp': {
      if (isDemoPath(rootPath)) break;
      const config = agentConfig(m, msg.id);
      if (!config || busy || m.probing.includes(msg.id)) break;
      if (!rootPath) return send(M.OpenFolder());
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
      if (busy) break;
      if (m.review) {
        // Back to the draft: the result is closed and the goal stays. An
        // applied change is settled with Done or Undo instead.
        if (!isApplied(m.review.receipt)) send(M.DiscardTrial());
        break;
      }
      patch({
        harness: null,
        single: idle,
        reviewError: '',
        trustPrompt: null,
      });
      break;
    case 'RunAgain': {
      if (busy) return fail('A run is already in progress.');
      const session = m.review;
      if (!session) {
        patch({ harness: null, single: idle, reviewError: '' });
        send(M.RunAcpSingle());
        break;
      }
      // A result is replaced, never stacked. Written files stay: the user
      // settles those with Undo or Done first.
      if (isApplied(session.receipt))
        return fail('Undo or finish the applied change first.');
      if (session.sample) {
        patch({ review: null, harness: null, single: idle });
        send(M.RunAcpSingle());
        break;
      }
      patch({ reviewBusy: true, reviewError: '' });
      issue(
        results.Dismiss.make({
          owner: m.activeThreadId ?? '',
          rootPath,
          trialId: session.receipt.run_id,
          applied: false,
          rerun: true,
        })
      );
      break;
    }
    case 'RefineTrial': {
      const session = m.review;
      if (!session || busy) break;
      if (session.sample) return fail(sampleRefineReason);
      if (!canAccept(session.receipt))
        return fail('Only a change that is not yet accepted can be refined.');
      if (!(m.refine ?? '').trim()) return fail('Write a follow-up first.');
      if (siblingWorktreeContention(m, rootPath))
        return fail('Another task is working in this folder.');
      if (!agentConfig(m, m.selectedAgentId) || !getProbe(m)?.ok)
        return send(M.OpenModal({ modal: 'acp' }));
      begin(t, session.receipt.run_id);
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
      if (!rootPath) return send(M.OpenFolder());
      if (live && m.review) {
        patch({ view: 'workspace' });
        return fail('Accept or discard the current change first.');
      }
      if (live && siblingWorktreeContention(m, rootPath))
        return fail('Another task is working in this folder.');
      if (live && !m.instructions.trim()) {
        patch({ view: 'workspace', panel: 'compose' });
        return fail('Write a goal first.');
      }
      if (live) {
        if (!agentConfig(m, m.selectedAgentId) || !getProbe(m)?.ok)
          return send(M.OpenModal({ modal: 'acp' }));
        patch({ harness: null, single: idle, reviewError: '' });
        begin(t, null);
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
      } else start(t, refineTarget(t.model));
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
        patch({ runs: [], harness: null, single: idle });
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
      const prior = m.review,
        receipt = msg.receipt;
      patch({
        runs: runs.filter(x => x.id !== run.id),
        single: msg.frame,
        harness: null,
      });
      if (!receipt) {
        // The engine could not start or finish. Its sentence says why.
        const error = msg.error || 'The run failed.';
        if (prior) {
          patch({ review: { ...prior, error } });
          send(M.RecheckTrial());
        } else patch({ reviewError: error });
        return notice(firstLine(error), 'error');
      }
      if (prior && run.refineOf && receipt.verdict_id === 'run_stopped') {
        // A stopped follow-up changes nothing: the earlier result stands.
        issue(
          results.Forget.make({
            rootPath: run.rootPath,
            trialId: receipt.run_id,
          })
        );
        patch({
          review: {
            ...prior,
            error:
              receipt.verdict_sentence + ' The earlier result is unchanged.',
          },
        });
        return fail('Refine stopped. The earlier result is unchanged.');
      }
      if (prior && run.refineOf)
        issue(
          results.Forget.make({
            rootPath: run.rootPath,
            trialId: prior.receipt.run_id,
          })
        );
      patch({
        review: results.freshReview(
          receipt,
          msg.files,
          msg.frame.rawMarkdown.trim()
        ),
        refine: '',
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
