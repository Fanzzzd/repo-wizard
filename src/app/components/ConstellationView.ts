import {
  Crosshair,
  FileCode,
  Flame,
  Ghost,
  Network,
  Orbit,
  RefreshCw,
} from 'lucide';
import { M, type H, type AppModel } from '../types';
import type { ConstellationNode, FileHotspot } from '../../types';
import { formatTokenCount as fmt } from '#lib/token_estimator';
import { basename } from '../state/domain';
import { button, icon, input, iconButton } from './controls';
import { EmptyWorkspace } from './Launchpad';
import { titleCase } from './CommandPalette';

const palette = [
  '#818cf8',
  '#38bdf8',
  '#34d399',
  '#fbbf24',
  '#fb7185',
  '#c084fc',
];
const slots = [
  [0, -1],
  [0, 1],
  [1, 0],
  [-1, 0],
  [1, -1],
  [1, 1],
  [-1, -1],
  [-1, 1],
] as const;

interface Star {
  node: ConstellationNode;
  radius: number;
  extent: number;
  color: string;
  focused: boolean;
  selected: boolean;
  skeleton: boolean;
  hit: FileHotspot | undefined;
  endpoint: boolean;
  coChanges: number;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

function overlaps(a: Box, b: Box) {
  return (
    Math.abs(a.x - b.x) < (a.width + b.width) / 2 + 4 &&
    Math.abs(a.y - b.y) < (a.height + b.height) / 2 + 4
  );
}

function labelText(
  node: ConstellationNode,
  basenameCounts: Map<string, number>
) {
  const parts = node.relativePath.split(/[\\/]/);
  const base = parts.pop() || node.name;
  const parent = parts.pop();
  const prefix =
    parent && (basenameCounts.get(base) ?? 0) > 1 ? parent + '/' : '';
  const text = Array.from(prefix + base);
  return text.length <= 28
    ? text.join('')
    : text.slice(0, 13).join('') + '…' + text.slice(-14).join('');
}

function pillSize(text: string, fontSize: number) {
  const textWidth = Math.ceil(Array.from(text).length * fontSize * 0.61);
  return { textWidth, width: textWidth + 16, height: fontSize + 6, fontSize };
}

function labelLayer(
  h: H,
  stars: Star[],
  basenameCounts: Map<string, number>,
  lens: AppModel['lens']
) {
  const starObstacles = stars.map(({ node, extent }) => ({
    x: node.x,
    y: node.y,
    width: extent * 2,
    height: extent * 2,
  }));
  const placedLabelBoxes: Box[] = [];
  const fits = (box: Box) =>
    box.x - box.width / 2 >= 12 &&
    box.x + box.width / 2 <= 988 &&
    box.y - box.height / 2 >= 16 &&
    box.y + box.height / 2 <= 624 &&
    !starObstacles.some(b => overlaps(box, b)) &&
    !placedLabelBoxes.some(b => overlaps(box, b));

  const hottest = new Set(
    stars
      .filter(s => s.hit)
      .sort((a, b) => b.hit!.dangerScore - a.hit!.dangerScore)
      .slice(0, 6)
  );
  function priority(star: Star) {
    if (star.focused) return 4;
    if (lens === 'gravity') return 0;
    if (lens === 'ghosts' && star.endpoint) return 3;
    if (hottest.has(star)) return 2;
    return star.endpoint ? 1 : 0;
  }
  const candidates = [...stars].sort(
    (a, b) =>
      priority(b) - priority(a) ||
      (priority(a)
        ? (b.hit?.dangerScore ?? 0) - (a.hit?.dangerScore ?? 0)
        : 0) ||
      b.node.fanIn - a.node.fanIn ||
      b.node.tokens - a.node.tokens
  );
  const labels = [];
  const connectors = [];
  let staticCount = 0;
  for (const { node, focused, extent, radius } of candidates) {
    if (!focused && staticCount >= 11) break;
    const text = labelText(node, basenameCounts);
    let { width, height, fontSize, textWidth } = pillSize(
      text,
      focused ? 15 : 13
    );
    const { x, y } = node;
    const gap = extent + 5;
    let box = slots
      .map(([dx, dy]) => ({
        x: x + dx * (gap + width / 2),
        y: y + dy * ((dx ? gap * 0.6 : gap) + height / 2),
        width,
        height,
      }))
      .find(fits);

    // A hub can be surrounded on all eight sides. Find the nearest open
    // patch for its callout without relaxing either clearance constraint.
    if (!box && focused) {
      ({ width, height, fontSize, textWidth } = pillSize(text, 13));
      let nearest = Infinity;
      for (let cy = 16 + height / 2; cy <= 624 - height / 2; cy += 8) {
        for (let cx = 12 + width / 2; cx <= 988 - width / 2; cx += 8) {
          const distance = (cx - x) ** 2 + (cy - y) ** 2;
          const candidate = { x: cx, y: cy, width, height };
          if (distance < nearest && fits(candidate)) {
            nearest = distance;
            box = candidate;
          }
        }
      }
    }
    if (!box) continue;
    placedLabelBoxes.push(box);
    if (!focused) staticCount++;
    const left = box.x - width / 2,
      top = box.y - height / 2;
    const tx = Math.max(left, Math.min(x, left + width));
    const ty = Math.max(top, Math.min(y, top + height));
    const scale = (radius + 2) / Math.hypot(tx - x, ty - y);
    connectors.push(
      h.line.attrs({
        x1: String(x + (tx - x) * scale),
        y1: String(y + (ty - y) * scale),
        x2: String(tx),
        y2: String(ty),
        stroke: focused ? '#e0e7ff' : '#94a3b8',
        'stroke-width': '0.6',
        opacity: '0.8',
      })
    );
    labels.push(
      h.g.children(
        h.rect.attrs({
          x: String(left),
          y: String(top),
          width: String(width),
          height: String(height),
          rx: '4',
          fill: 'rgba(9, 12, 24, 0.88)',
          stroke: focused ? '#a5b4fc' : 'rgba(148,163,184,0.28)',
          'stroke-width': '0.75',
        }),
        h.svgText
          .class('font-mono')
          .attrs({
            x: String(box.x),
            y: String(box.y + fontSize * 0.34),
            'text-anchor': 'middle',
            'font-size': String(fontSize),
            'font-weight': focused ? '600' : '500',
            textLength: String(textWidth),
            lengthAdjust: 'spacingAndGlyphs',
            fill: focused ? '#ffffff' : '#e2e8f0',
          })
          .children(text)
      )
    );
  }
  return h.g
    .class('constellation-labels pointer-events-none')
    .children(connectors, labels);
}

function ghostPath(a: ConstellationNode, b: ConstellationNode) {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const bend = Math.min(0.32, 32 / Math.hypot(dx, dy));
  const cx = (a.x + b.x) / 2 - dy * bend;
  const cy = (a.y + b.y) / 2 + dx * bend;
  return `M ${a.x} ${a.y} Q ${cx} ${cy} ${b.x} ${b.y}`;
}

function drawStar(h: H, star: Star, lens: AppModel['lens']) {
  const { node, color, radius, selected, skeleton, focused, hit, endpoint } =
    star;
  const heat = hit && hit.dangerScore >= 70 ? '#fb923c' : '#fbbf24';
  return h.g
    .class('pointer-events-none')
    .attr('transform', `translate(${node.x} ${node.y})`)
    .children(
      hit &&
        h.circle.style({ filter: `drop-shadow(0 0 5px ${heat})` }).attrs({
          r: String(radius + 8),
          fill: heat,
          'fill-opacity': '0.13',
          stroke: heat,
          'stroke-width': lens === 'hotspots' ? '2.5' : '1.5',
          opacity: lens === 'gravity' ? '0.65' : '1',
        }),
      focused &&
        h.circle.class('motion-safe:animate-pulse').attrs({
          r: String(radius + 13),
          fill: '#a5b4fc',
          'fill-opacity': '0.12',
          stroke: '#c7d2fe',
          'stroke-width': '2',
        }),
      (selected || skeleton) &&
        h.circle.style({ filter: 'drop-shadow(0 0 3px #67e8f9)' }).attrs({
          r: String(radius + 4),
          fill: 'none',
          stroke: skeleton ? '#67e8f9' : '#f8fafc',
          'stroke-width': '2',
          'stroke-dasharray': skeleton ? '4 3' : 'none',
        }),
      h.circle.style({ filter: `drop-shadow(0 0 4px ${color}88)` }).attrs({
        r: String(radius),
        fill: color,
        stroke: focused ? '#fff' : endpoint ? '#f0abfc' : '#ffffff66',
        'stroke-width': focused || endpoint ? '1.8' : '0.8',
      }),
      h.circle.attrs({ r: String(radius), fill: 'url(#star-light)' })
    );
}

function danger(star: Star) {
  return star.hit ? String(Math.round(star.hit.dangerScore)) : '—';
}

function coChangeLabel(star: Star) {
  return `${star.coChanges} co-change link${star.coChanges === 1 ? '' : 's'}`;
}

// Keep hit targets above the label layer so even a crowded hub has a clear
// readout. The tooltip itself never intercepts clicks on neighbouring stars.
function starProbe(h: H, star: Star, basenameCounts: Map<string, number>) {
  const { node, radius, color, hit } = star;
  const stats = `Fan-in ${node.fanIn} · Fan-out ${node.fanOut} · ${fmt(node.tokens)} tokens`;
  const history = `Danger ${danger(star)} · ${coChangeLabel(star)}`;
  const title = [
    node.relativePath,
    stats,
    history,
    hit && `${hit.commitCount} commits · ${hit.totalChurn} lines of churn`,
  ]
    .filter(Boolean)
    .join('\n');
  const lines = [labelText(node, basenameCounts), stats, history];
  const width = Math.max(...lines.map(text => pillSize(text, 15).width)) + 14;
  const height = 78;
  const left = Math.max(8, Math.min(node.x - width / 2, 992 - width));
  const gap = Math.max(12, star.extent) + 7;
  const top = node.y > height + gap + 8 ? node.y - gap - height : node.y + gap;
  return h.g
    .class('rw-star')
    .attrs({ transform: `translate(${node.x} ${node.y})`, 'aria-label': title })
    .on('click', M.SelectStar({ path: node.path }))
    .children(
      h.el('title').children(title),
      h.circle.class('rw-star-target').attrs({
        r: String(Math.max(12, radius + 4)),
        fill: 'transparent',
      }),
      h.g
        .class('rw-star-tip')
        .attrs({
          transform: `translate(${left - node.x} ${top - node.y})`,
          'aria-hidden': 'true',
        })
        .children(
          h.rect.attrs({
            width: String(width),
            height: String(height),
            rx: '10',
            stroke: color,
          }),
          lines.map((text, index) =>
            h.svgText
              .attrs({
                x: '14',
                y: String(21 + index * 22),
                fill: ['#fff', '#dbeafe', '#f5d0fe'][index],
                'font-weight': index ? '400' : '600',
                textLength: String(pillSize(text, 15).textWidth),
                lengthAdjust: 'spacingAndGlyphs',
              })
              .children(text)
          )
        )
    );
}

function starHud(h: H, star: Star) {
  const { node, color } = star;
  const stat = (label: string, value: string | number) =>
    h.span
      .class('whitespace-nowrap')
      .children(label + ' ', h.strong(String(value)));
  return h.div.class('rw-map-readout').children(
    h.span('Click any star to inspect · Hover for details'),
    h.div
      .class('rw-star-hud')
      .attr('aria-label', 'Active Star')
      .children(
        h.div
          .class('flex items-center gap-2')
          .children(
            dot(h, color),
            h.strong
              .class('truncate font-mono text-xs')
              .attr('title', node.relativePath)
              .children(basename(node.relativePath)),
            h.span
              .class(
                'ml-auto inline-flex shrink-0 items-center gap-1 text-fuchsia-200'
              )
              .children(icon(h, Ghost, 12), coChangeLabel(star))
          ),
        h.div
          .class('flex flex-wrap justify-between gap-x-3')
          .children(
            stat('Fan-in', node.fanIn),
            stat('Fan-out', node.fanOut),
            stat('Tokens', fmt(node.tokens)),
            stat('Danger', danger(star))
          )
      )
  );
}

function sky(h: H) {
  return h.g
    .class('pointer-events-none')
    .attrs({ 'aria-hidden': 'true' })
    .children(
      h.defs.children(
        h.radialGradient
          .attrs({ id: 'star-light', cx: '36%', cy: '28%', r: '78%' })
          .children(
            h.stop.attrs({
              offset: '0%',
              'stop-color': 'white',
              'stop-opacity': '0.72',
            }),
            h.stop.attrs({
              offset: '64%',
              'stop-color': 'white',
              'stop-opacity': '0',
            }),
            h.stop.attrs({
              offset: '100%',
              'stop-color': '#020617',
              'stop-opacity': '0.24',
            })
          )
      ),
      h.g
        .attrs({
          transform: 'translate(500 320)',
          fill: 'none',
          stroke: '#94a3b8',
        })
        .children(
          [90, 180, 270].map(r =>
            h.ellipse.attrs({
              rx: String(r * 1.45),
              ry: String(r * 0.96),
              opacity: '0.16',
              'stroke-dasharray': r === 270 ? 'none' : '3 6',
            })
          ),
          h.path.attrs({
            d: 'M-465 0H465 M0 -298V298',
            opacity: '0.12',
            'stroke-dasharray': '2 6',
          }),
          h.path.attrs({
            d: 'M-8 0H8M0 -8V8M-392 -6v12M392 -6v12M-6 -259h12M-6 259h12',
            opacity: '0.55',
          })
        )
    );
}

function legend(h: H) {
  return h.div
    .class(
      'mx-3 mb-3 flex w-fit flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-slate-700/60 bg-slate-950/65 px-3 py-1.5 text-[11px] text-slate-300'
    )
    .children(
      [
        ['Selected', 'size-2.5 rounded-full border-2 border-white'],
        [
          'Skeleton',
          'size-2.5 rounded-full border border-dashed border-cyan-300',
        ],
        [
          'Hotspot',
          'size-2 rounded-full bg-orange-400 shadow-[0_0_6px_#fb923c]',
        ],
        ['Co-Change Ghost', 'w-4 border-t-2 border-dashed border-fuchsia-400'],
      ].map(([name, mark]) =>
        h.span
          .class('inline-flex items-center gap-1.5')
          .children(h.span.class(mark), name)
      ),
      h.span.class('text-slate-400').children('Size = Tokens')
    );
}

function dot(h: H, color: string) {
  return h.span
    .class('size-2 shrink-0 rounded-full')
    .style({ backgroundColor: color });
}

function inspector(
  h: H,
  m: AppModel,
  stars: Star[],
  current: Star | undefined,
  paths: string[]
) {
  const active = current?.node;
  const hit = current?.hit;
  const stat = (label: string, value: string | number) =>
    h.span
      .class(
        'flex items-baseline gap-1.5 rounded-md bg-muted px-2 py-1 text-[11px] text-muted-foreground'
      )
      .children(
        label,
        h.strong
          .class('text-xs text-foreground tabular-nums')
          .children(String(value))
      );
  return h.aside.class('rw-map-side rw-stack overflow-y-auto').children(
    current &&
      active &&
      h.div
        .class('grid shrink-0 gap-3 border-b pb-4')
        .children(
          h.div
            .class('grid gap-1')
            .children(
              h.div
                .class(
                  'flex items-center gap-1.5 text-xs text-muted-foreground'
                )
                .children(icon(h, Crosshair, 14), 'Active Star'),
              h.h2
                .class('flex items-center gap-2')
                .children(dot(h, current.color), active.name),
              h.small
                .class('font-mono select-text')
                .children(active.relativePath)
            ),
          h.div
            .class('flex flex-wrap gap-1.5')
            .children(
              stat('Fan-In', active.fanIn),
              stat('Fan-Out', active.fanOut),
              stat('Tokens', fmt(active.tokens)),
              hit && stat('Danger', Math.round(hit.dangerScore)),
              hit && stat('Commits', hit.commitCount)
            ),
          hit &&
            h.small
              .class('flex items-center gap-1.5')
              .children(
                icon(h, Flame, 14),
                hit.bossName + ' · ' + hit.totalChurn + ' lines of churn'
              ),
          h.div
            .class('grid grid-cols-3 gap-1.5')
            .children(
              button(
                h,
                'Open',
                M.ReadFile({ path: active.path }),
                FileCode,
                'secondary'
              ),
              button(
                h,
                current.selected ? 'Unselect' : 'Select',
                M.ToggleFile({ path: active.path }),
                undefined,
                'brand'
              ),
              button(
                h,
                current.skeleton ? 'Full' : 'Skeleton',
                M.ToggleSkeleton({ path: active.path }),
                undefined,
                'outline'
              )
            ),
          button(
            h,
            'Summon Accomplices (' + paths.length + ')',
            M.AddContext({ paths: [active.path, ...paths], skeleton: false }),
            Network,
            'outline',
            !paths.length
          )
        ),
    h.div
      .class('rw-line')
      .children(h.strong('Stars · ' + stars.length), h.small('Fan-In')),
    input(h, m, 'starSearch', 'Find a star…').key('star-search'),
    h.div
      .class('rw-record-list')
      .style({ minHeight: '92px' })
      .children(
        stars.map(({ node, color, focused }) =>
          h.button
            .key(node.id)
            .attrs({
              'aria-pressed': focused ? 'true' : 'false',
              title: node.relativePath,
            })
            .on('click', M.SelectStar({ path: node.path }))
            .children(
              h.span
                .class('flex items-center gap-2')
                .children(
                  dot(h, color),
                  h.span
                    .class('min-w-0 grow')
                    .children(
                      h.span.class('block font-medium').children(node.name),
                      h.small
                        .class('block font-mono')
                        .children(node.relativePath)
                    ),
                  h.span
                    .class(
                      'shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[11px] text-secondary-foreground tabular-nums'
                    )
                    .children(String(node.fanIn))
                )
            )
        ),
        !stars.length &&
          h.small('No matching stars. Try another file or sector.')
      )
  );
}

export function ConstellationView(h: H, m: AppModel) {
  const g = m.constellation;
  if (!g) return EmptyWorkspace(h, m, 'Repo Constellation');
  if (!g.nodes.length)
    return h.div
      .class('rw-empty')
      .children(
        'No supported source files found.',
        button(h, 'Open folder', M.OpenFolder())
      );

  const basenameCounts = new Map<string, number>();
  const sectors = new Map<string, number>();
  for (const node of g.nodes) {
    const base = basename(node.relativePath);
    basenameCounts.set(base, (basenameCounts.get(base) ?? 0) + 1);
    sectors.set(node.group, (sectors.get(node.group) ?? 0) + 1);
  }
  const groups = [...sectors.keys()].sort(
    (a, b) => sectors.get(b)! - sectors.get(a)! || a.localeCompare(b)
  );
  const colors = new Map(
    groups.map((group, i) => [group, palette[i % palette.length]])
  );
  const query = m.starSearch.trim().toLowerCase();
  const sector = groups.find(group => group.toLowerCase() === query);
  const nodes = g.nodes.filter(n =>
    sector ? n.group === sector : n.relativePath.toLowerCase().includes(query)
  );
  const byId = new Map(nodes.map(n => [n.id, n]));
  const hot = new Map(m.archaeology?.hotspots.map(x => [x.relativePath, x]));
  const pairs = m.archaeology?.coChangePairs ?? [];
  const coChanges = new Map<string, number>();
  for (const { fileA, fileB } of pairs) {
    for (const file of [fileA, fileB])
      coChanges.set(file, (coChanges.get(file) ?? 0) + 1);
  }
  const beams =
    m.lens === 'gravity'
      ? []
      : pairs.flatMap(pair => {
          const a = byId.get(pair.fileA),
            b = byId.get(pair.fileB);
          return a && b ? [{ a, b, pair }] : [];
        });
  const endpoints = new Set(beams.flatMap(({ a, b }) => [a.id, b.id]));
  const active =
    nodes.find(n => n.path === m.starPath) ??
    (m.lens === 'ghosts' ? beams[0]?.a : undefined) ??
    (m.lens === 'hotspots'
      ? m.archaeology?.hotspots.map(x => byId.get(x.relativePath)).find(Boolean)
      : undefined) ??
    nodes.find(n => n.relativePath === g.mostHauntedHub) ??
    nodes[0];
  const selected = new Set(m.selectedFilePaths);
  const skeleton = new Set(m.skeletonFilePaths);
  const stars = nodes.map(node => {
    const hit = hot.get(node.relativePath);
    const focused = node === active;
    const radius = Math.max(
      5,
      Math.min(18, 4.5 + Math.sqrt(node.tokens) * 0.19)
    );
    const chosen = selected.has(node.path),
      skel = skeleton.has(node.path);
    return {
      node,
      radius,
      focused,
      hit,
      selected: chosen,
      skeleton: skel,
      color: colors.get(node.group)!,
      endpoint: endpoints.has(node.id),
      coChanges: coChanges.get(node.id) ?? 0,
      extent: radius + (focused ? 15 : hit ? 10 : chosen || skel ? 6 : 4),
    };
  });
  const current = stars.find(s => s.focused);
  const paths = pairs
    .filter(x => x.fileA === active?.id || x.fileB === active?.id)
    .map(x => (x.fileA === active.id ? x.fileB : x.fileA))
    .map(
      p =>
        g.nodes.find(n => n.id === p)?.path ??
        hot.get(p)?.path ??
        m.rootPath + '/' + p
    );

  const filter = (value: string) => M.SetField({ field: 'starSearch', value });
  const connected = (a: string, b: string) =>
    a === active?.id || b === active?.id;
  return h.section.class('rw-full rw-observatory-bg').children(
    h.div.class('rw-toolbar').children(
      h.h2('Repo Constellation'),
      h.div.class('rw-mini-tabs').children(
        (['gravity', 'hotspots', 'ghosts'] as const).map(lens =>
          h.button
            .attr('aria-pressed', m.lens === lens ? 'true' : 'false')
            .on('click', M.SetLens({ lens }))
            .children(
              icon(
                h,
                { gravity: Orbit, hotspots: Flame, ghosts: Ghost }[lens],
                14
              ),
              titleCase(lens)
            )
        )
      ),
      h.div
        .class('rw-line')
        .children(
          h.small(g.nodes.length + ' stars · ' + g.totalEdges + ' imports'),
          iconButton(h, 'Reload map', M.LoadConstellation(), RefreshCw)
        )
    ),
    h.div.class('rw-chart').children(
      h.div.class('flex min-h-0 min-w-0 flex-col gap-3 p-3 lg:p-4').children(
        h.div
          .class('flex max-h-24 shrink-0 flex-wrap gap-1.5 overflow-y-auto')
          .children(
            ['', ...groups].map(group =>
              h.button
                .class(
                  'inline-flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-1 text-xs hover:bg-accent aria-pressed:border-brand aria-pressed:bg-brand-wash'
                )
                .attr(
                  'aria-pressed',
                  (group ? group === sector : !query) ? 'true' : 'false'
                )
                .on('click', filter(group))
                .children(
                  group && dot(h, colors.get(group)!),
                  h.span.class('wrap-anywhere').children(group || 'All'),
                  h.span
                    .class('text-[11px] text-muted-foreground tabular-nums')
                    .children(String(sectors.get(group) ?? g.nodes.length))
                )
            )
          ),
        h.div
          .class(
            'relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-700/80 shadow-sm'
          )
          .style({
            background:
              'radial-gradient(ellipse at 48% 46%, #171f3b 0%, #0b1022 58%, #060915 100%)',
          })
          .children(
            current && starHud(h, current),
            h.svg
              .class('min-h-0 w-full flex-1')
              .attrs({
                viewBox: '0 0 1000 640',
                'aria-label': 'Repository dependencies',
                role: 'img',
              })
              .children(
                sky(h),
                g.edges.map(({ source, target }) => {
                  const a = byId.get(source),
                    b = byId.get(target);
                  if (!a || !b) return null;
                  const lit = connected(source, target);
                  return h.line.attrs({
                    x1: String(a.x),
                    y1: String(a.y),
                    x2: String(b.x),
                    y2: String(b.y),
                    stroke: lit ? '#c7d2fe' : '#94a3b8',
                    opacity: lit ? '0.92' : '0.14',
                    'stroke-width': lit ? '1.8' : '1',
                  });
                }),
                beams.map(({ a, b, pair }) => {
                  const lit = connected(a.id, b.id);
                  return h.path
                    .attrs({
                      d: ghostPath(a, b),
                      fill: 'none',
                      stroke: '#e879f9',
                      'stroke-dasharray': '5 4',
                      'stroke-width': lit ? '2.6' : '1.8',
                      opacity: lit
                        ? '0.92'
                        : m.lens === 'ghosts'
                          ? '0.78'
                          : '0.58',
                    })
                    .children(
                      h
                        .el('title')
                        .children(
                          `${a.name} + ${b.name} · ${pair.coCommits} shared commits`
                        )
                    );
                }),
                stars.map(star => drawStar(h, star, m.lens)),
                labelLayer(h, stars, basenameCounts, m.lens),
                stars.map(star => starProbe(h, star, basenameCounts))
              ),
            !nodes.length &&
              h.button
                .class(
                  'absolute inset-0 m-auto h-fit w-fit rounded-lg border border-slate-700 px-3 py-2 text-slate-200 hover:bg-slate-800'
                )
                .on('click', filter(''))
                .children('Show all stars'),
            legend(h)
          )
      ),
      inspector(h, m, stars, current, paths)
    )
  );
}
