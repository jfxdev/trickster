import { describe, expect, it } from 'vitest';
import {
  ADMIN_ERROR_CODES,
  adminProblem,
  type AdminErrorCode,
} from '../../src/api/admin/errors.js';
import { toInstallation, toPlugins, toPreview } from '../../src/api/admin/mapping.js';
import type {
  AcquisitionReport,
  InstallationPreview,
} from '../../src/application/plugins/acquisition/plugin-acquisition.js';
import type { PluginManagementStatus } from '../../src/application/plugins/plugin-manager.js';
import {
  PluginManagementError,
  type PluginManagementReason,
  type PluginProvenance,
} from '../../src/domain/managed-plugin.js';
import {
  PluginAcquisitionError,
  type PluginAcquisitionReason,
} from '../../src/domain/plugin-acquisition.js';

/** In every object that the application hands over. It must not get any further. */
const extra = { secret: 'secret' };

const npm = {
  type: 'npm',
  registry: 'registry.npmjs.org',
  package: '@example/plugin',
  version: '1.0.0',
  integrity: 'sha512-x',
} as const;
const github = {
  type: 'github',
  repository: 'owner/repository',
  tag: 'v2',
  asset: 'plugin.tgz',
  assetSha256: 'g',
} as const;
const local = { type: 'local' } as const;

const version = {
  ...extra,
  generation: 7,
  sdk: '^0.2.0',
  compatible: true,
  manifestSha256: 'm',
  artifactSha256: 'a',
  manifestBytes: 10,
  artifactBytes: 100,
  installedAt: '2026-01-01T00:00:00.000Z',
};
const status = {
  ...extra,
  restartRequired: true,
  removed: [{ ...extra, id: 'gone', version: '1.0.0', state: 'draining', activeCalls: 2 }],
  plugins: [
    {
      ...extra,
      id: 'one',
      state: 'version-pending',
      enabled: true,
      desiredVersion: '2.0.0',
      previousVersion: '1.0.0',
      active: { ...extra, id: 'one', version: '1.0.0' },
      activeCalls: 1,
      pendingActivation: true,
      versions: [
        { ...version, version: '1.0.0', source: { ...npm, ...extra } },
        { ...version, version: '2.0.0', source: { ...github, ...extra } },
        { ...version, version: '3.0.0', source: { ...local, ...extra } },
      ],
    },
  ],
} as unknown as PluginManagementStatus;

const report = (
  source: PluginProvenance,
  published: 'verified' | 'absent',
  manifest: object = {},
): AcquisitionReport =>
  ({
    ...extra,
    source: { ...source, ...extra },
    archive: { ...extra, bytes: 1, unpackedBytes: 2, entries: 3 },
    integrity: { ...extra, sha256: 's256', sha512: 's512', published, expected: 'absent' },
    plugin: {
      ...extra,
      manifestSha256: 'm',
      artifactSha256: 'a',
      manifestBytes: 10,
      artifactBytes: 100,
      manifest: {
        ...extra,
        id: 'one',
        version: '1.0.0',
        sdk: '^0.2.0',
        categories: ['movie'],
        capabilities: { ...extra, transports: ['http'], httpMethods: ['GET'] },
        allowedHosts: ['a.example'],
        maintainers: [{ ...extra, name: 'Someone' }],
        ...manifest,
      },
    },
  }) as unknown as AcquisitionReport;

describe('what leaves the server', () => {
  it('is named field by field in the state of plugins', () => {
    expect(toPlugins(status)).toEqual({
      mode: 'managed',
      restartRequired: true,
      removed: [{ id: 'gone', version: '1.0.0', state: 'draining', activeCalls: 2 }],
      plugins: [
        {
          id: 'one',
          state: 'version-pending',
          enabled: true,
          desiredVersion: '2.0.0',
          previousVersion: '1.0.0',
          activeVersion: '1.0.0',
          activeCalls: 1,
          pendingActivation: true,
          versions: [
            {
              source: npm,
              integrity: { published: 'verified', limitations: [] },
              publisher: {
                identity: 'unverified',
                limitations: ['NPM_SIGNATURE_NOT_CHECKED', 'NPM_PROVENANCE_NOT_CHECKED'],
              },
            },
            {
              source: github,
              // Whether GitHub had a digest for the file is not in the lockfile.
              integrity: {
                published: 'unknown',
                limitations: ['PUBLISHED_DIGEST_NOT_RECORDED'],
              },
              publisher: {
                identity: 'unverified',
                limitations: ['GITHUB_ATTESTATION_NOT_CHECKED'],
              },
            },
            {
              source: local,
              integrity: { published: 'absent', limitations: ['UPLOADED'] },
              publisher: { identity: 'unverified', limitations: ['UPLOADED'] },
            },
          ].map((entry, index) => ({
            version: `${String(index + 1)}.0.0`,
            sdk: '^0.2.0',
            compatible: true,
            manifestSha256: 'm',
            artifactSha256: 'a',
            sizeBytes: 110,
            installedAt: '2026-01-01T00:00:00.000Z',
            ...entry,
          })),
        },
      ],
    });
  });

  it('is named field by field in a preview, and what is not known is null', () => {
    const preview = { ...report(npm, 'verified'), installation: 'new' } as InstallationPreview;
    expect(toPreview(preview)).toEqual({
      source: npm,
      plugin: {
        id: 'one',
        version: '1.0.0',
        sdk: '^0.2.0',
        categories: ['movie'],
        transports: ['http'],
        httpMethods: ['GET'],
        allowedHosts: ['a.example'],
        maintainers: [{ name: 'Someone', contact: null }],
        deprecation: null,
        manifestSha256: 'm',
        artifactSha256: 'a',
        sizeBytes: 110,
      },
      archive: { bytes: 1, unpackedBytes: 2, entries: 3 },
      integrity: {
        sha256: 's256',
        sha512: 's512',
        published: 'verified',
        expected: 'absent',
        limitations: [],
      },
      // Not because of the digest above, and not in spite of it: nobody has looked.
      publisher: {
        identity: 'unverified',
        limitations: ['NPM_SIGNATURE_NOT_CHECKED', 'NPM_PROVENANCE_NOT_CHECKED'],
      },
      installation: 'new',
      approval: { status: 'required', archiveDigest: 's256' },
    });
  });

  it('is named field by field in the result of an installation', () => {
    const result = toInstallation({ ...report(github, 'verified'), status });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(result.approval).toEqual({ status: 'given', archiveDigest: 's256' });
    expect(result.state).toEqual(toPlugins(status));
  });

  it.each([
    ['npm', npm, 'verified', []],
    ['GitHub', github, 'verified', []],
    ['GitHub for an old file', github, 'absent', ['NO_PUBLISHED_DIGEST']],
    ['an upload', local, 'absent', ['UPLOADED']],
  ] as const)('says what is missing from %s', (_name, source, published, limitations) => {
    const preview = { ...report(source, published), installation: 'new' } as InstallationPreview;
    const { integrity, publisher } = toPreview(preview);
    expect(integrity).toMatchObject({ published, limitations });
    expect(publisher.identity).toBe('unverified');
    expect(publisher.limitations).not.toEqual([]);
  });

  it('includes the end of a plugin', () => {
    const of = (deprecation: object) =>
      toPreview({
        ...report(local, 'absent', { deprecation: { ...extra, ...deprecation } }),
        installation: 'new',
      }).plugin.deprecation;
    const known = { since: '1.0.0', message: 'Use another one' };
    expect(of(known)).toEqual({ ...known, removalDate: null, replacementId: null });
    const all = { ...known, removalDate: '2027-01-01', replacementId: 'other' };
    expect(of(all)).toEqual(all);
  });
});

describe('the answer to a refusal', () => {
  // Written down again, so that a change of the contract is noticed here.
  const MANAGEMENT: Readonly<Record<PluginManagementReason, number>> = {
    UNKNOWN_PLUGIN: 404,
    UNKNOWN_VERSION: 404,
    PLUGINS_DECLARATIVE: 409,
    VERSION_CONFLICT: 409,
    VERSION_IN_USE: 409,
    ROLLBACK_UNAVAILABLE: 409,
    TOO_LARGE: 413,
    NOT_APPROVED: 422,
    DIGEST_MISMATCH: 422,
    ARTIFACT_INVALID: 422,
    BACKUP_INVALID: 422,
    PREFLIGHT_FAILED: 422,
    MANIFEST_INVALID: 422,
    SDK_INCOMPATIBLE: 422,
    SOURCE_INVALID: 502,
    STORE_BUSY: 503,
    STORE_UNAVAILABLE: 503,
    STORE_UNSUPPORTED: 503,
    LOCK_LOST: 503,
    LOCKFILE_INVALID: 503,
    LOCKFILE_UNSUPPORTED: 503,
    LOCKFILE_MISSING: 503,
    DISK_FULL: 507,
    QUOTA_EXCEEDED: 507,
  };
  const ACQUISITION: Readonly<Record<PluginAcquisitionReason, number>> = {
    SELECTION_INVALID: 400,
    NOT_FOUND: 404,
    TOO_LARGE: 413,
    NOT_APPROVED: 422,
    DIGEST_MISMATCH: 422,
    ARCHIVE_INVALID: 422,
    ARCHIVE_UNSAFE: 422,
    LAYOUT_INVALID: 422,
    INTEGRITY_MISSING: 422,
    CANCELLED: 499,
    SOURCE_INVALID: 502,
    SOURCE_REFUSED: 502,
    SOURCE_UNAVAILABLE: 502,
    DESTINATION_REFUSED: 502,
    BUSY: 503,
    RATE_LIMITED: 503,
    TIMEOUT: 504,
  };
  const RENAMED: Readonly<Record<string, AdminErrorCode>> = {
    BUSY: 'ACQUISITION_BUSY',
    NOT_FOUND: 'PACKAGE_NOT_FOUND',
  };

  it('has a status and a documented code for every reason', () => {
    const errors = [
      ...Object.entries(MANAGEMENT).map(
        ([reason, expected]) =>
          [new PluginManagementError(reason as PluginManagementReason, 'text'), expected] as const,
      ),
      ...Object.entries(ACQUISITION).map(
        ([reason, expected]) =>
          [
            new PluginAcquisitionError(reason as PluginAcquisitionReason, 'text'),
            expected,
          ] as const,
      ),
    ];
    for (const [error, expected] of errors) {
      const problem = adminProblem(error);
      const code = RENAMED[error.reason] ?? error.reason;
      expect([problem?.code, problem?.status]).toEqual([code, expected]);
      expect(ADMIN_ERROR_CODES).toContain(code);
      expect(problem?.details?.join()).toContain('text');
    }
    expect(new Set(ADMIN_ERROR_CODES).size).toBe(ADMIN_ERROR_CODES.length);
  });

  it('says when to try again, as the source does if it has said so', () => {
    const wait = (reason: PluginAcquisitionReason, ms?: number) =>
      adminProblem(new PluginAcquisitionError(reason, 'text', ms))?.retryAfterMs;
    expect(wait('RATE_LIMITED', 1234)).toBe(1234);
    expect(wait('RATE_LIMITED')).toBe(60_000);
    expect(wait('BUSY')).toBe(5000);
    expect(wait('SOURCE_UNAVAILABLE', 30_000)).toBe(30_000);
    expect(wait('TIMEOUT')).toBeUndefined();
  });

  it('is left to others if the error is not about plugins', () => {
    expect(adminProblem(new Error('secret'))).toBeUndefined();
    expect(adminProblem(undefined)).toBeUndefined();
  });
});
