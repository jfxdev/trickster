// Publishes one tested image in steps that can each be repeated:
//   0. upload its source code, without a tag, in a job before this one (`source` in commands.ts)
//   1. upload it without a tag      2. reserve the version for commit and digests, with a tag in Git
//   3. attest it (in the workflow)  4. tag it in the registry, its source first   5. publish the GitHub release
//   6. move `latest`, unless a newer commit has it
// The source code always comes before the image, so whoever can get one can get the other. Until step 2 nothing is
// decided. From then on everything that is needed is in Git and in the registry, so
// any later run can finish the release without building again.
import { compareCalVer, parseCalVer } from './calver.ts';
import type { Ledger, Reservation } from './ledger.ts';
import { newestRelease, place } from './plan.ts';
import type { ImageLabels, Registry } from './registry.ts';
import type { Asset, Releases } from './releases.ts';
import { checksums, parseSourceList, sourceTag } from './sources.ts';

/** A version that was planned longer ago may no longer be the next one. */
const PLAN_VALID_MS = 3 * 60 * 60 * 1000;

export class ReleaseError extends Error {
  readonly code: string;
  constructor(
    code:
      'STALE_PLAN' | 'VERSION_TAKEN' | 'WRONG_IMAGE' | 'IMMUTABLE' | 'UNKNOWN' | 'SOURCE_MISSING',
    message: string,
  ) {
    super(message);
    this.name = 'ReleaseError';
    this.code = code;
  }
}

function checkSource(registry: Registry, source: string): void {
  if (registry.digest(source) !== source) {
    throw new ReleaseError(
      'SOURCE_MISSING',
      `The registry does not have the source code ${source}. See "Restore lost source code" in docs/supply-chain.md`,
    );
  }
}

function checkLabels(
  labels: ImageLabels,
  { version, commit }: Pick<Reservation, 'version' | 'commit'>,
): void {
  if (labels.version !== version || labels.revision !== commit) {
    throw new ReleaseError(
      'WRONG_IMAGE',
      `The image says it is ${String(labels.version)} of ${String(labels.revision)}, not ${version} of ${commit}`,
    );
  }
}

export interface ReserveRequest {
  readonly version: string;
  readonly commit: string;
  readonly plannedAt: Date;
  readonly now: Date;
  readonly archive: string;
  /** Digest of its source code. */
  readonly source: string;
  /** Address of the run, for whoever reads the tag. */
  readonly run: string;
}

/** Steps 1 and 2. Returns the digest that belongs to the version from now on. */
export function reserveImage(
  { ledger, registry }: { readonly ledger: Ledger; readonly registry: Registry },
  request: ReserveRequest,
): string {
  const { version, commit, archive, source } = request;
  const { digest, labels } = registry.archive(archive);
  checkLabels(labels, request);

  ledger.refresh();
  if (!ledger.history().some(({ sha }) => sha === commit)) {
    throw new ReleaseError('UNKNOWN', `${commit} is not part of the history of main`);
  }
  const { reservations, foreign } = ledger.read();
  const own = reservations.find((entry) => entry.commit === commit);
  if (own !== undefined) {
    if (own.version === version && own.digest === digest && own.source === source) return digest;
    throw new ReleaseError('STALE_PLAN', `${commit} already is ${own.version}`);
  }
  // Somebody's tag for another day does not concern this one. It must not stop all releases until that day.
  const day = parseCalVer(version)?.day;
  const later = [
    ...reservations.map((entry) => entry.version),
    ...foreign.filter((tag) => parseCalVer(tag)?.day === day),
  ].find((taken) => compareCalVer(taken, version) >= 0);
  if (later !== undefined) {
    throw new ReleaseError(
      'VERSION_TAKEN',
      `${later} exists, so ${version} is not the next version`,
    );
  }
  if (request.now.getTime() - request.plannedAt.getTime() > PLAN_VALID_MS) {
    throw new ReleaseError('STALE_PLAN', `${version} was planned too long ago`);
  }

  // Everybody can get an image as soon as it is there, with or without a tag.
  checkSource(registry, source);
  registry.push(archive, digest);
  if (registry.digest(digest) !== digest) {
    throw new ReleaseError('WRONG_IMAGE', 'The registry does not have the image that was uploaded');
  }
  // Only now, because the registry refuses to say anything about a package that does not exist yet.
  if (registry.digest(version) !== undefined) {
    throw new ReleaseError('VERSION_TAKEN', `The registry already has an image ${version}`);
  }
  if (ledger.reserve({ version, commit, digest, source }, request.run) === 'taken') {
    throw new ReleaseError('VERSION_TAKEN', `Something else became ${version} in the meantime`);
  }
  return digest;
}

export interface CompleteRequest {
  readonly version: string;
  readonly image: string;
  readonly repository: string;
  readonly sdk: string;
  readonly assets: readonly Asset[];
}

/** Steps 4 to 6. */
export async function completeRelease(
  {
    ledger,
    registry,
    releases,
  }: { readonly ledger: Ledger; readonly registry: Registry; readonly releases: Releases },
  request: CompleteRequest,
): Promise<{ readonly latest: boolean }> {
  const { version } = request;
  ledger.refresh();
  const { reservations } = ledger.read();
  const placed = place(reservations, ledger.history());
  const own = placed.find((entry) => entry.version === version);
  if (own === undefined) throw new ReleaseError('UNKNOWN', `${version} is not reserved`);
  const { commit, digest, source } = own;
  const before = await releases.published();
  const twin = placed.find(
    (entry) => entry.commit === commit && entry.version !== version && before.has(entry.version),
  );
  if (twin !== undefined) {
    throw new ReleaseError('STALE_PLAN', `${commit} is already released as ${twin.version}`);
  }

  if (registry.digest(digest) !== digest) {
    throw new ReleaseError('UNKNOWN', `The registry has lost the image ${digest}`);
  }
  checkLabels(registry.labels(digest), own);
  checkSource(registry, source);
  const tags = [
    { tag: sourceTag(version), content: source },
    { tag: version, content: digest },
  ].map((entry) => ({ ...entry, existing: registry.digest(entry.tag) }));
  for (const { tag, content, existing } of tags) {
    if (existing !== undefined && existing !== content) {
      throw new ReleaseError('IMMUTABLE', `${tag} is ${existing} in the registry, not ${content}`);
    }
  }
  for (const { tag, content, existing } of tags) {
    if (existing === undefined) registry.tag(content, tag);
    if (registry.digest(tag) !== content) {
      throw new ReleaseError('WRONG_IMAGE', `The registry does not have ${content} as ${tag}`);
    }
  }

  const newest = newestRelease(placed, new Set([...before, version]));
  if (!before.has(version)) {
    const previous = placed
      .filter((entry) => before.has(entry.version) && entry.place > own.place)
      .sort((a, b) => a.place - b.place)[0];
    const notes = await releases.notes(version, previous?.version);
    await releases.publish({
      version,
      body: describe(request, own, notes),
      assets: [...request.assets, ...sourceAssets(registry, own)],
      latest: newest === own,
    });
  }

  // Whoever comes last leaves the newest commit there, in whatever order the runs end.
  if (newest !== undefined && registry.digest('latest') !== newest.digest) {
    if (registry.digest(newest.version) !== newest.digest) {
      throw new ReleaseError('IMMUTABLE', `${newest.version} is not what was released`);
    }
    registry.tag(newest.digest, 'latest');
  }
  return { latest: newest === own };
}

/** Checksums and origin of the source code, from what the registry has. */
function sourceAssets(registry: Registry, { version, source }: Reservation): readonly Asset[] {
  const list = registry.config(source);
  return [
    { name: `trickstarr-${version}.sources.json`, content: Buffer.from(list) },
    {
      name: `trickstarr-${version}.sources.sha256`,
      content: Buffer.from(checksums(parseSourceList(list))),
    },
  ];
}

function describe(
  request: CompleteRequest,
  { version, commit, digest, source }: Reservation,
  notes: string,
): string {
  const { image, repository, sdk } = request;
  return `\`\`\`sh
docker pull ${image}:${version}
\`\`\`

| | |
| --- | --- |
| Platform | linux/amd64 |
| Digest | \`${digest}\` |
| Commit | ${commit} |
| Provider SDK | ${sdk} |
| Source code | \`${image}:${sourceTag(version)}\`, \`${source}\` |

Check where it comes from with \`gh attestation verify oci://${image}@${digest} --repo ${repository}\`.

The image contains software under the GPL, the LGPL, the MPL and other licenses. The exact source code of its packages
is next to it, at no charge: \`oras pull ${image}:${sourceTag(version)}\`. What it consists of is in
\`trickstarr-${version}.sources.json\` below, and how to get it without \`oras\` is in
[licensing.md](https://github.com/${repository}/blob/${commit}/docs/licensing.md#get-the-source-code).

${notes}
`;
}
