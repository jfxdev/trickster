# ADR 011: controlled POST and request headers

Status: accepted (issue #3); SDK 0.2.0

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

The scraper now rejects `401`, `403`, `429`, `451` and `5xx` responses instead of returning them, and
the fixture scraper does the same.

## Not supported

Credentials and `Authorization`, cookies and sessions, `User-Agent`, `Referer`, `Origin`, plain
HTTP, other ports and other methods. A source that needs one of these needs its own issue: source
credentials require a decision about storage, redaction and scope. The runtime always identifies
itself as `Trickster`.

## Compatibility

The change is additive, so it is a minor version, and in `0.x` a minor version is breaking
(ADR 008). Providers move to `"sdk": "^0.2.0"`. Nothing has been published.

## Alternatives

- **Any header not on a deny list.** A list of what is forbidden is easy to leave incomplete.
- **Headers declared per manifest.** Flexible, but every provider becomes a review of header names.
- **A raw string body.** Lets a provider send anything under any content type.
