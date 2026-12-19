import type { View } from 'effect/ui';
import {
  ExternalLink,
  Link2,
  Orbit,
  Pickaxe,
  Share2,
  Shuffle,
  Sparkles,
  WandSparkles,
} from 'lucide';
import {
  tarotArtwork,
  type TarotPosterCard,
  type TarotPosterInput,
} from '#lib/poster_export';
import { formatTokenCount as fmt } from '#lib/token_estimator';
import { Button } from '#ui/button';
import type { RepoConstellation } from '../../types';
import { M, type H, type AppMessage, type AppModel } from '../types';
import { basename, relative } from '../state/domain';
import { button, icon } from './controls';
import { EmptyWorkspace } from './Launchpad';

const titles = {
  'volcanic-tower': 'The Volcanic Tower',
  'twin-ouroboros': 'The Twin Ouroboros',
  'atlas-pillar': 'The Atlas Pillar',
  'leviathan-scroll': 'The Leviathan Scroll',
  'fossilized-scroll': 'The Fossilized Scroll',
  'hermit-lantern': 'The Hermit’s Lantern',
};
type Emblem = keyof typeof titles;
const horizons = [
  {
    roman: 'I',
    horizon: 'Past',
    accentHex: '#ff9686',
    meter: 'Danger',
    action: 'Cast Raid Fix',
    glyph: WandSparkles,
    mode: 'edit',
  },
  {
    roman: 'II',
    horizon: 'Present',
    accentHex: '#b7b1ff',
    meter: 'Gravity',
    action: 'Audit Pillar',
    glyph: Orbit,
    mode: 'qa',
  },
  {
    roman: 'III',
    horizon: 'Future',
    accentHex: '#75e5c9',
    meter: 'Dormancy',
    action: 'Excavate',
    glyph: Pickaxe,
    mode: 'edit',
  },
] as const;
type Metric = [label: string, value: string | number];
interface Reading {
  kind: Emblem;
  target: string;
  subtitle: string;
  metrics: [Metric, Metric, Metric];
  score: number | null;
  partner?: string;
  basis: string;
  lore: string;
  task: string;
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
  Math.round((100 * value) / Math.max(1, max));

function deal(m: AppModel, graph: RepoConstellation) {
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
  const quips = m.arcaneQuipsEnabled;
  const used = new Set<string>();

  // Alternate the two archetypes in each horizon, then advance their ranks.
  function pick<T>(deck: T[], both: boolean) {
    const rank = both ? Math.floor(m.tarotSeed / 2) : m.tarotSeed;
    return deck[rank % Math.min(8, deck.length)];
  }
  const unused = (n: (typeof source)[number]) => !used.has(rel(n.relativePath));
  const weight = (tokens: number) => '~' + fmt(tokens) + ' tokens';
  const churn = (added: number, removed: number) =>
    '+' + fmt(added) + ' / -' + fmt(removed);

  function past(): Reading {
    if (pairs.length && (alternate || !hotspots.length)) {
      const p = pick(pairs, !!hotspots.length);
      const pct = Math.round(
        p.confidence <= 1 ? 100 * p.confidence : p.confidence
      );
      return {
        kind: 'twin-ouroboros',
        target: p.a,
        partner: p.b,
        subtitle: 'Co-change pact',
        metrics: [
          ['Co-commits', p.coCommits],
          ['Coupling', pct + '%'],
          ['Partner', basename(p.b)],
        ],
        score: pct,
        basis: 'Co-change confidence',
        lore: quips
          ? 'These two made a pact in Git. Change one and the other gets a notification from fate.'
          : 'These files change together. Check for a duplicated rule or an implicit contract.',
        task: `Investigate why this file changed alongside \`${p.b}\` in ${p.coCommits} commits. Isolate any shared assumption with a minimal, behavior-preserving change and a regression test.`,
      };
    }
    if (hotspots.length) {
      const hit = pick(hotspots, !!pairs.length);
      return {
        kind: 'volcanic-tower',
        target: rel(hit.relativePath),
        subtitle: 'Churn titan',
        metrics: [
          ['Commits', hit.commitCount],
          [
            'Last Hit',
            hit.lastTouchedDaysAgo ? hit.lastTouchedDaysAgo + 'd ago' : 'Today',
          ],
          ['Churn', churn(hit.linesAdded, hit.linesRemoved)],
        ],
        score: hit.dangerScore,
        basis: 'Git archaeology danger score',
        lore: quips
          ? 'Whisper “one quick fix” and the tower erupts. Bring a regression test.'
          : 'High churn raises regression risk. Pin down the most frequently changed behavior with a test.',
        task: `Review this hotspot (${hit.commitCount} commits, +${hit.linesAdded} / -${hit.linesRemoved} lines). Find a fragile boundary, add a focused regression test and harden it without changing its public contract.`,
      };
    }
    const imports = [...byWeight].sort((a, b) => b.fanOut - a.fanOut);
    const n = pick(imports, false);
    return {
      kind: 'volcanic-tower',
      target: rel(n.relativePath),
      subtitle: 'Import watch',
      metrics: [
        ['Fan-In', n.fanIn],
        ['Fan-Out', n.fanOut],
        ['Weight', weight(n.tokens)],
      ],
      score: ratio(n.fanOut, imports[0].fanOut),
      basis: 'Fan-out relative to the largest source fan-out',
      lore: quips
        ? 'The Git oracle is silent. Read the imports for signs of trouble.'
        : 'No hotspot history available. Check the assumptions this file makes about its dependencies.',
      task: 'Review dependency boundaries and add a regression test for a fragile assumption. Preserve public behavior.',
    };
  }

  function present(): Reading {
    const pillars = hubs.filter(unused);
    const whales = byWeight.filter(unused);
    const whale = !pillars.length || alternate;
    const n = pick(
      whale ? (whales.length ? whales : byWeight) : pillars,
      !!pillars.length
    );
    return {
      kind: whale ? 'leviathan-scroll' : 'atlas-pillar',
      target: rel(n.relativePath),
      subtitle: whale ? 'Token whale' : 'Load-bearing pillar',
      metrics: [
        ['Fan-In', n.fanIn],
        ['Fan-Out', n.fanOut],
        ['Weight', weight(n.tokens)],
      ],
      score: whale
        ? ratio(n.tokens, byWeight[0].tokens)
        : ratio(n.fanIn, hubs[0].fanIn),
      basis: whale
        ? 'Token count relative to the largest source file in the graph'
        : 'Fan-in relative to the busiest source hub',
      lore: whale
        ? quips
          ? 'It swallowed ' +
            fmt(n.tokens) +
            ' tokens and is eyeing the rest of your context window.'
          : 'Group related responsibilities to reduce the context needed for each change.'
        : quips
          ? 'Atlas carries the sky. Rename one export and watch the stars file bug reports.'
          : 'Changes here reach downstream importers. Check public exports and compatibility before editing.',
      task: whale
        ? 'Identify cohesive responsibilities and recommend an incremental split with filenames, migration order and tests. Do not edit files.'
        : `Audit the public exports and contracts used by ${n.fanIn} importers. Identify breaking-change risks and recommend compatibility tests. Do not edit files.`,
    };
  }

  function future(): Reading {
    // Keep the Git ranking within each group, preferring files with known size.
    const old = tombs
      .filter(t => !used.has(rel(t.relativePath)))
      .sort(
        (a, b) =>
          Number(nodes.has(rel(b.relativePath))) -
          Number(nodes.has(rel(a.relativePath)))
      );
    const isolated = hermits.filter(unused);
    if (old.length && (!alternate || !isolated.length)) {
      const t = pick(old, !!isolated.length);
      const target = rel(t.relativePath);
      const size =
        nodes.get(target)?.tokens ??
        m.context.find(c => c.path === files.get(target))?.originalTokens;
      return {
        kind: 'fossilized-scroll',
        target,
        subtitle: 'Forgotten crypt',
        metrics: [
          ['Untouched', t.lastTouchedDaysAgo + 'd'],
          ['Commits', t.commitCount],
          size === undefined
            ? ['Churn', churn(t.linesAdded, t.linesRemoved)]
            : ['Size', weight(size)],
        ],
        score: ratio(
          t.lastTouchedDaysAgo,
          Math.max(30, ...tombs.map(x => x.lastTouchedDaysAgo))
        ),
        basis:
          'Time since last change relative to the oldest tracked file, over at least 30 days',
        lore: quips
          ? 'While the hourglass sat undisturbed, the TODOs may have formed a government.'
          : 'Check current callers and dependency versions before updating this file’s assumptions.',
        task: `Check how this file is used after ${t.lastTouchedDaysAgo} days untouched. Verify current callers, then modernize one stale assumption with a test. Preserve behavior and flag uncertain usage.`,
      };
    }
    const leaves = byWeight
      .filter(unused)
      .sort((a, b) => a.fanIn + a.fanOut - b.fanIn - b.fanOut);
    const n = pick(
      isolated.length ? isolated : leaves.length ? leaves : byWeight,
      !!old.length
    );
    const alone = !n.fanIn && !n.fanOut;
    const target = rel(n.relativePath);
    const hit = history.get(target);
    return {
      kind: 'hermit-lantern',
      target,
      subtitle: alone ? 'Lone hermit' : 'Outer orbit',
      metrics: [
        ['Fan-In', n.fanIn],
        ['Fan-Out', n.fanOut],
        ['Size', weight(n.tokens)],
      ],
      score: hit
        ? ratio(
            hit.lastTouchedDaysAgo,
            Math.max(
              30,
              ...Array.from(history.values(), h => h.lastTouchedDaysAgo)
            )
          )
        : null,
      basis: hit
        ? 'Time since last change relative to tracked source history'
        : 'No Git age available',
      lore: alone
        ? quips
          ? 'No imports. No visitors. Either a secret entrance or a very committed introvert.'
          : 'No static links detected. Check entry points, scripts and dynamic imports before removing code.'
        : quips
          ? 'Follow the lantern back to a caller. Some paths only appear at runtime.'
          : 'Trace static and dynamic references before simplifying this module.',
      task: 'Trace entry points, dynamic loads and static callers. Clean up only demonstrably unused code, preserve runtime behavior and explain how to verify the change.',
    };
  }

  const first = past();
  used.add(first.target);
  const second = present();
  used.add(second.target);
  const cards = [first, second, future()].map((reading, index) => {
    const slot = horizons[index];
    const { target, kind, subtitle, metrics, lore } = reading;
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
    const node = nodes.get(target);
    const hint = neighbor
      ? relation + ' ' + basename(neighbor)
      : !node
        ? 'Outside the static graph sample'
        : node.fanIn === 0 && node.fanOut === 0
          ? 'Isolated module · 0 static links'
          : `${node.fanIn} importers · ${node.fanOut} imports`;
    const [[label, value], [other, amount], [detail, count]] = metrics;
    // The poster's unwrapped detail line is 272px wide at 14px monospace.
    const metricDetail = `${detail} ${count}`;
    const card: TarotPosterCard = {
      emblem: kind,
      roman: slot.roman,
      horizon: slot.horizon.toUpperCase(),
      accentHex: slot.accentHex,
      arcanaTitle: titles[kind],
      subtitle,
      targetPath: target,
      lore,
      metricHeadline: `${label} ${value} · ${other} ${amount}`,
      metricDetail:
        metricDetail.length > 30
          ? detail + ' …' + String(count).slice(detail.length - 28)
          : metricDetail,
    };
    return {
      reading,
      slot,
      card,
      path: files.get(target)!,
      neighbor,
      relation,
      hint,
    };
  });
  const poster: TarotPosterInput = {
    repoName: basename(m.rootPath),
    totalFiles: files.size,
    commitsScanned: git?.commitsScanned ?? 0,
    cards: cards.map(x => x.card),
  };
  return { cards, poster };
}

function emblem(h: H, kind: Emblem, ink: string, roman: string) {
  return h.div
    .class('relative h-[96px] w-full rounded-lg border border-white/10')
    .style({
      background: `radial-gradient(ellipse at 50% 0%, ${ink}29, transparent 72%), #080b16`,
    })
    .children(
      h
        .el('svg')
        .attrs({
          viewBox: '0 0 220 112',
          width: '100%',
          height: '100%',
          fill: 'none',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          'aria-hidden': 'true',
        })
        .children(
          tarotArtwork<View.Content<AppMessage>>(
            kind,
            ink,
            'tarot-' + kind,
            (tag, attrs, children) => h.el(tag).attrs(attrs).children(children)
          )
        ),
      h.span
        .class(
          'absolute top-1.5 left-2 font-mono text-[9px] tracking-widest text-white/60'
        )
        .children('ARCANA ' + roman)
    );
}

function renderCard(
  h: H,
  {
    reading,
    slot,
    card,
    path,
    neighbor,
    relation,
    hint,
  }: NonNullable<ReturnType<typeof deal>>['cards'][number]
) {
  const { target, kind, score, basis, metrics } = reading;
  const ink = slot.accentHex;
  const rule = () =>
    h.span
      .class('h-px w-12')
      .style({ background: `linear-gradient(90deg,transparent,${ink}95)` });
  const file = basename(target);
  const directory = target.slice(0, -file.length) || './';
  const instructions = [
    'Review `' + target + '`.',
    neighbor && relation + ' `' + neighbor + '`.',
    reading.task,
  ]
    .filter(Boolean)
    .join('\n');
  return h.article
    .class('rw-arcana')
    .style({
      '--ink': ink,
      background: `radial-gradient(ellipse 100% 55% at 50% 0%, ${ink}1c, transparent), linear-gradient(155deg,#171926,#0f111d 72%)`,
    })
    .children(
      h.div
        .class(
          'flex items-center justify-center gap-3 text-[11px] leading-4 font-bold tracking-[.2em] text-(--ink)'
        )
        .children(
          rule(),
          slot.roman + ' · ' + card.horizon,
          rule().class('rotate-180')
        ),
      emblem(h, kind, ink, slot.roman),
      h.div.children(
        h.h2
          .style({
            font: 'normal clamp(21px, 2.15vw, 26px)/1.18 Georgia, serif',
            letterSpacing: '-.025em',
            color: '#fff2d9',
          })
          .children(card.arcanaTitle),
        h.div
          .class(
            'mt-1 text-[10px] leading-4 font-semibold tracking-[.16em] whitespace-nowrap text-(--ink) uppercase'
          )
          .children(card.subtitle)
      ),
      h.div.class('min-w-0').children(
        h.button
          .class(
            'group flex w-full min-w-0 flex-col items-center rounded-md border border-white/10 bg-black/30 px-3 py-1.5 font-mono text-xs text-[#f4f4ff] transition-colors hover:border-(--ink) hover:bg-white/5 hover:text-(--ink) focus-visible:text-(--ink) focus-visible:outline-(--ink)'
          )
          .attr('aria-label', 'Open ' + target)
          .on('click', M.ReadFile({ path }))
          .children(
            h.span
              .class('flex max-w-full items-center gap-2 [&_svg]:shrink-0')
              .children(
                h.span.class('wrap-anywhere').children(file),
                icon(h, ExternalLink, 13)
              ),
            h.span
              .class(
                'text-[11px] wrap-anywhere text-[#b6b9cf] group-hover:text-[#f4f4ff] group-focus-visible:text-[#f4f4ff]'
              )
              .children(directory)
          ),
        h.div
          .class(
            'mt-1.5 flex min-h-4 min-w-0 items-center justify-center gap-1.5 text-[11px] text-[#b6b9cf] [&_svg]:shrink-0'
          )
          .children(
            icon(h, Link2, 13),
            h.span.class('wrap-anywhere').children(hint)
          )
      ),
      h.div
        .class(
          'grid grid-cols-2 rounded-lg border border-white/10 bg-white/[.025] text-xs tabular-nums'
        )
        .children(
          metrics.map(([label, value], i) =>
            h.div
              .class(
                'flex min-w-0 items-center justify-between gap-1 px-2.5 py-2 ' +
                  [
                    'border-r border-white/10',
                    '',
                    'col-span-2 border-t border-white/10',
                  ][i]
              )
              .children(
                h.span.class('shrink-0 text-[#bfc2d6]').children(label),
                h.strong
                  .class('text-right font-mono text-[12px] wrap-anywhere')
                  .children(String(value))
              )
          )
        ),
      h.div.class('text-(--ink)').children(
        h.div
          .class(
            'mb-1.5 flex justify-between text-[11px] leading-4 font-semibold'
          )
          .children(
            slot.meter,
            h.span
              .class('font-mono')
              .children(score === null ? 'No Git age' : score + '/100')
          ),
        h.div.class('h-1 rounded-full bg-white/10').children(
          h.div.class('h-full rounded-full').style({
            width: (score ?? 0) + '%',
            background: `linear-gradient(90deg,${ink}88, ${ink})`,
            boxShadow: '0 0 9px ' + ink + '88',
          })
        ),
        score !== null && h.div.class('rw-score-basis').children(basis)
      ),
      h.p
        .class(
          'flex min-h-11 grow items-center justify-center text-[13px] leading-[1.5] text-pretty text-[#d7d8e8]'
        )
        .children(card.lore),
      Button(h, {
        onPress: M.CastTarot({ path, instructions, mode: slot.mode }),
        class:
          'h-9 w-full bg-(--ink) font-semibold text-[#111321] hover:bg-(--ink) hover:brightness-110 focus-visible:outline-(--ink)',
      }).children(icon(h, slot.glyph, 16), slot.action)
    );
}

export function TarotView(h: H, m: AppModel) {
  if (!m.constellation) return EmptyWorkspace(h, m, 'Repo Tarot');
  const spread = deal(m, m.constellation);
  if (!spread)
    return h.div
      .class('rw-empty')
      .children(
        icon(h, Sparkles, 32),
        'No source files to read. Open a folder with source code.',
        button(h, 'Open folder', M.OpenFolder())
      );
  const { cards, poster } = spread;
  return h.section.class('rw-full rw-observatory-bg').children(
    h.div.class('rw-toolbar border-b border-border text-foreground').children(
      h.h2
        .class('flex items-center gap-2')
        .children(icon(h, Sparkles, 17), 'Repo Tarot Reading'),
      h.div
        .class('flex min-w-[min(100%,260px)] flex-1 items-baseline gap-3')
        .children(
          h.strong
            .class('truncate')
            .attr('title', poster.repoName)
            .children(poster.repoName),
          h.small
            .class('shrink-0')
            .children(
              `${poster.totalFiles} source file${poster.totalFiles === 1 ? '' : 's'} · ${poster.commitsScanned} commit${poster.commitsScanned === 1 ? '' : 's'}`
            )
        ),
      Button(h, { variant: 'secondary', onPress: M.ShuffleTarot() }).children(
        icon(h, Shuffle),
        'Shuffle Spread'
      ),
      Button(h, {
        variant: 'brand',
        class: 'bg-brand text-brand-foreground hover:bg-brand/90',
        onPress: M.ExportTarotPoster({ input: poster }),
      }).children(icon(h, Share2), 'Share Tarot Poster (SVG)')
    ),
    h.div
      .key('spread-' + m.tarotSeed)
      .class('rw-tarot')
      .style({ padding: '14px 0' })
      .children(cards.map(c => renderCard(h, c)))
  );
}
