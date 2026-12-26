# ADR 021: Sessions for the web UI

Status: accepted (issue #39). Extends [ADR 018](018-http-api.md), which had no session, because there was no UI.
[ADR 023](023-administrative-api.md) adds plugin management and requires TLS.

## Context

The web UI (ADR 020) must search and resolve, which takes the API key, and show the state of the service, which takes
the password. The browser must never see the API key, and the password must not be stored there. HTTP Basic, as at
`/docs`, has no way to sign out, repeats the password with every request, and lets any other site send requests with it.

There is one operator, one process and no database.

## Decision

**The password is exchanged for a session, which is valid for `/ui/api` and nothing else.**

### The session

- The token has 256 random bits. The server keeps only its SHA-256, in memory. A restart ends all sessions, and so a
  changed password takes effect at once.
- A session ends after 2 hours without use, and after 12 hours in any case. There are at most 16; the one that was
  unused for longest makes room.
- Each sign-in makes a new token and ends the previous session of that browser, so nobody can plant a token beforehand.
- Signing out ends the session on the server and removes the cookie.

### The cookie

`HttpOnly; SameSite=Strict`, and:

- **`Secure` if the browser came over TLS,** which is always so unless `TRICKSTARR_ALLOW_INSECURE_HTTP` is set (ADR 023).
  A trusted proxy says so in `X-Forwarded-Proto`. Else the server looks at the `Origin` of the sign-in, and then at
  `TRICKSTARR_PUBLIC_URL`. The browser writes `Origin`, so a wrong one only affects whoever sends it. A cookie that is
  always `Secure` would make signing in over plain HTTP fail without any explanation, where the operator has allowed it.
  The UI warns there, before the password is typed.
- **No `Path`.** The browser then takes the directory of the endpoint, `…/ui/api`, including whatever a proxy has put
  before it. The cookie is not sent to `/api`, `/docs`, `/admin` or `/torznab`.
- No `Max-Age`, so it ends with the browser.

### Against requests from other sites

Three independent layers, because the first two depend on the browser:

1. `SameSite=Strict`.
2. `Sec-Fetch-Site` must be `same-origin`, if it is there.
3. **A token that only the page knows,** in `X-CSRF-Token` with every request that is not `GET` or `HEAD`, also for
   paths that do not exist. The page gets it from `GET /ui/api/session`, which other origins cannot read. It is bound to
   the session and kept in memory.

Signing in has no session yet. It accepts JSON only, which other sites cannot send without asking first.

**Operations that are added later under `/ui/api` are protected without doing anything:** session, token and admission
are hooks of the scope.

### Scopes do not overlap

|                                    | API key | HTTP Basic | Session |
| ---------------------------------- | ------- | ---------- | ------- |
| `/api`, `/torznab/api`             | yes     | no         | no      |
| `/docs`, `/openapi.json`, `/admin` | no      | yes        | no      |
| `/ui/api`                          | no      | no         | yes     |

- The routes of version 1 are mounted twice, with the same services, DTOs and limits. The alternative, letting the
  session into `/api`, would bring CSRF to an API that is free of it, and would make every client's scope depend on
  cookies.
- **Wrong passwords are counted together** for `/docs`, `/admin` and the UI, since it is the same password. While an
  address is blocked, the right password is refused, too. Otherwise the answer would tell that the guess was right.
- A wrong password gives 401 without `WWW-Authenticate`, so no dialog of the browser appears.

### Errors

`FORBIDDEN` (403) is new and occurs only under `/ui/api`. It is not in the public list of codes, because no route in the
public document returns it.

## Consequences

- Several replicas would need sticky sessions or a shared store. The MVP has one replica.
- `/docs` still asks for the password itself, because the session is not valid there.
- The operations of #12 are mounted below `/ui/api`, as version 1 is. `/admin` stays with HTTP Basic for scripts, and has a
  protection against CSRF of its own (ADR 023).
- Whoever can run a script in the page can act as the operator until the page is closed, but cannot take the session
  along. The content security policy of ADR 020 is there to prevent the first.

## Alternatives

- **A signed token without a store** cannot be ended before it expires, and needs a key.
- **HTTP Basic for the UI** needs nothing on the server, but see above.
- **`@fastify/cookie` and `@fastify/session`** would be two dependencies for one header and a map.
