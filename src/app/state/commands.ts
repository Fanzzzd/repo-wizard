import { DEMO_ROOT, isDemoPath } from '#lib/demo_sentinel';
import { Effect, Option, Queue, Schema as S, Stream } from 'effect';
import { Command, Component, Subscription } from 'effect/ui';
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { downloadDir } from '@tauri-apps/api/path';
import { Store } from '@tauri-apps/plugin-store';
import { open } from '@tauri-apps/plugin-dialog';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import type { CheckEvent } from '../../types';
import * as api from '../../services/tauriApi';
import { getInitialWorkspacePath } from '../../services/projectService';
import { estimateTokens } from '#lib/token_estimator';
import { buildPrompt } from '#lib/prompt_builder';
import { getMimeTypeFromPath } from '#lib/mime_types';
import { errorText } from '#lib/errorHandler';
import { buildTarotPosterSvg, exportPosterSvg } from '#lib/poster_export';
import {
  M,
  Preferences,
  Project,
  PromptInput,
  ThemeName,
  Ignore,
  Poster,
  type AppMessage,
  type AppModel,
  type ContextFile,
} from '../types';
import { project, settings } from './domain';
import { migrateProject } from './migrate';
import * as sessions from '../terminal/sessions';
import * as check from '../terminal/check';

export type Job = Command.Command<AppMessage | Component.Noop>;
export function task(
  scope: string,
  run: () => Promise<AppMessage | Component.Noop>,
  version?: number
) {
  return Effect.tryPromise({ try: run, catch: errorText }).pipe(
    Effect.catch(error =>
      Effect.succeed(
        M.Failed({
          scope,
          error,
          ...(version === undefined ? {} : { version }),
        })
      )
    )
  );
}
const str = S.String,
  version = S.Number;
const workspace = { rootPath: str, version };
const scan = { ...workspace, settings: Ignore };
const projectKey = (path: string) => {
  try {
    return 'project-' + btoa(path) + '.json';
  } catch {
    return 'project-utf8-' + encodeURIComponent(path) + '.json';
  }
};
const local = 'app-settings.json';
const isDemoFile = (path: string) => path.startsWith(DEMO_ROOT + '/');
const DESKTOP_ONLY =
  'Open Repo Wizard on desktop to run local filesystem, Git, or ACP commands.';

function storageGet(key: string): string | null {
  try {
    return typeof window === 'undefined'
      ? null
      : window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function storageSet(key: string, value: string) {
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(key, value);
  } catch {
    // Ignore restricted/private storage errors.
  }
}
async function load(key: string) {
  if (!isTauri()) return JSON.parse(storageGet(key) ?? '{}');
  return (await Store.load(key)).get<Record<string, unknown>>('state');
}
async function save(key: string, data: Preferences | Project) {
  if (!isTauri()) {
    storageSet(key, JSON.stringify(data));
    return;
  }
  const store = await Store.load(key);
  await store.set('state', {
    ...(await store.get<Record<string, unknown>>('state')),
    ...data,
  });
  await store.save();
}
// Avoid interleaved writes when a project is switched while a save is in flight.
let writes = Promise.resolve();
function persist(key: string, data: Preferences | Project) {
  writes = writes.catch(() => {}).then(() => save(key, data));
  return writes.then(() => Component.noop);
}
export const InitWorkspace = Command.make('InitWorkspace', {}, () =>
  task('init', async () => {
    const [rootPath, stored] = await Promise.all([
      getInitialWorkspacePath(),
      load(local).catch((): Record<string, unknown> => ({})),
    ]);
    const theme = storageGet('repo-wizard.theme');
    const scheme = storageGet('repo-wizard.scheme');
    const preferences = Option.getOrElse(
      S.decodeUnknownOption(Preferences)({
        ...settings,
        ...(S.is(ThemeName)(theme) ? { theme } : {}),
        ...(scheme === 'light' || scheme === 'dark'
          ? { dark: scheme === 'dark' }
          : {}),
        ...stored,
        // Only an explicit opt-in in user settings enables the legacy workflow.
        legacyClipboardEnabled: stored?.legacyClipboardEnabled === true,
      }),
      () => settings
    );
    if (
      !isTauri() &&
      typeof window !== 'undefined' &&
      window.location?.search
    ) {
      const params = new URLSearchParams(window.location.search);
      if (params.get('demo') === '1' || params.get('demo') === 'true') {
        const { parseDemoUrlParams, createDemoWorkspacePatch } = await import(
          '#lib/demo_workspace'
        );
        const overrides = parseDemoUrlParams(window.location.search);
        return M.DemoWorkspaceLoaded({
          preferences,
          patch: createDemoWorkspacePatch(overrides),
        });
      }
    }
    return M.Initialized({ rootPath, preferences });
  })
);
export const LoadDemoWorkspace = Command.make('LoadDemoWorkspace', {}, () =>
  task('demo', async () => {
    const { parseDemoUrlParams, createDemoWorkspacePatch } = await import(
      '#lib/demo_workspace'
    );
    const overrides =
      typeof window !== 'undefined' && window.location?.search
        ? parseDemoUrlParams(window.location.search)
        : {};
    return M.DemoWorkspaceLoaded({
      patch: createDemoWorkspacePatch(overrides),
    });
  })
);
export const SaveSettings = Command.make(
  'SaveSettings',
  { args: { preferences: Preferences } },
  ({ preferences }) => task('preferences', () => persist(local, preferences))
);
export const SaveProject = Command.make(
  'SaveProject',
  {
    mode: 'switch',
    group: ['rootPath'],
    args: { rootPath: str, data: Project },
  },
  ({ rootPath, data }) =>
    isDemoPath(rootPath)
      ? Effect.succeed(Component.noop)
      : task('project', () => persist(projectKey(rootPath), data)).pipe(
          Effect.delay('250 millis')
        )
);
export const ApplyTheme = Command.make(
  'ApplyTheme',
  {
    args: {
      theme: ThemeName,
      dark: S.Boolean,
      sfx: S.Boolean,
      persistScheme: S.Boolean,
      persistTheme: S.Boolean,
    },
  },
  ({ theme, dark, sfx, persistScheme, persistTheme }) =>
    Effect.sync(() => {
      if (typeof document !== 'undefined') {
        document.documentElement.dataset.theme = theme;
        document.documentElement.classList.toggle('dark', dark);
      }
      if (persistTheme) storageSet('repo-wizard.theme', theme);
      if (persistScheme)
        storageSet('repo-wizard.scheme', dark ? 'dark' : 'light');
      if (sfx)
        void import('#lib/arcane_audio').then(audio =>
          audio.setArcaneAudioEnabled(true)
        );
      return Component.noop;
    })
);
export const PlaySound = Command.make(
  'PlaySound',
  {
    args: {
      sound: S.Literals(['summon', 'cast', 'victory', 'combo', 'curse']),
      combo: S.Number,
    },
  },
  ({ sound, combo }) =>
    Effect.promise(async () => {
      const audio = await import('#lib/arcane_audio');
      audio.setArcaneAudioEnabled(true);
      ({
        summon: audio.playSummonChime,
        cast: audio.playCastPulse,
        victory: audio.playDuelVictory,
        combo: audio.playApplyCombo,
        curse: audio.playCurseAlert,
      })[sound](combo);
      return Component.noop;
    })
);
export const OpenFolder = Command.make('OpenFolder', {}, () =>
  task('open', async () => {
    if (!isTauri())
      throw Error(
        'Open Repo Wizard on desktop to choose a local folder, or try the sample project.'
      );
    const rootPath = await open({
      directory: true,
      multiple: false,
      title: 'Open repository',
    });
    return rootPath ? M.OpenProject({ rootPath }) : Component.noop;
  })
);
export const NewWindow = Command.make('NewWindow', {}, () =>
  task('window', async () => {
    if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
    await invoke('create_new_window');
    return Component.noop;
  })
);
export const CloseWindow = Command.make(
  'CloseWindow',
  { args: { rootPath: str, data: Project } },
  ({ rootPath, data }) =>
    task('window', async () => {
      if (!isTauri() || isDemoPath(rootPath)) throw Error(DESKTOP_ONLY);
      await persist(projectKey(rootPath), data);
      // This window's shells end with it. Other windows keep theirs.
      await sessions.killAll();
      await invoke('close_window');
      return Component.noop;
    })
);

// File-only searches render cached tree matches immediately. The native search
// supplements them with files that appeared since the last watcher update.
export const SearchFiles = Command.make(
  'SearchFiles',
  { mode: 'switch', args: { rootPath: str, query: str, settings: Ignore } },
  ({ rootPath, query, settings }) =>
    Effect.tryPromise(async () => {
      if (!isTauri() || isDemoPath(rootPath)) return Component.noop;
      const hits = await api.searchFiles(
        rootPath,
        query.slice(1).trim(),
        settings,
        60
      );
      return M.FilesFound({
        rootPath,
        query,
        results: hits.filter(h => !h.isDirectory).map(h => h.path),
      });
    }).pipe(
      Effect.orElseSucceed(() => Component.noop),
      Effect.delay('180 millis')
    )
);
export const RefreshFiles = Command.make(
  'RefreshFiles',
  { args: { ...scan, restore: S.Boolean } },
  ({ rootPath, version, settings, restore }) =>
    task(
      'workspace',
      async () => {
        if (isDemoPath(rootPath)) {
          const { demoTree } = await import('#lib/demo_workspace');
          return M.LoadedWorkspace({
            rootPath,
            version,
            tree: demoTree(),
            project: null,
          });
        }
        if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
        const [tree, saved, worktrees, gitStatus] = await Promise.all([
          api.listDirectoryRecursive(rootPath, settings),
          restore
            ? writes
                .catch(() => {})
                .then(() => load(projectKey(rootPath)))
                .catch(() => ({}))
            : null,
          api.listWorktrees(rootPath).catch(() => null),
          api.getGitStatus(rootPath).catch(() => null),
        ]);
        return M.LoadedWorkspace({
          rootPath,
          version,
          tree,
          gitStatus,
          ...(Array.isArray(worktrees) ? { worktrees } : {}),
          project: restore
            ? Option.getOrElse(
                S.decodeUnknownOption(Project)(
                  migrateProject({ ...project, ...saved })
                ),
                () => project
              )
            : null,
        });
      },
      version
    )
);
export const CreateWorktree = Command.make(
  'CreateWorktree',
  { args: { repoPath: str, branchName: str, baseRef: S.NullOr(str) } },
  ({ repoPath, branchName, baseRef }) =>
    task('create-worktree', async () => {
      if (isDemoPath(repoPath) || !api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
      return M.WorktreeCreated({
        worktree: await api.createWorktree(
          repoPath,
          branchName,
          baseRef ?? undefined
        ),
      });
    })
);
export const RemoveWorktree = Command.make(
  'RemoveWorktree',
  { args: { repoPath: str, worktreePath: str, id: str, force: S.Boolean } },
  ({ repoPath, worktreePath, id, force }) =>
    task('remove-worktree', async () => {
      if (isDemoPath(repoPath) || !api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
      if (repoPath === worktreePath)
        throw Error('Cannot remove the project root.');
      // A shell holding the folder would keep it busy, so it ends first.
      await sessions.kill(sessions.shellId(worktreePath));
      await api.removeWorktree(repoPath, worktreePath, force);
      return M.WorktreeRemoved({ id });
    })
);
export const ReadFile = Command.make(
  'ReadFile',
  { mode: 'switch', args: { path: str, version } },
  ({ path, version }) =>
    task(
      'file',
      async () => {
        if (isDemoFile(path)) {
          const { readDemoFile } = await import('#lib/demo_workspace');
          return M.FileLoaded({
            version,
            media: null,
            content: readDemoFile(path) ?? '// Demo file not found',
          });
        }
        if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
        const mime = getMimeTypeFromPath(path);
        if (mime !== 'application/octet-stream')
          return M.FileLoaded({
            version,
            media: mime,
            content:
              'data:' + mime + ';base64,' + (await api.readFileAsBase64(path)),
          });
        if (await api.isBinaryFile(path))
          return M.FileLoaded({
            version,
            content: 'Binary file • preview unavailable',
            media: 'binary',
          });
        return M.FileLoaded({
          version,
          media: null,
          content: await api.readFileContent(path),
        });
      },
      version
    )
);
export const ReadContext = Command.make(
  'ReadContext',
  {
    mode: 'switch',
    args: { ...workspace, paths: S.Array(str), skeleton: S.Array(str) },
  },
  ({ rootPath, version, paths, skeleton }) => {
    const lite = new Set(skeleton);
    return Effect.forEach(
      paths,
      fullPath =>
        Effect.tryPromise(async (): Promise<ContextFile> => {
          const path = fullPath
            .slice(rootPath.replace(/[\\/]$/, '').length + 1)
            .replaceAll('\\', '/');
          if (isDemoPath(rootPath)) {
            const { readDemoFile, skeletonizeDemoFile } = await import(
              '#lib/demo_workspace'
            );
            if (lite.has(fullPath)) {
              const s = skeletonizeDemoFile(fullPath);
              return {
                path,
                content: s.skeleton,
                isSkeleton: true,
                tokens: s.skeletonTokens,
                originalTokens: s.originalTokens,
              };
            }
            const content = readDemoFile(fullPath);
            if (content === null) throw Error('Demo file unavailable');
            const tokens = estimateTokens(content);
            return {
              path,
              content,
              isSkeleton: false,
              tokens,
              originalTokens: tokens,
            };
          }
          if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
          if (await api.isBinaryFile(fullPath)) throw Error('Binary file');
          if (lite.has(fullPath)) {
            const x = await api.skeletonizeFile(fullPath);
            return {
              path,
              content: x.skeleton,
              isSkeleton: true,
              tokens: x.skeletonTokens,
              originalTokens: x.originalTokens,
            };
          }
          const content = await api.readFileContent(fullPath);
          const tokens = estimateTokens(content);
          return {
            path,
            content,
            isSkeleton: false,
            tokens,
            originalTokens: tokens,
          };
        }).pipe(Effect.catch(() => Effect.succeed(fullPath))),
      { concurrency: 8 }
    ).pipe(
      Effect.map(results =>
        M.ContextLoaded({
          version,
          files: results.filter(x => typeof x !== 'string'),
          skipped: results.filter(x => typeof x === 'string'),
        })
      )
    );
  }
);
export const AutoCastContext = Command.make(
  'AutoCastContext',
  { args: { ...scan, prompt: str } },
  ({ rootPath, settings, version, prompt }) =>
    task(
      'context',
      async () => {
        if (isDemoPath(rootPath)) {
          const { demoContext } = await import('#lib/demo_workspace');
          return M.AutoCastResult({ version, ...demoContext(prompt) });
        }
        if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
        const r = await api.castIncantationContext(
          rootPath,
          prompt,
          settings,
          5,
          10
        );
        return M.AutoCastResult({
          version,
          full: r.fullFiles.map(f => f.path),
          skeleton: r.skeletonFiles.map(f => f.path),
          terms: r.matchedTerms,
        });
      },
      version
    )
);
export const SummonDeps = Command.make(
  'SummonDeps',
  { args: { ...scan, paths: S.Array(str) } },
  ({ rootPath, settings, version, paths }) =>
    task(
      'context',
      async () => {
        if (isDemoPath(rootPath)) {
          const { demoDeps } = await import('#lib/demo_workspace');
          return M.FoundDeps({ version, files: demoDeps(paths) });
        }
        if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
        return M.FoundDeps({
          version,
          files: await api.summonRelatedContext(
            rootPath,
            [...paths],
            settings,
            20
          ),
        });
      },
      version
    )
);
export const LoadConstellation = Command.make(
  'LoadConstellation',
  { args: scan },
  ({ rootPath, settings, version }) =>
    task(
      'graph',
      async () => {
        if (isDemoPath(rootPath)) {
          const { demoGraph } = await import('#lib/demo_workspace');
          return M.LoadedConstellation({
            version,
            graph: demoGraph(),
          });
        }
        if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
        return M.LoadedConstellation({
          version,
          graph: await api.getRepoConstellation(rootPath, settings, 120),
        });
      },
      version
    )
);
export const LoadArchaeology = Command.make(
  'LoadArchaeology',
  { args: workspace },
  ({ rootPath, version }) =>
    task(
      'graph',
      async () => {
        if (isDemoPath(rootPath)) {
          const { demoHistory } = await import('#lib/demo_workspace');
          return M.LoadedArchaeology({
            version,
            data: demoHistory,
          });
        }
        if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
        return M.LoadedArchaeology({
          version,
          data: await api.analyzeRepoArchaeology(rootPath, 200),
        });
      },
      version
    )
);
export const LoadEvoKit = Command.make(
  'LoadEvoKit',
  { args: workspace },
  ({ rootPath, version }) =>
    task(
      'graph',
      async () => {
        if (isDemoPath(rootPath)) {
          const { demoEvo } = await import('#lib/demo_workspace');
          return M.LoadedEvoKit({
            version,
            evo: demoEvo,
          });
        }
        if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
        return M.LoadedEvoKit({
          version,
          evo: await api.getEvoKitSummary(rootPath),
        });
      },
      version
    )
);
export const ReadEvo = Command.make(
  'ReadEvo',
  { mode: 'switch', args: { rootPath: str, path: str, version } },
  ({ path, rootPath, version }) =>
    task(
      'evo',
      async () => {
        if (isDemoPath(rootPath)) {
          const { readDemoFile } = await import('#lib/demo_workspace');
          return M.ReadEvoResult({
            path,
            version,
            text: readDemoFile(path) ?? 'Document unavailable in demo.',
          });
        }
        if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
        return M.ReadEvoResult({
          path,
          version,
          text: await api.readFileContent(rootPath + '/' + path),
        });
      },
      version
    )
);
export const ExportTarotPoster = Command.make(
  'ExportTarotPoster',
  { args: { input: Poster } },
  ({ input }) =>
    task('poster', async () => {
      const name = input.repoName + '-signals-' + Date.now() + '.svg';
      const result = await exportPosterSvg(
        buildTarotPosterSvg(input),
        name,
        isTauri() ? await downloadDir() : undefined
      );
      return M.Notice({ title: 'Summary saved · ' + result.path });
    })
);
export const CopyText = Command.make(
  'CopyText',
  { args: { text: str } },
  ({ text }) =>
    task('clipboard', async () => {
      await (isTauri() ? writeText(text) : navigator.clipboard.writeText(text));
      return M.Notice({ title: 'Copied to clipboard' });
    })
);
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[a-z]/gi, '');
function prepare(
  action: 'single' | 'copy' | 'preview',
  a: typeof PromptInput.Type
) {
  return task('prompt', async () => {
    const result = await buildPrompt({
      options: { dryRun: isDemoPath(a.rootPath) },
      ...a,
      files: [...a.files],
      metaPrompts: a.metaPrompts.map(x => ({
        ...x,
        enabled: a.enabledMetaPromptIds.includes(x.id),
      })),
    });
    const command = result.terminalCommandToRun;
    let prompt = result.fullPrompt;
    if (command) {
      // The rule's command runs like a check: no TTY, stdin closed. Its
      // output fills the placeholder, so nothing is typed into a shell.
      if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
      const outcome = await api.runCheck(
        {
          runId: 'rule-' + Date.now(),
          rootPath: a.rootPath,
          command,
          timeoutSecs: 120,
        },
        new Channel<CheckEvent>()
      );
      if (outcome.cancelled || outcome.timedOut)
        throw Error('The command for this prompt did not finish: ' + command);
      prompt = prompt.replace('{TERMINAL_COMMAND_OUTPUT}', () =>
        stripAnsi(outcome.tail)
      );
    }
    return M.Prepared({ action, prompt, time: Date.now() });
  });
}
const promptArgs = { args: { input: PromptInput } };
export const RunAcpSingle = Command.make(
  'RunAcpSingle',
  promptArgs,
  ({ input }) => prepare('single', input)
);
export const CopyPrompt = Command.make('CopyPrompt', promptArgs, ({ input }) =>
  prepare('copy', input)
);
export const PreviewPrompt = Command.make(
  'PreviewPrompt',
  promptArgs,
  ({ input }) => prepare('preview', input)
);

// The native loop packs its own context, so the raw instructions are the prompt.
export const RunHarness = Command.make(
  'RunHarness',
  { args: { prompt: str } },
  ({ prompt }) =>
    Effect.sync(() =>
      M.Prepared({ action: 'harness', prompt, time: Date.now() })
    )
);
export const DetectVerify = Command.make(
  'DetectVerify',
  { args: workspace },
  ({ rootPath, version }) =>
    Effect.promise(async () =>
      M.VerifyDetected({
        rootPath,
        version,
        // Outside Tauri the IPC call fails and resolves to null.
        command: await api.detectVerifyCommand(rootPath),
      })
    )
);

export const Cli = Command.make(
  'Cli',
  { args: { install: S.Boolean } },
  ({ install }) =>
    task('cli', async () => {
      if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
      if (install) await api.installCliShim();
      const result = await api.getCliStatus();
      return M.CliResult({ status: result.error || result.status });
    })
);
/** Shows the recording made by the real binary. Nothing runs in the browser. */
export const SampleRun = Command.make(
  'SampleRun',
  { args: { instructions: str } },
  ({ instructions }) =>
    task('review', async () => {
      const { sampleRun } = await import('#lib/demo_workspace');
      const review = sampleRun(instructions);
      if (!review)
        throw Error(
          'Sample: only the first task has a recorded run. Nothing ran here.'
        );
      return M.ReviewReady({ review });
    })
);
/** The manual check. Its verdict is the typed outcome, never parsed text. */
export const RunCheck = Command.make(
  'RunCheck',
  { args: { runId: str, rootPath: str, command: str } },
  ({ runId, rootPath, command }) =>
    Effect.tryPromise({
      try: async () => {
        if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
        return await check.runCheck(runId, rootPath, command);
      },
      catch: errorText,
    }).pipe(
      Effect.match({
        onSuccess: outcome => M.CheckFinished({ runId, outcome, error: null }),
        onFailure: error => M.CheckFinished({ runId, outcome: null, error }),
      })
    )
);
export const StopCheck = Command.make(
  'StopCheck',
  { args: { runId: str } },
  ({ runId }) =>
    task('check', async () => {
      await check.cancelCheck(runId);
      return Component.noop;
    })
);
export const TerminalAction = Command.make(
  'TerminalAction',
  {
    args: {
      action: S.Literals(['clear', 'restart', 'stop', 'evict']),
      target: str,
    },
  },
  ({ action, target }) =>
    task('terminal', async () => {
      if (target === 'check') check.clear();
      else if (action === 'clear') sessions.clear(target);
      else if (action === 'restart') await sessions.restart(target);
      else if (action === 'stop') await sessions.stop(target);
      else await sessions.kill(target);
      return Component.noop;
    })
);
/** Shell states reach the model here, whether or not the panel is open. */
export const shellEvents = Subscription.make(
  'shell-events',
  Stream.callback<AppMessage>(
    Effect.fnUntraced(function* (q) {
      sessions.setSink({
        changed: shell => Queue.offerUnsafe(q, M.ShellChanged({ shell })),
        closed: id => Queue.offerUnsafe(q, M.ShellClosed({ id })),
        enter: cwd => Queue.offerUnsafe(q, M.ShellEnter({ cwd })),
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => sessions.setSink(null))
      );
    })
  )
);

interface FileChange {
  rootPath: string;
  paths: string[];
}
/**
 * Folds watcher events that arrive within `quietMs` of each other into one
 * call with every path named once. No path is dropped, unlike a plain debounce.
 */
export function collectChanges(
  flush: (paths: string[]) => void,
  quietMs = 450
) {
  let pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    add(paths: readonly string[]) {
      for (const path of paths) pending.add(path);
      clearTimeout(timer);
      timer = setTimeout(() => {
        const paths = [...pending];
        pending = new Set();
        flush(paths);
      }, quietMs);
    },
    stop() {
      clearTimeout(timer);
    },
  };
}
export const watchProject = (m: AppModel) =>
  Subscription.make(
    'watch-project',
    [m.rootPath, m.respectGitignore, m.customIgnorePatterns],
    ([rootPath, respectGitignore, customIgnorePatterns]) =>
      Stream.callback<AppMessage>(
        Effect.fnUntraced(function* (q) {
          // Bursts are folded into one message that names every changed path.
          // The paths separate an outside edit from the echo of our own write.
          const batch = collectChanges(paths =>
            Queue.offerUnsafe(q, M.FileChanged({ rootPath, paths }))
          );
          const unlisten = yield* Effect.tryPromise(() =>
            listen<FileChange>('file-change-event', e => {
              if (e.payload.rootPath === rootPath) batch.add(e.payload.paths);
            })
          ).pipe(Effect.orElseSucceed(() => () => {}));
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              unlisten();
              batch.stop();
            })
          );
          yield* Effect.tryPromise(() =>
            api.startWatching(rootPath, {
              respectGitignore,
              customIgnorePatterns,
            })
          ).pipe(
            Effect.catch(e =>
              Effect.sync(() => {
                Queue.offerUnsafe(
                  q,
                  M.Failed({ scope: 'watch', error: errorText(e.cause) })
                );
              })
            )
          );
          yield* Effect.addFinalizer(() =>
            Effect.promise(() => api.stopWatching(rootPath))
          );
        })
      )
  );
export const instanceEvents = Subscription.make(
  'single-instance',
  Stream.callback<AppMessage>(
    Effect.fnUntraced(function* (q) {
      const unlisten = yield* Effect.tryPromise(() =>
        listen<{ args: string[]; cwd: string }>(
          'single-instance',
          ({ payload: { args, cwd } }) => {
            if (args[1])
              void invoke<string>('resolve_path', { path: args[1], cwd })
                .then(rootPath => invoke('open_project_window', { rootPath }))
                .catch(e =>
                  Queue.offerUnsafe(
                    q,
                    M.Failed({ scope: 'open', error: errorText(e) })
                  )
                );
          }
        )
      ).pipe(Effect.orElseSucceed(() => () => {}));
      yield* Effect.addFinalizer(() => Effect.sync(unlisten));
    })
  )
);
