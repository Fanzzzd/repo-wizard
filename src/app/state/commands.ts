import { Effect, Option, Queue, Schema as S, Stream } from 'effect';
import { Command, Component, Subscription } from 'effect/ui';
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { downloadDir } from '@tauri-apps/api/path';
import { Store } from '@tauri-apps/plugin-store';
import { open } from '@tauri-apps/plugin-dialog';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import type { CommandStreamEvent } from '../../types';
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
    return 'project-' + path.replace(/[^a-zA-Z0-9]/g, '_') + '.json';
  }
};
const local = 'app-settings.json';
const DEMO_ROOT = '/demo/repo-wizard-demo';
const isDemoWorkspace = (rootPath: string) =>
  !api.hasTauriIpc() && rootPath === DEMO_ROOT;
const isDemoFile = (path: string) =>
  !api.hasTauriIpc() && path.startsWith(DEMO_ROOT + '/');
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
      load(local).catch(() => ({})),
    ]);
    const preferences = Option.getOrElse(
      S.decodeUnknownOption(Preferences)({ ...settings, ...stored }),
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
          patch: {
            ...preferences,
            ...createDemoWorkspacePatch(overrides),
          },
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
    task('project', () => persist(projectKey(rootPath), data)).pipe(
      Effect.delay('250 millis')
    )
);
export const ApplyTheme = Command.make(
  'ApplyTheme',
  { args: { theme: ThemeName, dark: S.Boolean, sfx: S.Boolean } },
  ({ theme, dark, sfx }) =>
    Effect.sync(() => {
      if (typeof document !== 'undefined') {
        document.documentElement.dataset.theme = theme;
        document.documentElement.classList.toggle('dark', dark);
      }
      storageSet('repo-wizard.theme', theme);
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
        'Open Repo Wizard on desktop to choose a local folder, or try Load Interactive Demo.'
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
export const RefreshFiles = Command.make(
  'RefreshFiles',
  { args: { ...scan, restore: S.Boolean } },
  ({ rootPath, version, settings, restore }) =>
    task(
      'workspace',
      async () => {
        if (isDemoWorkspace(rootPath)) {
          const { createDemoWorkspacePatch } = await import(
            '#lib/demo_workspace'
          );
          const demo = createDemoWorkspacePatch();
          return M.LoadedWorkspace({
            rootPath,
            version,
            tree: demo.fileTree!,
            project: null,
          });
        }
        if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
        const [tree, saved] = await Promise.all([
          api.listDirectoryRecursive(rootPath, settings),
          restore ? load(projectKey(rootPath)).catch(() => ({})) : null,
        ]);
        return M.LoadedWorkspace({
          rootPath,
          version,
          tree,
          project: restore
            ? Option.getOrElse(
                S.decodeUnknownOption(Project)({ ...project, ...saved }),
                () => project
              )
            : null,
        });
      },
      version
    )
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
          if (isDemoWorkspace(rootPath)) {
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
        if (isDemoWorkspace(rootPath)) {
          return M.AutoCastResult({
            version,
            full: [
              `${DEMO_ROOT}/src-tauri/src/harness.rs`,
              `${DEMO_ROOT}/src-tauri/src/diff_engine.rs`,
              `${DEMO_ROOT}/src/app/state/turns.ts`,
            ],
            skeleton: [
              `${DEMO_ROOT}/src-tauri/src/context_packer.rs`,
              `${DEMO_ROOT}/src/app/components/DiffReviewView.ts`,
            ],
            terms: ['harness', 'snapshot', 'rollback', 'verify'],
          });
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
        if (isDemoWorkspace(rootPath)) {
          return M.FoundDeps({
            version,
            files: [
              {
                path: `${DEMO_ROOT}/src-tauri/src/diff_engine.rs`,
                relativePath: 'src-tauri/src/diff_engine.rs',
                score: 0.92,
                hopDistance: 1,
                reason: 'Imported by harness.rs',
                estimatedTokens: 980,
                skeletonTokens: 210,
                language: 'rust',
              },
              {
                path: `${DEMO_ROOT}/src/app/components/DiffReviewView.ts`,
                relativePath: 'src/app/components/DiffReviewView.ts',
                score: 0.78,
                hopDistance: 1,
                reason: 'Co-changed in 9 commits',
                estimatedTokens: 890,
                skeletonTokens: 190,
                language: 'typescript',
              },
            ],
          });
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
        if (isDemoWorkspace(rootPath)) {
          const { createDemoWorkspacePatch } = await import(
            '#lib/demo_workspace'
          );
          return M.LoadedConstellation({
            version,
            graph: createDemoWorkspacePatch().constellation!,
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
        if (isDemoWorkspace(rootPath)) {
          const { createDemoWorkspacePatch } = await import(
            '#lib/demo_workspace'
          );
          return M.LoadedArchaeology({
            version,
            data: createDemoWorkspacePatch().archaeology!,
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
        if (isDemoWorkspace(rootPath)) {
          const { createDemoWorkspacePatch } = await import(
            '#lib/demo_workspace'
          );
          return M.LoadedEvoKit({
            version,
            evo: createDemoWorkspacePatch().evo!,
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
        if (isDemoWorkspace(rootPath)) {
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
      const name = input.repoName + '-tarot-' + Date.now() + '.svg';
      const result = await exportPosterSvg(
        buildTarotPosterSvg(input),
        name,
        isTauri() ? await downloadDir() : undefined
      );
      return M.Notice({ title: 'Poster saved · ' + result.path });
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
function prepare(
  action: 'single' | 'duel' | 'copy' | 'preview',
  a: typeof PromptInput.Type
) {
  return task('prompt', async () => {
    const result = await buildPrompt({
      ...a,
      files: [...a.files],
      metaPrompts: a.metaPrompts.map(x => ({
        ...x,
        enabled: a.enabledMetaPromptIds.includes(x.id),
      })),
    });
    if (result.terminalCommandToRun && !a.terminalOutput)
      throw Error('Run the terminal prompt first to capture its output.');
    const prompt = result.terminalCommandToRun
      ? result.fullPrompt.replace(
          '{TERMINAL_COMMAND_OUTPUT}',
          () => a.terminalOutput
        )
      : result.fullPrompt;
    return M.Prepared({ action, prompt, time: Date.now() });
  });
}
const promptArgs = { args: { input: PromptInput } };
export const RunAcpSingle = Command.make(
  'RunAcpSingle',
  promptArgs,
  ({ input }) => prepare('single', input)
);
export const RunAcpDuel = Command.make('RunAcpDuel', promptArgs, ({ input }) =>
  prepare('duel', input)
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
export const TerminalInput = Command.make(
  'TerminalInput',
  { args: { text: S.NullOr(str) } },
  ({ text }) =>
    task('terminal', async () => {
      if (!api.hasTauriIpc()) throw Error(DESKTOP_ONLY);
      if (text === null) await api.killPty();
      else await api.writeToPty(text + '\r');
      return Component.noop;
    })
);
export const RunTerminal = Command.make(
  'RunTerminal',
  { stream: true, args: { rootPath: str, command: str } },
  ({ rootPath, command }) =>
    Stream.callback<AppMessage>(
      Effect.fnUntraced(function* (queue) {
        if (!api.hasTauriIpc()) {
          Queue.offerUnsafe(
            queue,
            M.Failed({ scope: 'terminal', error: DESKTOP_ONLY })
          );
          Queue.endUnsafe(queue);
          return;
        }
        const channel = new Channel<CommandStreamEvent>(),
          decoder = new TextDecoder();
        let finished = false;
        channel.onmessage = e => {
          const done = e.type === 'error' || e.type === 'finish';
          const text =
            typeof e.data === 'string'
              ? e.data
              : decoder
                  .decode(Uint8Array.from(e.data), { stream: true })
                  .replace(/\x1b\[[0-9;?]*[a-z]/gi, '');
          Queue.offerUnsafe(queue, M.TerminalChunk({ text, done }));
          if (done) {
            finished = true;
            Queue.endUnsafe(queue);
          }
        };
        yield* Effect.addFinalizer(() =>
          finished ? Effect.void : Effect.promise(api.killPty)
        );
        yield* Effect.tryPromise(async () => {
          await api.startPtySession(rootPath, command, channel);
          await api.resizePty(26, 90);
        }).pipe(
          Effect.catch(e =>
            Effect.sync(() => {
              finished = true;
              Queue.offerUnsafe(
                queue,
                M.Failed({ scope: 'terminal', error: errorText(e.cause) })
              );
              Queue.endUnsafe(queue);
            })
          )
        );
      })
    )
);

export const watchProject = (m: AppModel) =>
  Subscription.make(
    'watch-project',
    [m.rootPath, m.respectGitignore, m.customIgnorePatterns],
    ([rootPath, respectGitignore, customIgnorePatterns]) =>
      Stream.callback<AppMessage>(
        Effect.fnUntraced(function* (q) {
          const unlisten = yield* Effect.tryPromise(() =>
            listen<string>('file-change-event', e => {
              if (e.payload === rootPath)
                Queue.offerUnsafe(q, M.FileChanged({ rootPath }));
            })
          ).pipe(Effect.orElseSucceed(() => () => {}));
          yield* Effect.addFinalizer(() => Effect.sync(unlisten));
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
      ).pipe(Stream.debounce('450 millis'))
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
