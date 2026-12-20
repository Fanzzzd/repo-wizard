import { readFileContent, writeFileContent } from '../services/tauriApi';

export interface TarotPosterCard {
  readonly title: string;
  readonly targetPath: string;
  readonly metric: string;
  readonly basis: string;
  readonly linkText: string;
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

function fit(value: string, width: number) {
  let size = 0,
    result = '';
  for (const ch of value) {
    size += ch.codePointAt(0)! > 255 ? 2 : 1;
    if (size > width) return result + '…';
    result += ch;
  }
  return result;
}

export function buildTarotPosterSvg(input: TarotPosterInput): string {
  const text = (
    y: number,
    size: number,
    value: string,
    limit: number,
    bold = false
  ) =>
    '<text x="48" y="' +
    y +
    '" font-size="' +
    size +
    '" font-weight="' +
    (bold ? '600' : '400') +
    '"><title>' +
    escapeXml(value) +
    '</title>' +
    escapeXml(fit(value, limit)) +
    '</text>';
  const rows = input.cards.slice(0, 3).map((c, i) => {
    const top = 148 + i * 168;
    return [
      '<path stroke="#d9dcd4" d="M48 ' + top + 'h1104"/>',
      text(top + 38, 26, c.targetPath, 65, true),
      text(top + 76, 20, c.title + ' · ' + c.metric, 86, true),
      text(top + 108, 17, c.basis, 104),
      text(top + 138, 17, c.linkText, 104),
    ].join('');
  });
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="720" viewBox="0 0 1200 720" role="img" aria-labelledby="title" font-family="monospace" fill="#191c20"><title id="title">Repository signals</title><rect width="1200" height="720" fill="white"/>' +
    text(76, 36, 'Repository signals', 44, true) +
    text(
      116,
      19,
      fit(input.repoName, 44) +
        ' · ' +
        input.totalFiles +
        ' source files · ' +
        input.commitsScanned +
        ' commits scanned',
      92
    ) +
    rows +
    '</svg>'
  );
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
