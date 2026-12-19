import type { HarnessRunResult } from '../../types';
import {
  M,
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
  getOperationTargetPath,
  getProbe,
  idle,
  isNativeFastAgent,
  pickDefaultModelId,
} from './domain';
import * as acp from './acp';
import * as cmd from './commands';
import * as review from './review';
import type { Transition } from './AppStore';

export const DEFAULT_MAX_TURNS = 2;
export const verifyCommand = (m: AppModel) => (m.verifyCmd ?? '').trim();
export const autoVerifyOn = (m: AppModel) => m.autoVerify ?? true;
export const maxTurnsOf = (m: AppModel) => m.maxTurns ?? DEFAULT_MAX_TURNS;
/** Edit mode with a verify command routes the primary CTA through the native closed loop. */
export const harnessArmed = (m: AppModel) =>
  m.composerMode === 'edit' && autoVerifyOn(m) && !!verifyCommand(m);

const COMPACT_LINES = 40,
  COMPACT_CHARS = 2400;
/** Keep the tail of the verify log, where test runners print failures. */
export function compactVerifyOutput(raw: string | null | undefined) {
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

export function updateTurn(t: Transition, msg: AppMessage) {
  const { model: m, patch, send, issue, notice, sound } = t;
  const { rootPath, contestants, runs, serial } = m;
  const busy = runs.length > 0 || !!m.preparing;
  const update = (id: string, changes: Partial<ArenaContestantState>) =>
    patch({
      contestants: contestants.map(c =>
        c.id === id ? { ...c, ...changes } : c
      ),
    });
  const invalidate = (id: string) =>
    patch({
      selectedWinners: m.selectedWinners.filter(([, winner]) => winner !== id),
      arenaComparePath: null,
      arenaCompareModels: null,
    });
  const fail = (title: string) => notice(title, 'warning');
  switch (msg._tag) {
    case 'DiscoverAcp':
      if (!m.discovering) {
        patch({ discovering: true });
        issue(acp.DiscoverAcp.make());
      }
      break;
    case 'Discovered': {
      const first = msg.agents.find(isNativeFastAgent);
      const selectedAgentId = m.selectedAgentId || first?.id || '';
      patch({ agents: msg.agents, discovering: false, selectedAgentId });
      if (first && selectedAgentId === first.id && !getProbe(m, first.id))
        send(M.ProbeAcp({ id: first.id }));
      break;
    }
    case 'ProbeAcp': {
      const config = agentConfig(m, msg.id);
      if (!config || m.probing.includes(msg.id)) break;
      patch({ probing: [...m.probing, msg.id] });
      issue(
        acp.ProbeAcp.make({ config, rootPath, version: m.workspaceVersion })
      );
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
      const duel = msg._tag === 'RunAcpDuel',
        live = duel || msg._tag === 'RunAcpSingle';
      if (busy) return fail('A turn is already in progress.');
      if (m.loading) return fail('The workspace is loading.');
      const closedLoop = msg._tag === 'RunAcpSingle' && harnessArmed(m);
      if (!rootPath) return send(M.OpenFolder());
      if (live && (m.reviewBusy || m.review)) {
        patch({ view: 'review' });
        return fail('Finish the current review first.');
      }
      if (live && !m.instructions.trim()) {
        patch({ view: duel ? 'arena' : 'workspace', panel: 'compose' });
        return fail('Add instructions or choose a spell first.');
      }
      // The closed loop packs its own context, so selection state is irrelevant.
      if (!closedLoop && (m.contextPending || m.contextBusy))
        return fail('Wait for the file selection to finish loading.');
      if (duel) {
        patch({ view: 'arena' });
        if (
          contestants.some(
            c => !agentConfig(m, c.acpAgentId) || !getProbe(m, c.acpAgentId)?.ok
          )
        ) {
          if (!allAgents(m).some(a => getProbe(m, a.id)?.ok))
            send(M.OpenModal({ modal: 'acp' }));
          return fail('Probe and bind an ACP provider for each contestant.');
        }
        if (
          new Set(
            contestants.map(c => JSON.stringify([c.acpAgentId, c.acpModelId]))
          ).size < contestants.length
        )
          return fail('Choose a different model for each contestant.');
      } else if (
        live &&
        (!agentConfig(m, m.selectedAgentId) || !getProbe(m)?.ok)
      )
        return send(M.OpenModal({ modal: 'acp' }));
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
      if (msg.action === 'preview') {
        patch({ preview: msg.prompt, modal: 'preview' });
        break;
      }
      if (m.instructions.trim())
        patch({
          promptHistory: [
            {
              timestamp: msg.time,
              id: String(msg.time),
              instructions: m.instructions,
            },
            ...m.promptHistory.filter(h => h.instructions !== m.instructions),
          ].slice(0, m.promptHistoryLimit),
        });
      if (msg.action === 'copy') return send(M.CopyText({ text: msg.prompt }));
      sound('cast');
      const duel = msg.action === 'duel',
        closedLoop = msg.action === 'harness';
      const specs = duel
        ? contestants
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
          view: 'arena',
          arenaComparePath: null,
          arenaCompareModels: null,
          selectedWinners: [],
          contestants: contestants.map(c => ({
            ...c,
            ...idle,
            analysis: null,
            error: null,
            streamStatus: 'Connecting…',
            isStreaming: true,
            isAnalyzing: false,
            revision: serial,
          })),
        });
      else
        patch({
          view: 'workspace',
          panel: 'compose',
          modal: 'answer',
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
          if (run.mode === 'edit')
            send(
              M.StartReviewFromMarkdown({
                markdown: msg.frame.rawMarkdown,
                sourceModel: run.label,
              })
            );
          else {
            patch({ modal: 'answer' });
            notice('Answer ready');
          }
        }
      } else {
        update(run.target, {
          ...(cancel ? { streamStatus: 'Canceled' } : msg.frame),
          isStreaming: !done,
          error: msg._tag === 'AcpDone' ? msg.error : null,
        });
        if (msg._tag === 'AcpDone' && !msg.error)
          send(M.AnalyzeArenaMarkdown({ id: run.target }));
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
        patch({ harness: { ...progress, stage: 'failed' } });
        return notice(msg.error || 'The agent returned no patch.', 'error');
      }
      const summary = verification(
        r,
        run.harness!.verifyCmd,
        progress.diagnostic
      );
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
        notice('Verified · ' + summary.verifyCmd + ' · ' + turnsLabel);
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
      if (busy) break;
      const rows = [contestant('A', 'Model A'), contestant('B', 'Model B')],
        p = getProbe(m);
      patch({
        contestants: p ? bindDuel(rows, m.selectedAgentId, p) : rows,
        selectedWinners: [],
        arenaCompareModels: null,
        arenaComparePath: null,
      });
      break;
    }
    case 'AddContestant':
      if (!busy && contestants.length < 4)
        patch({
          contestants: [
            ...contestants,
            contestant('seat-' + serial, 'Model ' + (contestants.length + 1)),
          ],
        });
      break;
    case 'RemoveContestant':
      if (!busy && contestants.length > 2) {
        invalidate(msg.id);
        patch({ contestants: contestants.filter(c => c.id !== msg.id) });
      }
      break;
    case 'SetContestant': {
      if (busy) break;
      const { id, field, value } = msg;
      const row = contestants.find(c => c.id === id);
      if (!row) break;
      if (field === 'name') {
        update(id, { name: value });
        break;
      }
      invalidate(id);
      const clear = {
        ...idle,
        analysis: null,
        error: null,
        isAnalyzing: false,
        revision: serial,
      };
      if (field === 'rawMarkdown') {
        update(id, { ...clear, rawMarkdown: value });
        break;
      }
      const agentId = field === 'acpAgentId' ? value : row.acpAgentId;
      const p = getProbe(m, agentId);
      const modelId = field === 'acpModelId' ? value : pickDefaultModelId(p);
      update(id, {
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
      const c = contestants.find(c => c.id === msg.id);
      if (!rootPath) return send(M.OpenFolder());
      if (!c || c.isAnalyzing || c.isStreaming || !c.rawMarkdown.trim())
        return fail('Paste a patch to analyze.');
      update(c.id, { isAnalyzing: true, revision: serial, error: null });
      issue(
        acp.AnalyzeArenaMarkdown.make({
          id: c.id,
          markdown: c.rawMarkdown,
          rootPath,
          revision: serial,
        })
      );
      break;
    }
    case 'Analyzed':
    case 'AnalysisFailed': {
      const c = contestants.find(c => c.id === msg.id);
      if (!c || !c.isAnalyzing || c.revision !== msg.revision) break;
      if (msg._tag === 'AnalysisFailed') {
        invalidate(c.id);
        update(c.id, { isAnalyzing: false, error: msg.error, analysis: null });
        break;
      }
      update(c.id, {
        analysis: msg.analysis,
        isAnalyzing: false,
        error: msg.analysis.errors.join('\n') || null,
      });
      const chosen = new Map(m.selectedWinners.filter(([, id]) => id !== c.id));
      for (const op of msg.analysis.operations) {
        const path = getOperationTargetPath(op);
        if (!chosen.has(path)) chosen.set(path, c.id);
      }
      patch({ selectedWinners: [...chosen] });
      if (!runs.length && t.model.contestants.every(x => x.analysis))
        sound('victory');
      break;
    }
    case 'AutoPick':
      patch({ selectedWinners: autoPick(contestants) });
      notice('Picks ranked by confidence, errors and churn');
      break;
    case 'PickWinner':
    case 'PickAll': {
      const winners = new Map(m.selectedWinners);
      if (msg._tag === 'PickWinner') {
        if (msg.id) winners.set(msg.path, msg.id);
        else winners.delete(msg.path);
      } else
        for (const op of contestants.find(c => c.id === msg.id)?.analysis
          ?.operations ?? [])
          winners.set(getOperationTargetPath(op), msg.id);
      patch({ selectedWinners: [...winners] });
      break;
    }
    case 'OpenArenaCompare':
      if (
        !busy &&
        msg.models.every(id =>
          contestants.some(
            c =>
              c.id === id &&
              c.analysis?.operations.some(
                op => getOperationTargetPath(op) === msg.path
              )
          )
        )
      )
        patch({ arenaComparePath: msg.path, arenaCompareModels: msg.models });
      break;
    case 'CloseArenaCompare':
      patch({ arenaComparePath: null, arenaCompareModels: null });
      break;
  }
}
