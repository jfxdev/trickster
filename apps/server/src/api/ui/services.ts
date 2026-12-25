import type { PluginManagementStatus } from '../../application/plugins/plugin-manager.js';
import type { StaticAssets } from '../../application/ports.js';

/** What the web UI needs besides the services behind the public API. */
export interface UiServices {
  readonly assets: StaticAssets;
  readonly version: string;
  /** Asks the plugin store. Resolves to `undefined` if plugins are not managed. */
  readonly plugins: () => Promise<PluginManagementStatus | undefined>;
  readonly pluginMode: 'manual' | 'managed';
}
