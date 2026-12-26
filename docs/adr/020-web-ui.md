# ADR 020: Web UI and design system

Status: accepted (issue #39). [Managing plugins](#managing-plugins) was added in the second phase

## Context

The operator needs more than an API: a place to search, to see how providers behave and, later, to manage plugins and
run diagnostics (#12, #14, #17). Everything must stay in one image, one process and one port, without a second
runtime. Trickstarr should feel like a precision tool: discreet, fast and quiet, with the search in front.

The first phase delivered the shell, signing in, discovery with resolution, and an overview. The second one added
managing plugins.
How the operator signs in is a decision of its own: [ADR 021](021-operator-sessions.md).

## Decision

### A static application in `apps/web`

Vue 3 with the Composition API, strict TypeScript, Vue Router, and Vite, compiled to static files. There is no server
rendering and no state library: one search and one session are two small modules with refs.

- **It uses the DTOs of the server and none of its code.** `@trickstarr/server/contract` exports types and nothing else.
  The boundary rule refuses any other import from the server, the SDK or Node.js, also in `.vue` files.
- **It calls the same routes as every client,** mounted once more under `/ui/api/v1` (ADR 021). So there is no second
  contract for searches, resolutions or providers. `/ui/api` adds only the session, the state of the service and
  plugin management ([ADR 023](023-administrative-api.md)). These belong to the image and are not part of the public
  document.
- **What the server cannot do is said and not simulated.** Diagnostics are an explanation until #17 brings the
  operations, and nothing pretends to restart the server.

### Served by Fastify, below `/ui` only

- The files are read into memory once, compressed once, and looked up in a map. No path from a request reaches the file
  system.
- **The fallback for paths of the application exists only inside `/ui`,** and not for paths that look like files.
  `/ui/api` ends in its own 404. So the fallback cannot answer for `/api`, `/admin`, `/torznab`, `/docs`,
  `/openapi.json`, `/metrics` or the health checks, whatever they add later. The alternative, a fallback at `/` with a
  list of exceptions, fails open when somebody forgets to extend the list.
- `/` and `/ui` redirect to `ui/`. All addresses are relative, and the server writes the depth of the path into
  `<base>`. So the UI works below a path of a reverse proxy without any setting.
- Files under `assets/` are named after their content and cached forever. The page is never cached, so an update is
  seen at once.
- **Without a build the server still works.** It logs that the UI is missing and has no `/ui`.

### Safe with data from strangers

Titles and descriptions come from sources that nobody controls.

- They are shown as text. Lint refuses `v-html`, `innerHTML` and their relatives.
- **The content security policy** allows scripts, styles, images and requests from the server itself only, nothing
  inline, no frames, and Trusted Types for whoever tries anyway. A theme that was chosen is applied by a small file
  instead of an inline script.
- **Artwork is not loaded.** Its address is shown as text. Loading it would tell a stranger's server who searches what.
- The only link made from data is a magnet link, and only if it starts with `magnet:?`.
- **A search is not part of the address,** because proxies and the history of the browser would keep it. The price:
  a search cannot be bookmarked, and a reload starts over.
- `localStorage` holds the theme and whether shortcuts are on. Lint allows it in one file.

### Design

Tokens are CSS custom properties in [`tokens.css`](../../apps/web/src/styles/tokens.css); there is no other place for a
color. The components use native elements and scoped styles.

- **Grayscale,** from white over graphite to near black. Color appears only for a state: fine, attention, failure. A
  state always has a word as well, so color is never the only signal.
- **Light, dark or the system's choice,** with `light-dark()`, so each color is stated once with both values.
- Thin lines instead of cards, no shadows or gradients, compact rows, the fonts of the system.
- One column. The navigation is a line at the top, and at the bottom on a phone.
- **The search is the first page.** `/` goes to it, `j` and `k` walk through results, `?` lists all shortcuts. Single
  keys can be turned off, because they disturb speech input.
- Panels keep the focus and give it back. New pages move it to their content. Motion is short and gone if the system
  asks for less.
- Wit belongs to empty pages. **Warnings and errors say exactly what is the matter,** with the code and the request ID.
- The symbol is `VenetianMask` of Lucide beside the wordmark `trickstarr.`, in the navigation, on the sign-in page, as
  favicon and in the README.

### Managing plugins

- **The server decides, the page words it.** The state of a plugin comes from the server
  ([ADR 022](022-plugin-lifecycle.md)) and is never derived from versions or switches. The form checks only whether a
  field is empty. What is a valid version, digest or archive is up to the server, which says so.
- **What was approved is what is installed.** The approval names the digest from the preview, and the server compares it
  again. Choosing an installed version is approved by the digests of its code and manifest. Going back, or a new
  preview, takes the approval away.
- **Integrity, publisher and approval are three statements,** each with its own word and explanation. One badge for
  "safe" would claim something that nobody knows. What was not checked is always listed, because leaving it out would look like a
  check that passed; the compiler refuses a code of the server without words. There are no jokes here.
- **An upload stays a `File`** of the browser: never read by the page, sent once for the preview and once for the
  installation, and forgotten when that is done or the dialog closes. Keeping it on the server between the two would
  need a store for archives that nobody has approved.
- **Changing something needs two steps,** and no request is repeated by itself. After a refusal the page asks for the
  state again, so it does not show what it hoped for.
- While something drains the page asks every second. Otherwise it asks only when it is opened or told to.
- **Dialogs are the native `<dialog>`.** It brings the focus trap, the inert page behind and `Esc`, for no bytes.
  While an installation or change is under way it cannot be closed, because closing would hide its result.

### Dependencies

| Package                                  | Why                                                                                      |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| `vue`, `vue-router`, `@lucide/vue`       | Required by the issue. Only the icons in use are bundled                                 |
| `primevue` **4.5.5**                     | Its drawer: focus, stacking, closing and scroll lock. **Version 5 needs a paid license** |
| `vite`, `@vitejs/plugin-vue`, `vue-tsc`  | Build and type check. Vite is the version that Vitest already brings                     |
| `happy-dom`                              | A page for component tests, without a browser                                            |
| `axe-core`                               | Accessibility checks in the real browser                                                 |
| `eslint-plugin-vue`, `vue-eslint-parser` | Lint, and with it the boundaries, inside `.vue` files                                    |

Nothing from the last four rows reaches the browser or the image.

- **PrimeVue stays at 4.** It is the last line under MIT. `check:licenses` refuses version 5, so an update cannot slip
  through. Only one component is used, behind `SidePanel.vue`, so replacing it stays a small task.
- **Unstyled is not enough for the policy:** PrimeVue would still insert a `<style>` element and bundle its styles. The
  build replaces both modules with empty ones. It does the same with the click effect that PrimeVue's buttons carry,
  which is never turned on.
- `@vue/test-utils` is left out. It brings dependencies with known vulnerabilities, and mounting an application takes
  twenty lines.

### Browsers

Chrome 123, Firefox 120, Safari 17.5 and later, the first with `light-dark()`. Older ones would need every color twice.

### Budget

CI fails above **95 kB of JavaScript and 6 kB of CSS**, compressed (`pnpm check:bundle`).

|            | Raw      | Compressed | Budget |
| ---------- | -------- | ---------- | ------ |
| JavaScript | 284.8 kB | 94.4 kB    | 95 kB  |
| CSS        | 18.4 kB  | 4.9 kB     | 6 kB   |

About half of the JavaScript is Vue and its router, and a quarter is PrimeVue. At 1.6 Mbit/s, a slow mobile connection,
the budget takes half a second, once: afterwards the files come from the cache. The page of the plugins, with recovery
(#19), takes 10.5 kB of it, and everything else 83.9 kB. Diagnostics (#17) and recovery together exceeded the budget, so
the build now drops the unused click effect and keeps what the first page needs in one file, which compresses better.
**0.6 kB are left,** so the next page will need savings or a decision about the budget.

**The page of the plugins is loaded when it is opened,** because it is the largest, is rarely needed, and the search comes
first. The others are one bundle, since splitting them off would save about 5 kB and cost a request for each. The budget
still counts everything together. Whoever hits the limit should split first and raise it last.

`import()` is refused everywhere but in the router, and there only with fixed paths. If a page is gone because the
server was updated meanwhile, the browser loads the application again.

### Tests

- **Component tests** in happy-dom run the whole application against fake answers of the server. They count for the
  coverage gate of `apps/web`.
- **Browser tests** compile the application as for production, serve it with the real server around synthetic providers,
  and open it in Chromium, and for the main ways also in WebKit: the way from password to artifact with the keyboard,
  the session, the policy, both themes with axe-core on a phone and in a wide window. They fail on any message in the
  console and on any request to elsewhere.
- They use the locked `playwright-core` and Vitest rather than `@playwright/test`, which would be a second test runner
  with a second browser setup.

## Consequences

- One image, one process, and about 300 kB more in it. No Node.js package of the UI is in the image.
- `pnpm build` builds the server and the UI. Whoever wants only the server uses `tsc -b`.
- The notices of the bundled packages are written by the build and are in the image under `/licenses/web`.
- The UI needs JavaScript. The REST API does not.
- English only, for now.

## Left for later phases

Diagnostics (#17) and a live view of cooldowns. The page shows the manifest of a plugin (hosts, categories, maintainers,
end of support) only before it is installed, because the server does not report it afterwards. Nobody has tried the UI
on a real iPhone or iPad: CI runs WebKit on Linux, which has the engine of Safari but not its keyboard, file picker,
toolbars or VoiceOver.
