# ADR 009: normalization, unknown values and provenance

Status: accepted (issue #2)

## Decision

- `category` (`movie`, `series`, `game`) discriminates queries and releases.
- Every release and artifact carries `ArtifactMetadata`: `name`, `description`, `bio`,
  `releaseDate` and `attributes`. The keys are required; unknown values are `null`.
- `releaseDate` is a real `YYYY-MM-DD` date. An imprecise date stays `null`, and a known year goes
  in `attributes.year`.
- `attributes` is a bounded JSON map. Recommended keys have documented types and are read with
  `readAttributes`, which drops absent or wrong-typed values. Unknown keys are preserved. Custom
  keys are namespaced `providerId.key`.
- Canonical fields (`category`, `infoHash`, `sizeBytes`, `seeders`, the metadata keys) must not be
  repeated in `attributes`. A source "title" maps to `metadata.name`.
- Provenance is recorded per field as `source`, `inferred` or `unknown`, with attribute fields
  written `attributes.<key>`. A missing entry reads as `unknown`. A `null` or absent value cannot
  be marked `source` or `inferred`.
- Provenance says where a value comes from, not that it is true. An `infoHash` marked `source` is still only
  declared. What the application has verified is kept apart from the release (ADR 004).
- Text is normalized (NFC), stripped of control and bidirectional characters, and rejected if it
  contains HTML markup. Prototype keys and keys that name credentials are rejected.

## Limits

`attributes`: depth 5, 200 keys in total, 200 items per array, 2000 characters per string, 16 KiB.

## Alternatives

A closed, typed schema per category is stronger but loses source information and turns every new
field into an SDK release.

## Consequences

Credential detection is a key-name heuristic, not a guarantee. Deduplication and ranking are
decided by issues #4 and #15.
