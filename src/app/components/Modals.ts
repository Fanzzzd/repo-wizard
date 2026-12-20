import { isTauri } from '@tauri-apps/api/core';
import { isDemoPath } from '#lib/demo_sentinel';
import { Dialog, Drawer } from 'effect/ui/kit';
import {
  DialogBackdrop,
  DialogViewport,
  DialogPopup,
  DialogTitle,
  DialogCloseIcon,
} from '#ui/dialog';
import {
  DrawerBackdrop,
  DrawerViewport,
  DrawerPopup,
  DrawerTitle,
} from '#ui/drawer';
import {
  BookOpen,
  Check,
  CircleStop,
  Clipboard,
  FolderOpen,
  FolderTree,
  GitBranch,
  Plug,
  Plus,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
} from 'lucide';
import { estimateTokens, formatTokenCount as fmt } from '#lib/token_estimator';
import { M, type H, type AppModel } from '../types';
import {
  allAgents,
  getProbe,
  sumTokens,
  unique,
  comparisonFiles,
  reviewCounts,
  reviewCheckStatus,
  checkVerdict,
  autoPick,
} from '../state/domain';
import { threadActions } from './ThreadSidebar';
import { ChangeDetails } from './ChangeDetails';
import { fileCountLabel } from './ChangeNavigator';
import { issues } from './PatchArenaView';
import { AgentOutput } from './AgentOutput';
import { ContextOptions } from './WorkspaceInspector';
import { PreferencesPanel } from './Header';
import {
  button,
  icon,
  iconButton,
  input,
  picker,
  toggleButton,
  valueField,
} from './controls';

function providers(h: H, m: AppModel) {
  const agents = allAgents(m);
  return h.div.class('rw-stack').children(
    h.div
      .class('rw-banner')
      .children(
        icon(h, ShieldCheck, 17),
        h.span(
          'Connecting starts a local executable. Use trusted agents only. ACP write and terminal requests are disabled. Providers can receive code and charge for runs.'
        )
      ),
    h.div
      .class('rw-line')
      .children(
        h.strong('Agents on this machine'),
        button(
          h,
          m.discovering ? 'Scanning…' : 'Rescan',
          M.DiscoverAcp(),
          RefreshCw,
          'secondary',
          m.discovering
        ).attr('title', 'Look for ACP agents on your PATH again')
      ),
    !agents.length &&
      h.p
        .class('rw-hint')
        .children(
          m.discovering
            ? 'Looking for ACP agents on your PATH…'
            : 'None found. Install an ACP agent such as Claude Code, Codex or OpenCode, then Rescan. Or add any ACP command below.'
        ),
    agents.map(a => {
      const probe = getProbe(m, a.id),
        pending = m.probing.includes(a.id),
        active = m.selectedAgentId === a.id;
      // One action per row: connect first, then choose it as the default.
      return h.div
        .class('rw-provider')
        .attr(
          'data-state',
          !a.available
            ? 'missing'
            : probe?.ok
              ? 'connected'
              : probe
                ? 'failed'
                : 'idle'
        )
        .children(
          h.div
            .class('grow min-w-0')
            .children(
              h.strong(a.name),
              h.small
                .class('block break-words')
                .children(
                  pending
                    ? 'Connecting…'
                    : probe?.ok
                      ? 'Connected · ' +
                        probe.models.length +
                        (probe.models.length === 1 ? ' model' : ' models')
                      : probe?.error ||
                        (a.available ? 'Not connected · ' : '') + a.note
                )
            ),
          a.source === 'custom' &&
            iconButton(
              h,
              'Remove ' + a.name,
              M.RemoveAgent({ id: a.id }),
              Trash2
            ),
          !a.available
            ? h.small('Not installed')
            : !probe?.ok
              ? button(
                  h,
                  pending ? 'Connecting…' : probe ? 'Retry' : 'Connect',
                  M.ProbeAcp({ id: a.id }),
                  Plug,
                  'secondary',
                  pending
                ).attr('aria-label', 'Connect ' + a.name)
              : button(
                  h,
                  active ? 'Default' : 'Use by default',
                  M.SelectAgent({ id: a.id }),
                  active ? Check : undefined,
                  'ghost',
                  active
                ).attr(
                  'title',
                  active
                    ? 'New Agent tasks run on ' + a.name
                    : 'Run new Agent tasks on ' + a.name
                )
        );
    }),
    h.hr,
    h.strong('Custom ACP command'),
    input(h, m, 'customName', 'Provider name').on('keydown', e =>
      e.key === 'Enter' && m.customName.trim() && m.customCommand.trim()
        ? M.AddAgent()
        : undefined
    ),
    input(h, m, 'customCommand', 'Executable and arguments').on('keydown', e =>
      e.key === 'Enter' && m.customName.trim() && m.customCommand.trim()
        ? M.AddAgent()
        : undefined
    ),
    button(
      h,
      'Add command',
      M.AddAgent(),
      Plus,
      'outline',
      !m.customName.trim() || !m.customCommand.trim()
    )
  );
}
function settings(h: H, m: AppModel) {
  return h.div.class('rw-stack').children(
    PreferencesPanel(h, m),
    h.hr,
    h.section.class('rw-legacy-settings').children(
      h.strong('Legacy'),
      h.button
        .class('rw-option')
        .attrs({
          role: 'switch',
          'aria-checked': m.legacyClipboardEnabled ? 'true' : 'false',
          'aria-describedby': 'legacy-clipboard-note',
        })
        .on('click', M.ToggleLegacyClipboard())
        .children(
          h.span.class('grow').children('Enable legacy Copy & Paste workflow'),
          h.span.class('rw-switch').children(h.span())
        ),
      h.small
        .id('legacy-clipboard-note')
        .children(
          'Show the legacy Copy & Paste prompt tab and manual response paste controls in the Workbench.'
        )
    ),
    h.hr,
    toggleButton(
      h,
      'Respect .gitignore',
      M.ToggleGitignore(),
      m.respectGitignore,
      FolderOpen
    ),
    h.label(
      'Ignore patterns',
      input(h, m, 'ignoreDraft', 'Comma-separated patterns')
    ),
    h.label(
      'System prompt',
      h.textarea
        .class('rw-field')
        .attr('rows', '4')
        .value(m.systemDraft)
        .on('input', valueField('systemDraft'))
    ),
    h.details(
      h.summary('Diagnostics · ' + m.log.length),
      h.div.class('rw-log').children(
        h.p(
          'View ' +
            {
              workspace: 'Task',
              arena: 'Patch Arena',
              review: 'Review',
              tarot: 'Repository signals',
              constellation: 'Dependency map',
            }[m.view] +
            ' · ' +
            fileCountLabel(m.selectedFilePaths.length) +
            ' · ' +
            fmt(sumTokens(m)) +
            ' tokens · ' +
            m.runs.length +
            ' live runs'
        ),
        m.log.map((tag, i) =>
          h.div(
            String(i + 1).padStart(2, '0') +
              '   ' +
              tag
                .replace(/Arena|Duel/g, 'Comparison')
                .replace('Tarot', 'Signals')
                .replace('Spell', 'Template')
                .replace('Constellation', 'DependencyMap')
                .replace('AutoCast', 'FindFiles')
                .replace('Summon', 'Find')
                .replace('Contestant', 'Agent')
                .replace('Skeleton', 'Outline')
                .replace('Quips', 'Preferences')
          )
        )
      )
    ),
    isTauri() &&
      !isDemoPath(m.rootPath) &&
      h.section
        .class('rw-stack')
        .children(
          h.strong('Desktop launcher'),
          h.p(
            'repowizard opens a repository in the desktop app. Download the standalone rw CLI separately.'
          ),
          m.cliStatus && h.p('Launcher · ' + m.cliStatus.replaceAll('_', ' ')),
          h.div
            .class('rw-actions')
            .children(
              button(
                h,
                'Check desktop launcher',
                M.CheckCli(),
                Terminal,
                'secondary'
              ),
              m.cliStatus === 'not_installed' &&
                button(
                  h,
                  'Install desktop launcher',
                  M.InstallCli(),
                  undefined,
                  'outline'
                )
            )
        ),
    button(h, 'Save settings', M.SaveSettings(), Check, 'brand')
  );
}
function deps(h: H, m: AppModel) {
  const paths = m.deps.map(f => f.path);
  return h.div.class('rw-stack').children(
    !paths.length &&
      h.p(
        'No new dependencies found. Try selecting a source file with imports.'
      ),
    paths.length > 0 &&
      h.div
        .class('rw-line')
        .children(
          button(
            h,
            'Add all full',
            M.AddContext({ paths, skeleton: false }),
            Plus,
            'outline'
          ),
          button(
            h,
            'Add all outlines',
            M.AddContext({ paths, skeleton: true }),
            Plus,
            'brand'
          )
        ),
    m.deps.map(f =>
      h.div
        .class('rw-provider')
        .children(
          h.div
            .class('min-w-0 grow break-words')
            .children(
              h.strong(f.relativePath),
              h.small
                .class('block')
                .children(
                  f.reason +
                    ' · ' +
                    f.hopDistance +
                    (f.hopDistance === 1 ? ' hop · ' : ' hops · ') +
                    fmt(f.estimatedTokens) +
                    ' → ' +
                    fmt(f.skeletonTokens)
                )
            ),
          button(
            h,
            'Full',
            M.AddContext({ paths: [f.path], skeleton: false }),
            undefined,
            'secondary'
          ),
          button(
            h,
            'Outline',
            M.AddContext({ paths: [f.path], skeleton: true })
          )
        )
    )
  );
}
function meta(h: H, m: AppModel) {
  return h.div.class('rw-stack').children(
    h.p
      .class('rw-hint')
      .children(
        'Everything switched on here is added to each prompt. Rules are your own instructions. Context extras are generated from the repository when the prompt is built.'
      ),
    m.metaPrompts.map(p =>
      h.div
        .key(p.id)
        .class('rw-meta-row')
        .children(
          h.div
            .class('rw-line')
            .children(
              toggleButton(
                h,
                p.name || 'Untitled',
                M.ToggleMeta({ id: p.id }),
                m.enabledMetaPromptIds.includes(p.id),
                p.magicType === 'file-tree'
                  ? FolderTree
                  : p.magicType === 'git-diff'
                    ? GitBranch
                    : p.magicType === 'terminal-command'
                      ? Terminal
                      : BookOpen
              ),
              h.small
                .class('rw-meta-kind')
                .children(p.promptType === 'magic' ? 'Context extra' : 'Rule'),
              iconButton(
                h,
                'Remove ' + p.name,
                M.RemoveMeta({ id: p.id }),
                Trash2
              )
            ),
          h.details(
            h.summary('Configure ' + p.name),
            h.div.class('rw-stack').children(
              picker(
                h,
                'Applies to',
                p.mode,
                [
                  { id: 'universal', name: 'All prompts' },
                  { id: 'edit', name: 'Edit only' },
                  { id: 'qa', name: 'Q&A only' },
                ],
                value => M.EditMeta({ id: p.id, field: 'mode', value })
              ),
              p.promptType === 'meta' && [
                h.input
                  .class('rw-field')
                  .attr('aria-label', 'Name')
                  .value(p.name)
                  .on('input', ({ value }) =>
                    M.EditMeta({ id: p.id, field: 'name', value })
                  ),
                h.textarea
                  .class('rw-field')
                  .attrs({ rows: '4', 'aria-label': 'Instructions' })
                  .value(p.content)
                  .on('input', ({ value }) =>
                    M.EditMeta({ id: p.id, field: 'content', value })
                  ),
              ],
              p.fileTreeConfig && [
                picker(
                  h,
                  'Scope',
                  p.fileTreeConfig.scope,
                  [
                    { id: 'all', name: 'All files' },
                    { id: 'selected', name: 'Selected files' },
                  ],
                  value => M.EditMeta({ id: p.id, field: 'scope', value })
                ),
                h.label(
                  'Max files per directory',
                  h.input
                    .class('rw-field')
                    .attrs({
                      type: 'number',
                      min: '1',
                      placeholder: 'No limit',
                    })
                    .value(String(p.fileTreeConfig.maxFilesPerDirectory ?? ''))
                    .on('input', ({ value }) =>
                      M.EditMeta({
                        id: p.id,
                        field: 'maxFilesPerDirectory',
                        value,
                      })
                    )
                ),
                h.label(
                  'Exclude patterns',
                  h.input
                    .class('rw-field')
                    .attr('placeholder', '*.log, dist')
                    .value(p.fileTreeConfig.ignorePatterns)
                    .on('input', ({ value }) =>
                      M.EditMeta({ id: p.id, field: 'ignorePatterns', value })
                    )
                ),
              ],
              p.gitDiffConfig && [
                picker(
                  h,
                  'Git diff',
                  p.gitDiffConfig.type,
                  ['unstaged', 'staged', 'commit'].map(id => ({
                    id,
                    name: id,
                  })),
                  value => M.EditMeta({ id: p.id, field: 'gitType', value })
                ),
                p.gitDiffConfig.type === 'commit' &&
                  h.input
                    .class('rw-field')
                    .attr('placeholder', 'Commit hash')
                    .value(p.gitDiffConfig.hash ?? '')
                    .on('input', ({ value }) =>
                      M.EditMeta({ id: p.id, field: 'hash', value })
                    ),
              ],
              p.terminalCommandConfig &&
                h.p('Captured output · ' + p.terminalCommandConfig.command)
            )
          )
        )
    ),
    h.strong('Add a context extra'),
    h.div
      .class('flex flex-wrap gap-2')
      .children(
        button(h, 'File tree', M.AddMeta({ kind: 'tree' }), Plus, 'secondary'),
        !isDemoPath(m.rootPath) &&
          button(h, 'Git diff', M.AddMeta({ kind: 'git' }), Plus, 'secondary'),
        !isDemoPath(m.rootPath) &&
          button(
            h,
            'Terminal output',
            M.OpenModal({ modal: 'terminal' }),
            Terminal,
            'secondary'
          )
      ),
    isDemoPath(m.rootPath) &&
      h.small('Git diff and terminal output need a repository on desktop.'),
    h.hr,
    h.strong('Add a rule'),
    input(h, m, 'metaName', 'Rule name').on('keydown', e =>
      e.key === 'Enter' && m.metaName.trim() && m.metaContent.trim()
        ? M.AddMeta({ kind: 'custom' })
        : undefined
    ),
    h.textarea
      .class('rw-field')
      .attrs({
        rows: '4',
        placeholder: 'Instructions for every enabled prompt',
        'aria-label': 'Prompt rule content',
      })
      .value(m.metaContent)
      .on('input', valueField('metaContent')),
    button(
      h,
      'Add rule',
      M.AddMeta({ kind: 'custom' }),
      Plus,
      'brand',
      !m.metaName.trim() || !m.metaContent.trim()
    )
  );
}
function terminal(h: H, m: AppModel) {
  const check = m.review && reviewCheckStatus(m.review, m.terminalBusy);
  return h.div.class('rw-stack').children(
    h.p(
      'Runs in your repository and can modify files. Output stays here until you attach it to a prompt.'
    ),
    check &&
      check.state !== 'running' &&
      h.p
        .class('rw-hint')
        .attr('role', 'status')
        .children(
          (check.state === 'unknown'
            ? 'Check ended without an exit code'
            : checkVerdict(check.exitCode, check.applied)) +
            ' · ' +
            check.command
        ),
    input(h, m, 'terminalCommand', 'Command')
      .disabled(m.terminalBusy)
      .on('keydown', e =>
        e.key === 'Enter' &&
        !m.terminalBusy &&
        m.rootPath &&
        m.terminalCommand.trim()
          ? M.RunTerminal()
          : undefined
      ),
    m.terminalBusy
      ? button(h, 'Stop terminal', M.TerminalStop(), CircleStop, 'outline')
      : button(
          h,
          'Run command',
          M.RunTerminal(),
          Terminal,
          'secondary',
          !m.rootPath || !m.terminalCommand.trim()
        ),
    h.pre.class('rw-output').children(m.terminalOutput),
    m.terminalBusy &&
      h.div.class('rw-line').children(
        input(h, m, 'terminalInput', 'Shell input').on('keydown', e =>
          e.key === 'Enter' ? M.TerminalSend() : undefined
        ),
        button(h, 'Send', M.TerminalSend())
      ),
    button(
      h,
      'Attach output to the prompt',
      M.AddMeta({ kind: 'terminal' }),
      Plus,
      m.review ? 'outline' : 'brand',
      !m.terminalOutput
    )
  );
}
function recordsView(h: H, m: AppModel) {
  const records = m.evo?.records ?? [],
    query = m.evoFilter.trim().toLowerCase();
  const results = records.filter(
    r =>
      (!m.evoCategory || m.evoCategory === r.kind) &&
      [r.id, r.title, r.summary, r.kind].join(' ').toLowerCase().includes(query)
  );
  return h.div.class('rw-evo').children(
    h.div.class('rw-line').children(
      input(h, m, 'evoFilter', 'Search EvoKit…'),
      picker(
        h,
        'Category',
        m.evoCategory,
        [
          { id: '', name: 'All categories' },
          ...unique(records.map(r => r.kind)).map(id => ({ id, name: id })),
        ],
        value => M.SetField({ field: 'evoCategory', value })
      )
    ),
    h.div.class('rw-records').children(
      h.div.class('rw-record-list').children(
        !results.length &&
          h.p(
            records.length
              ? 'No matching entries.'
              : 'No EvoKit records in this repository.'
          ),
        results.map(r =>
          h.button
            .attr(
              'aria-pressed',
              m.evoPath === r.relativePath ? 'true' : 'false'
            )
            .on('click', M.ReadEvo({ path: r.relativePath }))
            .children(
              h.small(r.id + ' · ' + r.kind + ' · ' + r.status),
              h.p(r.title)
            )
        )
      ),
      h.article
        .class('rw-markdown')
        .children(
          m.evoLoading
            ? h.p('Loading document…')
            : m.evoPath
              ? m.evoText
                  .split('\n')
                  .map(line =>
                    line.startsWith('#')
                      ? h.h3(line.replace(/^#+\s*/, ''))
                      : h.p(line || '\u00a0')
                  )
              : h.p('Select an entry to read the original Markdown.')
        )
    )
  );
}
const titles = {
  context: 'Context budget & prompt options',
  worktree: 'New worktree thread',
  thread: 'Manage thread',
  deleteThread: 'Delete thread & remove worktree?',
  acp: 'Agent setup',
  settings: 'Settings',
  meta: 'Prompt rules & context extras',
  deps: 'Dependencies',
  terminal: 'Terminal',
  answer: 'Agent response',
  preview: 'Prompt preview',
  evo: 'EvoKit records',
};
const drawerModals = ['evo', 'answer'] as const;
const dialogModals = [
  'worktree',
  'thread',
  'deleteThread',
  'context',
  'acp',
  'settings',
  'meta',
  'deps',
  'terminal',
  'preview',
] as const;

function confirmationDialog(h: H, m: AppModel) {
  const intent = m.confirmation;
  const files = intent ? comparisonFiles(m) : [],
    excluded = files.filter(f => !f.winner).length;
  const finish = intent?._tag === 'Finish',
    selection = intent?._tag === 'ReviewSelection';
  const accept =
    intent?._tag === 'ReplaceInstructions'
      ? 'Replace instructions'
      : finish && isDemoPath(m.rootPath)
        ? 'End simulation'
        : finish
          ? m.review && reviewCounts(m.review).applied
            ? 'Keep changes and finish'
            : 'Close without applying'
          : selection
            ? 'Review ' + fileCountLabel(files.length - excluded)
            : 'Confirm';
  const title =
    intent &&
    {
      ReplaceInstructions: 'Replace task instructions?',
      ReplaceComparison: 'Replace current comparison?',
      ReplaceResponse: 'Replace current comparison?',
      ClearComparison: 'Clear comparison?',
      UseSource: 'Use this source for its files?',
      SuggestChoices: 'Use the suggested versions?',
      ReviewSelection: excluded
        ? 'Leave ' + fileCountLabel(excluded) + ' out of this review?'
        : 'Review with warnings?',
      ApplyRemaining: 'Apply remaining files?',
      RevertApplied: 'Revert applied files?',
      Finish: 'Finish review?',
    }[intent._tag];
  const details = () => {
    if (intent?._tag === 'ReplaceInstructions') return intent.instructions;
    if (intent?._tag === 'Finish' && m.review) {
      const counts = reviewCounts(m.review);
      return isDemoPath(m.rootPath)
        ? 'End the simulation and reset sample files.'
        : [
            counts.applied
              ? 'Keep ' +
                counts.applied +
                ' applied ' +
                (counts.applied === 1 ? 'file.' : 'files.')
              : '',
            counts.pending
              ? 'Leave ' +
                counts.pending +
                ' pending ' +
                (counts.pending === 1 ? 'file' : 'files') +
                ' unchanged.'
              : '',
            counts.error ? fileCountLabel(counts.error) + ' with errors.' : '',
            counts.identical
              ? fileCountLabel(counts.identical) + ' already match.'
              : '',
            'This removes the temporary backup and ends Revert for this review.',
          ]
            .filter(Boolean)
            .join(' ');
    }
    if (
      intent?._tag === 'ReplaceComparison' ||
      intent?._tag === 'ClearComparison'
    )
      return 'This clears the submitted responses and all file choices.';
    if (intent?._tag === 'ReplaceResponse')
      return (
        'Reanalyzing ' +
        intent.id +
        ' clears its file choices. A different task or set of agents replaces all results.'
      );
    if (intent?._tag === 'ApplyRemaining' || intent?._tag === 'RevertApplied')
      return 'Files are processed in order. If a file fails, earlier changes remain in place.';
    if (intent?._tag === 'UseSource')
      return files
        .map(
          f =>
            f.path +
            ' · ' +
            (f.winner ?? 'Unchosen') +
            ' → ' +
            (f.sources.some(s => s.slot.id === intent.id)
              ? intent.id
              : 'unchanged')
        )
        .join('\n');
    if (intent?._tag === 'SuggestChoices')
      return [
        'Match confidence starts at 95% when unavailable. Exact or unified matches add 8 points, adjusted indentation adds 3. Each parse error costs 15. Changed lines cost 1 point per 40, up to 20. These estimates describe patch matching. Run tests to check behavior.',
        ...autoPick(m.submittedComparison?.slots ?? []).map(
          ([p, id]) =>
            p +
            ' · ' +
            (files.find(f => f.path === p)?.winner ?? 'Unchosen') +
            ' → ' +
            id
        ),
      ].join('\n');
    if (intent?._tag === 'ReviewSelection')
      return [
        ...files.filter(f => !f.winner).map(f => 'Leave out ' + f.path),
        ...(m.submittedComparison?.slots.flatMap(issues) ?? []),
      ].join('\n');
    return '';
  };
  return Dialog(h, {
    key: 'confirmation',
    props: { open: !!intent },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => M.CancelConfirmation(),
      Settled: () => undefined,
    },
    view: d =>
      h.div.class('contents').children(
        d.portal(h.div)?.children(
          DialogBackdrop(h, d),
          DialogViewport(h, d).children(
            DialogPopup(h, d, {
              class: 'rw-dialog rw-confirmation',
            }).children(
              DialogTitle(h, d).children(title ?? 'Confirm'),
              h.div
                .class('rw-dialog-body whitespace-pre-wrap')
                .children(details()),
              h.div
                .class('rw-line p-4')
                .children(
                  d.initialFocus(
                    button(
                      h,
                      finish
                        ? 'Continue review'
                        : selection
                          ? 'Back'
                          : 'Cancel',
                      M.CancelConfirmation()
                    )
                  ),
                  button(h, accept, M.Confirm(), undefined, 'brand')
                )
            )
          )
        )
      ),
  });
}

function threadDialog(
  h: H,
  m: AppModel,
  kind: 'thread' | 'worktree' | 'deleteThread'
) {
  const s = m.threads.find(x => x.id === m.threadTarget),
    busy = m.worktreeBusy;
  const sample = isDemoPath(m.rootPath);
  const error =
    m.worktreeError &&
    h.p.class('rw-warning').attr('role', 'alert').children(m.worktreeError);
  if (kind === 'worktree') {
    const submit = M.CreateWorktreeThread({
      branchName: m.branchName,
      baseRef: m.baseRef,
    });
    return h.div.class('rw-stack').children(
      h.p(
        sample
          ? 'A worktree thread edits its own checkout on a new branch, apart from your current files. Sample · In memory, so nothing is created on disk.'
          : 'Creates a separate checkout on a new branch, so this thread cannot touch the files in your current worktree. Leave the base blank to start from the project HEAD.'
      ),
      h.label(
        'Branch name',
        input(h, m, 'branchName', 'wt/new-feature')
          .attr('aria-label', 'Branch name')
          .disabled(busy)
          .on('keydown', e => (e.key === 'Enter' ? submit : undefined))
      ),
      h.label(
        'Base ref (optional)',
        input(h, m, 'baseRef', 'HEAD')
          .attr('aria-label', 'Base ref (optional)')
          .disabled(busy)
          .on('keydown', e => (e.key === 'Enter' ? submit : undefined))
      ),
      error,
      h.div
        .class('rw-line')
        .children(
          button(h, 'Cancel', M.CloseModal(), undefined, 'ghost', busy),
          button(
            h,
            busy ? 'Creating…' : 'Create worktree',
            submit,
            Plus,
            'brand',
            busy || !m.branchName.trim()
          )
        )
    );
  }
  if (!s) return null;
  const id = s.id;
  const rename = M.RenameThread({ id, title: m.threadTitle });
  return h.div.class('rw-stack').children(
    h.strong(s.title),
    h.small
      .class('break-all')
      .children(s.branch + ' · ' + (sample ? 'In memory' : s.worktreePath)),
    kind === 'thread'
      ? [
          h.div
            .class('rw-thread-options')
            .children(
              threadActions(s).map(({ title, node, action }) =>
                button(h, title, action, node)
              )
            ),
          h.label(
            'Thread title',
            input(h, m, 'threadTitle', 'Thread title').on('keydown', e =>
              e.key === 'Enter' ? rename : undefined
            )
          ),
          h.div
            .class('rw-line')
            .children(
              button(
                h,
                'Delete thread',
                M.DeleteThread({ id }),
                Trash2,
                'outline'
              ),
              button(h, 'Rename', rename, Check, 'brand', !m.threadTitle.trim())
            ),
        ]
      : [
          h.p(
            sample
              ? 'This removes the simulated checkout.'
              : 'This is the last thread in this worktree. Removing it deletes its checkout and keeps the Git branch.'
          ),
          error,
          m.forceRequired &&
            h.strong('Force removal permanently discards uncommitted files.'),
          h.div.class('rw-actions').children(
            button(h, 'Cancel', M.CloseModal(), undefined, 'ghost', busy),
            button(
              h,
              sample ? 'Keep worktree' : 'Keep files on disk',
              M.DeleteThread({ id, removeWorktree: false }),
              undefined,
              'outline',
              busy
            ),
            button(
              h,
              busy
                ? 'Removing…'
                : m.forceRequired
                  ? 'Force remove'
                  : 'Remove worktree',
              M.DeleteThread({
                id,
                removeWorktree: true,
                force: m.forceRequired,
              }),
              Trash2,
              'destructive',
              busy
            )
          ),
        ]
  );
}
export function Modals(h: H, m: AppModel) {
  const active = m.modal;
  const dialogBody = (kind: (typeof dialogModals)[number]) =>
    kind === 'context'
      ? ContextOptions(h, m)
      : kind === 'thread' || kind === 'worktree' || kind === 'deleteThread'
        ? threadDialog(h, m, kind)
        : kind === 'acp'
          ? providers(h, m)
          : kind === 'settings'
            ? settings(h, m)
            : kind === 'meta'
              ? meta(h, m)
              : kind === 'deps'
                ? deps(h, m)
                : kind === 'terminal'
                  ? terminal(h, m)
                  : h.div
                      .class('rw-stack')
                      .children(
                        h.pre.class('rw-output').children(m.preview),
                        h.div
                          .class('rw-line')
                          .children(
                            h.small(
                              '~' +
                                fmt(estimateTokens(m.preview)) +
                                ' tokens including rules'
                            ),
                            m.legacyClipboardEnabled &&
                              button(
                                h,
                                'Copy preview',
                                M.CopyText({ text: m.preview }),
                                Clipboard,
                                'brand'
                              )
                          )
                      );
  return h.div.class('contents').children(
    confirmationDialog(h, m),
    ChangeDetails(h, m),
    drawerModals.map(kind =>
      Drawer(h, {
        key: kind,
        props: { open: active === kind, swipeDirection: 'right' },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => (active === kind ? M.CloseModal() : undefined),
          Settled: () => undefined,
          Snapped: () => undefined,
        },
        view: d =>
          h.div.class('contents').children(
            d.portal(h.div)?.children(
              DrawerBackdrop(h, d),
              DrawerViewport(h, d).children(
                DrawerPopup(h, d, {
                  class: kind === 'evo' ? 'rw-evo-panel' : 'rw-answer-panel',
                }).children(
                  h.div
                    .class('rw-line p-5 border-b')
                    .children(
                      DrawerTitle(h, d).children(titles[kind]),
                      iconButton(h, 'Close', M.CloseModal(), X)
                    ),
                  d
                    .content(h.div.class('rw-drawer-body'))
                    .children(
                      kind === 'evo' ? recordsView(h, m) : AgentOutput(h, m)
                    )
                )
              )
            )
          ),
      })
    ),
    dialogModals.map(kind =>
      Dialog(h, {
        key: kind,
        props: { open: active === kind },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => (active === kind ? M.CloseModal() : undefined),
          Settled: () => undefined,
        },
        view: d =>
          h.div.class('contents').children(
            d.portal(h.div)?.children(
              DialogBackdrop(h, d),
              DialogViewport(h, d).children(
                DialogPopup(h, d, {
                  size: [
                    'settings',
                    'worktree',
                    'thread',
                    'deleteThread',
                  ].includes(kind)
                    ? 'default'
                    : 'lg',
                  class:
                    kind === 'settings'
                      ? 'rw-dialog max-w-[640px]'
                      : kind === 'acp'
                        ? 'rw-dialog max-w-[672px]'
                        : 'rw-dialog',
                }).children(
                  DialogTitle(h, d).children(titles[kind]),
                  DialogCloseIcon(h, d),
                  h.div
                    .class('rw-dialog-body thin-scrollbar')
                    .children(dialogBody(kind))
                )
              )
            )
          ),
      })
    )
  );
}
