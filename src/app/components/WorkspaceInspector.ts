import {
  FolderTree,
  Layers,
  Plus,
  Search,
  SlidersHorizontal,
  WandSparkles,
  X,
} from 'lucide';
import {
  CONTEXT_BUDGET_PRESETS,
  estimateTokens,
  formatTokenCount as fmt,
} from '#lib/token_estimator';
import { analyzePromptContext } from '#lib/prompt_optimizer';
import { M, type H, type AppModel } from '../types';
import { savings, sumTokens } from '../state/domain';
import { button, icon, picker, toggleButton } from './controls';
import { fileCountLabel } from './ChangeNavigator';
import { FileViewer } from './Sidebar';
import { TaskSheet } from './TaskSheet';

function context(h: H, m: AppModel) {
  const tokens = sumTokens(m) + estimateTokens(m.instructions),
    max = m.contextBudgetLimit,
    saved = savings(m);

  const report = analyzePromptContext({
    files: [...m.context],
    instructions: m.instructions,
    totalTokens: tokens,
    budgetLimit: max,
    uShapedOrdering: m.uShapedOrdering,
  });

  const count = m.selectedFilePaths.length;
  return h.section
    .class('rw-context')
    .attr('aria-label', 'Context estimate')
    .children(
      h.details(
        h.summary
          .attr('title', 'Selected files + task text (excludes rules)')
          .children(
            m.contextPending
              ? 'Reading files…'
              : (count
                  ? fileCountLabel(count) + ' + task text'
                  : 'No files selected') +
                  ' · ~' +
                  fmt(tokens) +
                  ' of ' +
                  fmt(max) +
                  ' tokens',
            tokens > max
              ? ' · Over budget by ~' + fmt(tokens - max) + ' tokens'
              : tokens > max * 0.9
                ? ' · Near budget'
                : ''
          ),
        h.div.class('rw-stack').children(
          h.div.class('rw-line').children(
            h.span('Files + instructions'),
            picker(
              h,
              'Token budget',
              String(max),
              CONTEXT_BUDGET_PRESETS.map(limit => ({
                id: String(limit),
                name: fmt(limit),
              })),
              v => M.SetBudget({ value: Number(v) })
            )
          ),
          !!saved && h.small('Outlines save ~' + fmt(saved) + ' tokens'),
          toggleButton(
            h,
            'Put focus files at prompt edges',
            M.ToggleUOrder(),
            m.uShapedOrdering,
            Layers
          ),
          !!count && button(h, 'Clear selection', M.ClearSelection()),
          report.diagnostics.map(d =>
            h.div.class('rw-hint').children(
              d.message,
              d.actionType &&
                button(
                  h,
                  d.actionLabel!,
                  M.Optimize({
                    kind: d.actionType,
                    paths: d.targetPaths ?? [],
                  }),
                  undefined,
                  'secondary'
                )
            )
          )
        )
      ),
      button(
        h,
        m.contextBusy ? 'Finding…' : 'Auto-select',
        M.AutoCastContext(),
        Search,
        'ghost',
        m.contextBusy || m.contextPending
      ).attr('title', 'Find relevant files from your instructions')
    );
}

/** File selection for questions and legacy copy. Edit runs pick their own files. */
export function ContextOptions(h: H, m: AppModel) {
  const meta = m.metaPrompts.filter(
    p => p.mode === 'universal' || p.mode === m.composerMode
  );
  return h.div.class('rw-stack rw-form').children(
    context(h, m),
    h.div.class('rw-group').children(
      h.div
        .class('rw-line')
        .children(
          h.strong('Rules'),
          h.small('Used for questions and legacy copy'),
          h.span.class('grow'),
          button(h, 'Manage', M.OpenModal({ modal: 'meta' }), SlidersHorizontal)
        ),
      h.div.class('rw-rules').children(
        meta.map(p => {
          const on = m.enabledMetaPromptIds.includes(p.id);
          return h.button
            .key(p.id)
            .attrs({
              'aria-pressed': on ? 'true' : 'false',
              title: p.content,
            })
            .on('click', M.ToggleMeta({ id: p.id }))
            .children(
              icon(
                h,
                p.magicType === 'file-tree' ? FolderTree : WandSparkles,
                13
              ),
              h.span.class('truncate').children(p.name),
              icon(h, on ? X : Plus, 12)
            );
        }),
        !meta.length &&
          button(
            h,
            'Add a rule',
            M.OpenModal({ modal: 'meta' }),
            Plus,
            'outline'
          )
      )
    )
  );
}

/** The task sheet by default. A file opened from Files takes the center. */
export function WorkbenchCenter(h: H, m: AppModel) {
  return m.activeFilePath
    ? h.div.class('rw-workbench rw-file-open').children(FileViewer(h, m))
    : TaskSheet(h, m);
}
