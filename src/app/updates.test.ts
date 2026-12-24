import { Effect } from 'effect';
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Observatory } from './App';
import { transition } from './state/AppStore';
import {
  CheckForUpdates,
  InitWorkspace,
  InstallUpdate,
} from './state/commands';
import { initialModel } from './state/domain';
import { sampleModel } from './testing';
import { M } from './types';

const check = HtmlLocator.role('button', { name: 'Check for updates' });
const install = HtmlLocator.role('button', { name: 'Install and restart' });
const status = Locator.attr('id', 'update-status');
const current = {
  current_version: '2.0.0',
  available: false,
  version: null,
  body: null,
};

function settings(model = initialModel()) {
  const invoke = vi.fn();
  vi.stubGlobal('isTauri', true);
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  const opened = transition(model, M.OpenModal({ modal: 'settings' }));
  expect(opened.jobs).toHaveLength(0);
  const scene = HtmlScene.start(Observatory, {})
    .expectExact(InitWorkspace)
    .given(opened.model);
  return { scene, invoke, model: opened.model };
}

describe('Settings updates', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('waits for a click, ignores a second check and shows the installed version', async () => {
    const { scene, invoke, model } = settings();
    invoke.mockResolvedValue(current);
    expect(transition(model, M.InstallUpdate()).jobs).toHaveLength(0);
    scene.click(check).expect(check).toBeDisabled();
    scene.expect(status).toHaveText('Checking for updates…');
    const checking = transition(model, M.CheckForUpdates()).model;
    expect(transition(checking, M.CheckForUpdates()).jobs).toHaveLength(0);
    scene.expectExact(CheckForUpdates);
    scene.resolve(
      CheckForUpdates,
      await Effect.runPromise(CheckForUpdates.make().effect)
    );
    expect(invoke.mock.calls.map(([name]) => name)).toEqual([
      'check_for_updates',
    ]);
    scene.expect(status).toHaveText('You are on the latest version (v2.0.0).');
    scene.expect(install).toBeAbsent();
    scene.expect(check).toBeDisabled(false);
  });

  it('waits for a separate install click before requesting a restart', async () => {
    const { scene, invoke } = settings();
    invoke.mockResolvedValueOnce({
      ...current,
      available: true,
      version: '2.1.0',
    });
    scene.click(check).expectExact(CheckForUpdates);
    scene.resolve(
      CheckForUpdates,
      await Effect.runPromise(CheckForUpdates.make().effect)
    );
    scene.expect(status).toHaveText('Update v2.1.0 is available.').expectNone();
    invoke.mockResolvedValueOnce(undefined);
    scene.click(install).expect(check).toBeDisabled();
    scene.expect(status).toHaveText(/Installing the update/);
    scene.expectExact(InstallUpdate);
    scene.resolve(
      InstallUpdate,
      await Effect.runPromise(InstallUpdate.make().effect)
    );
    expect(invoke.mock.calls.map(([name]) => name)).toEqual([
      'check_for_updates',
      'install_update',
    ]);
    scene.expect(check).toBeDisabled();
  });

  it('allows a fresh check after an install failure', async () => {
    const { scene, invoke } = settings({
      ...initialModel(),
      appUpdate: { _tag: 'Available', version: '2.1.0' },
    });
    invoke.mockRejectedValueOnce(new Error('private download details'));
    scene.click(install).expectExact(InstallUpdate);
    scene.resolve(
      InstallUpdate,
      await Effect.runPromise(InstallUpdate.make().effect)
    );
    scene
      .expect(status)
      .toHaveText('Could not install the update. Check for updates again.');
    scene.expect(check).toBeDisabled(false);
  });

  it('keeps connection details out of the error and lets the user retry', async () => {
    const { scene, invoke } = settings();
    invoke.mockRejectedValueOnce(new Error('private connection details'));
    scene.click(check).expectExact(CheckForUpdates);
    scene.resolve(
      CheckForUpdates,
      await Effect.runPromise(CheckForUpdates.make().effect)
    );
    scene
      .expect(status)
      .toHaveText('Could not check for updates. Try again later.');
    scene.expect(install).toBeAbsent();
    scene.click(check).expectExact(CheckForUpdates);
  });

  it('explains why the sample cannot check or install updates even on desktop', () => {
    const { scene, model } = settings(sampleModel());
    scene.expect(check).toBeDisabled();
    scene
      .expect(status)
      .toHaveText('Updates are unavailable in the sample project.');
    expect(transition(model, M.CheckForUpdates()).jobs).toHaveLength(0);
    expect(transition(model, M.InstallUpdate()).jobs).toHaveLength(0);
  });
});
