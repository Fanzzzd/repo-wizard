import { Drawer } from 'effect/ui/kit';
import {
  DrawerBackdrop,
  DrawerPopup,
  DrawerTitle,
  DrawerViewport,
} from '#ui/drawer';
import { M, type H, type AppModel } from '../types';
import { fileKind, fileStat, inertLine } from '../state/trial';
import { ThreadSidebar } from './ThreadSidebar';
import { Sidebar } from './Sidebar';
import { ReviewNavigator, kindWords } from './ChangeNavigator';
import { iconButton } from './controls';

const octal = (mode: number | null) =>
  mode === null ? 'none' : (mode & 0o7777).toString(8).padStart(3, '0');

/** What the engine recorded for the file on screen. */
function fileDetails(h: H, m: AppModel) {
  const review = m.view === 'review' ? m.review : null,
    file =
      review?.files.find(f => f.path === review.activeId) ?? review?.files[0];
  if (!review || !file) return h.p('No file is open in the diff.');
  const index = review.files.indexOf(file),
    // Receipt and diff list the files in the same order.
    op =
      review.receipt.operations.find(
        o => inertLine(o.path) === inertLine(file.path)
      ) ?? review.receipt.operations[index],
    stat = fileStat(file);
  const fact = (label: string, value: string) =>
    h.div.children(h.dt(label), h.dd.children(inertLine(value)));
  return h.dl
    .class('rw-facts rw-file-facts')
    .children(
      fact('Path', file.path),
      fact('Change', kindWords[fileKind(file)]),
      fact('Lines', '+' + stat.added + ' -' + stat.removed),
      !!op && [
        fact('Before', op.before_sha256 ?? 'no file'),
        fact('After', op.after_sha256 ?? 'no file'),
        op.mode_before !== op.mode_after &&
          fact('Mode', octal(op.mode_before) + ' → ' + octal(op.mode_after)),
        (op.symlink_before || op.symlink_after) &&
          fact(
            'Symlink',
            (op.symlink_before ? 'yes' : 'no') +
              ' → ' +
              (op.symlink_after ? 'yes' : 'no')
          ),
      ]
    );
}
function drawerContent(h: H, m: AppModel) {
  switch (m.drawer) {
    case 'threads':
      return ThreadSidebar(h, m);
    case 'inspector':
      return Sidebar(h, m);
    case 'files':
      return m.view === 'review' && m.review
        ? ReviewNavigator(h, m)
        : Sidebar(h, m);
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
                        threads: 'Tasks',
                        inspector: 'Files',
                        file: 'File details',
                        files: m.view === 'review' ? 'Changed files' : 'Files',
                      }[m.drawer]
                    : ''
                ),
                iconButton(h, 'Close', close)
              ),
              d
                .content(h.div.class('rw-details-body'))
                .children(drawerContent(h, m))
            )
          )
        )
      ),
  });
}
