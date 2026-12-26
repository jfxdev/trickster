# REST API

The complete reference is in the server itself: open `/docs` in a browser, or read `/openapi.json`. This page
explains what a reference does not. The reasons are in [ADR 018](adr/018-http-api.md). For Torznab see
[Torznab](torznab.md), for TLS and proxies [Behind a reverse proxy](reverse-proxy.md).

| Endpoint                            | Access                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------- |
| `GET /healthz`, `GET /readyz`       | Public                                                                    |
| `GET /metrics`                      | API key, also as a bearer token. [Metrics and logs](observability.md)     |
| `GET /api/v1/providers`             | API key                                                                   |
| `POST /api/v1/search`               | API key                                                                   |
| `POST /api/v1/releases/:id/resolve` | API key                                                                   |
| `GET /torznab/api`                  | API key, also as the parameter `apikey`                                   |
| `GET /torznab/download`             | Signature in the link                                                     |
| `GET /docs`, `GET /openapi.json`    | Password, as HTTP Basic with the name `admin`                             |
| `/admin/v1/*`                       | Password. [Managing plugins](plugin-management.md#the-administrative-api) |
| `/`, `/ui/*`                        | The [web UI](web-ui.md), which has a session of its own                   |

`/ui/api` belongs to the web UI of the same version. It is not a public interface and can change at any time.

## Credentials

There are exactly two, and neither works in place of the other. The **API key** is for applications: send it as
`X-API-Key`. The **password** is for you: your browser asks for it at `/docs`. _Try it out_ needs the API key as
well, and the requests under _Administration_ never take it. Press _Authorize_ to enter it; it is forgotten when the page is closed or reloaded.

Ten wrong attempts from one address within a minute block that address for the rest of the minute, for this
credential. Rotate a credential by changing it and restarting. A new API key also:

- ends all release IDs, cursors and Torznab links;
- **gives every release a new GUID,** so clients take everything for new once.

Whatever takes the password [needs TLS](reverse-proxy.md#operators-need-tls), or the setting that allows to do without.

## Search and resolve

```sh
curl -s http://127.0.0.1:8080/api/v1/search \
  -H "X-API-Key: $TRICKSTARR_API_KEY" -H 'Content-Type: application/json' \
  -d '{"query": {"category": "movie", "title": "The Paper Lighthouse", "year": 2021}}'

curl -s -X POST "http://127.0.0.1:8080/api/v1/releases/$ID/resolve" -H "X-API-Key: $TRICKSTARR_API_KEY"
```

- **A provider that fails does not fail the search.** The status is 200 even if all of them failed. Look at
  `partial`, and at `providers` for what happened to each.
- **For the next page,** send the same request with `cursor` set to `nextCursor`, until that is null. A page may
  be short or empty and still have a next one.
- **`guid` recognizes a release, `id` resolves it.** The `guid` stays the same between searches, restarts and
  versions of a provider. The `id` differs in every response and expires after 24 hours by default. Merged
  releases each keep their own `guid`, and another one of them can be the main item next time, so compare those of
  `alternatives` as well ([ADR 017](adr/017-release-identity.md)).
- **`identity.status` says how much is known.** `verified`: this server has computed the info hash from torrent
  metadata. `declared`: the source claims it. `unknown`: there is none.
- **A resolution** returns a magnet link, or torrent metadata as base64. It is never cached.

**A verified info hash says which torrent this is. It does not say that the content is safe, authentic or what
its name promises.** Trickstarr has never seen the content.

## Errors

```json
{ "error": { "code": "INVALID_QUERY", "message": "Invalid search", "requestId": "…" } }
```

Decide by `code`. `details` names wrong fields without repeating their values, `provider` is set if that one is to
blame, and `requestId` finds the request [in the log](observability.md#logs).

| Status | Meaning                                                                         |
| ------ | ------------------------------------------------------------------------------- |
| 400    | The request, its query or its cursor is not valid                               |
| 401    | Wrong or missing credential. Never about the credentials of a source            |
| 404    | No such path or ID, or the source no longer has the release                     |
| 410    | The ID has expired, or its provider was removed or replaced. Search again       |
| 413    | The body is larger than 64 KiB, or 1088 KiB for a search, because of its cursor |
| 415    | The body is not JSON                                                            |
| 429    | Too many requests, or too many wrong credentials. See `Retry-After`             |
| 502    | The source or its provider failed, or returned something that was refused       |
| 503    | Too busy, stopping, or the source is not available now. See `Retry-After`       |
| 504    | The source took too long                                                        |

## Limits

```yaml
api:
  requestsPerMinute: 300 # at most 6000, for all clients together
  maxConcurrentRequests: 32 # at most 256
```

They count requests with a valid credential, below `/api` and `/torznab` together. Each open resolution can hold up
to 5 MiB of torrent metadata more than once, so do not raise the second one on a small machine. The limits for
[searches](search.md) and sources apply in addition.

When a client disconnects, its search or resolution is cancelled, unless another client waits for the same one.

## Compatibility

Within `v1`, also below `/admin`, there may be new endpoints, new optional fields in requests, new fields in responses and new error
codes. Clients should ignore what they do not know. Anything else would be `v2`.
