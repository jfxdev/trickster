# Web UI

Open the address of the service and sign in with `TRICKSTER_PASSWORD`. **Signing in needs HTTPS,** or
`TRICKSTER_ALLOW_INSECURE_HTTP=true` while you use it as `http://127.0.0.1:8080/` on the same machine: see
[Behind a reverse proxy](reverse-proxy.md#operators-need-tls). The UI is part of the server and needs no other setting, no
second container and no connection to anywhere else. The reasons for how it works are in
[ADR 020](adr/020-web-ui.md) and [ADR 021](adr/021-operator-sessions.md).

![Results of a search in the light theme](assets/web-ui-light.png)

![Details of a release in the dark theme](assets/web-ui-dark.png)

The works and sources in the pictures are invented.

## Pages

| Page            | What it is for                                                                                                 |
| --------------- | -------------------------------------------------------------------------------------------------------------- |
| **Discover**    | Search, filter, compare and resolve releases                                                                   |
| **Overview**    | Whether the service accepts work, which versions run, and which providers need attention                       |
| **Providers**   | What each provider can do and how its source behaves                                                           |
| **Plugins**     | The [plugin store](plugin-management.md): versions, origin, digests, and what a restart changes. **Read-only** |
| **Diagnostics** | Nothing yet (#17)                                                                                              |

Installing, updating and removing plugins is not possible in the UI yet, but with the
[administrative API](plugin-management.md#the-administrative-api).

## Discover

- **Match** narrows the search. **Prefer** only moves matches up and leaves nothing out. **Ask** limits it to the
  providers you choose.
- A provider that fails does not fail the search. **Partial results** says who failed, why, and when to try again.
- The number in front of a release is its [relevance](search.md), from 0 to 1000. Open the release to see what it is
  made of.
- **Declared** is an info hash that the source states and nobody has checked. **Verified** means that Trickster has
  computed it from torrent metadata. Neither says that the content is safe or what its name promises.
- _Get the artifact_ resolves the release, and then offers the magnet link or the `.torrent` file. Trickster never
  downloads content.
- Artwork is not loaded, because that would tell its server about you. Its address is shown as text.
- The search is not part of the address and is not stored. It stays while you look at other pages, and a reload or
  signing out forgets it.

## Keyboard

| Key                         | Action                                       |
| --------------------------- | -------------------------------------------- |
| `/`                         | Search                                       |
| `j`, `k`                    | Next and previous result; `Enter` opens it   |
| `g` then `d`, `o`, `p`, `l` | Discover, Overview, Providers, Plugins       |
| `?`                         | All shortcuts, and a switch to turn them off |
| `Esc`                       | Close the panel                              |

## Signing in

- A session ends after 2 hours without use, after 12 hours in any case, when the browser is closed, and when Trickster
  restarts.
- Ten wrong passwords from one address within a minute block that address for the rest of the minute, together with
  those at `/docs`.
- If you have allowed to do without TLS, others on the network can read the password, and the sign-in page says so.
- The browser stores the theme and whether shortcuts are on. It never stores the password or the API key, and never
  gets to see the key.

## Problems

| What you see                                            | Reason                                                                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 404 at `/ui/`, and `the web UI is not built` in the log | Only the server was compiled. Run `pnpm build`                                                                                 |
| `TLS_REQUIRED`                                          | The server has not heard from a trusted proxy that you use HTTPS: [three things to check](reverse-proxy.md#operators-need-tls) |
| Signing in works, but the next page asks again          | The cookie is `Secure`, but the browser uses plain HTTP. Does the proxy change the `Origin` header?                            |
| `FORBIDDEN`                                             | The request came from another site, or a proxy removes `X-CSRF-Token` or the cookie                                            |
| An empty page in an old browser                         | It needs Chrome 123, Firefox 120, Safari 17.5 or later                                                                         |

## Develop

```sh
export TRICKSTER_ALLOW_INSECURE_HTTP=true
pnpm build && pnpm start            # the server, on port 8080
pnpm --filter @trickster/web dev    # the UI, on port 5173, with /ui/api passed on to the server
```

| Where                            | What                                                            |
| -------------------------------- | --------------------------------------------------------------- |
| `apps/web/src/api`               | The only code that talks to the server                          |
| `apps/web/src/app`               | Session, theme, shortcuts, formats and words for states         |
| `apps/web/src/discovery`         | The form, the search and what is known about a release          |
| `apps/web/src/styles/tokens.css` | Every color, distance and font size                             |
| `apps/web/tests/components`      | The application against fake answers. Fast                      |
| `apps/web/tests/browser`         | The compiled application with the real server in a real browser |

The browser tests take the Chromium that `playwright-core` finds, or the one named by `TRICKSTER_TEST_BROWSER`.
`pnpm check:bundle` compares the size of the build with its budget.
