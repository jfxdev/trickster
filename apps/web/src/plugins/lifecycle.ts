import type { Plugin, Source, Version } from '../api/plugins.js';
import type { Label } from '../app/labels.js';

/** The server knows what runs. This only puts its answer into words. See ADR 022. */
const STATES: Readonly<Record<Plugin['state'], Label & { readonly meaning: string }>> = {
  active: { text: 'Running', tone: 'ok', meaning: 'The chosen version is in service.' },
  disabled: { text: 'Disabled', tone: 'neutral', meaning: 'It is not loaded.' },
  draining: {
    text: 'Draining',
    tone: 'warn',
    meaning: 'It takes no new calls and finishes those it has begun.',
  },
  stopped: {
    text: 'Stopped, still loaded',
    tone: 'warn',
    meaning: 'It is unavailable. Its code stays loaded until Trickster restarts.',
  },
  'activation-pending': {
    text: 'Starts with a restart',
    tone: 'warn',
    meaning: 'It is enabled, but unavailable until Trickster restarts.',
  },
  'version-pending': {
    text: 'Changes with a restart',
    tone: 'warn',
    meaning: 'The running version stays in service until Trickster restarts.',
  },
};

export const stateOf = ({ state }: Pick<Plugin, 'state'>) => STATES[state];

export const RESTART_TEXT =
  'Trickster cannot restart itself. Restart its container or service when it suits you.';

export function rolesOf(plugin: Plugin, { version }: Version): string {
  return [
    ...(plugin.activeVersion === version ? ['loaded'] : []),
    ...(plugin.desiredVersion === version ? ['chosen'] : []),
    ...(plugin.previousVersion === version ? ['previous'] : []),
  ].join(', ');
}

/** Whether the server would keep a version because something still needs it. */
export const isUsed = (plugin: Plugin, version: Version): boolean =>
  rolesOf(plugin, version) !== '';

/**
 * What nobody has checked, by the codes of the server. The interface shows an unknown code as it is, since
 * leaving it out would look like a check that has passed.
 */
const LIMITATIONS: Readonly<Record<string, string>> = {
  NPM_SIGNATURE_NOT_CHECKED: 'The registry signature was not checked.',
  NPM_PROVENANCE_NOT_CHECKED: 'The provenance attestation of npm was not checked.',
  GITHUB_ATTESTATION_NOT_CHECKED: 'The attestation of GitHub was not checked.',
  NO_PUBLISHED_DIGEST: 'The source publishes no digest for this file.',
  PUBLISHED_DIGEST_NOT_RECORDED: 'Whether the source had published a digest was not recorded.',
  UPLOADED: 'It was uploaded, so there is no source to compare it with.',
};
export const limitationsText = (codes: readonly string[]): string =>
  codes.map((code) => LIMITATIONS[code] ?? code).join(' ');

export function originOf(source: Source): string {
  switch (source.type) {
    case 'npm':
      return `${source.package}@${source.version} from ${source.registry}`;
    case 'github':
      return `${source.asset} of ${source.repository} ${source.tag}`;
    case 'local':
      return 'Uploaded file';
  }
}
