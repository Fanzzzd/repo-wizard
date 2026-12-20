import { Plus, X, ShieldCheck, Cpu } from 'lucide';
import { isDemoPath } from '#lib/demo_sentinel';
import { M, type H, type AppModel, type ArenaContestantState } from '../types';
import { allAgents, getProbe, isIdle, agentsReady } from '../state/domain';
import { button, iconButton, picker, icon } from './controls';
import { fileCountLabel } from './ChangeNavigator';
import { SourceMark } from './SourceMark';

export function AgentInputs(h: H, m: AppModel) {
  const busy = !isIdle(m),
    compare = m.taskMode === 'compare',
    agents = allAgents(m).filter(a => a.available);
  function config(c?: ArenaContestantState) {
    const agent = c?.acpAgentId ?? m.selectedAgentId,
      model = c?.acpModelId ?? m.selectedModelId,
      probe = getProbe(m, agent),
      models = probe?.models ?? [],
      suffix = c ? ' ' + c.id : '';
    return h.div.class('rw-agent-config').children(
      c && SourceMark(h, c.slot),
      picker(
        h,
        'Provider' + suffix,
        agent,
        [...(!agent ? [{ id: '', name: 'Choose agent' }] : []), ...agents],
        value =>
          c
            ? M.SetContestant({ id: c.id, field: 'acpAgentId', value })
            : M.SelectAgent({ id: value }),
        busy || !agents.length
      ),
      picker(
        h,
        'Model' + suffix,
        model,
        [
          ...(!model
            ? [
                {
                  id: '',
                  name: m.probing.includes(agent)
                    ? 'Probing…'
                    : probe?.ok
                      ? 'Agent default'
                      : 'Choose model',
                },
              ]
            : []),
          ...models,
        ],
        value =>
          c
            ? M.SetContestant({ id: c.id, field: 'acpModelId', value })
            : M.SelectModel({ id: value }),
        busy || !models.length
      ),
      c &&
        m.contestants.length > 2 &&
        !busy &&
        iconButton(
          h,
          'Remove agent ' + c.id,
          M.RemoveContestant({ id: c.id }),
          X
        )
    );
  }
  if (isDemoPath(m.rootPath))
    return h.div
      .class('rw-agents')
      .children(SampleAgents(h, m), legacyResponses(h, m));
  return h.div
    .class('rw-agents')
    .children(
      h.div
        .class('rw-line')
        .children(
          h.strong(compare ? 'Coding agents' : 'Coding agent'),
          button(h, 'Set up agents', M.OpenModal({ modal: 'acp' }), Cpu)
        ),
      compare ? m.contestants.map(config) : config(),
      compare &&
        m.contestants.length < 4 &&
        button(h, 'Add agent', M.AddContestant(), Plus, 'ghost', busy),
      !compare &&
        m.selectedAgentId &&
        !getProbe(m)?.ok &&
        button(
          h,
          m.probing.includes(m.selectedAgentId) ? 'Probing…' : 'Probe',
          M.ProbeAcp({ id: m.selectedAgentId }),
          undefined,
          'outline',
          busy || m.probing.includes(m.selectedAgentId)
        ),
      !agentsReady(m) &&
        h.p(
          compare
            ? 'Each slot needs a different agent or model. Selecting a provider starts its local process.'
            : 'Selecting or probing a provider starts its local process.'
        ),
      legacyResponses(h, m)
    );
}

function SampleAgents(h: H, m: AppModel) {
  const compare = m.taskMode === 'compare';
  const slots = m.submittedComparison?.slots ?? [];
  if (!slots.length)
    return h.p('Reset the sample to load the prepared proposals again.');
  return h.section
    .class('rw-sample-agents')
    .attr('aria-label', 'Sample coding agents')
    .children(
      h.div
        .class('rw-line')
        .children(
          h.strong(compare ? 'Coding agents' : 'Coding agent'),
          h.small('Sample · In memory')
        ),
      h.div.class('rw-sample-slots').children(
        (compare ? slots : slots.slice(0, 1)).map(slot => {
          const result = slot.analysis;
          return h.div
            .key(slot.id)
            .class('rw-sample-slot')
            .children(
              SourceMark(h, slot.id),
              h.strong.class('truncate grow').children(slot.name),
              result
                ? [
                    h.small(fileCountLabel(result.fileCount)),
                    h.span
                      .class('rw-insertions')
                      .children('+' + result.totalAddedLines),
                    h.span
                      .class('rw-deletions')
                      .children('−' + result.totalRemovedLines),
                  ]
                : h.small('No patch')
            );
        })
      ),
      !compare &&
        h.div
          .class('rw-sample-verify')
          .children(
            icon(h, ShieldCheck, 16),
            h.div(
              h.strong(m.taskMode === 'ask' ? 'Ask agent' : 'Auto-verify'),
              h.p(
                m.taskMode === 'ask'
                  ? 'Connect an agent on desktop to ask about your code.'
                  : 'Run & Verify checks temporary edits on desktop. No checks run in this sample.'
              )
            )
          )
    );
}

function legacyResponses(h: H, m: AppModel) {
  if (!m.legacyClipboardEnabled || m.taskMode !== 'compare') return null;
  const busy = !isIdle(m);
  return h.details.class('rw-paste').children(
    h.summary('Paste responses'),
    h.p(
      'Use a Markdown heading with the relative path, followed by a fenced code block containing the full file. Analysis runs locally.'
    ),
    m.contestants.map(c => {
      const submitted = m.submittedComparison?.slots.find(
        s => s.id === c.id && s.rawMarkdown === c.rawMarkdown
      );
      return h.section.class('rw-stack').children(
        h.label(
          'Agent ' + c.id,
          h.input
            .class('rw-field')
            .value(c.name)
            .disabled(busy)
            .on('input', ({ value }) =>
              M.SetContestant({ id: c.id, field: 'name', value })
            )
        ),
        h.textarea
          .class('rw-field')
          .attrs({ 'aria-label': 'Response ' + c.id, rows: '5' })
          .value(c.rawMarkdown)
          .disabled(busy)
          .on('input', ({ value }) =>
            M.SetContestant({ id: c.id, field: 'rawMarkdown', value })
          ),
        submitted?.error && h.p.attr('role', 'alert').children(submitted.error),
        button(
          h,
          'Analyze response ' + c.id,
          M.AnalyzeArenaMarkdown({ id: c.id }),
          undefined,
          'outline',
          busy || !!m.review || !c.rawMarkdown.trim()
        )
      );
    })
  );
}
