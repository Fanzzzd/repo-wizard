import { RefreshCw } from 'lucide';
import { M, type H, type AppModel } from '../types';
import type { ConstellationNode, FileHotspot } from '../../types';
import { basename, relative } from '../state/domain';
import { fileIcon } from './FileIcon';
import { button, input, iconButton } from './controls';
import { EmptyWorkspace } from './Launchpad';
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

interface PlacedLabel {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fontSize: number;
  readonly textWidth: number;
  readonly text: string;
  readonly focused: boolean;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}
interface LabelCache {
  readonly graph: AppModel['constellation'];
  readonly lens: AppModel['lens'];
  readonly query: string;
  readonly activeId: string | undefined;
  readonly placed: PlacedLabel[];
}
let labelCache: LabelCache | null = null;

function computeLabels(
  graph: AppModel['constellation'],
  stars: Star[],
  basenameCounts: Map<string, number>,
  lens: AppModel['lens'],
  query: string,
  activeId: string | undefined
): PlacedLabel[] {
  if (
    labelCache &&
    labelCache.graph === graph &&
    labelCache.lens === lens &&
    labelCache.query === query &&
    labelCache.activeId === activeId
  )
    return labelCache.placed;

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
  const placed: PlacedLabel[] = [];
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
    placed.push({
      x: box.x,
      y: box.y,
      width,
      height,
      fontSize,
      textWidth,
      text,
      focused,
      x1: x + (tx - x) * scale,
      y1: y + (ty - y) * scale,
      x2: tx,
      y2: ty,
    });
  }
  labelCache = { graph, lens, query, activeId, placed };
  return placed;
}

function labelLayer(
  h: H,
  graph: AppModel['constellation'],
  stars: Star[],
  basenameCounts: Map<string, number>,
  lens: AppModel['lens'],
  query: string,
  activeId: string | undefined
) {
  const placed = computeLabels(
    graph,
    stars,
    basenameCounts,
    lens,
    query,
    activeId
  );
  const connectors = placed.map(p =>
    h.line.attrs({
      x1: String(p.x1),
      y1: String(p.y1),
      x2: String(p.x2),
      y2: String(p.y2),
      stroke: p.focused ? 'var(--brand)' : 'var(--muted-foreground)',
      'stroke-width': '0.75',
      opacity: p.focused ? '0.85' : '0.55',
    })
  );
  const labels = placed.map(p => {
    const left = p.x - p.width / 2,
      top = p.y - p.height / 2;
    return h.g.children(
      h.rect.attrs({
        x: String(left),
        y: String(top),
        width: String(p.width),
        height: String(p.height),
        rx: '4',
        fill: 'var(--card)',
        stroke: p.focused ? 'var(--brand)' : 'none',
        'stroke-width': p.focused ? '1' : '0.75',
      }),
      h.svgText
        .class('font-mono')
        .attrs({
          x: String(p.x),
          y: String(p.y + p.fontSize * 0.34),
          'text-anchor': 'middle',
          'font-size': String(p.fontSize),
          'font-weight': p.focused ? '600' : '500',
          textLength: String(p.textWidth),
          lengthAdjust: 'spacingAndGlyphs',
          fill: 'var(--foreground)',
        })
        .children(p.text)
    );
  });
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

function marker(h: H, s: Star, lens: AppModel['lens']) {
  const { node, radius: r, focused, selected, skeleton } = s;
  const select = M.SelectStar({ path: node.path });
  return h.g
    .class('rw-node')
    .attrs({
      role: 'button',
      tabindex: '0',
      'aria-label': node.relativePath,
      'aria-pressed': focused ? 'true' : 'false',
      transform: 'translate(' + node.x + ' ' + node.y + ')',
    })
    .on('click', select)
    .on('keydown', e =>
      e.key === 'Enter' || e.key === ' ' ? select : undefined
    )
    .children(
      h.el('title').children(node.relativePath),
      h.circle.attrs({ r: '20', fill: 'transparent' }),
      h.circle.attrs({
        r: String(r),
        fill: focused ? 'var(--brand)' : 'var(--muted-foreground)',
      }),
      selected &&
        h.circle.attrs({
          r: String(r + 4),
          fill: 'none',
          stroke: 'var(--brand)',
          'stroke-width': '2',
          'vector-effect': 'non-scaling-stroke',
          'stroke-dasharray': skeleton ? '4 3' : undefined,
        }),
      lens === 'hotspots' &&
        s.hit &&
        h.path.attrs({
          d: 'M -6 -18 L 0 -29 L 6 -18 Z',
          fill: 'var(--warning)',
        })
    );
}
function inspector(
  h: H,
  stars: Star[],
  current: Star | undefined,
  paths: string[]
) {
  const active = current?.node,
    hit = current?.hit;
  return h.aside
    .class('rw-map-side')
    .attr('aria-label', 'File inspector')
    .children(
      active &&
        current &&
        h.section.class('rw-stack').children(
          h.strong('Selected file'),
          h.code(active.relativePath),
          h.p(
            'Fan-in ' +
              active.fanIn +
              ' · Fan-out ' +
              active.fanOut +
              ' · ~' +
              active.tokens +
              ' tokens'
          ),
          hit &&
            h.p(
              hit.commitCount +
                ' commits · ' +
                hit.totalChurn +
                ' lines of churn · Churn score ' +
                hit.dangerScore
            ),
          current.coChanges > 0 &&
            h.p('Changed together with ' + current.coChanges + ' files'),
          h.div
            .class('rw-actions')
            .children(
              button(h, 'Open', M.ReadFile({ path: active.path })),
              button(
                h,
                current.selected ? 'Remove' : 'Select',
                M.ToggleFile({ path: active.path }),
                undefined,
                'outline'
              ),
              button(
                h,
                current.skeleton ? 'Full' : 'Outline',
                M.ToggleSkeleton({ path: active.path })
              )
            ),
          !!paths.length &&
            button(
              h,
              'Add file and ' +
                paths.length +
                ' related ' +
                (paths.length === 1 ? 'file' : 'files'),
              M.AddContext({
                paths: [active.path, ...paths],
                skeleton: false,
              }),
              undefined,
              'outline'
            )
        ),
      h.strong('Files · ' + stars.length),
      h.nav.attr('aria-label', 'Map files').children(
        stars.map(({ node, focused }) =>
          h.button
            .key(node.id)
            .attrs({
              'aria-pressed': focused ? 'true' : 'false',
              title: node.relativePath,
            })
            .on('click', M.SelectStar({ path: node.path }))
            .children(fileIcon(h, node.relativePath), node.relativePath)
        ),
        !stars.length && h.p('No matching files.')
      )
    );
}

export function ConstellationView(h: H, m: AppModel) {
  const g = m.constellation;
  if (!g) return EmptyWorkspace(h, m, 'Dependency map');
  if (!g.nodes.length)
    return h.div.class('rw-empty').children('No supported source files found.');
  const history =
    !!m.archaeology?.isGitRepo && m.archaeology.commitsScanned > 0;
  const lens = history ? m.lens : 'gravity';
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
    lens !== 'ghosts'
      ? []
      : pairs.flatMap(pair => {
          const a = byId.get(pair.fileA),
            b = byId.get(pair.fileB);
          return a && b ? [{ a, b, pair }] : [];
        });
  const endpoints = new Set(beams.flatMap(({ a, b }) => [a.id, b.id]));
  const active =
    nodes.find(n => n.path === m.starPath) ??
    (lens === 'ghosts' ? beams[0]?.a : undefined) ??
    (lens === 'hotspots'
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
      Math.min(11, 4.5 + Math.sqrt(node.tokens) * 0.19)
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

      endpoint: endpoints.has(node.id),
      coChanges: coChanges.get(node.id) ?? 0,
      extent: radius + (focused ? 15 : hit ? 30 : chosen || skel ? 6 : 4),
    };
  });
  const current = stars.find(s => s.focused);

  const available = new Map(m.files.map(p => [relative(m, p), p]));
  const paths = [
    ...new Set(
      pairs
        .filter(p => p.fileA === active?.id || p.fileB === active?.id)
        .flatMap(p => {
          const key = p.fileA === active.id ? p.fileB : p.fileA;
          const path = available.get(key);
          return path ? [path] : [];
        })
    ),
  ];
  const connected = (a: string, b: string) =>
    a === active?.id || b === active?.id;
  return h.section.class('rw-map').children(
    h.div.class('rw-utility-head').children(
      h.h2('Dependency map'),
      h.div.class('rw-actions').children(
        (['gravity', 'hotspots', 'ghosts'] as const).map(id =>
          button(
            h,
            {
              gravity: 'Imports',
              hotspots: 'Hotspots',
              ghosts: 'Co-changes',
            }[id],
            M.SetLens({ lens: id }),
            undefined,
            'ghost',
            !history && id !== 'gravity',
            { pressed: lens === id }
          )
        )
      ),
      input(h, m, 'starSearch', 'Find a file…'),
      iconButton(h, 'Reload map', M.LoadConstellation(), RefreshCw)
    ),
    h.div.class('rw-map-body').children(
      h.div.class('rw-map-canvas').children(
        h.div.class('rw-actions').children(
          h.small(
            g.totalFiles >= nodes.length && g.totalFiles
              ? 'Showing ' + nodes.length + ' of ' + g.totalFiles + ' files'
              : nodes.length + ' files'
          ),
          !history && h.span('No Git history available. Showing imports.'),
          lens === 'ghosts' &&
            !beams.length &&
            h.span('No co-changes found for these files.'),
          groups.length > 1 &&
            h.label.class('rw-select').children(
              h.select
                .attr('aria-label', 'Directory group')
                .value(sector ?? '')
                .on('change', e =>
                  M.SetField({ field: 'starSearch', value: e.value })
                )
                .children(
                  h.option.attr('value', '').children('All directories'),
                  groups.map(group =>
                    h.option.attr('value', group).children(group)
                  )
                )
            )
        ),
        h.svg
          .attrs({
            viewBox: '0 0 1000 640',
            'aria-label': 'Dependency map',
            role: 'group',
          })
          .children(
            g.edges.map(({ source, target }) => {
              const a = byId.get(source),
                b = byId.get(target);
              if (!a || !b) return null;
              const lit = connected(source, target);
              return h.line
                .attrs({
                  x1: String(a.x),
                  y1: String(a.y),
                  x2: String(b.x),
                  y2: String(b.y),
                  stroke: lit ? 'var(--brand)' : 'var(--muted-foreground)',
                  opacity: lit ? '1' : '0.32',
                  'stroke-width': lit ? '2' : '1',
                  'vector-effect': 'non-scaling-stroke',
                })
                .children(
                  h
                    .el('title')
                    .children(a.relativePath + ' imports ' + b.relativePath)
                );
            }),
            beams.map(({ a, b, pair }) => {
              const lit = connected(a.id, b.id);
              return h.path
                .attrs({
                  d: ghostPath(a, b),
                  fill: 'none',
                  stroke: 'var(--brand)',
                  'stroke-dasharray': '5 4',
                  'stroke-width': lit ? '2' : '1',
                  'vector-effect': 'non-scaling-stroke',
                  opacity: lit ? '1' : '0.5',
                })
                .children(
                  h
                    .el('title')
                    .children(
                      a.name +
                        ' + ' +
                        b.name +
                        ' · ' +
                        pair.coCommits +
                        ' shared commits'
                    )
                );
            }),
            stars.map(s => marker(h, s, lens)),
            labelLayer(h, g, stars, basenameCounts, lens, query, active?.id)
          ),
        h.small(
          'Size · Estimated tokens. Solid ring · In context. Dashed ring · Outline.',
          lens === 'hotspots'
            ? ' Triangle · High churn.'
            : lens === 'ghosts'
              ? ' Dashed lines · Changed together.'
              : ' Solid lines · Imports.'
        )
      ),
      inspector(h, stars, current, paths)
    )
  );
}
