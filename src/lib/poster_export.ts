import { readFileContent, writeFileContent } from '../services/tauriApi';

export type TarotEmblem =
  | 'volcanic-tower'
  | 'twin-ouroboros'
  | 'atlas-pillar'
  | 'leviathan-scroll'
  | 'fossilized-scroll'
  | 'hermit-lantern';

export interface TarotPosterCard {
  readonly emblem?: TarotEmblem | undefined;
  readonly roman: string;
  readonly horizon: string;
  readonly arcanaTitle: string;
  readonly subtitle: string;
  readonly targetPath: string;
  readonly metricHeadline: string;
  readonly metricDetail: string;
  readonly lore: string;
  readonly accentHex: string;
}

export interface TarotPosterInput {
  readonly repoName: string;
  readonly totalFiles: number;
  readonly commitsScanned: number;
  readonly cards: ReadonlyArray<TarotPosterCard>;
}

function escapeXml(value: string): string {
  return value
    .replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '�')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

type Attributes = Record<string, string>;

// Both the live cards and the standalone poster draw this same 220 × 112 plate.
// The caller scopes paint IDs and supplies either Effect UI nodes or XML.
export function tarotArtwork<T>(
  kind: TarotEmblem,
  ink: string,
  id: string,
  el: (tag: string, attrs: Attributes, children?: T[]) => T
): T[] {
  const gold = '#ffda86',
    night = '#101225',
    light = '#fff4d0';
  const metal = 'url(#' + id + '-metal)';
  const glow = 'url(#' + id + '-halo)';
  const path = (
    d: string,
    stroke = ink,
    fill = 'none',
    width = 1.5,
    attrs: Attributes = {}
  ) => el('path', { d, stroke, fill, 'stroke-width': String(width), ...attrs });
  const circle = (
    x: number,
    y: number,
    r: number,
    fill: string,
    stroke = 'none',
    width = 1,
    attrs: Attributes = {}
  ) =>
    el('circle', {
      cx: String(x),
      cy: String(y),
      r: String(r),
      fill,
      stroke,
      'stroke-width': String(width),
      ...attrs,
    });
  const line = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    stroke: string,
    attrs: Attributes = {}
  ) =>
    el('line', {
      x1: String(x1),
      y1: String(y1),
      x2: String(x2),
      y2: String(y2),
      stroke,
      ...attrs,
    });
  const star = (x: number, y: number, r: number, color = gold) =>
    path(
      'M0 -1 Q.12 -.12 .85 0 Q.12 .12 0 1 Q-.12 .12 -.85 0 Q-.12 -.12 0 -1Z',
      'none',
      color,
      1.5,
      { transform: `translate(${x} ${y}) scale(${r})` }
    );
  const stop = (offset: string, color: string, opacity = '1') =>
    el('stop', { offset, 'stop-color': color, 'stop-opacity': opacity });

  function figure() {
    switch (kind) {
      case 'volcanic-tower':
        return [
          circle(110, 54, 34, '#ff58361a', '#ff895766'),
          path(
            'M46 98L77 73 85 78 104 56 130 78 142 69 174 98',
            '#fe937385',
            '#291b2a'
          ),
          path('M73 100L91 88 97 37H124L130 88 147 100Z', metal, night, 2),
          path(
            'M95 43L91 39V29H98V34H105V29H114V34H121V29H128V39L124 43Z',
            gold,
            '#482538'
          ),
          path(
            'M95 49H124M93 67H127M91 85H129M77 96H143',
            '#b85e62',
            'none',
            1
          ),
          path(
            'M101 63V56Q104 50 107 56V63ZM115 82V75Q118 69 121 75V82Z',
            'none',
            gold
          ),
          path(
            'M145 5L108 26 119 28 100 44 108 42 101 55 130 33 123 31Z',
            light,
            '#ffcd53',
            1
          ),
          path(
            'M113 45L109 59 116 65 104 77 110 82 100 99',
            '#ff533c',
            'none',
            4
          ),
          path(
            'M113 45L109 59 116 65 104 77 110 82 100 99M107 75L97 71',
            '#ffe079'
          ),
          path('M69 101H151M85 105H135', gold, 'none', 1),
          ...[
            [72, 44],
            [80, 62],
            [85, 28],
            [142, 57],
            [151, 38],
            [61, 81],
            [158, 86],
          ].flatMap(([x, y]) => [
            circle(x, y, 6, glow),
            circle(x, y, 1.65, gold),
          ]),
        ];
      case 'twin-ouroboros':
        return [
          ...[gold, '#ef8bff'].flatMap((color, i) => {
            const x = i ? 134 : 86;
            return [
              circle(x, 57, 34, 'none', color, 4),
              circle(x, 57, 28, 'none', color, 1, {
                'stroke-dasharray': '1 4',
              }),
              circle(x, 57, 10, glow),
              star(x, 57, 10, color),
              path(
                'M48 59Q45 38 62 30L59 43 49 51Z',
                color,
                night,
                1.5,
                i ? { transform: 'rotate(180 110 57)' } : {}
              ),
              circle(i ? 164 : 56, i ? 74 : 40, 1.6, color),
            ];
          }),
          path('M99 26Q111 30 117 43', night, 'none', 8),
          path('M99 25.6A34 34 0 0 1 117 43', gold, 'none', 4),
          line(96, 57, 124, 57, light, { 'stroke-dasharray': '2 3' }),
          star(110, 57, 5, light),
          star(110, 14, 8),
          star(110, 100, 7),
        ];
      case 'atlas-pillar':
        return [
          circle(110, 37, 26, '#272252', metal, 2),
          path(
            'M84 37a26 9 0 1 0 52 0a26 9 0 1 0 -52 0 M110 11a11 26 0 1 0 0 52a11 26 0 1 0 0 -52',
            ink,
            'none',
            1.2,
            { transform: 'rotate(24 110 37)' }
          ),
          path(
            'M59 37a51 12 0 1 0 102 0a51 12 0 1 0 -102 0',
            gold,
            'none',
            1.25,
            { transform: 'rotate(-15 110 37)' }
          ),
          circle(110, 37, 14, glow),
          star(110, 37, 9, light),
          circle(61, 50, 3, ink),
          circle(158, 22, 3, gold),
          path(
            'M88 63H132L128 69H92ZM97 69H123L125 95H95ZM90 95H130L135 102H85Z',
            metal,
            '#211f43',
            1.8
          ),
          ...[101, 107, 113, 119].map(x => line(x, 72, x, 92, ink)),
          line(78, 105, 142, 105, gold),
        ];
      case 'leviathan-scroll':
        return [
          path(
            'M35 87Q47 80 60 87T85 87T110 87T135 87T160 87T185 87M51 96Q62 90 74 96T98 96T122 96T146 96T170 96',
            '#7fcaff',
            'none',
            1.3
          ),
          path(
            'M42 61C46 30 87 25 116 39S151 66 164 43Q147 42 144 24Q160 23 168 35Q176 22 193 25Q187 41 171 44C161 81 113 87 77 79Q49 74 42 61Z',
            metal,
            '#282558',
            2
          ),
          path(
            'M43 61Q62 71 83 65M53 68Q64 77 85 75M76 47H117M84 53H108M92 41H103',
            ink,
            'none',
            1.2
          ),
          path('M90 63Q98 81 125 83Q119 69 111 64', gold, '#363061'),
          circle(63, 54, 3, gold),
          star(106, 19, 10),
          path('M73 30Q69 17 60 22M75 29Q79 16 86 19', '#86cfff'),
        ];
      case 'fossilized-scroll':
        return [
          path('M110 4L162 56 110 108 58 56Z', '#7ce4cc80', 'none', 1, {
            'stroke-dasharray': '2 3',
          }),
          path('M83 20H137V25H83ZM83 87H137V92H83Z', gold, '#423934'),
          path(
            'M90 26C90 44 107 49 107 56C107 63 90 68 90 86H130C130 68 113 63 113 56C113 49 130 44 130 26Z',
            metal,
            '#142830',
            2
          ),
          path(
            'M96 37Q110 40 124 37L110 53ZM94 84Q104 80 110 72Q116 80 126 84Z',
            'none',
            gold
          ),
          line(110, 55, 110, 73, gold, { 'stroke-dasharray': '2 3' }),
          ...[84, 136].map(x => line(x, 29, x, 83, ink)),
          path('M68 45A12 12 0 1 0 76 65Q59 64 68 45Z', 'none', gold),
          star(153, 56, 10),
          star(110, 11, 6),
          star(110, 101, 6),
        ];
      case 'hermit-lantern':
        return [
          ...Array.from({ length: 16 }, (_, i) =>
            line(140, 60, i % 2 ? 151 : 160, 60, i % 2 ? ink : gold, {
              transform: `rotate(${i * 22.5} 110 60)`,
              opacity: '.6',
            })
          ),
          line(110, 3, 110, 18, gold, { 'stroke-dasharray': '3 2' }),
          circle(110, 23, 6, night, gold, 1.8),
          path(
            'M85 42L110 27 135 42 130 46H90ZM89 83H131L123 92H97Z',
            metal,
            '#233338',
            2
          ),
          path('M90 46H130L125 83H95Z', ink, '#0d1d29', 2),
          circle(110, 64, 19, glow),
          path('M110 48L119 64 110 80 101 64Z', gold, '#ffcf5e66'),
          star(110, 64, 12, light),
          star(110, 99, 6),
        ];
    }
  }

  return [
    el('defs', {}, [
      el('radialGradient', { id: id + '-halo' }, [
        stop('0%', gold, '.78'),
        stop('45%', ink, '.35'),
        stop('100%', ink, '0'),
      ]),
      el(
        'linearGradient',
        { id: id + '-metal', x1: '0%', x2: '100%', y1: '0%', y2: '80%' },
        [
          stop('0%', ink),
          stop('46%', light),
          stop('70%', gold),
          stop('100%', ink),
        ]
      ),
    ]),
    circle(110, 56, 63, glow, 'none', 1, { opacity: '.54' }),
    circle(110, 56, 49, 'none', ink, 1, {
      'stroke-dasharray': '1 4',
      opacity: '.55',
    }),
    circle(110, 56, 43, 'none', gold, 1, { opacity: '.22' }),
    ...[0, 1].map(i =>
      el(
        'g',
        { transform: i ? 'translate(220 0) scale(-1 1)' : 'translate(0 0)' },
        [
          line(6, 56, 40, 56, ink, { opacity: '.45' }),
          star(42, 56, 6),
          star(23, 32, 3, ink),
          star(56, 18, 4, light),
          star(29, 83, 4, ink),
          ...Array.from({ length: 11 }, (_, j) =>
            circle(
              5 + ((j * 31) % 49),
              9 + ((j * 19) % 91),
              j % 3 ? 0.65 : 1,
              j % 2 ? gold : ink
            )
          ),
        ]
      )
    ),
    ...figure(),
  ];
}

function svgElement(tag: string, attrs: Attributes, children?: string[]) {
  const attributes = Object.entries(attrs)
    .map(([name, value]) => ` ${name}="${escapeXml(value)}"`)
    .join('');
  return children
    ? `<${tag}${attributes}>${children.join('')}</${tag}>`
    : `<${tag}${attributes}/>`;
}

// Leave room for wide glyphs in repository and file names. Iterate by code
// point so truncation never leaves an unpaired surrogate in the SVG.
function fitText(value: string, limit: number, keepEnd = false) {
  const chars = Array.from(value);
  if (keepEnd) chars.reverse();
  let width = 0;
  for (const [i, char] of chars.entries()) {
    width += char.codePointAt(0)! >= 0x2e80 ? 2 : 1;
    if (width > limit) {
      const kept = chars.slice(0, i - 1);
      return keepEnd ? '…' + kept.reverse().join('') : kept.join('') + '…';
    }
  }
  return value;
}

function wrapText(text: string, maxChars: number, maxLines: number) {
  const lines: string[] = [];
  let remaining = text.trim().replace(/\s+/g, ' ');
  while (remaining.length > maxChars && lines.length < maxLines - 1) {
    const space = remaining.lastIndexOf(' ', maxChars);
    const end = space > 0 ? space : maxChars;
    lines.push(remaining.slice(0, end));
    remaining = remaining.slice(end).trimStart();
  }
  if (remaining) lines.push(fitText(remaining, maxChars));
  return lines;
}

/**
 * Generates a crisp, self-contained 1200x630 OG/X-ready SVG poster of the repo's
 * 3-card Tarot reading for viral sharing on X, Hacker News, or GitHub READMEs.
 */
export function buildTarotPosterSvg(input: TarotPosterInput): string {
  const cards = input.cards.slice(0, 3);
  const cardWidth = 344;
  const cardGap = 24;
  const startX = 60;
  const startY = 124;
  const cardHeight = 438;
  const repoTitle = fitText(input.repoName, 36);
  const titleSize = repoTitle.length > 22 ? 23 : 30;

  const cardsMarkup = cards
    .map((c, idx) => {
      const ink = /^#(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(c.accentHex)
        ? c.accentHex
        : '#b7b1ff';
      const artwork = c.emblem
        ? tarotArtwork(c.emblem, ink, `arcana-${idx}`, svgElement).join('')
        : `<text x="110" y="66" text-anchor="middle" fill="${ink}" font-family="Georgia, serif" font-size="32">${escapeXml(c.roman)}</text>`;
      const x = startX + idx * (cardWidth + cardGap);
      const loreLines = wrapText(c.lore, 36, 4);
      const relTrunc = fitText(c.targetPath, 34, true);

      return `
      <g transform="translate(${x}, ${startY})">
        <defs>
          <linearGradient id="card-glow-${idx}" x2="0%" y2="100%">
            <stop offset="0%" stop-color="${ink}" stop-opacity=".14"/>
            <stop offset="100%" stop-color="${ink}" stop-opacity="0"/>
          </linearGradient>
          <radialGradient id="sky-${idx}" cx="50%" cy="0%" r="90%">
            <stop offset="0%" stop-color="${ink}" stop-opacity=".18"/>
            <stop offset="100%" stop-color="#080b16" stop-opacity="0"/>
          </radialGradient>
        </defs>
        <rect width="${cardWidth}" height="${cardHeight}" rx="18" fill="#101321" stroke="${ink}" stroke-opacity=".48" stroke-width="1.5"/>
        <rect x="1" y="1" width="${cardWidth - 2}" height="214" rx="17" fill="url(#card-glow-${idx})"/>
        <path d="M50 30H102 M242 30H294" stroke="${ink}" opacity=".48"/>
        <text x="172" y="34" text-anchor="middle" fill="${ink}" font-family="ui-monospace, Menlo, monospace" font-size="12" font-weight="700" letter-spacing="2">${escapeXml(c.roman)} · ${escapeXml(c.horizon)}</text>

        <rect x="22" y="54" width="300" height="114" rx="12" fill="#080b16" stroke="${ink}" stroke-opacity=".3"/>
        <rect x="22" y="54" width="300" height="114" rx="12" fill="url(#sky-${idx})"/>
        <g transform="translate(62 55)" fill="none" stroke-linecap="round" stroke-linejoin="round">${artwork}</g>

        <text x="${cardWidth / 2}" y="196" text-anchor="middle" fill="#fff2d9" font-family="Georgia, serif" font-size="23">${escapeXml(c.arcanaTitle)}</text>
        <text x="${cardWidth / 2}" y="215" text-anchor="middle" fill="${ink}" font-family="ui-monospace, Menlo, monospace" font-size="11" font-weight="600" letter-spacing="1.8">${escapeXml(c.subtitle.toUpperCase())}</text>

        <rect x="22" y="230" width="${cardWidth - 44}" height="34" rx="8" fill="#070911" stroke="#272d44"/>
        <text x="34" y="251" fill="#c7d2fe" font-family="ui-monospace, Menlo, monospace" font-size="12" font-weight="600">${escapeXml(relTrunc)}</text>

        <rect x="22" y="274" width="${cardWidth - 44}" height="52" rx="10" fill="#0b0e1b" stroke="#20253a"/>
        <text x="36" y="297" fill="#94a3b8" font-family="ui-monospace, Menlo, monospace" font-size="10.5" letter-spacing="0.8">${escapeXml(c.metricHeadline.toUpperCase())}</text>
        <text x="36" y="316" fill="#f8fafc" font-family="ui-monospace, Menlo, monospace" font-size="14" font-weight="700">${escapeXml(fitText(c.metricDetail, 30))}</text>

        ${loreLines
          .map(
            (line, lineIdx) =>
              `<text x="24" y="${356 + lineIdx * 20}" fill="#cbd5e1" font-family="-apple-system, BlinkMacSystemFont, Inter, sans-serif" font-size="13">${escapeXml(line)}</text>`
          )
          .join('\n')}
      </g>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <title>${escapeXml(input.repoName)} — Codebase Tarot Reading</title>
  <defs>
    <radialGradient id="bg-aura" cx="50%" cy="0%" r="75%">
      <stop offset="0%" stop-color="#4f46e5" stop-opacity="0.32"/>
      <stop offset="55%" stop-color="#0f172a" stop-opacity="0.1"/>
      <stop offset="100%" stop-color="#070911" stop-opacity="1"/>
    </radialGradient>
  </defs>

  <rect width="1200" height="630" fill="#070911"/>
  <rect width="1200" height="630" fill="url(#bg-aura)"/>

  <!-- Header -->
  <text x="60" y="58" fill="#a5b4fc" font-family="ui-monospace, Menlo, monospace" font-size="12" font-weight="700" letter-spacing="2.4">REPO WIZARD · GIT ARCHAEOLOGY &amp; IMPORT GRAVITY</text>
  <text x="60" y="94" fill="#f8fafc" font-family="-apple-system, BlinkMacSystemFont, Inter, sans-serif" font-size="${titleSize}" font-weight="800">${escapeXml(repoTitle)} — Codebase Tarot Reading</text>

  <rect x="896" y="42" width="244" height="36" rx="18" fill="#12172a" stroke="#313958"/>
  <text x="1018" y="65" text-anchor="middle" fill="#e2e8f0" font-family="ui-monospace, Menlo, monospace" font-size="12" font-weight="600">${escapeXml(String(input.totalFiles))} files · ${escapeXml(String(input.commitsScanned))} commits</text>

  ${cardsMarkup}

  <!-- Footer -->
  <text x="60" y="600" fill="#94a3b8" font-family="ui-monospace, Menlo, monospace" font-size="12">Generated locally with Repo Wizard (Rust + Tauri + Effect UI + ACP Read-Only Staging)</text>
  <text x="1140" y="600" text-anchor="end" fill="#94a3b8" font-family="ui-monospace, Menlo, monospace" font-size="12" font-weight="600">github.com/Fanzzzd/repo-wizard</text>
</svg>`;
}

/**
 * Verify native writes before reporting a saved path. Without a directory,
 * request a browser download and return the suggested filename.
 */
export async function exportPosterSvg(
  svgMarkup: string,
  filename: string,
  outputDir?: string
): Promise<{ readonly path: string; readonly bytes: number }> {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '-');
  if (outputDir) {
    const cleanDir = outputDir.replace(/\/+$/, '');
    const fullPath = `${cleanDir}/${safeName}`;
    await writeFileContent(fullPath, svgMarkup);
    if ((await readFileContent(fullPath)) !== svgMarkup)
      throw new Error('Could not verify the exported SVG.');
    return {
      path: fullPath,
      bytes: new TextEncoder().encode(svgMarkup).length,
    };
  }

  const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { path: safeName, bytes: new TextEncoder().encode(svgMarkup).length };
}
