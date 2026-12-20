import { isDemoPath } from '#lib/demo_sentinel';
import type { HarnessRunResult } from '../../types';
import {
  M,
  Confirmation,
  slots,
  type SubmittedComparison,
  type AppMessage,
  type AppModel,
  type ArenaContestantState,
  type HarnessVerification,
  type Run,
} from '../types';
import {
  agentConfig,
  allAgents,
  autoPick,
  bindDuel,
  contestant,
  comparisonFiles,
  defaultAgentId,
  duplicateTargets,
  harnessArmed,
  isIdle,
  resolvePair,
  validChoices,
  getOperationTargetPath,
  getProbe,
  idle,
  isNativeFastAgent,
  pickDefaultModelId,
} from './domain';
import * as acp from './acp';
import * as cmd from './commands';
import * as review from './review';
import { siblingWorktreeContention } from './threads';
import type { Transition } from './AppStore';

const DEFAULT_MAX_TURNS = 2;
const verifyCommand = (m: AppModel) => (m.verifyCmd ?? '').trim();
export const autoVerifyOn = (m: AppModel) => m.autoVerify ?? true;
export const maxTurnsOf = (m: AppModel) => m.maxTurns ?? DEFAULT_MAX_TURNS;
export { harnessArmed } from './domain';

const COMPACT_LINES = 40,
  COMPACT_CHARS = 2400;
/** Keep the tail of the verify log, where test runners print failures. */
function compactVerifyOutput(raw: string | null | undefined) {
  const text = (raw ?? '').replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
  const tail = text.split('\n').slice(-COMPACT_LINES).join('\n');
  return tail.length > COMPACT_CHARS ? '…' + tail.slice(-COMPACT_CHARS) : tail;
}
function verification(
  r: HarnessRunResult,
  fallbackCmd: string,
  diagnostic: string
): HarnessVerification {
  return {
    verified: r.verified,
    verifyCmd: r.verifyCmd || fallbackCmd,
    verifyMs: r.verifyMs,
    turns: r.turns,
    promptTokens: r.promptTokens,
    skeletonTokensSaved: r.skeletonTokensSaved,
    compactOutput: r.verified
      ? ''
      : compactVerifyOutput(r.verifyOutput) || diagnostic || r.error || '',
  };
}

export function updateTurn(t: Transition, msg: AppMessage, confirmed = false) {
  const { model: m, patch, send, issue, notice, sound } = t;
  const { rootPath, contestants, runs, serial } = m;
  const busy = !isIdle(m);
  const comparison = m.submittedComparison;
  const updateDraft = (id: string, changes: Partial<ArenaContestantState>) =>
    patch({
      contestants: contestants.map(c =>
        c.id === id ? { ...c, ...changes } : c
      ),
    });
  function updateSlot(id: string, changes: Partial<ArenaContestantState>) {
    const submitted = t.model.submittedComparison;
    if (!submitted) return;
    patch({
      submittedComparison: {
        ...submitted,
        slots: submitted.slots.map(c =>
          c.id === id ? { ...c, ...changes } : c
        ),
      },
    });
  }
  function focus(
    path: string | null,
    requested: AppModel['arenaCompareModels'] = null
  ) {
    const files = comparisonFiles(t.model);
    const file = files.find(f => f.path === path) ?? files[0];
    patch({
      arenaComparePath: file?.path ?? null,
      arenaCompareModels: file ? resolvePair(file, requested) : null,
    });
  }
  function settle() {
    if (isIdle(t.model))
      focus(t.model.arenaComparePath, t.model.arenaCompareModels);
  }
  function analyze(c: ArenaContestantState) {
    updateSlot(c.id, {
      isAnalyzing: true,
      revision: serial,
      error: null,
      analysis: null,
    });
    issue(
      acp.AnalyzeArenaMarkdown.make({
        id: c.id,
        markdown: c.rawMarkdown,
        rootPath,
        revision: serial,
      })
    );
  }
  function submitDraft(): SubmittedComparison {
    return {
      generation: serial,
      taskText: m.instructions,
      slots: contestants,
      selectedWinners: [],
    };
  }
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
      // One explicit press starts every agent the current mode needs. In
      // Compare it also gives each empty slot the default agent, so the
      // probe result can bind a distinct model per slot.
      if (isDemoPath(rootPath)) break;
      if (busy) return fail('Wait for the current turn to finish.');
      const base = defaultAgentId(m);
      if (!base) {
        send(M.OpenModal({ modal: 'acp' }));
        break;
      }
      if (m.taskMode !== 'compare') {
        if (base !== m.selectedAgentId)
          patch({
            selectedAgentId: base,
            selectedModelId: pickDefaultModelId(getProbe(m, base)),
          });
        if (!getProbe(m, base)?.ok) send(M.ProbeAcp({ id: base }));
        break;
      }
      patch({
        selectedAgentId: m.selectedAgentId || base,
        contestants: contestants.map(c =>
          agentConfig(m, c.acpAgentId)
            ? c
            : { ...c, acpAgentId: base, acpModelId: '' }
        ),
      });
      for (const id of new Set(t.model.contestants.map(c => c.acpAgentId))) {
        const probe = getProbe(m, id);
        if (probe?.ok)
          patch({ contestants: bindDuel(t.model.contestants, id, probe) });
        else send(M.ProbeAcp({ id }));
      }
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
      if (id === m.selectedAgentId) {
        patch({
          selectedModelId: probe.models.some(x => x.id === m.selectedModelId)
            ? m.selectedModelId
            : pickDefaultModelId(probe),
          contestants: bindDuel(contestants, id, probe),
        });
      } else if (probe.ok)
        patch({ contestants: bindDuel(contestants, id, probe, false) });
      if (!probe.ok) notice(probe.error || 'Agent did not respond', 'error');
      break;
    }
    case 'SelectAgent':
      if (busy) return fail('Wait for the current turn to finish.');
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
      if (busy) return fail('Wait for the current turn to finish.');
      const id = msg.id;
      patch({
        customAcpAgents: m.customAcpAgents.filter(c => c.id !== id),
        probes: m.probes.filter(([k]) => k !== id),
        probing: m.probing.filter(k => k !== id),
        contestants: contestants.map(c =>
          c.acpAgentId === id ? { ...c, acpAgentId: '', acpModelId: '' } : c
        ),
      });
      if (m.selectedAgentId === id)
        send(M.SelectAgent({ id: m.agents.find(isNativeFastAgent)?.id ?? '' }));
      break;
    }
    case 'RunAcpSingle':
    case 'RunAcpDuel':
    case 'CopyPrompt':
    case 'PreviewPrompt': {
      if (msg._tag === 'CopyPrompt' && !m.legacyClipboardEnabled) break;
      const duel = msg._tag === 'RunAcpDuel',
        live = duel || msg._tag === 'RunAcpSingle';
      if (live && isDemoPath(rootPath)) return fail('Sample runs in memory.');
      if (busy) return fail('A turn is already in progress.');
      if (m.loading) return fail('The repository is loading.');
      const closedLoop = msg._tag === 'RunAcpSingle' && harnessArmed(m);
      if (!rootPath) return send(M.OpenFolder());
      if (live && (m.reviewBusy || m.review)) {
        patch({ view: 'review' });
        return fail('Finish the current review first.');
      }
      if (live && siblingWorktreeContention(m, rootPath))
        return fail(
          'Finish the active review or edit run on this worktree first.'
        );
      if (live && !m.instructions.trim()) {
        patch({ view: 'workspace', panel: 'compose' });
        return fail('Add task instructions or choose a template first.');
      }
      // The closed loop packs its own context, so selection state is irrelevant.
      if (!closedLoop && (m.contextPending || m.contextBusy))
        return fail('Wait for the file selection to finish loading.');
      if (duel) {
        if (
          contestants.some(
            c => !agentConfig(m, c.acpAgentId) || !getProbe(m, c.acpAgentId)?.ok
          )
        ) {
          if (!allAgents(m).some(a => getProbe(m, a.id)?.ok))
            send(M.OpenModal({ modal: 'acp' }));
          return fail('Connect an agent for each slot first.');
        }
        if (
          new Set(
            contestants.map(c => JSON.stringify([c.acpAgentId, c.acpModelId]))
          ).size < contestants.length
        )
          return fail('Choose a different model for each agent.');
        if (comparison && !confirmed)
          return patch({ confirmation: Confirmation.ReplaceComparison() });
        patch({ preparingComparison: submitDraft(), view: 'workspace' });
      } else if (
        live &&
        (!agentConfig(m, m.selectedAgentId) || !getProbe(m)?.ok)
      )
        return send(M.OpenModal({ modal: 'acp' }));
      if (live) patch({ pendingVerification: null });
      if (closedLoop) {
        patch({ preparing: 'harness' });
        issue(cmd.RunHarness.make({ prompt: m.instructions }));
        break;
      }
      const input = {
        rootPath,
        fileTree: m.fileTree,
        files: m.context,
        instructions: m.instructions,
        composerMode: duel ? ('edit' as const) : m.composerMode,
        customSystemPrompt: m.customSystemPrompt,
        editFormat: m.editFormat,
        uShapedOrdering: m.uShapedOrdering,
        metaPrompts: m.metaPrompts,
        enabledMetaPromptIds: m.enabledMetaPromptIds,
        terminalOutput: m.terminalOutput,
      };
      const action = duel
        ? 'duel'
        : live
          ? 'single'
          : msg._tag === 'CopyPrompt'
            ? 'copy'
            : 'preview';
      patch({ preparing: action });
      issue(
        {
          duel: cmd.RunAcpDuel,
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
      if (
        (msg.action === 'single' ||
          msg.action === 'duel' ||
          msg.action === 'harness') &&
        siblingWorktreeContention(m, rootPath)
      ) {
        patch({ preparingComparison: null });
        return notice(
          'Finish the active review or edit run on this worktree first.',
          'warning'
        );
      }
      sound('cast');
      const duel = msg.action === 'duel',
        closedLoop = msg.action === 'harness';
      const submitted = m.preparingComparison;
      if (duel && !submitted) break;
      const specs = duel
        ? submitted!.slots
        : [
            {
              id: 'single',
              acpAgentId: m.selectedAgentId,
              acpModelId: m.selectedModelId,
              name:
                getProbe(m)?.models.find(x => x.id === m.selectedModelId)
                  ?.name ||
                getProbe(m)?.agentName ||
                'ACP',
            },
          ];
      const active: Run[] = specs.map(c => ({
        id: 'rw-' + msg.time + '-' + serial + '-' + c.id,
        rootPath,
        target: c.id,
        label: c.name,
        config: agentConfig(m, c.acpAgentId)!,
        modelId: c.acpModelId,
        prompt: msg.prompt,
        mode: duel || closedLoop ? 'edit' : m.composerMode,
        ...(closedLoop
          ? {
              harness: {
                verifyCmd: verifyCommand(m),
                maxTurns: maxTurnsOf(m),
                settings: {
                  respectGitignore: m.respectGitignore,
                  customIgnorePatterns: m.customIgnorePatterns,
                },
              },
            }
          : {}),
      }));
      patch({
        runs: active,
        harness: closedLoop ? acp.harnessIdle(maxTurnsOf(m)) : null,
        pendingVerification: null,
      });
      if (duel)
        patch({
          arenaComparePath: null,
          arenaCompareModels: null,
          preparingComparison: null,
          submittedComparison: {
            ...submitted!,
            slots: submitted!.slots.map(c => ({
              ...c,
              ...idle,
              analysis: null,
              error: null,
              streamStatus: 'Connecting…',
              isStreaming: true,
              isAnalyzing: false,
              revision: serial,
            })),
          },
        });
      else
        patch({
          view: 'workspace',
          panel: 'compose',
          modal: null,
          singleLabel: active[0].label,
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
      const remaining = runs.filter(r => r.id !== run.id);
      if (done) patch({ runs: remaining });
      if (run.target === 'single') {
        patch({
          single: cancel
            ? { ...m.single, streamStatus: 'Canceled' }
            : msg.frame,
        });
        if (msg._tag === 'AcpDone') {
          if (msg.error) return notice(msg.error, 'error');
          if (run.mode === 'edit') send(M.ReviewAgentResponse());
          else {
            patch({ modal: 'answer' });
            notice('Answer ready');
          }
        }
      } else {
        updateSlot(run.target, {
          ...(cancel ? { streamStatus: 'Canceled' } : msg.frame),
          isStreaming: !done,
          error: msg._tag === 'AcpDone' ? msg.error : null,
        });
        if (done) {
          const row = t.model.submittedComparison?.slots.find(
            c => c.id === run.target
          );
          if (msg._tag === 'AcpDone' && !msg.error && row) {
            if (row.rawMarkdown.trim()) analyze(row);
            else updateSlot(row.id, { error: 'No response to analyze.' });
          }
          settle();
        }
      }
      break;
    }
    case 'SetVerifyCmd':
      if (!busy) patch({ verifyCmd: msg.value });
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
      // A failed run is restored natively. Only reviewable operations survive.
      const candidate =
        !!r &&
        (r.operations.length > 0 || (r.success && !!r.finalMarkdown.trim()));
      if (!r || !candidate) {
        patch({
          harness: { ...progress, stage: 'failed' },
          pendingVerification: null,
        });
        return notice(msg.error || 'The agent returned no patch.', 'error');
      }
      const summary = verification(
        r,
        run.harness!.verifyCmd,
        progress.diagnostic
      );
      if (
        siblingWorktreeContention(t.model, run.rootPath, t.model.activeThreadId)
      ) {
        patch({
          harness: {
            ...progress,
            stage: 'done',
            turn: r.turns,
            verified: r.verified,
          },
          pendingVerification: summary,
        });
        return notice(
          'Finish the active review on this worktree before staging this candidate.',
          'warning'
        );
      }
      patch({
        harness: {
          ...progress,
          stage: 'done',
          turn: r.turns,
          verified: r.verified,
        },
        pendingVerification: summary,
        reviewBusy: true,
      });
      const turnsLabel = r.turns + (r.turns === 1 ? ' turn' : ' turns');
      if (r.verified) {
        sound('victory');
        notice('Candidate passed ' + summary.verifyCmd + ' · ' + turnsLabel);
      } else
        notice(
          'Verify failed · ' + turnsLabel + ' · review before applying',
          'warning'
        );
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
    case 'ResetArena': {
      if (m.runs.length || m.preparing || m.review || m.reviewBusy) break;
      if (comparison && !confirmed)
        return patch({ confirmation: Confirmation.ClearComparison() });
      const rows = [contestant('A'), contestant('B')],
        p = getProbe(m);
      patch({
        contestants: p ? bindDuel(rows, m.selectedAgentId, p) : rows,
        submittedComparison: null,
        arenaCompareModels: null,
        arenaComparePath: null,
        view: 'workspace',
      });
      break;
    }
    case 'AddContestant': {
      const id = slots.find(slot => !contestants.some(c => c.id === slot));
      if (!busy && id)
        patch({
          contestants: [...contestants, contestant(id)].sort(
            (a, b) => slots.indexOf(a.id) - slots.indexOf(b.id)
          ),
        });
      break;
    }
    case 'RemoveContestant':
      if (!busy && contestants.length > 2)
        patch({ contestants: contestants.filter(c => c.id !== msg.id) });
      break;
    case 'SetContestant': {
      if (busy) break;
      const { id, field, value } = msg;
      if (
        (field === 'name' || field === 'rawMarkdown') &&
        !m.legacyClipboardEnabled
      )
        break;
      const row = contestants.find(c => c.id === id);
      if (!row) break;
      if (field === 'name') {
        updateDraft(id, { name: value });
        break;
      }

      const clear = {
        ...idle,
        analysis: null,
        error: null,
        isAnalyzing: false,
        revision: serial,
      };
      if (field === 'rawMarkdown') {
        updateDraft(id, { ...clear, rawMarkdown: value });
        break;
      }
      const agentId = field === 'acpAgentId' ? value : row.acpAgentId;
      const p = getProbe(m, agentId);
      const modelId = field === 'acpModelId' ? value : pickDefaultModelId(p);
      updateDraft(id, {
        ...clear,
        acpAgentId: agentId,
        acpModelId: modelId,
        name:
          p?.models.find(x => x.id === modelId)?.name ||
          agentConfig(m, agentId)?.name ||
          row.name,
      });
      if (agentId && !p?.ok) send(M.ProbeAcp({ id: agentId }));
      break;
    }
    case 'AnalyzeArenaMarkdown': {
      // Rechecking an already submitted reply in Arena is independent of
      // editing an unsubmitted response in the legacy Workspace panel.
      const submitted =
        m.view === 'arena'
          ? comparison?.slots.find(c => c.id === msg.id)
          : undefined;
      if (!submitted?.rawMarkdown && !m.legacyClipboardEnabled) break;
      if (m.review || m.reviewBusy || m.preparing || m.loading || runs.length)
        break;
      if (!rootPath) return send(M.OpenFolder());
      const draft = contestants.find(c => c.id === msg.id);
      const old = comparison?.slots.find(c => c.id === msg.id);
      // Reanalysis from Run details uses the original response, not a later Task draft.
      const c = submitted?.rawMarkdown ? submitted : draft;
      if (!c || old?.isAnalyzing || !c.rawMarkdown.trim())
        return fail('No response to analyze.');
      const replace =
        m.view !== 'arena' &&
        comparison &&
        (comparison.taskText !== m.instructions ||
          !old ||
          comparison.slots.some(
            row => !contestants.some(d => d.id === row.id)
          ));
      if (replace && busy) return fail('Wait for analysis to finish.');
      if (!confirmed && (replace || old?.analysis || old?.error))
        return patch({
          confirmation: Confirmation.ReplaceResponse({ id: c.id }),
        });
      const base = !comparison || replace ? submitDraft() : comparison;
      patch({
        submittedComparison: {
          ...base,
          generation: serial,
          slots: base.slots.map(row => (row.id === c.id ? c : row)),
          selectedWinners: base.selectedWinners.filter(([, id]) => id !== c.id),
        },
        ...(replace
          ? { arenaComparePath: null, arenaCompareModels: null }
          : {}),
        pendingVerification: null,
        view: 'arena',
        drawer: null,
      });
      analyze(c);
      break;
    }
    case 'Analyzed':
    case 'AnalysisFailed': {
      const c = comparison?.slots.find(c => c.id === msg.id);
      if (!c?.isAnalyzing || c.revision !== msg.revision) break;
      if (msg._tag === 'AnalysisFailed') {
        updateSlot(c.id, {
          isAnalyzing: false,
          error: msg.error,
          analysis: null,
        });
      } else {
        const { operations, errors } = msg.analysis;
        const repeated = duplicateTargets(operations);
        const analysis = repeated.size
          ? {
              ...msg.analysis,
              operations: operations.filter(
                op => !repeated.has(getOperationTargetPath(op))
              ),
              errors: [
                ...errors,
                ...[...repeated].map(
                  p => 'Multiple operations target ' + p + '. Excluded.'
                ),
              ],
            }
          : msg.analysis;
        updateSlot(c.id, {
          analysis,
          isAnalyzing: false,
          error: analysis.errors.join('\n') || null,
        });
      }
      settle();
      break;
    }
    case 'AutoPick':
    case 'IncludeIdentical':
    case 'PickWinner':
    case 'PickAll': {
      if (busy || m.review || !comparison) break;
      const winners = new Map(validChoices(m));
      const files = comparisonFiles(m);
      if (msg._tag === 'AutoPick') {
        if (isDemoPath(rootPath)) break;
        if (!confirmed)
          return patch({ confirmation: Confirmation.SuggestChoices() });
        for (const [path, id] of autoPick(comparison.slots))
          winners.set(path, id);
      } else if (msg._tag === 'PickWinner') {
        const source = files
          .find(f => f.path === msg.path)
          ?.sources.find(s => s.slot.id === msg.id);
        if (
          !source ||
          msg.generation !== comparison.generation ||
          msg.revision !== source.slot.revision
        )
          break;
        if (winners.get(msg.path) === source.slot.id) winners.delete(msg.path);
        else winners.set(msg.path, source.slot.id);
      } else if (msg._tag === 'PickAll') {
        const row = comparison.slots.find(c => c.id === msg.id);
        if (!row) break;
        if (!confirmed)
          return patch({
            confirmation: Confirmation.UseSource({ id: row.id }),
          });
        for (const f of files)
          if (f.sources.some(s => s.slot.id === row.id))
            winners.set(f.path, row.id);
      } else {
        for (const f of files)
          if (f.kind === 'identical' && !f.winner)
            winners.set(f.path, f.sources[0].slot.id);
      }
      patch({
        submittedComparison: { ...comparison, selectedWinners: [...winners] },
      });
      break;
    }
    case 'OpenComparisonFile':
    case 'OpenArenaCompare':
      patch({ drawer: null });
      if (!busy)
        focus(msg.path, msg._tag === 'OpenArenaCompare' ? msg.models : null);
      break;
    case 'SetComparisonSide': {
      const pair = m.arenaCompareModels;
      if (busy || !pair) break;
      const next =
        msg.side === 'left'
          ? ([msg.id, pair[1]] as const)
          : ([pair[0], msg.id] as const);
      if (next[0] !== next[1]) focus(m.arenaComparePath, next);
      break;
    }
    case 'CloseArenaCompare':
      patch({ arenaComparePath: null, arenaCompareModels: null });
      break;
  }
}
