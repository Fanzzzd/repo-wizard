import { isDemoPath, SAMPLE_NAME } from '#lib/demo_sentinel';
import type { TarotPosterCard, TarotPosterInput } from '#lib/poster_export';
import type { RepoConstellation } from '../../types';
import { M, Confirmation, type H, type AppModel } from '../types';
import { basename, relative } from '../state/domain';
import { fileIcon } from './FileIcon';
import { button } from './controls';
import { EmptyWorkspace } from './Launchpad';

interface Reading extends Omit<TarotPosterCard, 'linkText'> {
  task: string;
  partner?: string;
  percent: number | null;
}
// Match Git archaeology's actionable sources, even when the graph includes manifests.
function isSource(path: string) {
  return (
    /\.(?:rs|[cm]?[jt]sx?|py|go|java|kt|swift|[ch]|cpp|hpp|cc|cs|rb|php|vue|svelte|s?css)$/i.test(
      path
    ) &&
    !/(?:^|\/)(?:\.|(?:node_modules|dist|build|target|out|coverage|vendor|generated|__generated__|gen|evo)\/)|\.(?:min|bundle|generated|gen|config|pb)\.|\.d\.[cm]?ts$/i.test(
      path
    )
  );
}
const ratio = (value: number, max: number) =>
  max > 0 ? Math.round((100 * value) / max) : null;

export function deal(m: AppModel, graph: RepoConstellation) {
  const git = m.archaeology;
  const rel = (path: string) => relative(m, path);
  // Graph nodes are capped. Keep Git targets outside that sample if the file still exists.
  const files = new Map<string, string>();
  for (const path of m.files) {
    const key = rel(path);
    if (isSource(key)) files.set(key, path);
  }
  if (!m.files.length)
    for (const n of graph.nodes)
      if (isSource(rel(n.relativePath))) files.set(rel(n.relativePath), n.path);

  const source = graph.nodes.filter(n => files.has(rel(n.relativePath)));
  if (!source.length) return;
  const nodes = new Map(source.map(n => [rel(n.relativePath), n]));
  const hotspots =
    git?.hotspots.filter(h => files.has(rel(h.relativePath))) ?? [];
  const tombs =
    git?.forgottenTombs.filter(h => files.has(rel(h.relativePath))) ?? [];
  const history = new Map(
    [...tombs, ...hotspots].map(h => [rel(h.relativePath), h])
  );
  const pairs = (git?.coChangePairs ?? [])
    .map(p => ({
      ...p,
      a: rel(p.fileA),
      b: rel(p.fileB),
    }))
    .filter(p => p.a !== p.b && files.has(p.a) && files.has(p.b));
  const edges = graph.edges
    .map(e => ({ a: rel(e.source), b: rel(e.target) }))
    .filter(e => e.a !== e.b && files.has(e.a) && files.has(e.b));
  const byWeight = [...source].sort((a, b) => b.tokens - a.tokens);
  const hubs = byWeight
    .filter(n => n.fanIn > 0)
    .sort((a, b) => b.fanIn - a.fanIn);
  const hermits = byWeight.filter(n => !n.fanIn && !n.fanOut);
  const alternate = m.tarotSeed % 2 === 1;
  const used = new Set<string>();

  // Alternate related metrics before advancing to the next ranked file.
  function pick<T>(deck: T[], both: boolean) {
    const rank = both ? Math.floor(m.tarotSeed / 2) : m.tarotSeed;
    return deck[rank % Math.min(8, deck.length)];
  }
  const unused = (n: (typeof source)[number]) => !used.has(rel(n.relativePath));

  function historySignal(): Reading {
    if (pairs.length && (alternate || !hotspots.length)) {
      const p = pick(pairs, !!hotspots.length),
        pct = Math.round(p.confidence <= 1 ? 100 * p.confidence : p.confidence);
      return {
        title: 'Frequently changed together',
        targetPath: p.a,
        partner: p.b,
        metric:
          p.coCommits +
          ' shared commits · ' +
          pct +
          '% of changes to the less frequently edited file',
        percent: pct,
        basis:
          'Check whether these files share a rule or contract. The ratio uses the smaller commit count.',
        task:
          'Investigate shared assumptions with ' +
          p.b +
          '. Add a regression test and preserve behavior.',
      };
    }
    if (hotspots.length) {
      const hit = pick(hotspots, !!pairs.length);
      return {
        title: 'High churn',
        targetPath: rel(hit.relativePath),
        metric:
          hit.commitCount +
          ' of ' +
          git!.commitsScanned +
          ' commits · +' +
          hit.linesAdded +
          ' −' +
          hit.linesRemoved +
          ' lines',
        percent: ratio(hit.commitCount, git!.commitsScanned),
        basis:
          'Changes in the scanned commits. Ranking uses twice the commit count plus log₂ of one plus lines changed.',
        task: 'Review this frequently changed file. Add a regression test for a fragile boundary and preserve the public contract.',
      };
    }
    const imports = [...byWeight].sort((a, b) => b.fanOut - a.fanOut),
      n = pick(imports, false);
    return {
      title: n.fanOut ? 'High fan-out' : 'No static imports',
      targetPath: rel(n.relativePath),
      metric:
        n.fanOut +
        (n.fanOut === 1 ? ' import' : ' imports') +
        ' · largest fan-out ' +
        imports[0].fanOut,
      percent: ratio(n.fanOut, imports[0].fanOut),
      basis:
        'No hotspot history available. Fan-out counts direct dependencies in the graph.',
      task: 'Review dependency boundaries and add a regression test for a fragile assumption. Preserve public behavior.',
    };
  }
  function structureSignal(): Reading {
    const available = hubs.filter(unused),
      others = byWeight.filter(unused),
      large = !available.length || alternate;
    const n = pick(
      large ? (others.length ? others : byWeight) : available,
      !!available.length
    );
    return large
      ? {
          title: 'Large source file',
          targetPath: rel(n.relativePath),
          metric:
            '~' + n.tokens + ' tokens · largest source ~' + byWeight[0].tokens,
          percent: ratio(n.tokens, byWeight[0].tokens),
          basis:
            'Estimated token count relative to the largest source in this graph.',
          task: 'Identify related responsibilities and recommend an incremental split with filenames, migration order and tests. Do not edit files.',
        }
      : {
          title: 'High fan-in',
          targetPath: rel(n.relativePath),
          metric: n.fanIn + ' importers · largest fan-in ' + hubs[0].fanIn,
          percent: ratio(n.fanIn, hubs[0].fanIn),
          basis:
            'Fan-in counts files that import this source. Check compatibility before changing its exports.',
          task:
            'Review public contracts, breaking changes and compatibility tests for the ' +
            n.fanIn +
            ' importers. Do not edit files.',
        };
  }
  function maintenanceSignal(): Reading {
    const old = tombs
      .filter(t => !used.has(rel(t.relativePath)))
      .sort(
        (a, b) =>
          Number(nodes.has(rel(b.relativePath))) -
          Number(nodes.has(rel(a.relativePath)))
      );
    const isolated = hermits.filter(unused);
    if (old.length && (!alternate || !isolated.length)) {
      const t = pick(old, !!isolated.length),
        max = Math.max(30, ...tombs.map(x => x.lastTouchedDaysAgo));
      return {
        title: 'Long unchanged',
        targetPath: rel(t.relativePath),
        metric:
          t.lastTouchedDaysAgo +
          ' days since last change · ' +
          max +
          ' day range',
        percent: ratio(t.lastTouchedDaysAgo, max),
        basis:
          'Time since last change compared with the oldest file in this group, over at least 30 days.',
        task:
          'Check current callers and dependencies after ' +
          t.lastTouchedDaysAgo +
          ' days without changes. Update one stale assumption with a test. Preserve behavior.',
      };
    }
    const leaves = byWeight
      .filter(unused)
      .sort((a, b) => a.fanIn + a.fanOut - b.fanIn - b.fanOut);
    const n = pick(
        isolated.length ? isolated : leaves.length ? leaves : byWeight,
        !!old.length
      ),
      targetPath = rel(n.relativePath);
    const age = history.get(targetPath)?.lastTouchedDaysAgo,
      max = Math.max(
        30,
        ...Array.from(history.values(), x => x.lastTouchedDaysAgo)
      );
    return {
      title: n.fanIn + n.fanOut ? 'Few static links' : 'No static links',
      targetPath,
      metric:
        n.fanIn +
        ' importers · ' +
        n.fanOut +
        (n.fanOut === 1 ? ' import · ' : ' imports · ') +
        (age === undefined
          ? 'No Git age available'
          : age + ' days since last change / ' + max + ' days'),
      percent: age === undefined ? null : ratio(age, max),
      basis:
        'Static analysis can miss entry points and dynamic imports.' +
        (age === undefined
          ? ''
          : ' Age uses the longest tracked interval, at least 30 days.'),
      task: 'Trace entry points, dynamic imports and callers. Remove only demonstrably unused code and explain how to verify the change.',
    };
  }
  const first = historySignal();
  used.add(first.targetPath);
  const second = structureSignal();
  used.add(second.targetPath);
  const cards = [first, second, maintenanceSignal()].map((reading, index) => {
    const target = reading.targetPath;
    const pair = pairs.find(p =>
      reading.partner
        ? p.a === target && p.b === reading.partner
        : p.a === target || p.b === target
    );
    const edge = edges.find(e => e.a === target || e.b === target);
    const link = index === 1 ? (edge ?? pair) : (pair ?? edge);
    const neighbor = link && (link.a === target ? link.b : link.a);
    const relation =
      link === pair
        ? 'Co-changes with'
        : edge?.a === target
          ? 'Imports'
          : 'Imported by';

    const linkText = neighbor ? relation + ' ' + neighbor : '';
    const instructions = ['Review `' + target + '`.', linkText, reading.task]
      .filter(Boolean)
      .join('\n');
    const card: TarotPosterCard = {
      title: reading.title,
      targetPath: target,
      metric: reading.metric,
      basis: reading.basis,
      linkText,
    };
    return {
      card,
      instructions,
      path: files.get(target)!,
      percent: reading.percent,
      mode: index === 1 ? ('qa' as const) : ('edit' as const),
      action: [
        'Prepare regression task',
        'Prepare question',
        'Prepare maintenance task',
      ][index],
    };
  });
  const poster: TarotPosterInput = {
    repoName: isDemoPath(m.rootPath)
      ? SAMPLE_NAME + ' · Sample'
      : basename(m.rootPath),
    totalFiles: files.size,
    commitsScanned: git?.commitsScanned ?? 0,
    cards: cards.map(x => x.card),
  };
  return { cards, poster };
}

export function TarotView(h: H, m: AppModel) {
  if (!m.constellation) return EmptyWorkspace(h, m, 'Repository signals');
  const data = deal(m, m.constellation);
  if (!data)
    return h.div.class('rw-empty').children('No supported source files found.');
  return h.section.class('rw-signals').children(
    h.div
      .class('rw-utility-head')
      .children(
        h.h2('Repository signals'),
        h.small(
          data.poster.totalFiles +
            ' source files · ' +
            data.poster.commitsScanned +
            ' commits scanned'
        ),
        button(h, 'Show other files', M.ShuffleTarot()),
        button(
          h,
          'Export summary (SVG)',
          M.ExportTarotPoster({ input: data.poster }),
          undefined,
          'outline'
        )
      ),
    h.div.class('rw-signal-list').children(
      data.cards.map(({ card, percent, instructions, mode, path, action }) => {
        const intent = { path, instructions, mode };
        return h.article.class('rw-signal').children(
          h.h3(
            h.button
              .attr('title', path)
              .on('click', M.ReadFile({ path }))
              .children(fileIcon(h, path), card.targetPath)
          ),
          h.div.class('rw-signal-metric').children(
            h.strong(card.title),
            h.span(card.metric),
            percent !== null &&
              h.span
                .class('rw-signal-meter')
                .attrs({
                  role: 'meter',
                  'aria-label': card.title,
                  'aria-valuemin': '0',
                  'aria-valuemax': '100',
                  'aria-valuenow': String(percent),
                  'aria-valuetext': card.metric,
                })
                .children(h.span.style({ width: percent + '%' }))
          ),
          h.p.class('rw-signal-basis').children(card.basis),
          card.linkText && h.p(card.linkText),
          button(
            h,
            action,
            m.instructions.trim()
              ? M.RequestConfirmation({
                  intent: Confirmation.ReplaceInstructions(intent),
                })
              : M.CastTarot(intent),
            undefined,
            'outline'
          )
        );
      })
    )
  );
}
