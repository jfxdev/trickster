# ADR 005: pagination

Status: accepted (issue #4)

## Context

Each provider has its own cursors, or none. A client wants one sequence of pages over all of them. It must not
be able to make the server crawl a source without end, nor to alter or read a provider's cursor.

## Decision

### Within a provider

One call returns one page, as the SDK defines it. For a request the search asks a provider for at most 3
pages. A chain of cursors ends after 20 pages of a provider or 500 items in total. A cursor that a
provider has returned before ends that provider. What is cut short is reported as `truncated`.

### The aggregate cursor

`nextCursor` contains everything needed to go on, so the server remembers nothing:

- for every provider with more: its cursor, how much of that page has been used, and fingerprints of the
  cursors followed;
- how many items were returned, and fingerprints of their releases, alternatives and verified identities, so
  that none is returned twice;
- an expiry, 15 minutes after it was issued;
- a digest of what it is bound to: the query and filters, and every participating provider with its version,
  configuration, priority and place in the merge order, and how releases are ranked (ADR 014).

It is encrypted and authenticated with AES-256-GCM. A signature alone would leave the cursors of providers
readable, and those may contain anything.

| The cursor                                                                                         | Error             |
| -------------------------------------------------------------------------------------------------- | ----------------- |
| was altered, is no cursor, or was issued with another API key or cursor format                     | `INVALID_CURSOR`  |
| is too old                                                                                         | `EXPIRED_CURSOR`  |
| belongs to another query, preference, filter, provider version, configuration, priority or ranking | `CURSOR_MISMATCH` |

In each case the client starts again from the first page.

### Restarts and upgrades

The keys are derived from the API key. A cursor therefore survives a restart, and rotating the key ends all
cursors. After the upgrade, removal, addition or reconfiguration of a participating provider a cursor yields
`CURSOR_MISMATCH`. It never reaches code that did not issue it.

### Semantics

- The default page has 25 releases, the largest 100. A page may have fewer, or none, and still have a
  `nextCursor`. **Only a missing `nextCursor` means the end.**
- Each page is ordered by relevance by itself (ADR 014).
- With unchanged sources, following the cursors gives the same order every time, and no release twice.
- Otherwise pagination is best effort. If a source changes between two requests and its page is no longer
  cached, a release can be missed. An alternative found after its release has been returned is dropped, but only
  if both are verified to be the same (ADR 004). If that is verified only between two pages, both are returned.
- A provider that fails for a passing reason stays in the cursor and is asked again by the next page. After two
  failures in a row it is given up, which keeps every chain finite.
- There is no total, because sources rarely state one that is right after merging.

## Alternatives

- **Page numbers** need every earlier page to be fetched again. #7 decides how far it translates Torznab offsets.
- **State on the server** makes cursors short, but needs memory for each and loses them on restart.
- **A separate signing key** could be rotated by itself, but is one more secret to manage.

## Consequences

- A cursor grows with the providers and releases it covers, by about 20 bytes for each release returned,
  and as much again for a verified one. #7
  must accept it in a request body rather than a URL.
- A cursor cannot be revoked by itself. Using it twice is allowed and returns the same page.
