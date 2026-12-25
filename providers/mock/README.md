# Mock provider

A synthetic provider used as a test fixture and as the authoring example. It is **not** a real
source integration and is not registered by the production server.

- Categories: movie, series, game. Cursor pagination, up to 50 per page.
- Host: `catalog.mock.example`, a reserved name that never resolves. Tests use local fixtures.
- Configuration: `maxResults` (1 to 50, default 50).
- Fixtures: hand-written for this repository, with invented titles. Licensed under MIT with the
  rest of the code.
- Known limitations: no browser transport, no alias or language filtering.

```sh
pnpm vitest run providers/mock
```
