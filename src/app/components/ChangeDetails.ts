import { Drawer } from 'effect/ui/kit';
import { Activity, Check, Network, Plus, Waypoints } from 'lucide';
import {
  DrawerBackdrop,
  DrawerPopup,
  DrawerTitle,
  DrawerViewport,
} from '#ui/drawer';
import { isDemoPath } from '#lib/demo_sentinel';
import { computeChangeRiskScore } from '#lib/prompt_optimizer';
import { M, type H, type AppModel } from '../types';
import type { ChangeOperation } from '../../types';
import {
  comparisonFiles,
  getOperationTargetPath,
  telemetry,
  isIdle,
  relative,
} from '../state/domain';
import { ThreadSidebar } from './ThreadSidebar';
import { Sidebar } from './Sidebar';
import { fileIcon } from './FileIcon';
import { ChangeNavigator, ReviewNavigator } from './ChangeNavigator';
import { button, icon, iconButton, type row } from './controls';
import { issues } from './PatchArenaView';
import { titleCase } from './CommandPalette';

function match(h: H, op: ChangeOperation) {
  const t = telemetry(op),
    entropy = t?.entropy;
  return h.section.class('rw-match').children(
    h.p(
      titleCase(op.type) +
        ' · ' +
        getOperationTargetPath(op) +
        (op.type === 'move' ? ' → ' + op.toPath : '')
    ),
    t &&
      h.div(
        h.p(
          titleCase(t.strategy.replaceAll('_', ' ')) +
            ' · Patch match ' +
            Number((t.confidence * 100).toFixed(1)) +
            '%'
        ),
        h.p(
          t.hunksApplied +
            (t.hunksApplied === 1 ? ' hunk' : ' hunks') +
            ' · +' +
            t.addedLines +
            ' −' +
            t.removedLines
        ),
        t.canonicalHash &&
          h.p('Normalized fingerprint · ', h.code(t.canonicalHash)),
        entropy &&
          h.div(
            h.p(
              'Line surprisal · z ' +
                entropy.zScore.toFixed(2) +
                ' · Mean ' +
                entropy.meanBits.toFixed(2) +
                ' bits · baseline ' +
                entropy.baselineBits.toFixed(2)
            ),
            !!entropy.suspiciousLines.length && h.strong('Unusual lines'),
            entropy.suspiciousLines.map(line =>
              h.pre(
                'L' +
                  line.lineNumber +
                  ' · ' +
                  line.bits.toFixed(1) +
                  ' bits · ' +
                  line.preview
              )
            )
          ),
        t.warnings.map(w => h.p(w))
      )
  );
}

function fileDetails(h: H, m: AppModel) {
  const review = m.view === 'review' ? m.review : null,
    c = review?.changes.find(x => x.id === review.activeId),
    v = review?.harnessVerification;
  const proposal =
    review?.origin === 'compare' &&
    review.comparisonGeneration === m.submittedComparison?.generation &&
    c
      ? comparisonFiles(m).find(
          f => f.path === getOperationTargetPath(c.operation)
        )
      : undefined;
  if (c)
    return h.div
      .class('rw-stack')
      .children(
        h.strong(c.sourceModel || 'Snapshot comparison'),
        proposal?.kind === 'identical' &&
          h.p(
            'Identical · ' + proposal.sources.map(s => s.slot.id).join(' and ')
          ),
        match(h, c.operation),
        h.details(
          h.summary('Why this order?'),
          h.p(
            'Review priority ' +
              computeChangeRiskScore(c) +
              '. Moves, deletions, match quality and the number of changed lines affect order. Equal priorities are sorted by path.'
          )
        ),
        v &&
          h
            .section()
            .children(
              h.strong(
                (v.verified ? 'Candidate passed ' : 'Candidate failed ') +
                  v.verifyCmd
              ),
              h.p(
                v.verifyMs +
                  'ms · ' +
                  v.turns +
                  (v.turns === 1 ? ' turn' : ' turns')
              ),
              h.p(
                v.promptTokens +
                  ' prompt tokens · ' +
                  v.skeletonTokensSaved +
                  ' tokens saved by outlines'
              ),
              v.compactOutput && h.pre(v.compactOutput)
            )
      );
  const files = comparisonFiles(m),
    file = files.find(f => f.path === m.arenaComparePath) ?? files[0];
  return file?.sources.map(({ slot, operation }) =>
    h.div
      .class('rw-stack')
      .children(h.strong(slot.id + ' · ' + slot.name), match(h, operation))
  );
}
function runDetails(h: H, m: AppModel) {
  const result = m.submittedComparison;
  if (!result) return null;
  const idle = isIdle(m) && !m.review,
    sample = isDemoPath(m.rootPath);
  return h.div.class('rw-stack').children(
    h.strong('Task instructions'),
    h.p(result.taskText),
    result.slots.map(c =>
      h.section.class('rw-stack').children(
        h.h3(c.id + ' · ' + c.name),
        !sample &&
          h.small([c.acpAgentId, c.acpModelId].filter(Boolean).join(' · ')),
        issues(c).map(w => h.p.class('rw-warning').children(w)),
        c.thought && h.details(h.summary('Agent notes'), h.pre(c.thought)),
        c.rawMarkdown && h.details(h.summary('Response'), h.pre(c.rawMarkdown)),
        !sample &&
          c.rawMarkdown &&
          button(
            h,
            'Analyze again',
            M.AnalyzeArenaMarkdown({ id: c.id }),
            undefined,
            'outline',
            !idle
          ),
        !!c.analysis?.operations.length &&
          button(
            h,
            'Use ' + c.id + ' for its files…',
            M.PickAll({ id: c.id }),
            undefined,
            'outline',
            !idle
          )
      )
    ),
    !sample &&
      button(
        h,
        'Suggest by match quality…',
        M.AutoPick(),
        undefined,
        'outline',
        !idle
      )
  );
}
function relatedFiles(h: H, m: AppModel) {
  const selected = new Set(m.selectedFilePaths);
  const active = m.activeFilePath;
  const graph = m.constellation;
  const current =
    active && graph?.nodes.find(n => n.relativePath === relative(m, active));
  const byId = new Map(graph?.nodes.map(node => [node.id, node]));
  const imports = new Set<string>(),
    importers = new Set<string>();
  if (current)
    for (const { source, target } of graph?.edges ?? []) {
      if (current.id === source) imports.add(target);
      if (current.id === target) importers.add(source);
    }
  function neighbors(label: string, ids: Set<string>) {
    const nodes = [...ids].flatMap(id => byId.get(id) ?? []);
    if (!nodes.length) return null;
    const missing = nodes.filter(n => !selected.has(n.path));
    return h.section.class('rw-neighbors').children(
      h.div.class('rw-neighbors-head').children(
        h.strong.class('grow').children(label + ' · ' + nodes.length),
        missing.length > 1 &&
          button(
            h,
            'Add all ' + missing.length,
            M.AddContext({
              paths: missing.map(n => n.path),
              skeleton: false,
            }),
            Plus
          )
      ),
      nodes.map(({ relativePath, path }) => {
        const chosen = selected.has(path);
        return h.div.class('rw-line').children(
          h.button
            .class('rw-file')
            .attr('title', relativePath)
            .on('click', M.ReadFile({ path }))
            .children(
              fileIcon(h, path),
              h.span.class('truncate').children(relativePath)
            ),
          // A labeled state reads at a glance. A lone check does not say
          // whether pressing it adds or removes.
          button(
            h,
            chosen ? 'In context' : 'Add',
            M.ToggleFile({ path }),
            chosen ? Check : Plus,
            'ghost',
            false,
            { pressed: chosen }
          ).attrs({
            'aria-label':
              (chosen ? 'Remove ' : 'Add ') +
              relativePath +
              (chosen ? ' from context' : ' to context'),
            title: chosen ? 'Remove from context' : 'Add to context',
          })
        );
      })
    );
  }
  const tool = (
    title: string,
    about: string,
    action: Parameters<typeof row>[2],
    node: Parameters<typeof row>[3]
  ) =>
    h.button
      .class('rw-option rw-tool')
      .on('click', action)
      .children(
        icon(h, node),
        h.span
          .class('grow min-w-0')
          .children(h.strong(title), h.small.class('block').children(about))
      );
  return h.div
    .class('rw-stack')
    .children(
      active &&
        h.div
          .class('rw-related-path')
          .children(fileIcon(h, active), h.strong(relative(m, active))),
      neighbors('Imports', imports),
      neighbors('Imported by', importers),
      active &&
        !imports.size &&
        !importers.size &&
        h.p(
          m.graphLoading
            ? 'Reading the dependency map…'
            : 'No direct imports or callers in the current map.'
        ),
      !active &&
        h.p('Open a file to list what it imports and what imports it.'),
      h.hr,
      tool(
        'Dependencies',
        selected.size
          ? 'List what your ' +
              selected.size +
              ' selected ' +
              (selected.size === 1 ? 'file needs' : 'files need') +
              ', ready to add.'
          : 'Select files or open a source file first.',
        M.SummonDeps(),
        Network
      ).disabled(!selected.size && !active),
      tool(
        'Dependency map',
        'See the import graph. Find hotspots and files that change together.',
        M.SetView({ view: 'constellation' }),
        Waypoints
      ),
      tool(
        'Repository signals',
        'Heavily linked or churning files, each with a ready task starter.',
        M.SetView({ view: 'tarot' }),
        Activity
      )
    );
}
function drawerContent(h: H, m: AppModel) {
  switch (m.drawer) {
    case 'threads':
      return ThreadSidebar(h, m);
    case 'inspector':
      return Sidebar(h, m);
    case 'files':
      return m.view === 'workspace'
        ? Sidebar(h, m)
        : m.view === 'review' && m.review
          ? ReviewNavigator(h, m)
          : ChangeNavigator(h, m);
    case 'related':
      return relatedFiles(h, m);
    case 'run':
      return runDetails(h, m);
    case 'file':
      return fileDetails(h, m);
  }
}
export function ChangeDetails(h: H, m: AppModel) {
  const close = M.SetDrawer({ drawer: null });
  return Drawer(h, {
    key: 'details',
    props: {
      open: !!m.drawer,
      swipeDirection:
        m.drawer === 'files' || m.drawer === 'threads' ? 'left' : 'right',
    },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => (m.drawer ? close : undefined),
      Settled: () => undefined,
      Snapped: () => undefined,
    },
    view: d =>
      h.div.class('contents').children(
        d.portal(h.div)?.children(
          DrawerBackdrop(h, d),
          DrawerViewport(h, d).children(
            DrawerPopup(h, d, {
              class: ['files', 'threads', 'inspector'].includes(m.drawer ?? '')
                ? 'rw-files-drawer'
                : 'rw-details',
            }).children(
              h.div.class('rw-line p-4 border-b').children(
                DrawerTitle(h, d).children(
                  m.drawer
                    ? {
                        threads: 'Threads',
                        inspector: 'Files & context',
                        file: 'File details',
                        run: 'Run details',
                        related: 'Related files',
                        files:
                          m.view === 'workspace'
                            ? 'Files'
                            : m.view === 'review'
                              ? 'Review files'
                              : 'Patch Arena files',
                      }[m.drawer]
                    : ''
                ),
                iconButton(h, 'Close', close)
              ),
              d
                .content(h.div.class('rw-details-body'))
                .children(
                  m.view === 'arena' &&
                    (m.drawer === 'run' || m.drawer === 'file') &&
                    h.div
                      .class('rw-actions')
                      .children(
                        button(
                          h,
                          'File',
                          M.SetDrawer({ drawer: 'file' }),
                          undefined,
                          'ghost',
                          !m.arenaComparePath,
                          { pressed: m.drawer === 'file' }
                        ),
                        button(
                          h,
                          'Run',
                          M.SetDrawer({ drawer: 'run' }),
                          undefined,
                          'ghost',
                          false,
                          { pressed: m.drawer === 'run' }
                        )
                      ),
                  drawerContent(h, m)
                )
            )
          )
        )
      ),
  });
}
