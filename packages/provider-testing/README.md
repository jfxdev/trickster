# @trickstarr/provider-testing

Offline fakes and the conformance checks for providers. It is a development dependency only and is
not published yet.

```ts
import { describeProviderConformance } from '@trickstarr/provider-testing';
import { describe, it } from 'vitest';

describeProviderConformance({ describe, it }, provider, {
  search: { query: { category: 'movie', title: 'paper' }, routes: [/* fixtures */] },
  empty: { query, routes },
  malformed: { query, routes },
  resolve: { routes },
  health: { routes },
  pagination: { routes }, // required unless the pagination mode is "none"
});
```

`runProviderChecks(provider, scenarios)` returns the same results without a test framework.

The checks cover the manifest and SDK range, configuration, result shape, references that stay the
same, empty and malformed responses, metadata kept by `resolve`, cancellation, deadlines, rate limits and challenges without
retries, unsupported categories, foreign references and cursors, and pagination loops.

`createFixtureScraper` applies the runtime's host, transport, method and header rules, and rejects
challenges and `401`, `403`, `429`, `451` and `5xx` routes as the runtime does, with their
`Retry-After`. A route may set `method` and
`requestBody` to match a `POST`. It does not run pages: a `browser` route returns its body as the
rendered HTML.

Also exported: `createFakeContext`, `createFixtureScraper`, `createFakeClock`, `createFakeLogger`,
`createFakeCache`, `readFixture` and `validateConfig`.
