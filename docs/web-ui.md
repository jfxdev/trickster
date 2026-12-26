# Web UI

Open the address of the service and sign in with `TRICKSTARR_PASSWORD`. **Signing in needs HTTPS,** or
`TRICKSTARR_ALLOW_INSECURE_HTTP=true` while you use it as `http://127.0.0.1:8080/` on the same machine: see
[Behind a reverse proxy](reverse-proxy.md#operators-need-tls). The UI is part of the server and needs no other setting, no
second container and no connection to anywhere else. The reasons for how it works are in
[ADR 020](adr/020-web-ui.md) and [ADR 021](adr/021-operator-sessions.md).

![Results of a search in the light theme](assets/web-ui-light.png)

![Details of a release in the dark theme](assets/web-ui-dark.png)

The works and sources in the pictures are invented.

## Pages

| Page            | What it is for                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------- |
| **Discover**    | Search, filter, compare and resolve releases                                                      |
| **Overview**    | Whether the service accepts work, which versions run, and which providers need attention          |
| **Providers**   | What each provider can do and how its source behaves                                              |
| **Plugins**     | Install, change and remove what is in the [plugin store](plugin-management.md), and see what runs |
| **Diagnostics** | Check provider manifests, probe health, test search and inspect errors and metrics                |

## Discover

- **Match** narrows the search. **Prefer** only moves matches up and leaves nothing out. **Ask** limits it to the
  providers you choose.
- A provider that fails does not fail the search. **Partial results** says who failed, why, and when to try again.
- The number in front of a release is its [relevance](search.md), from 0 to 1000. Open the release to see what it is
  made of.
- **Declared** is an info hash that the source states and nobody has checked. **Verified** means that Trickstarr has
  computed it from torrent metadata. Neither says that the content is safe or what its name promises.
- _Get the artifact_ resolves the release, and then offers the magnet link or the `.torrent` file. Trickstarr never
  downloads content.
- Artwork is not loaded, because that would tell its server about you. Its address is shown as text.
- The search is not part of the address and is not stored. It stays while you look at other pages, and a reload or
  signing out forgets it.

## Plugins

![Reviewing a plugin before it is installed](assets/web-ui-plugin-review-light.png)

The page manages plugins in [managed mode](plugin-management.md#turn-on-managed-mode). In manual mode it only says that plugins
come from the configuration file. In [declarative mode](plugin-management.md#declarative-mode-gitops), the page shows the committed
state and any reconciliation error. Deploy changes through the configuration file and restart the service.

**Install** has three steps.

1. **Choose** an exact version from npm, a file of a GitHub release, or a `.tgz` file from your computer. Enter the
   digest of the author if you have it.
2. **Review.** Nothing is stored or run until you approve the archive with exactly the digest that is shown. Three
   statements stay apart, because none of them implies another:

   | Statement                      | What it means                                                                          |
   | ------------------------------ | -------------------------------------------------------------------------------------- |
   | **Integrity verified**         | The archive has the digest that the source publishes or you entered. It may be harmful |
   | **Publisher not verified**     | Nobody has established who made it. Trickstarr cannot do this, so it is always there   |
   | **Operator approval required** | The decision is yours. The plugin runs as trusted code inside the Trickstarr process   |

3. **Installed.** A new plugin is disabled until you enable it. Another version of an installed plugin is not used until
   you choose it.

An uploaded file stays in the browser until it is installed or the dialog is closed, and is sent twice: for the preview
and for the installation.

**Loaded and chosen are different things.** The list shows `1.0.0 → 1.1.0` if 1.0.0 runs and 1.1.0 starts with the next
restart.

| State                      | Meaning                                                                         |
| -------------------------- | ------------------------------------------------------------------------------- |
| **Running**                | The chosen version is in service                                                |
| **Starts with a restart**  | It is enabled, but unavailable until then                                       |
| **Changes with a restart** | The loaded version stays in service until then                                  |
| **Draining**               | It takes no new calls and finishes those it has begun. This takes a few seconds |
| **Stopped, still loaded**  | It is unavailable. Its code stays in the process until the restart              |
| **Disabled**               | It is not loaded                                                                |

- **Restart required** stays until you restart the container or service. Trickstarr cannot do that itself, so there is no
  button for it.
- Disabling and removing take effect at once. Enabling again does not undo this before a restart.
- Rolling back goes to the previous version only, once.
- The hosts, categories and maintainers of a plugin are shown before you install it. For an installed plugin the server
  does not report them.
- Every operation says what it changes and asks first. If the server refuses it, nothing was changed unless the
  message says otherwise.

![Installed plugins in the dark theme](assets/web-ui-plugins-dark.png)

## Diagnostics

Choose a registered provider to see its manifest validation, lifecycle, circuit state, recent errors and
call metrics. **Probe health** asks the provider for a fresh status. **Test search** checks one page and
shows the number of results. **Reset circuit** clears ordinary failures after cooldown when the
provider and its network queue are idle. Source restrictions remain in force.
See [Provider diagnostics](provider-diagnostics.md) for details and Swagger access.

## Keyboard

| Key                         | Action                                       |
| --------------------------- | -------------------------------------------- |
| `/`                         | Search                                       |
| `j`, `k`                    | Next and previous result; `Enter` opens it   |
| `g` then `d`, `o`, `p`, `l` | Discover, Overview, Providers, Plugins       |
| `?`                         | All shortcuts, and a switch to turn them off |
| `Esc`                       | Close the dialog, then the panel             |

## Signing in

- A session ends after 2 hours without use, after 12 hours in any case, when the browser is closed, and when Trickstarr
  restarts.
- Ten wrong passwords from one address within a minute block that address for the rest of the minute, together with
  those at `/docs`.
- **The UI needs TLS:** [Operators need TLS](reverse-proxy.md#operators-need-tls). If you have allowed to do without it,
  others on the network can read the password, and the sign-in page says so.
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
export TRICKSTARR_ALLOW_INSECURE_HTTP=true
pnpm build && pnpm start            # the server, on port 8080
pnpm --filter @trickstarr/web dev    # the UI, on port 5173, with /ui/api passed on to the server
```

| Where                            | What                                                            |
| -------------------------------- | --------------------------------------------------------------- |
| `apps/web/src/api`               | The only code that talks to the server                          |
| `apps/web/src/app`               | Session, theme, shortcuts, formats and words for states         |
| `apps/web/src/discovery`         | The form, the search and what is known about a release          |
| `apps/web/src/plugins`           | Words for the states of plugins, and what each operation does   |
| `apps/web/src/styles/tokens.css` | Every color, distance and font size                             |
| `apps/web/tests/components`      | The application against fake answers. Fast                      |
| `apps/web/tests/browser`         | The compiled application with the real server in a real browser |

The browser tests take the Chromium that `playwright-core` finds, or the one named by `TRICKSTARR_TEST_BROWSER`.
`TRICKSTARR_TEST_WEBKIT=true` runs the scenario of the plugins in WebKit as well, which CI does. Install it with
`pnpm --filter @trickstarr/server exec playwright-core install --with-deps webkit`.
`pnpm check:bundle` compares the size of the build with its budget.
