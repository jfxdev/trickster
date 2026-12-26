# ADR 006: network security and threat model

Status: accepted (issue #3); egress proxy amended by issue #24, plugin sources by issue #11

## Threats

Source pages are hostile input. A response, redirect or script may try to reach the operator's
network, a cloud metadata service or another site; exhaust memory; or keep state between calls.

## Decision

**Requests name a declared host, not a URL.** HTTPS on port 443 only.

**One dialer opens every outbound socket**, for both transports. It checks the host against the
manifest, resolves it once, requires every answer to be a public address and connects to a checked
address. A later lookup cannot redirect the connection (DNS rebinding). Private, loopback,
link-local, unique local, mapped, translated, documentation and multicast ranges are refused, as
are the metadata addresses. Anything unrecognized is refused.

**HTTP.** Redirects are followed by hand and each hop is checked again. A `POST` body never moves to
another host. Sizes are bounded before and after decompression. No cookie jar; `Set-Cookie` is
removed from responses. TLS verification is always on.

**Browser.** Four layers:

1. Request interception refuses other hosts, schemes and methods, images, media and fonts, ads and
   trackers, and requests beyond the per-page cap.
2. Each context uses its own loopback proxy, described below, which is what enforces the policy.
   Chromium's own DNS and QUIC are off.
3. WebSockets are closed, peer connections and WebTransport removed, service workers and downloads
   blocked, popups closed. A page that takes its top frame elsewhere ends the render.
4. A launch switch forbids WebRTC UDP that does not go through the proxy. It holds even where a
   frame has its own, unmodified globals, and a test counts the datagrams that leave the browser.

A render is judged by the document whose markup it returns. A refusal is read from status and
headers as soon as they arrive, so a page that never finishes loading still suspends its source,
and so does a refusal in a document the page moves on to by itself.

**The egress proxy ends the browser's TLS.** Interception alone cannot govern a page. Against the
pinned Chromium, redirect hops, prefetches and prerenders from speculation rules, `fetchLater`,
everything a shared worker sends and a WebSocket opened by a worker never reached a Playwright
route, and some of these were `POST`s. A proxy that only relays tunnels cannot see them either. So
the proxy answers TLS itself, reads each request, and sends it on over a new connection:

- Only `GET` and `HEAD`, without a body, to a declared host. Anything else, including a protocol
  upgrade, is dropped before the source is contacted (ADR 011).
- Each request is counted against `renderMaxRequests` and admitted by the governor (ADR 003) before
  its host is even resolved. A request beyond the cap is not sent, and ends the render. A tunnel
  without a request, as a preconnect opens, never reaches the source.
- It leaves through the same dialer and the same TLS code as `fetch`, with the source's certificate
  always verified. A refusal closes the connection and is never dressed up as an answer.
- One request per connection, on both sides.

The browser recognizes the proxy by a key made in memory at startup, given to it as a pinned public
key, and valid nowhere else. This fails closed: without the proxy there is no route and no DNS, and
without the key Chromium refuses the connection.

**Access to the proxy.** Each context has its own random 256-bit password, compared in constant time
and forgotten with the context. Every connection must present it before anything else happens;
others get `407` and are closed. Playwright would also answer a source's own `401` with these
credentials, so authentication challenges are removed from responses. Trickstarr never logs them.

| Bound, per context                                                | Value                                 |
| ----------------------------------------------------------------- | ------------------------------------- |
| Connections from the browser                                      | 64                                    |
| Of those, without credentials so far                              | 32                                    |
| Time to present credentials, for TLS, and for reaching the source | 10 s each                             |
| Requests and encoded bytes                                        | `renderMaxRequests`, `renderMaxBytes` |

These are constants: Chromium opens at most 32 connections to one proxy.

Data is bounded at the proxy (encoded) and through DevTools (decoded). Chromium always runs with its
sandbox, with no setting to disable it, and with a minimal environment that holds no secrets.

**Ad blocking** uses `@ghostery/adblocker` (MPL-2.0) for network filtering only; nothing is injected
into pages, and the Playwright wrapper is not used because it installs its own request handling.
Because other hosts are refused anyway, it matters for ads served by a declared host. A short list
written for this repository is always active. EasyList and EasyPrivacy are pinned by commit and
SHA-256 in `filters.lock.json` and downloaded with `pnpm filters:fetch`; they carry their own
licenses, so they are not committed. A downloaded list that does not match its digest stops startup.

**Plugin sources** (ADR 019) are reached through the same dialer, TLS and HTTP code. Their hosts are constants in the
code instead of a manifest, and only downloads are redirected.

## Container prerequisites (for #8)

- Run as a non-root user. Chromium does not start its sandbox as root.
- Allow unprivileged user namespaces, or provide a seccomp profile that permits the sandbox. Never
  use `--privileged`, `--no-sandbox` or mount the Docker socket.
- Give the pinned `playwright-core` a Chromium that passes the browser tests, and run `pnpm filters:fetch`
  when building the image. The image has that of Debian (ADR 012).
- Give the container an init process to reap browser processes, and at least 2 GiB of memory.
- Restrict egress at the network too where possible; this policy is one layer, not the only one.

## Limits of this protection

- **Plugins are not sandboxed.** This constrains pages, sources and honest providers. Hostile plugin
  code can open its own sockets (ADR 010).
- Another local process cannot use the loopback proxy, but can occupy its places for connections
  without credentials, which makes a render fail. One with the server's own rights can read its
  memory.
- Running the server with Playwright's `DEBUG=pw:*` prints the browser protocol, proxy credentials
  included. They are worthless once the render ends, but do not use it in production.
- Chromium's certificate checks are replaced by those of Node: the same trust store as `fetch`, with
  no certificate transparency or revocation checks. Sources are reached with HTTP/1.1 only.
- Six requests that a source leaves hanging hold up the page's others to that host, as HTTP/1.1
  connections do in any browser.
- Only documents are judged as refusals. A `429` for a subresource does not suspend the source.
- Decoded size is not counted for cross-origin frames and workers; the encoded cap still applies.
- A rendered page is size-checked after it is built.
- Networks that reach IPv4 only through NAT64 are refused, and no upstream proxy is supported.
- Challenge detection is heuristic. `robots.txt` and source terms remain the provider author's
  responsibility.
- Chromium must be kept up to date by rebuilding the image with that of a newer Debian snapshot.

## Alternatives

- **Rely on request interception alone.** It misses redirects and browser-initiated traffic.
- **Relay opaque tunnels, and charge each one as a request.** One tunnel can carry any number of
  requests of any method, so the count would be a guess and a `POST` could not be refused.
- **Switch off each browser feature that escapes interception.** The list changes with every
  Chromium release, and one that is missed fails open.
- **Pause requests through DevTools (`Fetch`).** It reports redirect hops, but has to be attached to
  each new target in time, and does not cover the browser's own requests.
- **A certificate library.** Node cannot create a certificate, but the one needed here is fixed and
  takes a few lines, against a new dependency in the most sensitive place.
- **Validate the address, then let the client resolve again.** Open to DNS rebinding.
- **A configurable "allow private networks" switch.** Easier testing, but one setting away from
  disabling the policy. Tests substitute the resolver and socket instead.
