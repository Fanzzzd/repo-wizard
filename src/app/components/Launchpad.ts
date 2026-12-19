import { isTauri } from '@tauri-apps/api/core';
import {
  ArrowUpRight,
  BookOpen,
  Bug,
  CodeXml,
  FlaskConical,
  FolderOpen,
  GitFork,
  Map,
  Microscope,
  ShieldCheck,
  Sparkles,
} from 'lucide';
import { ARCANE_SPELLBOOK } from '#lib/spellbook';
import { formatTokenCount as fmt } from '#lib/token_estimator';
import { M, type AppModel, type H } from '../types';
import { basename } from '../state/domain';
import {
  autoVerifyOn,
  harnessArmed,
  maxTurnsOf,
  verifyCommand,
} from '../state/turns';
import { button, icon, key, modKey } from './controls';

const portals = [
  {
    view: 'constellation',
    title: 'Constellation',
    detail: 'Trace import gravity',
    path: 'M26 48 49 24 73 36 100 15 112 46 80 57 73 36 49 24 44 53 26 48M44 53 80 57',
  },
  {
    view: 'tarot',
    title: 'Repo Tarot',
    detail: 'Read your Git history',
    path: 'M52 57 36 52 46 15 57 18M88 57 104 52 94 15 83 18M55 10H85V60H55ZM70 19Q71 34 81 35Q71 36 70 50Q69 36 59 35Q69 34 70 19Z',
  },
  {
    view: 'arena',
    title: 'Wizard Duel',
    detail: 'Compare ACP patches',
    path: 'M43 13 54 16 91 53 87 57 50 20ZM97 13 86 16 74 28M97 13 90 24 78 36M63 39 49 53 53 57 67 43M77 53 88 42M52 42 63 53',
  },
] as const;
export const spellIcons = [
  Bug,
  CodeXml,
  FlaskConical,
  Sparkles,
  Microscope,
  Map,
];
function illustration(h: H, p: (typeof portals)[number]) {
  return h.svg
    .attrs({
      viewBox: '0 0 140 70',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.4',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    })
    .children(
      h.circle.attrs({
        cx: '70',
        cy: '35',
        r: '32',
        opacity: '.22',
        'stroke-dasharray': '1 4',
      }),
      h.path.attrs({ d: p.path }),
      p.view === 'constellation' &&
        [
          [26, 48],
          [49, 24],
          [73, 36],
          [100, 15],
          [112, 46],
          [80, 57],
          [44, 53],
        ].map(([x, y]) =>
          h.circle.attrs({
            cx: String(x),
            cy: String(y),
            r: '2.7',
            fill: 'currentColor',
          })
        ),
      h.path.attrs({ d: 'M19 24h7m-3.5-3.5v7M117 38h6m-3-3v6', opacity: '.7' })
    );
}
function astrolabe(h: H) {
  return h.svg
    .class('rw-astrolabe')
    .attrs({
      viewBox: '0 0 440 150',
      fill: 'none',
      stroke: 'currentColor',
      'aria-hidden': 'true',
    })
    .children(
      [42, 58, 72].map((r, i) =>
        h.circle.attrs({
          cx: '220',
          cy: '75',
          r: String(r),
          opacity: i === 1 ? '.46' : '.25',
          'stroke-dasharray': i === 1 ? '1 4' : 'none',
        })
      ),
      [-21, 21].map(a =>
        h.ellipse.attrs({
          cx: '220',
          cy: '75',
          rx: '116',
          ry: '27',
          opacity: '.48',
          transform: 'rotate(' + a + ' 220 75)',
        })
      ),
      h.path.attrs({
        d: 'M0 75H178M262 75H440M220 0V33M220 117V150',
        opacity: '.23',
      }),
      Array.from({ length: 80 }, (_, i) =>
        h.circle.attrs({
          cx: String((i * 317) % 440),
          cy: String((i * i * 13 + 15) % 149),
          r: i % 8 ? '0.65' : '1.4',
          fill: 'currentColor',
          stroke: 'none',
          opacity: String(0.28 + (i % 7) * 0.1),
        })
      ),
      h.path.attrs({
        d: 'M220 30Q222 72 265 75Q222 78 220 120Q218 78 175 75Q218 72 220 30Z',
        fill: 'currentColor',
      }),
      h.path.attrs({
        d: 'M220 60 225 75 220 90 215 75Z',
        fill: 'var(--background)',
      }),
      [
        [129, 44],
        [286, 118],
        [280, 63],
        [164, 92],
      ].map(([x, y]) =>
        h.circle.attrs({
          cx: String(x),
          cy: String(y),
          r: '2.6',
          fill: 'currentColor',
        })
      )
    );
}
export function Launchpad(h: H, m: AppModel) {
  const g = m.constellation;
  const cmd = verifyCommand(m);
  const armed = harnessArmed(m);
  return h.section
    .class('rw-launchpad rw-observatory-bg thin-scrollbar')
    .children(
      h.div.class('rw-home').children(
        astrolabe(h),
        h.h1
          .class('truncate')
          .attr('title', m.rootPath || 'Repo Wizard')
          .children(m.rootPath ? basename(m.rootPath) : 'Repo Wizard'),
        m.rootPath
          ? h.div.children(
              h.div
                .class('rw-metrics')
                .children(
                  h.span(
                    (g?.totalFiles ?? m.files.length).toLocaleString() +
                      ' files'
                  ),
                  g && h.span(fmt(g.totalTokens) + ' tokens'),
                  g && h.span(g.totalEdges.toLocaleString() + ' imports'),
                  m.archaeology?.isGitRepo &&
                    h.span(m.archaeology.commitsScanned + ' commits')
                ),
              cmd &&
                h.div
                  .class('rw-launchpad-harness')
                  .children(
                    icon(h, ShieldCheck, 14),
                    h.span(
                      armed
                        ? `Harness v13 armed · ${maxTurnsOf(m)} turns`
                        : autoVerifyOn(m)
                          ? 'Verify command ready'
                          : 'Auto-Verify paused'
                    ),
                    h.code(cmd)
                  )
            )
          : h.div.class('rw-start').children(
              h.p('Explore a codebase, cast a patch, and review every change.'),
              h.div
                .class('rw-start-actions')
                .children(
                  button(
                    h,
                    m.loading ? 'Opening…' : 'Open folder',
                    M.OpenFolder(),
                    FolderOpen,
                    'brand',
                    m.loading
                  ),
                  !isTauri() &&
                    button(
                      h,
                      'Load Interactive Demo',
                      M.LoadDemoWorkspace(),
                      Sparkles,
                      'outline',
                      m.loading
                    )
                ),
              m.recentProjects.length > 0 &&
                h.div.class('rw-launchpad-recent').children(
                  m.recentProjects.slice(0, 5).map(rootPath =>
                    h.button
                      .attr('title', rootPath)
                      .on('click', M.OpenProject({ rootPath }))
                      .children(icon(h, FolderOpen, 13), basename(rootPath))
                  )
                )
            ),
        h.div.class('rw-portals').children(
          portals.map(p =>
            h.button
              .class('rw-portal rw-spotlight-card')
              .attr('data-portal', p.view)
              .on('click', M.SetView({ view: p.view }))
              .children(
                icon(h, ArrowUpRight, 13),
                illustration(h, p),
                h.strong(p.title),
                h.span(p.detail)
              )
          )
        ),
        h.div
          .class('rw-spell-heading')
          .children(icon(h, BookOpen, 15), 'Spellbook', h.hr),
        h.div.class('rw-recipes').children(
          ARCANE_SPELLBOOK.map((s, i) =>
            h.button
              .attr(
                'title',
                m.arcaneQuipsEnabled ? s.quipTagline : s.seriousTagline
              )
              .on('click', M.ApplySpell({ id: s.id }))
              .children(icon(h, spellIcons[i], 14), s.title)
          )
        ),
        h.div
          .class('rw-legend')
          .children(
            key(h, modKey('K')),
            'Commands',
            key(h, modKey('P')),
            'Find file',
            key(h, modKey('↵')),
            'Cast'
          )
      )
    );
}
export const EmptyWorkspace = (h: H, m: AppModel, label: string) =>
  h.div
    .class('rw-empty rw-observatory-bg')
    .children(
      icon(h, GitFork, 28),
      h.h2(label),
      m.rootPath
        ? h.p('Scanning the repository…')
        : h.div
            .class('rw-start-actions')
            .children(
              button(h, 'Open folder', M.OpenFolder(), FolderOpen, 'brand'),
              !isTauri() &&
                button(
                  h,
                  'Load Interactive Demo',
                  M.LoadDemoWorkspace(),
                  Sparkles,
                  'outline'
                )
            )
    );
