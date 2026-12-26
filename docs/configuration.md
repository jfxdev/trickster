# Configuration

Settings come from environment variables and an optional YAML file, which `TRICKSTARR_CONFIG_FILE` names. Variables
override the file. An unknown key or a wrong value stops the start, with a message that names the setting. Nothing is
read again while the server runs. [ADR 007](adr/007-configuration-and-persistence.md) has the details, and what survives a
restart.

## Environment variables

| Variable                         | Default     | Notes                                                                                           |
| -------------------------------- | ----------- | ----------------------------------------------------------------------------------------------- |
| `TRICKSTARR_PASSWORD`            | required    | At least 12 characters; for the web UI, documentation and administration                        |
| `TRICKSTARR_API_KEY`             | required    | At least 32 characters, no spaces; different from the password                                  |
| `TRICKSTARR_HOST`                | `127.0.0.1` | `0.0.0.0` in the image                                                                          |
| `TRICKSTARR_PORT`                | `8080`      |                                                                                                 |
| `TRICKSTARR_PUBLIC_URL`          | see notes   | Where clients reach the service. Needed for Torznab links unless the host is a fixed address    |
| `TRICKSTARR_TRUSTED_PROXIES`     | none        | Reverse proxies that may state a client's address: [Behind a reverse proxy](reverse-proxy.md)   |
| `TRICKSTARR_ALLOW_INSECURE_HTTP` | `false`     | `true` lets the operator in without TLS: [what that means](reverse-proxy.md#operators-need-tls) |
| `TRICKSTARR_LOG_LEVEL`           | `info`      | `fatal`, `error`, `warn`, `info`, `debug`, `silent`                                             |
| `TRICKSTARR_CONFIG_FILE`         | none        | Optional YAML file                                                                              |
| `TRICKSTARR_PLUGIN_DIR`          | none        | Absolute path of the plugin directory; may be read-only                                         |
| `TRICKSTARR_PLUGIN_MODE`         | `manual`    | `managed` and `declarative` use the [persistent plugin store](plugin-management.md)             |
| `TRICKSTARR_DATA_DIR`            | `/data`     | Absolute path of the persistent directory, on a local disk; for managed and declarative modes   |
| `TRICKSTARR_SAFE_MODE`           | `false`     | [Start without external plugins](plugin-management.md#safe-mode)                                |
| `TRICKSTARR_REDIS_URL`           | none        | Optional cache for what exceeds memory: [Searching](search.md)                                  |

The password, the API key and the Redis URL can be read from files instead: set `TRICKSTARR_PASSWORD_FILE`,
`TRICKSTARR_API_KEY_FILE` or `TRICKSTARR_REDIS_URL_FILE` to a path, and leave the variable itself out. See
[Secrets in files](container.md#secrets-in-files).

To rotate a secret, change it and restart. A new API key also gives every release
[a new GUID](api.md#credentials).

## The file

```yaml
version: 1
server: { host: 127.0.0.1, port: 8080 }
logging: { level: info }
api: { requestsPerMinute: 300, maxConcurrentRequests: 32 }
torznab:
  feed: { movie: [Some Title], series: [Some Title] } # Prowlarr, Sonarr and Radarr need it
plugins:
  directory: /plugins # or TRICKSTARR_PLUGIN_DIR
  allow: # manual mode: only plugins listed here are read
    - id: example-id
      manifestSha256: <sha256 of manifest.json>
      artifactSha256: <sha256 of plugin.mjs>
providers:
  example-id:
    enabled: true # manual mode: providers are disabled unless enabled
    priority: 0 # -100 to 100, slightly favors its results
    config: {} # validated against the provider's schema
```

[Managed](plugin-management.md#turn-on-managed-mode) and [declarative](plugin-management.md#declarative-mode-gitops) mode
refuse `plugins.allow`, `plugins.directory`, `TRICKSTARR_PLUGIN_DIR` and `providers.<id>.enabled`, so leave these out.
[Searching](search.md) describes `search:` and the cache.

## Scraper

Providers reach their sources through one shared scraper: HTTPS only, declared public hosts only, with rate limits,
cooldowns and a sandboxed Chromium. Its limits can be changed within
[fixed ceilings](adr/003-scraper-lifecycle.md#configuration):

```yaml
scraper: { requestsPerSecond: 0.5, browserContexts: 1 }
```

- Each request of a rendered page is rate limited like any other, so pages with many of them are slow.
- A source that limits, refuses or challenges is left alone for a cooldown period. That affects neither `/healthz` nor
  `/readyz`.
