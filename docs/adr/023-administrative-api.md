# ADR 023: Administrative API for plugins

Status: accepted (issue #12). Extends [ADR 018](018-http-api.md) and [ADR 021](021-operator-sessions.md). Uses the
services of [ADR 016](016-plugin-store.md), [ADR 019](019-plugin-artifact-sources.md) and
[ADR 022](022-plugin-lifecycle.md) without changing them.

## Context

Trickstarr can fetch, check, store, update and roll back plugins, but nothing lets an operator ask for it. The web UI (#39)
and scripts need the same operations. A plugin runs with all rights of the server, so whoever can reach these operations
can run code. There are two credentials, a session for the browser, and no TLS in the server itself.

The administrative command line of the original issue is postponed until after the MVP.

## Decision

### One set of routes behind two doors

|                               | `/admin/v1`                      | `/ui/api`             |
| ----------------------------- | -------------------------------- | --------------------- |
| For                           | Scripts of the operator, Swagger | The web UI            |
| Authentication                | HTTP Basic, the password         | Session (ADR 021)     |
| Against other sites           | `X-Trickstarr-CSRF: 1`           | `X-CSRF-Token`        |
| In the OpenAPI document       | Yes                              | No: private to the UI |
| The API key, or the other one | 401                              | 401                   |

`createAdminRoutes` is mounted twice, as version 1 of the public API is. So there is one implementation of each operation,
and what one door refuses for its content, the other refuses, too. Each route calls one method of `PluginManager` or
`PluginAcquisition`. Rules about plugins stay there.

### Operations

| Request                                 | Does                                                           |
| --------------------------------------- | -------------------------------------------------------------- |
| `GET /plugins`, `GET /plugins/:id`      | Versions, origin, digests, desired and active state            |
| `POST /plugin-previews`                 | Fetches and checks a package from npm or GitHub, keeps nothing |
| `POST /plugin-previews/upload`          | The same for a `.tgz` in the body                              |
| `POST /plugin-installations`            | Fetches it again and stores it, if it is the approved one      |
| `POST /plugin-installations/upload`     | The same for a `.tgz` in the body                              |
| `POST /plugins/:id/enable`, `…/disable` | Changes what is desired                                        |
| `POST /plugins/:id/update`              | Chooses an installed version, with approval of its content     |
| `POST /plugins/:id/rollback`            | Goes back to `previousVersion`, which the request has to name  |
| `DELETE /plugins/:id/versions/:version` | Removes one version                                            |
| `DELETE /plugins/:id`                   | Removes the plugin                                             |

- **Each change answers with the new state of all plugins,** including `restartRequired`. A client never has to guess what
  a change has led to, or ask in between.
- **Nothing restarts the server.** That is up to whoever runs it.
- **In manual mode** the list is empty with `mode: manual`, and everything else is `PLUGINS_NOT_MANAGED`.
- An update is two requests, install and choose, so that the running version is never touched by a download that fails.

### Integrity, publisher and approval are three things

They are three objects in every preview, and no field of one is derived from another.

1. **`integrity`** says which file this is: its digests, and whether they equal the one that the source publishes
   (`published`) and the one that the operator already had (`expected`).
2. **`publisher`** says who has made it. **`identity` is always `unverified`.** Trickstarr checks neither npm signatures nor
   attestations (ADR 019), and a matching digest does not change that. The field is there so that no client can overlook
   it, and so that verification can be added without a new meaning for an old field.
3. **`approval`** is the decision of the operator. A preview says `required`, whatever the first two say.

`limitations` are codes for what was not checked. **For an installed version from GitHub, `published` is `unknown`:** the
lockfile does not say whether GitHub had a digest for the file then. Reporting `verified` would be a guess. Recording it
needs a new version of the lockfile, and is left to a later issue.

### Approval names the content

- An installation takes `trusted: true` and the digest of the **archive**. The archive is fetched again and compared, so a
  source that changes its mind after the preview changes nothing.
- An update takes `trusted: true` and the digests of the **installed files**. `selectVersion` compares them in the same
  change of the store, after which the files are read and checked again.
- A rollback takes only the version: it was approved before. It need not have run, if no version ran when another was
  selected.
- A schema admits no `trusted: false` and no missing digest, and the services check both again.

### What a request can name

An npm package with an exact version, or a repository, tag and file on GitHub. Fields for URLs, registries, paths and
commands do not exist, and unknown fields are refused instead of ignored.

### Uploads

- The body is the archive itself, `application/gzip`, and the approval is in the query. Multipart would need another
  dependency, a parser for untrusted input and room for file names, for one file without a name.
- The body is **not** parsed before the handler. It flows into the acquisition, which has the limits already: 16 MiB, two
  at a time, two minutes. The server never holds more than that. `Content-Length` is looked at first.
- After a refusal the rest is read and thrown away, because most clients do not look at an answer while they still send.
- `requestTimeout` of the server became 135 s for uploads. **All other requests still have 30 s to arrive.**
- A client that disconnects ends the work, unless the store has already begun to change (ADR 016).

### TLS for operators

**Whatever takes the password or a session answers 403 `TLS_REQUIRED` over plain HTTP:** `/docs`, `/openapi.json`,
`/admin`, `/ui/api`. This comes before the credential is looked at, and without `WWW-Authenticate`, so that no browser asks
for a password that would then travel unprotected.

- The server knows about TLS from `X-Forwarded-Proto` of a **trusted proxy** (`TRICKSTARR_TRUSTED_PROXIES`), and only the
  last value counts, which that proxy has written. From anybody else the header means nothing.
- `TRICKSTARR_ALLOW_INSECURE_HTTP=true` turns it off, for a machine or network where that is acceptable. The default is the
  safe one, and the message names both ways out.
- **There is no exception for `127.0.0.1`.** A proxy on the same machine that was not configured looks exactly like a
  local browser, and would open administration to the network without any sign.
- `/api`, `/torznab` and the health checks do not change. The API key cannot administer anything, and Torznab clients in a
  network of containers often have no TLS.
- The files of the web UI are served anyway. They hold nothing, and can so explain what is wrong.

### CSRF for HTTP Basic

A browser that was at `/docs` repeats the password with requests that other sites cause. So every change needs the header
`X-Trickstarr-CSRF: 1`. A page of another origin can only send it after asking (CORS), and this server never agrees. If
`Sec-Fetch-Site` is there, it has to be `same-origin`. The header is not a secret, and needs no state.

### Errors

The reasons of the services are the codes of the API, with a status that says whose turn it is: 4xx the operator, 502 and
504 the source, 503 and 507 this server. The table is exhaustive by type, so a new reason cannot become "internal error"
unnoticed. Two are renamed because they would mean something else here: `BUSY` is `ACQUISITION_BUSY`, and `NOT_FOUND` of a
source is `PACKAGE_NOT_FOUND`. As everywhere, a source never causes 401, 403 or 429.

Texts are those of the services, which contain no path, URL or name from an archive.

### Log

Each change leaves one line, `administrative operation`, with the operation, the door, the ID of the plugin if it is a
valid one, and the status. Refused ones, too. Never a body, query, digest that was sent, or header.

## Consequences

- **Upgrading:** operators who used `/docs` or the web UI over plain HTTP get `TLS_REQUIRED` until they set up a proxy or
  the variable. A proxy has to send `X-Forwarded-Proto`. Caddy and Traefik do; nginx needs a line
  ([Behind a reverse proxy](../reverse-proxy.md)).
- `Plugin` in `/ui/api` has new fields, and `pendingActivation` and `restartRequired` are always known.
- Two changes at once are both made, one after the other. The second one may meet a state its sender has not seen. Digests,
  named versions and `VERSION_IN_USE` keep that harmless; there is no `If-Match`.
- `/admin/v1` is a public interface, with the promise of `/api/v1`: only additions.
- Whoever has the password can run code on the server. That was true before for whoever could write to `/data`.

## Alternatives

- **Letting the session into `/admin`** would make one path depend on two ways of authentication and two protections
  against CSRF.
- **A token for approval, issued by the preview,** needs state, and proves only that a preview was asked for. The digest
  proves which content was approved, and works with one from the author, too.
- **Keeping the archive of a preview** until it is approved saves a download and costs a store for unapproved content,
  with limits, expiry and cleaning.
- **Restarting on request** would let a request stop the service, and only works if something starts it again.
- **TLS in the server** needs certificates, their renewal and a second listener. Every deployment that needs it has a proxy.
