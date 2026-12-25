# Running providers

How application code calls a provider. The reasons are in
[ADR 013](adr/013-provider-execution.md).

**Use `Application.executor`, and nothing else, to run provider code.** Do not call
`registry.require(id).provider`, build a context or load a plugin yourself.

```ts
const outcome = await executor.search(manifest, query, { signal, timeoutMs: 10_000 });
if (outcome.ok) {
  outcome.value; // a validated SearchPage
} else {
  outcome.error; // { code, message, retry? }
}
outcome.provider; // { id, version }
```

- `search`, `resolve` and `health` never reject. `Promise.all` over several providers is safe.
- `timeoutMs` is what is left of your own budget, at most 60 s. Zero or less yields `TIMEOUT`.
- `error.message` is safe to show. The provider's own message is only in the log.
- Results are frozen copies.

| Code                                    | Meaning for the caller                                          |
| --------------------------------------- | --------------------------------------------------------------- |
| An SDK `ProviderErrorCode`              | Declared by the provider or the scraper                         |
| `TIMEOUT`, `CANCELLED`                  | Also set by the executor, whatever the provider says            |
| `INTERNAL`                              | The provider threw something else                               |
| `INVALID_OUTPUT`                        | The provider broke the SDK contract; logged as a warning        |
| `PROVIDER_STOPPED`                      | The provider is draining or stopped, or the service is stopping |
| `UNKNOWN_PROVIDER`, `PROVIDER_DISABLED` | It cannot be called                                             |
| `VERSION_MISMATCH`                      | A stored cursor or reference belongs to another version         |

## Search

[Searching](search.md) is built on this port. It selects providers, adapts queries, bounds the fan-out,
follows cursors, caches and merges. Do not repeat any of that around the executor; use `Application.search` and
`Application.health`.

## For resolution (#5)

Store the provider's ID **and** version in the public reference and pass both to `resolve`. A
reference of a removed or replaced plugin then yields `UNKNOWN_PROVIDER` or `VERSION_MISMATCH`, and
never reaches other code. The executor checks the SDK schema only: comparing the artifact with the
release, its expiry, and parsing magnets and torrents remain part of #5.

## Testing

[`tests/support/fake-executor.ts`](../tests/support/fake-executor.ts) needs no plugin, scraper or
browser:

```ts
const executor = createFakeExecutor(
  { manifest: { id: 'fast' }, search: () => ({ items: [fakeRelease('fast:1')] }) },
  { manifest: { id: 'slow' }, search: () => after(5000, () => ({ items: [] })) },
  { manifest: { id: 'broken' }, search: () => ({ items: 'not a list' }) },
  { manifest: { id: 'stuck' }, search: hang },
  { manifest: { id: 'off' }, enabled: false },
);
```

Only the way it reaches a provider is fake. Validation, deadlines, errors, `drain` and `close` are the
server's, and one contract suite runs against both executors. Functions may return anything or
throw. `executor.calls` lists what reached a provider. Time follows Vitest's fake timers.
