# ADR 018: HTTP API, authentication and Torznab

Status: accepted (issue #7). Extended by [ADR 021](021-operator-sessions.md) for the web UI, and by
[ADR 023](023-administrative-api.md) for `/admin` and TLS

## Context

Search and resolution exist as services (ADR 004, 005, 014, 015). Clients need them over HTTP: applications with an
API of their own, and applications that only know Torznab. There is one user, and no session, database or front end.
The server may be reached directly or through a reverse proxy.

## Decision

### The API layer adds no logic

It validates, calls one service and maps the result. Search, ranking, identity and resolution stay where they are.

- **The public contract is written down separately** in [`v1/dto.ts`](../../apps/server/src/api/v1/dto.ts), as Zod
  schemas. TypeScript types, validation, serialization and OpenAPI come from that one definition. Every field is copied
  by name, and the serializer drops what the schema does not have. So a new field inside the application, such as a
  provider's reference, cannot become public by accident.
- **Each distinct response schema is compiled once** ([`serializers.ts`](../../apps/server/src/api/serializers.ts)).
  Fastify compiles one for every route and status, although most are the same error, and that was most of the time a
  start took. This wraps Fastify's own compiler, which is therefore a direct dependency. **Whoever updates Fastify must
  keep it at the version Fastify uses.**
- **Requests are taken as they are or refused:** no coercion, no defaults, no silently removed fields.
- **Errors have one envelope and stable codes.** The status says who is to blame. Failures of a source are 502, 503 or
  504 and never 401, 403 or 429, which a client would take for its own. A search with failed providers is 200 with
  `partial`, because it still has an answer. Validation errors name the field and the rule but never the value.
- **A client that disconnects cancels its work,** through the signal that the services already take.

### Two credentials in two scopes

|                | API key                                | Password                               |
| -------------- | -------------------------------------- | -------------------------------------- |
| Protects       | `/api`, `/torznab/api`                 | `/docs`, `/openapi.json`, `/admin`     |
| Sent as        | `X-API-Key`; `apikey` only for Torznab | HTTP Basic with the fixed name `admin` |
| Wrong attempts | counted together for REST and Torznab  | counted apart                          |

- They are hooks of Fastify scopes, not comparisons of paths, so another spelling of a path does not get around them.
  They run before the body is read. Unknown paths in these scopes are 401, too.
- Comparisons take constant time. Wrong attempts are counted by address. Missing credentials are not counted, because
  browsers ask first without.
- Only the operator scope sends `WWW-Authenticate`, so a browser never asks for a password for the API.
- **`/admin/v1` manages plugins** (ADR 023). Because browsers repeat Basic credentials on their own, whatever changes state
  there needs a header against CSRF.
- **The operator scope needs TLS** unless the operator turns that off (ADR 023).

### Admission

A global rate (300 per minute) and a number of concurrent requests (32) come first, after authentication. They protect
the process. The limits of the search service, `ProviderCalls` and the network governor stay in charge of what a request
may cost its sources. There is no quota per client, because there is one user.

**Stopping waits for requests, not for connections.** Node.js counts a connection that was never used as busy, and
browsers open such connections in advance. So the server ends those itself, and each other one after its last answer.
Otherwise an open browser could hold up a restart until the time limit.

### OpenAPI and Swagger UI

`@fastify/swagger` builds the document from the schemas of the routes, and `@fastify/swagger-ui` serves the page from
files in the image. A content security policy allows only the server itself; styles may be inline because Swagger UI needs
that. Credentials are not stored in the browser, and the external validator is off. Only one file may import the two
packages. Routes without a tag stay out of the document, so nothing is published by omission.

### Torznab

An adapter over the same services, with its own error format.

- **It advertises only what works.** Capabilities follow from the enabled providers. Search by identifiers is not
  advertised, because no contract of a provider offers it.
- **`offset` and `limit` are a window over the existing cursors.** Each request walks from the start in pages of 100,
  within bounds for results, searches and time. Pages come from the cache, so later windows usually cost the sources
  nothing. The adapter keeps no state. The alternative, remembering cursors for offsets, needs a store and breaks on
  restart.
- **What is new.** Clients ask it without a title when they are set up, and later at regular intervals. No provider can
  be asked for it, and an empty answer made Prowlarr, Sonarr and Radarr refuse the indexer. So **the operator names
  titles that stand in for it** (`torznab.feed`), and the answer is what a search finds for them: real releases with
  links that work. Up to three titles for each category keep it below the limit of ten searches. Without titles the
  answer is an error that names the setting. It has the HTTP status 200, the only one that does, because the
  applications show the description only then.
- **The year behind a title.** Radarr sends `Title 2021` in `q` if there is no search by identifiers. For movies both
  readings are searched and merged by GUID: title with year, and the text as it is, because a title can end in a year.
  This costs a second search. For series nothing is split off: their year is that of the first episode, while releases
  state their own.
- **Missing dates.** RSS clients refuse an item without `pubDate`. It is the release date if known, else the time of the
  answer. This is the one place where something unknown is not left out, and [Torznab](../torznab.md) says so.
- **`infohash` only if verified,** because clients act on it without asking.

### Links that carry a signature instead of the key

A Torznab client opens the link of an item without headers. Common indexers put the API key into the link. Here a link
has the release ID and an HMAC over it, with a key derived from the API key. It allows resolving this one release until
the ID expires, and nothing else. A wrong signature counts as a wrong API key. The ID alone is not enough, so that an ID
in a log or in the REST API does not become a permission.

The answer is the torrent metadata or a redirect to the magnet link that the resolution has rewritten. File names keep
only harmless ASCII characters. Trickstarr opens no address from an artifact.

### Addresses and proxies

- Links start with the configured public URL. `Host` and forwarded headers never take part. Without a configured URL the
  address the server listens on is used if it is a fixed one, else Torznab searches fail with an explanation.
- `X-Forwarded-For` and `X-Forwarded-Proto` are believed only from configured addresses or networks. Names, numbers of hops and `/0` are refused,
  because they trust more than one would think.

## Alternatives

- **Schemas written by hand for OpenAPI** drift from what is validated.
- **A session for the documentation** needs a login page, storage and protection against CSRF for no gain.
- **The API key in Torznab links** gives everything to whoever sees one link: the download client, its log, a proxy.
- **No signature, the ID as the permission,** would make each ID in the REST API a secret.
- **HTTP 200 for all Torznab errors,** as some indexers do, hides failures from proxies and monitoring.
- **An invented entry for clients that ask what is new** makes registration succeed without a setting, but is a release
  that does not exist. A client may want it.
- **Showing what was searched for last** gives a feed without a setting, but an empty one after every restart, and it would
  tell each client what the others have looked for.
- **A capability for new releases in the SDK** is the real solution. It changes the contract of providers, so it needs an
  issue and an ADR of its own.

## Consequences

- Rotating the API key ends links, IDs and cursors, and gives every release a new GUID (ADR 017).
- A signed link works for anybody who sees it, until it expires. Proxies log it unless told not to.
- Torznab clients see new releases only of the titles in `torznab.feed` until a provider can be asked for what is new.
- Sonarr and Radarr cannot be used without that setting. The error says so, and so does [Torznab](../torznab.md).
- Release IDs are part of a path and up to 4,096 characters long, which some proxies must be configured for.
- A connection may hold torrent metadata of 5 MiB several times over while it is encoded, at most 32 at once by default.
