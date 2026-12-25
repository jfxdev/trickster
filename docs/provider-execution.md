# Running providers

How application code calls a provider. The reasons are in
[ADR 013](adr/013-provider-execution.md).

**Use `ProviderCalls` (`Application.calls`), and nothing else, to run provider code.** Services take it as
a dependency. Do not import the executor, build a context or load a plugin: lint rejects it. The registry
only describes providers.

```ts
const outcome = await calls.search(manifest, query, signal);
if (outcome.ok) {
  outcome.value; // a validated SearchPage
} else {
  outcome.error; // { code, message, retry? }
}
outcome.provider; // { id, version }
```

- `search`, `resolve` and `health` never reject. `Promise.all` over several providers is safe.
- All operations share the slots, the queue and the limit on calls that did not return. Do not add a
  queue, a semaphore or a retry loop of your own.
- A call may take `search.providerTimeoutMs`, waiting for a slot included. For less, abort `signal`, for
  example with `AbortSignal.any([caller, AbortSignal.timeout(ms)])`.
- `error.message` is safe to show. The provider's own message is only in the log.
- Results are frozen copies.
- Every call of a registered provider is counted as a `provider-call` event with its operation.

| Code                                    | Meaning for the caller                                          |
| --------------------------------------- | --------------------------------------------------------------- |
| An SDK `ProviderErrorCode`              | Declared by the provider or the scraper                         |
| `TIMEOUT`, `CANCELLED`                  | Also set by the executor, whatever the provider says            |
| `INTERNAL`                              | The provider threw something else                               |
| `UNAVAILABLE`                           | Also: queue full, too many unreturned calls, or shutting down   |
| `INVALID_OUTPUT`                        | The provider broke the SDK contract; logged as a warning        |
| `PROVIDER_STOPPED`                      | The provider is draining or stopped, or the service is stopping |
| `UNKNOWN_PROVIDER`, `PROVIDER_DISABLED` | It cannot be called                                             |
| `VERSION_MISMATCH`                      | A stored cursor or reference belongs to another version         |

## Search

[Searching](search.md) is built on this port. It selects providers, adapts queries, bounds the fan-out,
follows cursors, caches and merges. Do not repeat any of that around the executor; use `Application.search` and
`Application.health`.

## For resolution (#5)

```ts
const outcome = await calls.resolve({ id, version }, ref, signal);
```

Store the provider's ID **and** version in the public reference and pass both. A reference of a removed or replaced plugin then yields `UNKNOWN_PROVIDER` or `VERSION_MISMATCH`, and
never reaches other code. The executor checks the SDK schema only: comparing the artifact with the
release, its expiry, and parsing magnets and torrents remain part of #5.

- Take `calls` as a dependency, like `createSearchService` does, and wire it in the composition root. That is
  the instance searches use, which is what makes the limits hold across both.
- Coalesce identical resolutions before calling, not after. Two calls take two slots.
- `ACCESS_DENIED` and `CHALLENGE_REQUIRED` of a resolution also end the use of stale search results of
  that provider. `calls` remembers them; there is nothing to do.

## For diagnostics (#17)

`calls.providers()` has the lifecycle and the number of active and abandoned calls of each provider. Run a
probe with `calls.health(provider, signal)`, so that it competes for the same slots. A diagnostic that needs
another operation adds it to `ProviderExecutor` and to `ProviderCalls`.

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
server's, and one contract suite runs against both executors. Give it to `createProviderCalls` to
test a service, as [`support/search.ts`](../apps/server/tests/support/search.ts) does. Functions may return anything or
throw. `executor.calls` lists what reached a provider. Time follows Vitest's fake timers.
