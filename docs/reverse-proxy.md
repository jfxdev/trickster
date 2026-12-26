# Behind a reverse proxy

Trickstarr speaks plain HTTP and listens on `127.0.0.1` unless told otherwise. Both credentials travel with every
request, so **use TLS as soon as anything but the same machine connects**, and let a reverse proxy end it.

## Two settings

| Variable                     | In the file             | Meaning                                                                   |
| ---------------------------- | ----------------------- | ------------------------------------------------------------------------- |
| `TRICKSTARR_PUBLIC_URL`      | `server.publicUrl`      | Where clients reach the service, with the path if there is one            |
| `TRICKSTARR_TRUSTED_PROXIES` | `server.trustedProxies` | Addresses or networks of the proxies, separated by commas in the variable |

- **The public URL** begins every link for Torznab clients. The headers `Host` and `X-Forwarded-Host` are never used
  for that, so a forged one leads nobody elsewhere.
- **Trusted proxies** may state the address of the client in `X-Forwarded-For`, and that it uses HTTPS in
  `X-Forwarded-Proto`. By default nobody may. Then all clients
  behind a proxy share its address, and ten wrong keys from one of them block all. Name only the proxy itself, as
  exactly as you can: **whoever connects from such an address can pretend to be any client** and so escape the limit on
  wrong credentials. A name such as `loopback`, a number of hops or a network that covers everything is refused.

Trickstarr takes the last address in the header that is not a trusted proxy. The proxy must append the address it sees,
or replace the header, as the examples do.

## Operators need TLS

The web UI, `/docs`, `/openapi.json` and `/admin` answer **`TLS_REQUIRED`** unless the client uses HTTPS, because they take
the password. Trickstarr learns that from the header `X-Forwarded-Proto`, and believes it **only from a trusted proxy**. So
you need three things: HTTPS at the proxy, the header, and `TRICKSTARR_TRUSTED_PROXIES`. Whatever a client writes into the
header itself does not count, as long as the proxy replaces or appends it.

Applications with the API key are not affected.

**Without TLS,** if nobody else can listen, you can allow it:

```sh
TRICKSTARR_ALLOW_INSECURE_HTTP=true # or server.allowInsecureHttp in the file
```

That is reasonable while only the same machine connects, for example to try Trickstarr out. In any other network, everybody
on the way can read the password, and **whoever has it can install plugins, which means running code on your server.**
There is no exception for `127.0.0.1`, because a proxy that you have not configured looks the same.

## Examples

Caddy, which gets its own certificate:

```caddyfile
trickstarr.example.org {
	reverse_proxy 127.0.0.1:8080
}
```

nginx:

```nginx
server {
  listen 443 ssl;
  server_name trickstarr.example.org;
  # ssl_certificate and ssl_certificate_key

  client_max_body_size 17m;       # uploaded plugins; 2m is enough for everything else
  large_client_header_buffers 4 16k; # links and IDs are up to 5 KB long

  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_read_timeout 150s;        # fetching a plugin may take two minutes, a search 30 seconds by default

  location / {
    proxy_pass http://127.0.0.1:8080;
  }

  # Restoring a backup sends the whole plugin store, from the web UI or the API.
  location ~ ^/(ui/api|admin/v1)/plugins/maintenance/restore$ {
    client_max_body_size 264m;    # plugins.store.maxTotalBytes, 256 MiB by default, and 8 MiB for the rest
    proxy_request_buffering off;  # Trickstarr checks the size itself, while it reads
    proxy_pass http://127.0.0.1:8080;
  }
}
```

If you raise `plugins.store.maxTotalBytes`, raise the limit for the restore with it. Both locations need the same
headers, so do not set others in only one of them: nginx would then drop those of the server there.

With both on the same machine:

```sh
TRICKSTARR_PUBLIC_URL=https://trickstarr.example.org
TRICKSTARR_TRUSTED_PROXIES=127.0.0.1
```

**In a container** the proxy has another address: with a port published on the host, it is the gateway of the Docker
network (`docker network inspect trickstarr_default`), and in the same network that of the proxy's container. Anything
else that reaches the container through the same gateway is trusted, too, so keep the port bound to `127.0.0.1`.

CI runs both examples as they are here, with only addresses and certificates replaced ([Acceptance](final-acceptance.md)).

## Below a path

The proxy must remove the path before it passes a request on. With `https://example.org/trickstarr` as the public URL
and nginx, that is `location /trickstarr/ { proxy_pass http://127.0.0.1:8080/; … }`. The location for the restore then
needs `rewrite ^/trickstarr(/.*)$ $1 break;` and the path in its pattern. Open the documentation with a slash
at the end there: `/trickstarr/docs/`.

The [web UI](web-ui.md) needs no setting there: open `/trickstarr/`, with the slash.

## The web UI

- It asks for the password, so it [needs TLS](#operators-need-tls).
- The proxy must pass on the headers `Cookie`, `Origin`, `Sec-Fetch-Site`, `X-CSRF-Token` and `X-Trickstarr-CSRF` unchanged, as the examples
  do. Do not add a login that uses the `Authorization` header in front: `/docs` needs that header itself.
- Its policy forbids scripts from elsewhere. Turn off whatever the proxy injects into pages.

## Logs of the proxy

Trickstarr logs only the pattern of a path, and never a query, header or ID. **Your proxy probably logs whole
addresses,** and these can contain:

- the API key, if a Torznab client sends it as `apikey`;
- signed links to `/torznab/download`, which work until they expire;
- release IDs, which are useless without the API key.

Leave the query out of its log for `/torznab/`, or protect the log like a credential. The responses forbid caching
(`Cache-Control: no-store`); do not configure the proxy to cache them anyway.
