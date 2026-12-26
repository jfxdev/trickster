# @trickstarr/sdk

The provider contract. It has one entry point; deep imports are not supported. Design decisions:
ADRs 002, 008, 009 and 010 in the [Trickstarr repository](https://github.com/jfxdev/trickstarr).

## Provider

A plugin default-exports `defineProvider(...)`:

| Member                   | Returns            | Notes                                             |
| ------------------------ | ------------------ | ------------------------------------------------- |
| `manifest`               | `ProviderManifest` | Plain data, checked before the provider is loaded |
| `search(query, context)` | `SearchPage`       | One bounded page per call                         |
| `resolve(ref, context)`  | `Artifact`         | Only references this provider issued              |
| `health(context)`        | `ProviderHealth`   | A probe of the source                             |

`context` holds `config`, `scraper`, `logger`, `clock`, `signal`, `deadline` and an optional
`cache`. The scraper is the only way to reach the network.

[A minimal provider](../../docs/minimal-provider.md) shows the contract in code, with a conformance run.

## Scraper

| Call              | Fields                                                   | Returns                     |
| ----------------- | -------------------------------------------------------- | --------------------------- |
| `fetch(request)`  | `host`, `path`, `query?`, `method?`, `headers?`, `body?` | `status`, `headers`, `body` |
| `render(request)` | `host`, `path`, `query?`, `waitForSelector?` (CSS)       | `status`, `html`            |

`host` is one of `allowedHosts`, always over HTTPS on port 443. `method` is `GET` or `POST`; `POST`
must be declared in `capabilities.httpMethods`. The only headers are `accept`, `accept-language` and
`x-requested-with`. A body is `{ type: 'json', value }` or `{ type: 'form', fields }`, at most
64 KiB. Cookies and credentials are not supported ([ADR 011](../../docs/adr/011-scraper-requests.md)).

`401`, `403`, `429`, `451`, `5xx` and challenges reject with a `ProviderError`; other statuses, such
as `404`, are returned. Do not catch those errors to retry. A render never loads images, media or
fonts and keeps nothing between calls.

A rendered page may only send `GET` and `HEAD`, and everything it loads counts against the rate
limits, one request at a time. A page that needs more requests than fit in the deadline fails with
`TIMEOUT`, and a failed render is not retried. Prefer `fetch` where it is enough.

## Manifest

| Field                       | Meaning                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------- |
| `manifestVersion`           | `1`                                                                                               |
| `id`                        | Lowercase, hyphenated, at most 40 characters                                                      |
| `version`                   | Exact SemVer                                                                                      |
| `sdk`                       | Supported SDK range with an upper bound, such as `^0.2.0`                                         |
| `categories`                | `movie`, `series`, `game`                                                                         |
| `capabilities`              | `transports` (`http`, `browser`), `httpMethods` (default `['GET']`), `pagination`, `searchFields` |
| `allowedHosts`              | Exact hostnames; no wildcards, IP addresses or local names                                        |
| `ratePolicy`, `cachePolicy` | Requests to the runtime, which enforces its own ceilings                                          |
| `configSchema`              | JSON Schema (2020-12) for an object; only local `$ref`                                            |
| `maintainers`               | At least one `{ name, contact? }`                                                                 |
| `deprecation`               | Optional `{ since, message, removalDate?, replacementId? }`                                       |

Set `additionalProperties: false` in `configSchema` so that typos are rejected.

## Data

- `SearchQuery`: `title`, `aliases`, `year`, `category`, `language`, `pageSize`, `cursor`, plus
  `season` and `episode` for `series`. Unknown values are `null`.
- `ReleaseCandidate`: `ref`, `category`, `metadata`, `infoHash`, `sizeBytes`, `seeders`,
  `provenance`. The application publishes it as `Release` with `id` and `providerId`.
- `ArtifactMetadata`: `name`, `description`, `bio`, `releaseDate`, `attributes`.
- `Artifact`: `magnet` (`uri`) or `torrent` (`bytes`, at most 5 MiB), with `expiresAt`.
- `SearchPage`: `items`, optional `nextCursor`, optional `total`.

Recommended `attributes`, all optional; read them with `readAttributes(category, attributes)`:
`imdbId`, `tmdbId`, `year`, `genres`, `languages`, `edition`, `quality`, `artworkUrl`; also
`season` and `episode` for series and `platform` for games. Prefix custom keys with your
provider ID, for example `mock.rank`.

Each boundary type has a runtime schema (`searchPageSchema`, `artifactSchema`, and so on).

## Errors

Reject only with `ProviderError(code, message, { retry? })`. Test with `isProviderError`, not
`instanceof`.

| Code                                                                        | Use                                                 |
| --------------------------------------------------------------------------- | --------------------------------------------------- |
| `RATE_LIMITED`, `CHALLENGE_REQUIRED`, `ACCESS_DENIED`                       | Report. Never retry or work around                  |
| `TIMEOUT`, `CANCELLED`, `UNAVAILABLE`                                       | The call or the source did not complete             |
| `INVALID_QUERY`, `INVALID_CURSOR`, `INVALID_REFERENCE`, `EXPIRED_REFERENCE` | Bad input                                           |
| `UNSUPPORTED_CAPABILITY`, `NOT_FOUND`                                       | Not offered, or gone                                |
| `PARSE_FAILED`                                                              | The source changed; distinct from a network failure |
| `INTERNAL`                                                                  | A defect                                            |

Never put secrets, cookies, signed URLs or raw pages in messages or logs.
