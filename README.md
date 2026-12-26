<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/trickstarr-dark.svg">
    <img src="docs/assets/trickstarr-light.svg" alt="trickstarr." height="40">
  </picture>
</h1>

A lightweight, extensible, self-hosted discovery engine powered by external plugins.

## What is Trickstarr?

Trickstarr searches several sources for movies, series and games at once, and gives you one ranked list instead of
one tab for each source. It runs on your own machine, in a single container.

Each source is covered by a **provider**, a plugin that you choose and install. Your applications see none of these
differences: they talk to Trickstarr through a REST API or Torznab.

**Trickstarr comes without providers for real sources, and never downloads content.** It returns descriptions of
releases, magnet links and torrent files. You are responsible for being authorized to use the sources you add.

## Features

- Web interface for search, plugins and diagnostics, built into the server
- One search across all providers, with ranking and partial results if a source fails
- Resolution of releases to checked magnet links or torrent files
- REST API and Torznab, for applications such as Prowlarr, Sonarr and Radarr
- Plugins from npm, GitHub releases or a file, with updates and rollback
- Declarative plugin configuration for GitOps
- Backup, restore and a safe mode that starts without plugins
- Optional Redis cache; no database

## Quick start

> **The public image is not released yet.** Until it is, [build it from a checkout](docs/container.md#start). The steps
> below apply from the first release on.

You need Docker with Compose v2 on an `amd64` Linux machine.

**1. Prepare a directory** with the two secrets, and the seccomp profile that the sandbox of the built-in browser needs:

```sh
mkdir trickstarr && cd trickstarr
curl -fsSLO https://raw.githubusercontent.com/jfxdev/trickstarr/main/docker/seccomp.json
install -m 600 /dev/null .env
cat > .env <<END
TRICKSTARR_PASSWORD=$(openssl rand -base64 24)
TRICKSTARR_API_KEY=$(openssl rand -hex 32)
END
```

**2. Save this as `compose.yaml`:**

```yaml
name: trickstarr
services:
  trickstarr:
    image: ghcr.io/jfxdev/trickstarr:latest
    restart: unless-stopped
    env_file: .env
    environment:
      TRICKSTARR_PLUGIN_MODE: managed # install plugins in the web interface
    ports: ['127.0.0.1:8080:8080']
    volumes: ['data:/data']
    read_only: true
    tmpfs: ['/tmp:rw,noexec,nosuid,nodev,size=512m,mode=1777']
    cap_drop: [ALL]
    security_opt: ['no-new-privileges:true', 'seccomp=seccomp.json']
    mem_limit: 2g
    memswap_limit: 2g
    cpus: 2
    pids_limit: 512
    stop_grace_period: 15s
    logging: { driver: json-file, options: { max-size: 10m, max-file: '3' } }
volumes:
  data:
```

**3. Start it:**

```sh
docker compose up -d --wait
curl http://127.0.0.1:8080/healthz
```

**4. Put HTTPS in front.** The web interface takes your password, so it refuses plain HTTP. Point a reverse proxy such as
Caddy or nginx at `127.0.0.1:8080`, add these two lines to `.env`, and run `docker compose up -d` again:

```sh
TRICKSTARR_PUBLIC_URL=https://trickstarr.example.org
TRICKSTARR_TRUSTED_PROXIES=172.18.0.1
```

The second is the proxy's address as the container sees it. For a proxy on the same machine, that is the `Gateway` in
`docker network inspect trickstarr_default`. [Behind a reverse proxy](docs/reverse-proxy.md) has complete examples, and
says what to consider if you only want to try Trickstarr on one machine without HTTPS.

Then open your HTTPS address, and sign in with `TRICKSTARR_PASSWORD`.

## Usage

1. Start Trickstarr and sign in.
2. Under **Plugins**, install a provider you trust, from npm, a GitHub release or a file. None is bundled.
3. Review what it wants to reach, compare its digest with the one its author published, and approve it.
4. Enable it, and restart with `docker compose restart` when the page asks for it.
5. Search under **Discover**, or connect an application.

## Integrations

- **REST:** search and resolve releases with the API key. See the [REST API](docs/api.md).
- **Swagger:** the complete reference is at `/docs` on your server. Sign in as `admin` with your password.
- **Torznab:** add `<your address>/torznab` as a Torznab indexer, with the API key. Prowlarr, Sonarr and Radarr need
  [one more setting](docs/torznab.md).

## Developing providers

A provider is one JavaScript module for one source. Start with the [minimal provider](docs/minimal-provider.md), then see
[External providers](docs/external-providers.md), the [SDK](packages/sdk/README.md) and the
[testing toolkit](packages/provider-testing/README.md).

## Documentation

- **Run it:** [deployment](docs/container.md), [configuration](docs/configuration.md), [reverse proxy](docs/reverse-proxy.md)
- **Use it:** [web interface](docs/web-ui.md), [search](docs/search.md), [REST API](docs/api.md), [Torznab](docs/torznab.md)
- **Plugins:** [management](docs/plugin-management.md), [GitOps](docs/plugin-management.md#declarative-mode-gitops),
  [recovery](docs/plugin-management.md#recover)
- **Look after it:** [metrics and logs](docs/observability.md), [runbook](docs/runbook.md)
- **Work on it:** [development](docs/development.md), [decisions](docs/adr)

## License and security

Trickstarr is [MIT licensed](LICENSE). The container image also contains software of others, under the GPL, the LGPL, the
MPL and more. [Licensing](docs/licensing.md) has the terms, and what applies to its source code.

**Plugins are trusted code and are not sandboxed.** They run inside the server and can read its secrets, so install only
those whose author you trust. To report a vulnerability, see the
[security policy](https://github.com/jfxdev/trickstarr/security/policy).
