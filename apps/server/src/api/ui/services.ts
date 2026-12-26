import type { StaticAssets } from '../../application/ports.js';

/** What the web UI needs besides the services behind the public API and administration. */
export interface UiServices {
  readonly assets: StaticAssets;
  readonly version: string;
}
