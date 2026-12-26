import type { createFixtureScraper } from '@trickstarr/provider-testing';
import type * as server from '@trickstarr/server';

export interface PluginFiles {
  readonly manifest: string | Uint8Array;
  readonly artifact: string | Uint8Array;
}

export interface WorldOptions {
  readonly server: Pick<typeof server, 'createApplication'>;
  readonly createFixtureScraper: typeof createFixtureScraper;
  readonly build: (changes: Readonly<Record<string, string>>) => Promise<PluginFiles>;
  readonly directory: string;
}

export interface World {
  readonly dispose: () => void;
}

export declare function createWorld(options: WorldOptions): World;
export declare const STEPS: readonly (readonly [
  name: string,
  run: (world: World) => Promise<void>,
])[];
