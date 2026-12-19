import type { Html } from 'effect/ui/html';
import type { IconNode } from 'lucide';
import { cn } from '#lib/cn';

export interface IconOptions {
  readonly size?: number | undefined;
  readonly strokeWidth?: number | undefined;
  readonly class?: string | undefined;
  readonly label?: string | undefined;
}

/**
 * Renders any Lucide `IconNode` natively via `effect/ui/html` SVG elements.
 */
export const Icon = <Msg>(
  h: Html.H<Msg>,
  node: IconNode,
  options: IconOptions = {}
) => {
  const size = options.size ?? 15;
  const strokeWidth = options.strokeWidth ?? 1.85;
  return h
    .el('svg')
    .attrs({
      width: String(size),
      height: String(size),
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': String(strokeWidth),
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': options.label ? undefined : 'true',
      'aria-label': options.label,
      role: options.label ? 'img' : undefined,
      class: cn('shrink-0', options.class),
    })
    .children(
      node.map(([tag, attrs]) => {
        const strAttrs: Record<string, string> = {};
        for (const [k, v] of Object.entries(attrs)) {
          if (v !== undefined && v !== null) {
            strAttrs[k] = String(v);
          }
        }
        return h.el(tag).attrs(strAttrs);
      })
    );
};
