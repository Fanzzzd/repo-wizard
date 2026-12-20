import { Plus, X } from 'lucide';
import { M, type H, type AppModel, type ArenaContestantState } from '../types';
import { allAgents, getProbe, isIdle, agentsReady } from '../state/domain';
import { button, iconButton, picker } from './controls';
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
  return h.div.class('rw-agents').children(
    compare ? m.contestants.map(config) : config(),
    h.div
      .class('rw-actions')
      .children(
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
        button(h, 'Set up agents', M.OpenModal({ modal: 'acp' }))
      ),
    !agentsReady(m) &&
      h.p(
        compare
          ? 'Use a different agent or model for each slot. Selecting a provider starts its local process.'
          : 'Choose a trusted provider. Selecting or probing it starts the local process.'
      ),
    compare &&
      h.details.class('rw-paste').children(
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
            submitted?.error &&
              h.p.attr('role', 'alert').children(submitted.error),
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
      )
  );
}
