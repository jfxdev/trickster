import type { PluginState } from '@trickstarr/server';
import { describe, expect, it } from 'vitest';
import {
  MAX_LOCKFILE_BYTES,
  parseLockfile,
  serializeLockfile,
} from '../../src/infrastructure/plugin-store/lockfile.js';

const version = (name: string, overrides: object = {}) => ({
  version: name,
  generation: 1,
  sdk: '^0.2.0',
  manifestSha256: 'a'.repeat(64),
  artifactSha256: 'b'.repeat(64),
  manifestBytes: 10,
  artifactBytes: 20,
  source: { type: 'local' } as const,
  installedAt: '2026-01-02T03:04:05.000Z',
  ...overrides,
});
const plugin = (id: string, overrides: object = {}) => ({
  id,
  enabled: true,
  desiredVersion: '1.0.0',
  previousVersion: null,
  versions: [version('1.0.0')],
  ...overrides,
});
const file = (overrides: object = {}) => ({
  schemaVersion: 1,
  mode: 'managed',
  plugins: [plugin('sample')],
  ...overrides,
});
const parse = (value: unknown) =>
  parseLockfile(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));

const npm = {
  type: 'npm',
  registry: 'registry.example',
  package: '@scope/plugin',
  version: '1.0.0',
  integrity: `sha512-${'A'.repeat(86)}==`,
} as const;
const github = {
  type: 'github',
  repository: 'owner/name',
  tag: 'v1.0.0',
  asset: 'plugin.tgz',
  assetSha256: 'c'.repeat(64),
} as const;

describe('writing', () => {
  it('gives equal bytes for equal states, however they were built', () => {
    const { type, ...rest } = npm;
    const reversed = Object.fromEntries(Object.entries({ type, ...rest }).reverse());
    const one = {
      plugins: [
        plugin('zeta'),
        plugin('alpha', {
          desiredVersion: '1.1.0',
          previousVersion: '1.0.0',
          versions: [version('1.1.0', { source: npm }), version('1.0.0', { source: github })],
        }),
      ],
    } as PluginState;
    const other = {
      plugins: [
        Object.fromEntries(
          Object.entries(
            plugin('alpha', {
              desiredVersion: '1.1.0',
              previousVersion: '1.0.0',
              versions: [
                version('1.0.0', { source: github }),
                version('1.1.0', { source: reversed }),
              ],
            }),
          ).reverse(),
        ),
        plugin('zeta'),
      ],
    } as unknown as PluginState;

    const bytes = serializeLockfile(one);
    expect(serializeLockfile(other)).toEqual(bytes);
    expect(serializeLockfile(parseLockfile(bytes))).toEqual(bytes);
    expect(bytes.toString()).toMatch(/^\{\n {2}"schemaVersion": 1,\n[\s\S]*\}\n$/);
    expect(parseLockfile(bytes).plugins.map(({ id }) => id)).toEqual(['alpha', 'zeta']);
  });

  it('never writes what it could not read', () => {
    const state = { plugins: [plugin('sample', { desiredVersion: '9.9.9' })] } as PluginState;
    expect(() => serializeLockfile(state)).toThrow('LOCKFILE_INVALID');
  });

  it('fits the size limit with everything at its ceiling', () => {
    const versions = Array.from({ length: 20 }, (_, index) =>
      version(`1.0.${String(index)}-${'x'.repeat(90)}`, {
        sdk: `^0.2.0 ${'|| ^0.2.0 '.repeat(19)}`,
        source: { ...npm, registry: `${'r'.repeat(200)}.example`, package: 'p'.repeat(214) },
      }),
    );
    const plugins = Array.from({ length: 100 }, (_, index) =>
      plugin(`p${String(index)}`, { desiredVersion: versions[0]?.version, versions }),
    );
    const bytes = serializeLockfile({ plugins });
    expect(bytes.length).toBeLessThan(MAX_LOCKFILE_BYTES);
    expect(parseLockfile(bytes).plugins).toHaveLength(100);
  });
});

describe('reading', () => {
  it.each<[string, unknown]>([
    ['nothing', ''],
    ['half a file', JSON.stringify(file()).slice(0, 80)],
    ['no JSON', '{"secret-value"'],
    ['null', 'null'],
    ['a list', '[]'],
    ['no schema version', file({ schemaVersion: undefined })],
    ['a schema version that is no number', file({ schemaVersion: '1' })],
    ['a missing mode', file({ mode: undefined })],
    ['an unknown key', file({ surprise: 'secret-value' })],
    ['a path', file({ plugins: [plugin('sample', { path: '../secret-value' })] })],
    ['a duplicate ID', file({ plugins: [plugin('sample'), plugin('sample')] })],
    ['an ID that is a path', file({ plugins: [plugin('../secret-value')] })],
    ['a version that is a path', { versions: [version('../secret-value')] }],
    ['a version with build metadata', { versions: [version('1.0.0+secret-value')] }],
    ['a duplicate version', { versions: [version('1.0.0'), version('1.0.0')] }],
    ['no version', { versions: [] }],
    ['a desired version that is missing', { desiredVersion: '2.0.0' }],
    ['a previous version that is missing', { previousVersion: '2.0.0' }],
    ['a previous version that is the desired one', { previousVersion: '1.0.0' }],
    ['no generation', { versions: [version('1.0.0', { generation: undefined })] }],
    ['a generation that is a path', { versions: [version('1.0.0', { generation: '../x' })] }],
    ['a generation of zero', { versions: [version('1.0.0', { generation: 0 })] }],
    ['a digest that is a path', { versions: [version('1.0.0', { artifactSha256: '../x' })] }],
    ['a digest in capitals', { versions: [version('1.0.0', { manifestSha256: 'A'.repeat(64) })] }],
    ['an oversized artifact', { versions: [version('1.0.0', { artifactBytes: 2 ** 30 })] }],
    ['a time without a zone', { versions: [version('1.0.0', { installedAt: '2026-01-02' })] }],
    ['an unknown source', { versions: [version('1.0.0', { source: { type: 'ftp' } })] }],
    [
      'a source with a URL',
      { versions: [version('1.0.0', { source: { type: 'local', url: 'https://secret-value' } })] },
    ],
  ])('refuses %s, and does not repeat it', (_name, value) => {
    const isPlugin = typeof value === 'object' && value !== null && !('plugins' in value);
    const content = isPlugin ? file({ plugins: [plugin('sample', value)] }) : value;
    const read = () => parse(content);
    expect(read).toThrow(expect.objectContaining({ reason: 'LOCKFILE_INVALID' }) as Error);
    expect(read).not.toThrow('secret-value');
  });

  it('is not UTF-8', () => {
    expect(() => parseLockfile(Uint8Array.of(0x22, 0xff, 0x22))).toThrow('not JSON');
  });

  it.each([
    ['another schema version', { schemaVersion: 3, whatever: true }, 'schema version 3'],
    [
      'another artifact layout',
      { schemaVersion: 2, artifactLayout: 'unknown', mode: 'managed' },
      'artifact layout',
    ],
    ['another mode', { mode: 'declarative' }, 'another way of managing plugins'],
  ])('leaves %s to those who know it', (_name, overrides, message) => {
    const read = () => parse(file(overrides));
    expect(read).toThrow(message);
    expect(read).toThrow(expect.objectContaining({ reason: 'LOCKFILE_UNSUPPORTED' }) as Error);
  });
});
