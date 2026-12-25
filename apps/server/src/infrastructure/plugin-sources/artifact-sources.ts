import type { ArtifactSources } from '../../application/plugins/acquisition/ports.js';
import { createGithubSource } from './github-source.js';
import { localSource } from './local-source.js';
import { createNpmSource } from './npm-source.js';
import { createRemoteClient, type RemoteClientOptions } from './remote-client.js';

/** Contacts nobody until something is acquired. */
export function createArtifactSources(options: RemoteClientOptions): ArtifactSources {
  const client = createRemoteClient(options);
  return Object.freeze({
    npm: createNpmSource(client),
    github: createGithubSource(client),
    local: localSource,
    close: () => client.close(),
  });
}
