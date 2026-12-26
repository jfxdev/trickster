# Run Trickstarr in a container

One container, no database, cache or other service. Once there are releases, set
`TRICKSTARR_IMAGE=ghcr.io/jfxdev/trickstarr:<version>` ([versions](supply-chain.md#release)). None is published yet, so you build
it. It serves the [REST API](api.md), [Torznab](torznab.md) and their documentation at `/docs`.

## Start

You need Docker with BuildKit and Compose v2.

```sh
cp docker/env.example docker/.env && chmod 600 docker/.env   # then fill in both secrets
docker compose -f docker/compose.yaml build
docker compose -f docker/compose.yaml up -d --wait
curl http://127.0.0.1:8080/healthz
```

The port is only open on the same machine. Before opening it further, put a reverse proxy with TLS in
front, and set `TRICKSTARR_PUBLIC_URL` and `TRICKSTARR_TRUSTED_PROXIES`: see
[Behind a reverse proxy](reverse-proxy.md).

The web UI, `/docs` and `/admin` answer `TLS_REQUIRED` without that proxy. To use them on this machine alone, set
`TRICKSTARR_ALLOW_INSECURE_HTTP=true` in `docker/.env`.

## Settings

Everything in the [README](../README.md#configuration) applies. The image itself sets
`TRICKSTARR_HOST=0.0.0.0` and `TRICKSTARR_PORT=8080`; environment variables win over a configuration
file, so `server:` in a mounted file has no effect. To use a file, mount it read-only and set
`TRICKSTARR_CONFIG_FILE`. Plugins need one, because their allowlist is part of it.

To rotate a secret, change `docker/.env` and run `up -d` again. A missing, short or placeholder secret stops the
container with exit code 1 and names the variable, never its value. Compose then starts it again and again, so look at
`docker compose -f docker/compose.yaml logs` if `up --wait` fails.

| Path       | Mount                 | Purpose                                                                    |
| ---------- | --------------------- | -------------------------------------------------------------------------- |
| `/data`    | volume                | The [plugin store](plugin-management.md), in managed and declarative modes |
| `/plugins` | bind mount, read-only | [Plugins](external-providers.md), readable by user 10001                   |
| `/tmp`     | tmpfs                 | Browser profiles and shared memory. Counts towards `memory`                |

The service runs as user and group 10001. A directory you mount at `/data` must be writable for it.

In managed and declarative modes, one container owns `/data` for as long as it runs. A second one with the same volume ends with
`STORE_BUSY`, so stop the old container before you start its successor. The volume must be on a local file system of a
Linux machine; NFS, SMB, FUSE and directories of macOS or Windows are refused with `STORE_UNSUPPORTED`
([details](plugin-management.md#turn-on-managed-mode)).

## Secrets in files

Anyone who may use Docker on the host can see environment variables with `docker inspect`. To avoid that, use Docker
secrets. Leave `TRICKSTARR_PASSWORD` and `TRICKSTARR_API_KEY` in `docker/.env` empty, and create two files:

```sh
mkdir -m 700 docker/secrets
openssl rand -base64 24 > docker/secrets/password
openssl rand -hex 32 > docker/secrets/api_key
chmod 644 docker/secrets/*
docker compose -f docker/compose.yaml -f docker/compose.secrets.yaml up -d --wait
```

- **The files must be readable for user 10001,** because Compose mounts them with the owner and mode they have on the
  host. The directory, which only you can open, keeps other users of the host out.
- `TRICKSTARR_SECRETS_DIR` in `docker/.env` names another directory. A relative one starts at `docker/`.
- **To rotate one,** change the file and run the same command with `restart trickstarr` in place of `up -d --wait`. `up`
  alone does not notice that a file has changed.
- `compose.secrets.yaml` needs Compose 2.24 or later.

Without Compose, mount the files and name them with `TRICKSTARR_PASSWORD_FILE`, `TRICKSTARR_API_KEY_FILE` and
`TRICKSTARR_REDIS_URL_FILE`. Setting both a variable and its file is refused. See
[ADR 007](adr/007-configuration-and-persistence.md#secrets).

## Redis

Redis is optional, and few installations need it: it holds [cached pages that do not fit into memory](search.md). The
profile `redis` in `compose.yaml` starts one next to Trickstarr. Set these three in `docker/.env`, with a password from
`openssl rand -hex 32`, and run `up -d`:

```sh
COMPOSE_PROFILES=redis
TRICKSTARR_REDIS_PASSWORD=
TRICKSTARR_REDIS_URL=redis://:${TRICKSTARR_REDIS_PASSWORD}@redis:6379
```

The log then says `redis cache connected`. This Redis has no port on the host and keeps nothing on disk. It evicts what
was not used for long at 128 MiB, and may use 256 MiB, on top of the 2 GiB of Trickstarr. Trickstarr goes on without it if
it fails. Its password stays in the environment, also with `compose.secrets.yaml`.

To stop using it, run `docker compose -f docker/compose.yaml --profile redis rm --stop --force redis`, remove the three
lines, and run `up -d`. For a Redis of your own, set only `TRICKSTARR_REDIS_URL`.

The image comes from Docker Hub, is pinned by digest and is not part of Trickstarr. It has
licenses of its own, and the scans of this repository do not cover it.

## Sandbox

Pages are hostile input, so Chromium always runs in its own sandbox, and there is no setting to turn
that off. It needs to create user, PID and network namespaces, which Docker's default seccomp profile
forbids. [`docker/seccomp.json`](../docker/seccomp.json) is that default profile plus permission for
exactly those namespaces and `chroot`. All capabilities are dropped, privileges cannot be regained and
the file system is read-only.

If the sandbox cannot start, **the browser does not start**: pages are never opened without it. The
rest of the service keeps running, and the log says `the browser could not be started`. Then check
that:

- the container uses `docker/seccomp.json`;
- `sysctl user.max_user_namespaces` on the host is not `0`;
- on a host with AppArmor, `kernel.apparmor_restrict_unprivileged_userns` does not get in the way.

Do not solve it with `--privileged`, `SYS_ADMIN`, `seccomp=unconfined` or by running as root.

## Resources

Measured on amd64 with 4 CPUs, the limits of `compose.yaml`, Chromium 156, and two pages of 20,000
elements open at once. They describe that machine and are not guarantees. [Benchmarks](benchmarks.md) has latencies, a
sustained load and how to measure your own machine.

|                                      | Measured     | Limit in `compose.yaml` |
| ------------------------------------ | ------------ | ----------------------- |
| Image, compressed / unpacked         | 317 / 847 MB |                         |
| Start until `/healthz` answers       | 2.0 s        |                         |
| Server without browser               | 291 MiB RSS  |                         |
| Container with browser and two pages | 562 MiB      | 2 GiB                   |
| Processes and threads then           | 98           | 512                     |
| Stop, idle                           | 0.3 s        | 15 s                    |
| CPU                                  | not measured | 2                       |

Reading the full filter lists accounts for about 100 MiB and 0.7 s of this.

- **Memory:** 2 GiB is the budget for the default limits of two browser contexts and 5 MiB responses.
  Real pages can need far more than the test pages. Swap is off, so that a runaway page is killed instead
  of slowing the host.
- **Shared memory:** Playwright starts Chromium with `--disable-dev-shm-usage`, so it uses `/tmp`, not
  `/dev/shm`. Docker's default of 64 MB for `/dev/shm` is enough, and `ipc: host` is not needed.
- **PIDs:** every thread counts, not only processes. The browser with two pages used about 100.

## Stop and health

On `SIGTERM` or `SIGINT` the server takes no new requests, lets running work finish for up to five
seconds, closes the browser and exits with 0. After ten seconds the process gives up and exits with 1. Give the
container longer than that: `stop_grace_period: 15s`, or `docker run --stop-timeout 15`.

The health check asks `/healthz`. A source that refuses or fails does not make the container unhealthy.

Without Compose:

```sh
docker run -d --name trickstarr --env-file docker/.env -p 127.0.0.1:8080:8080 \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=512m,mode=1777 -v trickstarr-data:/data \
  --cap-drop ALL --security-opt no-new-privileges:true --security-opt seccomp=docker/seccomp.json \
  --memory 2g --memory-swap 2g --cpus 2 --pids-limit 512 --stop-timeout 15 trickstarr:local
```

## From Trickster to Trickstarr

The project used to be called Trickster ([ADR 029](adr/029-project-name.md)). The old names no longer work. To keep
an instance that you built before that:

1. Before you update the checkout, stop it: `docker compose -f docker/compose.yaml down`. Do not add `-v`, which
   deletes the plugin store.
2. Update, and rename **every** `TRICKSTER_*` variable in `docker/.env` to `TRICKSTARR_*`. An old one is ignored
   without a warning. Keep the values; with the same API key, clients recognize the releases they have seen.
3. Copy the plugin store to the volume with the new name, if you use managed or declarative mode:

   ```sh
   docker volume create trickstarr_data
   docker run --rm -v trickster_data:/from:ro -v trickstarr_data:/to alpine cp -a /from/. /to/
   ```

4. Build and start as [above](#start). Compose notes that it did not create the volume, and uses it.
5. Scripts for the administrative API send `X-Trickstarr-CSRF: 1`. Dashboards and alerts use metrics that begin with
   `trickstarr_`. If a mounted file, a proxy or a client uses the
   old host or container name, change that too.

Delete `trickster_data` once the new instance works.

## Platforms

| Platform                       | State                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `linux/amd64`                  | Built and smoke-tested by CI on Ubuntu 24.04                                                            |
| `linux/arm64`                  | Cannot be built. Planned for after the MVP: [issue #38](https://github.com/jfxdev/trickstarr/issues/38) |
| Other architectures            | Cannot be built: no browser is pinned for them                                                          |
| Podman, rootless Docker, NAS   | Not tested. The custom seccomp profile and user namespaces must both work                               |
| Docker Desktop, macOS, Windows | Not tested                                                                                              |
