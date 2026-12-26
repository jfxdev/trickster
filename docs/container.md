# Run Trickstarr in a container

One container, no database, cache or other service. No official image is published yet, so you build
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

Secrets are read from environment variables, which anyone who may use Docker on the host can see with
`docker inspect`. Reading them from files (Docker secrets) is still to be done in issue #8. To rotate
one, change `docker/.env` and run `up -d` again. A missing, short or placeholder secret stops the
container with exit code 1 and names the variable, never its value.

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

Measured on amd64 with 4 CPUs, the limits of `compose.yaml`, Chromium 161, and two pages of 20,000
elements open at once. They describe that machine and are not guarantees; low-power hardware is
measured in issue #9.

|                                      | Measured     | Limit in `compose.yaml` |
| ------------------------------------ | ------------ | ----------------------- |
| Image, compressed / unpacked         | 314 / 831 MB |                         |
| Start until `/healthz` answers       | 2.1 s        |                         |
| Server without browser               | 262 MiB RSS  |                         |
| Container with browser and two pages | 431 MiB      | 2 GiB                   |
| Processes and threads then           | 106          | 512                     |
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

The project used to be called Trickster ([ADR 028](adr/028-project-name.md)). The old names no longer work. To keep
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
5. Scripts for the administrative API send `X-Trickstarr-CSRF: 1`. If a mounted file, a proxy or a client uses the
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
