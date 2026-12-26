import {
  disablePlugin,
  enablePlugin,
  removePlugin,
  removeVersion,
  rollBackPlugin,
  updatePlugin,
  type Plugin,
  type Plugins,
  type Version,
} from '../api/plugins.js';
import { RESTART_TEXT } from './lifecycle.js';

/** Something that the operator has to confirm before the server is asked to do it. */
export interface Operation {
  readonly title: string;
  readonly action: string;
  /** What it means, one paragraph each. */
  readonly effects: readonly string[];
  /** Has to be approved by its digests first. */
  readonly approve?: Version;
  readonly done: string;
  readonly run: () => Promise<Plugins>;
}

const TRUSTED =
  'Its code then runs inside the Trickstarr process. It is not sandboxed, and can read secrets, files and network traffic that Trickstarr can.';

// The server refuses to start with an enabled plugin that does not load, and starts no other version instead.
const START_FAILS =
  'If it cannot be loaded then, Trickstarr does not start, and names the plugin in its log.';

export const enable = ({ id, desiredVersion }: Plugin): Operation => ({
  title: `Enable ${id}?`,
  action: 'Enable',
  effects: [`Version ${desiredVersion} runs after the next restart. ${START_FAILS}`, TRUSTED],
  done: `${id} is enabled`,
  run: () => enablePlugin(id),
});

export const disable = ({ id }: Plugin): Operation => ({
  title: `Disable ${id}?`,
  action: 'Disable',
  effects: [
    'If it runs, it leaves service now: it takes no new calls and has a few seconds to finish those it has begun. Its code stays loaded until Trickstarr restarts.',
    'Enabling it again does not bring it back before a restart. The installed versions are kept.',
  ],
  done: `${id} is disabled`,
  run: () => disablePlugin(id),
});

export const rollBack = ({ id, desiredVersion }: Plugin, previousVersion: string): Operation => ({
  title: `Roll back ${id}?`,
  action: 'Roll back',
  effects: [
    `The chosen version changes from ${desiredVersion} to ${previousVersion}. ${desiredVersion} stays installed.`,
    RESTART_TEXT,
  ],
  done: `${id} was rolled back`,
  run: () => rollBackPlugin(id, previousVersion),
});

export const update = ({ id, desiredVersion }: Plugin, version: Version): Operation => ({
  title: `Change ${id} to ${version.version}?`,
  action: 'Use this version',
  effects: [
    `The chosen version changes from ${desiredVersion} to ${version.version}. What runs now stays in service until the restart.`,
    START_FAILS,
    TRUSTED,
    RESTART_TEXT,
  ],
  approve: version,
  done: `${version.version} is the chosen version of ${id}`,
  run: () => updatePlugin(id, version),
});

export const remove = ({ id, versions }: Plugin): Operation => ({
  title: `Remove ${id}?`,
  action: 'Remove',
  effects: [
    `This deletes ${versions.length === 1 ? 'its only version' : `all ${String(versions.length)} versions`} from the plugin store, so you cannot roll back.`,
    'If it runs, it leaves service now, and its code stays loaded until Trickstarr restarts.',
  ],
  done: `${id} was removed`,
  run: () => removePlugin(id),
});

export const removeOne = ({ id }: Plugin, { version }: Version): Operation => ({
  title: `Remove version ${version} of ${id}?`,
  action: 'Remove',
  effects: ['This deletes its files from the plugin store. Other versions are kept.'],
  done: `Version ${version} of ${id} was removed`,
  run: () => removeVersion(id, version),
});
