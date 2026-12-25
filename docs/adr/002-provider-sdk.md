# ADR 002: provider SDK contract

Status: accepted (issue #2)

## Context

Providers are trusted adapters. The application owns lifecycle, orchestration, network policy and
the canonical model. The contract must be checkable at runtime, because a provider is compiled and
bundled separately from the host.

## Decision

The SDK has one public entry point. The central signatures are:

```ts
interface Provider<C extends JsonObject = JsonObject> {
  readonly manifest: ProviderManifest;
  search(query: SearchQuery, context: ProviderContext<C>): Promise<SearchPage>;
  resolve(ref: ReleaseRef, context: ProviderContext<C>): Promise<Artifact>;
  health(context: ProviderContext<C>): Promise<ProviderHealth>;
}

interface ProviderContext<C> {
  readonly config: Readonly<C>;
  readonly scraper: ScopedScraper;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly cache?: ScopedCache;
  readonly signal: AbortSignal;
  readonly deadline: number; // epoch milliseconds
}
```

- **Manifest is pure data.** It can be validated from a file before any plugin code is imported.
  The configuration schema is therefore a JSON Schema object, not a Zod instance.
- **No arbitrary URLs.** The scraper takes `{ host, path, query }`, with `host` taken from the
  manifest. The host runtime enforces that at the network boundary (issue #3).
- **Opaque references.** `ReleaseRef` and `Cursor` are bounded strings that only the issuing
  provider interprets. The application issues public IDs and binds them to a provider (ADR 015).
- **Unsupported capabilities are declared.** A search in an undeclared category fails with
  `UNSUPPORTED_CAPABILITY`. Optional search fields a provider does not declare are ignored by it
  and filtered by the application. A cursor the provider did not issue fails with
  `INVALID_CURSOR`.
- **Errors are data.** Every rejection is a `ProviderError` with a code. The host recognizes it
  with `isProviderError`, never `instanceof` (see ADR 010).
- **Cancellation.** Providers call `assertActive(context)` before work, and the scraper honors
  `signal` and `deadline`. Cancellation yields `CANCELLED`; an elapsed deadline yields `TIMEOUT`.
- **Partial results** are an application concern: one provider call returns one page or fails.
- **Expiry.** `Artifact.expiresAt` is nullable. An expired reference yields `EXPIRED_REFERENCE`.

## Alternatives

- **Zod schema as the configuration contract.** Allows refinements, but requires executing the
  plugin to read it and couples host and plugin Zod versions.
- **URL-based scraper requests.** More flexible, but makes "no arbitrary URL API" a runtime check
  only.

## Consequences

Custom refinements and transforms cannot be expressed in provider configuration. The scraper port
was GET-only in SDK 0.1; [ADR 011](011-scraper-requests.md) adds controlled `POST` and headers.
