import {
  createDemoWorkspacePatch,
  DEMO_FILES,
  DEMO_ROOT,
} from '#lib/demo_workspace';
import { estimateTokens } from '#lib/token_estimator';
import { transition } from './state/AppStore';
import { initialModel } from './state/domain';
import { M, type AppModel } from './types';

type SampleOptions = Parameters<typeof createDemoWorkspacePatch>[0];
const full = (path: string) => DEMO_ROOT + '/' + path;

/** The browser sample as the app loads it. Tests default to the Draft state. */
export const sampleModel = (options: SampleOptions = { state: 'draft' }) =>
  transition(
    initialModel(),
    M.DemoWorkspaceLoaded({ patch: createDemoWorkspacePatch(options) })
  ).model;

/**
 * The sample with files picked by hand, the way a question or a legacy copy
 * needs them. Edit tasks never pick files: the harness reads the repo itself.
 */
export function pickedSample(
  paths: readonly string[] = ['src/cart.js', 'src/discounts.js'],
  base: AppModel = sampleModel()
): AppModel {
  const [focus] = paths;
  return {
    ...base,
    activeFilePath: full(focus),
    content: DEMO_FILES[focus],
    fileLoading: false,
    selectedFilePaths: paths.map(full),
    context: paths.map(path => {
      const content = DEMO_FILES[path],
        tokens = estimateTokens(content);
      return {
        path,
        content,
        tokens,
        originalTokens: tokens,
        isSkeleton: false,
      };
    }),
    enabledMetaPromptIds: ['starter-tree', 'starter-reviewer'],
  };
}
