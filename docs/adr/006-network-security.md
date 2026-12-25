# ADR 006: network security and threat model

Status: accepted (issue #3)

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

**Browser.** Three layers:

1. Request interception refuses other hosts and schemes, images, media and fonts, ads and trackers,
   and requests beyond the per-page cap.
2. Each context uses its own loopback proxy, which only opens tunnels through the dialer. This also
   covers redirects, which interception does not see. Chromium's own DNS and QUIC are off.
3. WebSockets are closed, peer connections and WebTransport removed, service workers and downloads
   blocked, popups closed. A page that takes its top frame elsewhere ends the render.
4. A launch switch forbids WebRTC UDP that does not go through the proxy. It holds even where a
   frame has its own, unmodified globals, and a test counts the datagrams that leave the browser.

A render is judged by the document whose markup it returns. A refusal is read from status and
headers as soon as they arrive, so a page that never finishes loading still suspends its source,
and so does a refusal in a document the page moves on to by itself.

The per-page request cap counts redirect hops. Interception cannot stop a hop, so exceeding the cap
closes the page, and a few hops already under way can still go out.

Data is bounded at the proxy (encoded) and through DevTools (decoded). Chromium always runs with its
sandbox, with no setting to disable it, and with a minimal environment that holds no secrets.

**Ad blocking** uses `@ghostery/adblocker` (MPL-2.0) for network filtering only; nothing is injected
into pages, and the Playwright wrapper is not used because it installs its own request handling.
Because other hosts are refused anyway, it matters for ads served by a declared host. A short list
written for this repository is always active. EasyList and EasyPrivacy are pinned by commit and
SHA-256 in `filters.lock.json` and downloaded with `pnpm filters:fetch`; they carry their own
licenses, so they are not committed. A downloaded list that does not match its digest stops startup.

## Container prerequisites (for #8)

- Run as a non-root user. Chromium does not start its sandbox as root.
- Allow unprivileged user namespaces, or provide a seccomp profile that permits the sandbox. Never
  use `--privileged`, `--no-sandbox` or mount the Docker socket.
- Install the Chromium build of the pinned `playwright-core` and run `pnpm filters:fetch` when
  building the image.
- Give the container an init process to reap browser processes, and at least 2 GiB of memory.
- Restrict egress at the network too where possible; this policy is one layer, not the only one.

## Limits of this protection

- **Plugins are not sandboxed.** This constrains pages, sources and honest providers. Hostile plugin
  code can open its own sockets (ADR 010).
- The loopback proxy is open to other local processes while a render runs. It reaches only that
  provider's declared public hosts.
- Decoded size is not counted for cross-origin frames and workers; the encoded cap still applies.
- A rendered page is size-checked after it is built.
- Networks that reach IPv4 only through NAT64 are refused, and no upstream proxy is supported.
- Challenge detection is heuristic. `robots.txt` and source terms remain the provider author's
  responsibility.
- Chromium must be kept up to date by upgrading `playwright-core` and rebuilding.

## Alternatives

- **Rely on request interception alone.** It misses redirects and browser-initiated traffic.
- **Validate the address, then let the client resolve again.** Open to DNS rebinding.
- **A configurable "allow private networks" switch.** Easier testing, but one setting away from
  disabling the policy. Tests substitute the resolver and socket instead.
