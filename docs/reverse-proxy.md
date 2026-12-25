# Behind a reverse proxy

Trickster speaks plain HTTP and listens on `127.0.0.1` unless told otherwise. Both credentials travel with every
request, so **use TLS as soon as anything but the same machine connects**, and let a reverse proxy end it.

## Two settings

| Variable                    | In the file             | Meaning                                                                   |
| --------------------------- | ----------------------- | ------------------------------------------------------------------------- |
| `TRICKSTER_PUBLIC_URL`      | `server.publicUrl`      | Where clients reach the service, with the path if there is one            |
| `TRICKSTER_TRUSTED_PROXIES` | `server.trustedProxies` | Addresses or networks of the proxies, separated by commas in the variable |

- **The public URL** begins every link for Torznab clients. The headers `Host` and `X-Forwarded-Host` are never used
  for that, so a forged one leads nobody elsewhere.
- **Trusted proxies** may state the address of the client in `X-Forwarded-For`. By default nobody may. Then all clients
  behind a proxy share its address, and ten wrong keys from one of them block all. Name only the proxy itself, as
  exactly as you can: **whoever connects from such an address can pretend to be any client** and so escape the limit on
  wrong credentials. A name such as `loopback`, a number of hops or a network that covers everything is refused.

Trickster takes the last address in the header that is not a trusted proxy. The proxy must append the address it sees,
or replace the header, as the examples do.

## Examples

Caddy, which gets its own certificate:

```caddyfile
trickster.example.org {
	reverse_proxy 127.0.0.1:8080
}
```

nginx:

```nginx
server {
  listen 443 ssl;
  server_name trickster.example.org;
  # ssl_certificate and ssl_certificate_key

  client_max_body_size 2m;        # cursors of a search can be large
  large_client_header_buffers 4 16k; # links and IDs are up to 5 KB long

  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 75s;       # above the 30 seconds that a search may take by default
  }
}
```

With both on the same machine:

```sh
TRICKSTER_PUBLIC_URL=https://trickster.example.org
TRICKSTER_TRUSTED_PROXIES=127.0.0.1
```

**In a container** the proxy has another address: with a port published on the host, it is the gateway of the Docker
network (`docker network inspect trickster_default`), and in the same network that of the proxy's container. Anything
else that reaches the container through the same gateway is trusted, too, so keep the port bound to `127.0.0.1`.

These examples follow the documentation of the two programs. CI does not run them.

## Below a path

The proxy must remove the path before it passes a request on. With `https://example.org/trickster` as the public URL
and nginx, that is `location /trickster/ { proxy_pass http://127.0.0.1:8080/; … }`. Open the documentation with a slash
at the end there: `/trickster/docs/`.

The [web UI](web-ui.md) needs no setting there: open `/trickster/`, with the slash.

## The web UI

- It asks for the password, so it needs TLS more than anything else here.
- The proxy must pass on the headers `Cookie`, `Origin`, `Sec-Fetch-Site` and `X-CSRF-Token` unchanged, as the examples
  do. Do not add a login that uses the `Authorization` header in front: `/docs` needs that header itself.
- Its policy forbids scripts from elsewhere. Turn off whatever the proxy injects into pages.

## Logs of the proxy

Trickster logs only the pattern of a path, and never a query, header or ID. **Your proxy probably logs whole
addresses,** and these can contain:

- the API key, if a Torznab client sends it as `apikey`;
- signed links to `/torznab/download`, which work until they expire;
- release IDs, which are useless without the API key.

Leave the query out of its log for `/torznab/`, or protect the log like a credential. The responses forbid caching
(`Cache-Control: no-store`); do not configure the proxy to cache them anyway.
