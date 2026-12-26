# ADR 011: controlled POST and request headers

Status: accepted (issue #3); SDK 0.2.0; methods of a rendered page added by issue #24

## Context

The scraper port of ADR 002 was GET-only. Many sources search through a form or a JSON endpoint,
and some need `Accept` or `Accept-Language` to answer usefully.

## Decision

`ScraperRequest` gains three optional fields:

- `method`: `GET` (default) or `POST`. A manifest declares `capabilities.httpMethods`, `['GET']` by
  default, so an operator can see which providers send data. An undeclared method is
  `UNSUPPORTED_CAPABILITY`.
- `headers`: only `accept`, `accept-language` and `x-requested-with`, printable ASCII, at most 512
  characters. Anything else is rejected.
- `body`: `{ type: 'json', value }` or `{ type: 'form', fields }`, only with `POST`, at most 64 KiB.
  The runtime sets `Content-Type` and `Content-Length`.

`POST` is for reading, such as submitting a search. It is never retried. After a `301`, `302` or
`303` it becomes a `GET` without the body; a `307` or `308` is followed with a body only on the same
host. `render` stays a plain `GET` with no method, headers or body.

### Methods and redirects

| Sent by           | Methods                   | Redirects                                                                                     | Retried                         |
| ----------------- | ------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------- |
| `fetch`           | `GET`, `POST` if declared | Declared hosts, `maxRedirects`; `POST` as above                                               | `GET` only                      |
| A page (`render`) | `GET`, `HEAD`             | Declared hosts, `renderMaxRequests`; stays `GET` or `HEAD`, as there is never a body to carry | Never, neither page nor request |

A page is code written by the source, and nothing it does was asked for by the provider. It may
therefore only read: `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` and any request with a body are
refused, whether they come from a form, a script, a worker, a beacon or the browser itself. The
egress proxy enforces this for every request (ADR 006). The rest of the page keeps running, and the
script sees a network error. Playwright answers CORS preflights between declared hosts by itself, so
none is sent. A `GET` that changes something at the source cannot be recognized; that is one reason
why renders are not retried (ADR 003).

Each redirect hop is a request like any other: checked, counted and paced before it leaves.

The scraper now rejects `401`, `403`, `429`, `451` and `5xx` responses instead of returning them, and
the fixture scraper does the same.

## Not supported

Credentials and `Authorization`, cookies and sessions, `User-Agent`, `Referer`, `Origin`, plain
HTTP, other ports and other methods. A source that needs one of these needs its own issue: source
credentials require a decision about storage, redaction and scope. The runtime always identifies
itself as `Trickstarr`.

## Compatibility

The change is additive, so it is a minor version, and in `0.x` a minor version is breaking
(ADR 008). Providers move to `"sdk": "^0.2.0"`. Nothing has been published.

## Alternatives

- **Let pages send `POST` to declared hosts.** Some pages load their content that way and now cannot
  be rendered. A provider can make such a request itself, with `fetch` and a declared `POST`, where
  it is visible in the manifest.
- **Any header not on a deny list.** A list of what is forbidden is easy to leave incomplete.
- **Headers declared per manifest.** Flexible, but every provider becomes a review of header names.
- **A raw string body.** Lets a provider send anything under any content type.
