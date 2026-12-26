import { CATEGORIES, HTTP_METHODS, TRANSPORTS } from '@trickstarr/sdk';
import { z } from 'zod';
import { MAX_VERSION_LENGTH } from '../../application/plugins/inspect-package.js';
import { named } from '../schema.js';
import { ADMIN_ERROR_CODES } from './errors.js';

// The contract of plugin administration, for operators' scripts at `/admin/v1` and for the web UI at `/ui/api`. As in
// version 1 of the public API it is written down, and not derived from the types of the application.

const isoTime = z.iso.datetime();
const count = z.int().min(0);
const sha256 = z.string().describe('Lower-case hexadecimal SHA-256.');
const givenSha256 = z.string().regex(/^[0-9a-f]{64}$/);
const pluginId = z.string().describe('ID of the provider in it.');
const digest = z
  .string()
  .min(1)
  .max(100)
  .describe(
    'Digest of the archive: hexadecimal SHA-256, `sha256:…`, or `sha512-…` as npm shows it.',
  );

/** A statement that only an operator can make. There is no way to leave it out or to deny it. */
const trusted = z
  .literal(true)
  .describe(
    'The operator trusts this content to run with all rights of the service. No digest replaces that decision.',
  );

const npmSelection = z
  .strictObject({
    type: z.literal('npm'),
    package: z.string().min(1).max(214),
    version: z.string().min(1).max(128).describe('Exact. No range and no tag such as `latest`.'),
  })
  .describe('One version of one package in the public npm registry.');
const githubSelection = z
  .strictObject({
    type: z.literal('github'),
    repository: z.string().min(1).max(140).describe('`owner/name`'),
    tag: z.string().min(1).max(128),
    asset: z.string().min(1).max(128).describe('Name of the file.'),
  })
  .describe('One file of one public release on github.com.');

const selection = named(
  'PluginSelection',
  z.discriminatedUnion('type', [npmSelection, githubSelection]),
  {
    description:
      'What to download. It names a source; URLs, other registries and paths are refused.',
    examples: [{ type: 'npm', package: '@example/trickstarr-plugin', version: '1.2.0' }],
  },
);

export const previewRequestSchema = named(
  'PluginPreviewRequest',
  z.strictObject({
    source: selection,
    expectedDigest: z.exactOptional(
      digest.describe('What the author has published elsewhere, in any form of `archiveDigest`.'),
    ),
  }),
);
export type PluginPreviewRequestDto = z.output<typeof previewRequestSchema>;

export const installationRequestSchema = named(
  'PluginInstallationRequest',
  z.strictObject({
    source: selection,
    approval: z
      .strictObject({ trusted, archiveDigest: digest })
      .describe('Approves exactly one archive. Another one is refused, even from the same source.'),
  }),
);
export type PluginInstallationRequestDto = z.output<typeof installationRequestSchema>;

export const updateRequestSchema = named(
  'PluginUpdateRequest',
  z.strictObject({
    version: z.string().min(1).max(MAX_VERSION_LENGTH).describe('A version that is installed.'),
    approval: z
      .strictObject({ trusted, manifestSha256: givenSha256, artifactSha256: givenSha256 })
      .describe('Digests of the installed version, as the list of plugins shows them.'),
  }),
);
export type PluginUpdateRequestDto = z.output<typeof updateRequestSchema>;

export const rollbackRequestSchema = named(
  'PluginRollbackRequest',
  z.strictObject({
    version: z.string().min(1).max(MAX_VERSION_LENGTH).describe('`previousVersion` of the plugin.'),
  }),
);
export type PluginRollbackRequestDto = z.output<typeof rollbackRequestSchema>;

export const uploadPreviewQuerySchema = z.strictObject({
  expectedDigest: z.exactOptional(digest),
});
export type UploadPreviewQueryDto = z.output<typeof uploadPreviewQuerySchema>;
export const uploadInstallationQuerySchema = z.strictObject({
  archiveDigest: digest,
  trusted: z.literal('true').describe('As `approval.trusted` of an installation from a source.'),
});
export type UploadInstallationQueryDto = z.output<typeof uploadInstallationQuerySchema>;

const origin = named(
  'PluginOrigin',
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('local') }).describe('Uploaded by the operator.'),
    z.object({
      type: z.literal('npm'),
      registry: z.string(),
      package: z.string(),
      version: z.string(),
      integrity: z.string(),
    }),
    z.object({
      type: z.literal('github'),
      repository: z.string(),
      tag: z.string(),
      asset: z.string(),
      assetSha256: z.string(),
    }),
  ]),
  { description: 'Where a package came from. Says nothing about who has made it.' },
);

/** What nobody has checked. Codes, so that each client can find its own words. */
const LIMITATIONS = {
  NO_PUBLISHED_DIGEST: 'the source publishes no digest, as GitHub for older files',
  PUBLISHED_DIGEST_NOT_RECORDED: 'it is not known any more whether the source published a digest',
  UPLOADED: 'the operator has sent the file, so no source vouches for it',
  NPM_SIGNATURE_NOT_CHECKED: "the registry's signature was not looked at",
  NPM_PROVENANCE_NOT_CHECKED: 'an attestation of the build was not looked at, if there is one',
  GITHUB_ATTESTATION_NOT_CHECKED: 'an attestation of the build was not looked at, if there is one',
} as const;
export type LimitationDto = keyof typeof LIMITATIONS;
const limitations = z
  .array(z.enum(Object.keys(LIMITATIONS) as [LimitationDto, ...LimitationDto[]]))
  .describe(
    Object.entries(LIMITATIONS)
      .map(([code, text]) => `\`${code}\`: ${text}.`)
      .join(' '),
  );

const publisher = named(
  'PluginPublisher',
  z.object({
    identity: z.literal('unverified'),
    limitations,
  }),
  {
    description:
      'Who has made the package. Trickstarr cannot verify that yet, so it is always `unverified`. **Matching ' +
      'digests do not change that:** they show which file this is, not whose.',
    examples: [
      {
        identity: 'unverified',
        limitations: ['NPM_SIGNATURE_NOT_CHECKED', 'NPM_PROVENANCE_NOT_CHECKED'],
      },
    ],
  },
);

const report = {
  source: origin,
  plugin: z.object({
    id: pluginId,
    version: z.string(),
    sdk: z.string().describe('Versions of the SDK that it accepts.'),
    categories: z.array(z.enum(CATEGORIES)),
    transports: z.array(z.enum(TRANSPORTS)),
    httpMethods: z.array(z.enum(HTTP_METHODS)),
    allowedHosts: z.array(z.string()).describe('Hosts that it asks the shared scraper for.'),
    maintainers: z
      .array(z.object({ name: z.string(), contact: z.string().nullable() }))
      .describe('As the package itself says. Untrusted.'),
    deprecation: z
      .object({
        since: z.string(),
        message: z.string(),
        removalDate: z.string().nullable(),
        replacementId: z.string().nullable(),
      })
      .nullable(),
    manifestSha256: sha256,
    artifactSha256: sha256,
    sizeBytes: count,
  }),
  archive: z.object({ bytes: count, unpackedBytes: count, entries: count }),
  integrity: z
    .object({
      sha256,
      sha512: z.string().describe('`sha512-…`, as npm shows it.'),
      published: z
        .enum(['verified', 'absent'])
        .describe('Whether the archive equals the digest that its own source publishes.'),
      expected: z
        .enum(['verified', 'absent'])
        .describe('Whether it equals the digest in the request. Absent if there was none.'),
      limitations,
    })
    .describe('Whether this is the intended file. Says nothing about whether it is harmless.'),
  publisher,
};

export const previewSchema = named(
  'PluginPreview',
  z.object({
    ...report,
    installation: z
      .enum(['new', 'new-version', 'installed', 'conflict'])
      .describe(
        '`conflict`: this version is installed with other content, so an installation would be refused.',
      ),
    approval: z
      .object({
        status: z.literal('required'),
        archiveDigest: z.string().describe('What `approval.archiveDigest` has to name.'),
      })
      .describe('The decision of the operator, which nothing above can replace.'),
  }),
  { description: 'What an installation would store. Nothing has been kept or run.' },
);
export type PluginPreviewDto = z.output<typeof previewSchema>;

const version = z.object({
  version: z.string(),
  sdk: z.string(),
  compatible: z.boolean().describe("Whether this service's SDK is in the range of the plugin."),
  source: origin,
  manifestSha256: sha256,
  artifactSha256: sha256,
  sizeBytes: count,
  installedAt: isoTime.describe('When an operator approved and installed it.'),
  integrity: z
    .object({
      published: z
        .enum(['verified', 'absent', 'unknown'])
        .describe(
          'What the check of the digest that the source publishes gave at the installation.',
        ),
      limitations,
    })
    .describe('Whether this is what the source has published. Says nothing about its maker.'),
  publisher,
});

const pluginSchema = named(
  'Plugin',
  z.object({
    id: pluginId,
    state: z
      .enum(['disabled', 'activation-pending', 'active', 'version-pending', 'draining', 'stopped'])
      .describe(
        '`disabled`: does not run. `activation-pending`: runs after a restart. `active`: runs as desired. ' +
          '`version-pending`: another version runs after a restart. `draining`: takes no more calls and ' +
          'finishes `activeCalls`. `stopped`: takes no calls, and is loaded until the restart.',
      ),
    enabled: z.boolean().describe('Whether `desiredVersion` is to run after the next start.'),
    desiredVersion: z.string(),
    previousVersion: z.string().nullable().describe('What a rollback goes back to.'),
    activeVersion: z.string().nullable().describe('What this process has loaded.'),
    activeCalls: count.describe('Calls that are being waited for.'),
    pendingActivation: z.boolean().describe('Whether a restart changes what runs.'),
    versions: z.array(version),
  }),
);
export type PluginDto = z.output<typeof pluginSchema>;

export const pluginsResponseSchema = named(
  'PluginsResponse',
  z.object({
    mode: z
      .enum(['manual', 'managed', 'declarative'])
      .describe('In declarative mode the configuration file controls the plugin store.'),
    reconciliationError: z
      .string()
      .optional()
      .describe('Failure code when the committed set was used instead of applying a declaration.'),
    restartRequired: z
      .boolean()
      .describe(
        'Whether the desired state differs from what runs. Nobody restarts the service for you.',
      ),
    plugins: z.array(pluginSchema),
    removed: z
      .array(
        z.object({
          id: pluginId,
          version: z.string(),
          state: z.enum(['draining', 'stopped']),
          activeCalls: count,
        }),
      )
      .describe('No longer installed, but loaded until the restart.'),
  }),
  { description: 'Desired and active state of all managed plugins.' },
);
export type PluginsResponseDto = z.output<typeof pluginsResponseSchema>;

export const installationSchema = named(
  'PluginInstallation',
  z.object({
    ...report,
    approval: z.object({
      status: z.literal('given'),
      archiveDigest: z.string().describe('What was approved and is installed.'),
    }),
    state: pluginsResponseSchema.describe('A new plugin is disabled until you enable it.'),
  }),
  { description: 'What was installed. It does not run yet.' },
);
export type PluginInstallationDto = z.output<typeof installationSchema>;

export const adminErrorSchema = named(
  'AdminErrorResponse',
  z.object({
    error: z.object({
      code: z.enum(ADMIN_ERROR_CODES as [string, ...string[]]),
      message: z.string(),
      requestId: z.string().describe('Names the request in the log of the service.'),
      details: z.exactOptional(z.array(z.string())).describe('What exactly is wrong, in words.'),
      retryAfterMs: z.exactOptional(count),
    }),
  }),
);

export const pluginPreflightSchema = z.strictObject({
  configVersion: z.int(),
  lockfileVersion: z.int(),
  migrationAvailable: z.boolean(),
  backupVersion: z.int(),
});
export type PluginPreflightDto = z.output<typeof pluginPreflightSchema>;
