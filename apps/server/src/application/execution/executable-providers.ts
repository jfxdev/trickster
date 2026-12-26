import type { JsonObject, Provider, ProviderManifest } from '@trickstarr/sdk';

/** A provider whose code can be run, with its validated configuration. */
export interface ExecutableProvider {
  readonly manifest: ProviderManifest;
  readonly provider: Provider;
  readonly config: JsonObject;
}

/**
 * The code of the enabled providers. Registration hands it to the composition root, which hands it to
 * the executor and to nobody else. Lint keeps every other module from naming it (ADR 013).
 */
export interface ExecutableProviders {
  get(id: string): ExecutableProvider | undefined;
}
