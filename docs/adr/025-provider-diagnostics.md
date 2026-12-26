# ADR 025: Provider diagnostics

Status: accepted (issue #17)

Diagnostics use the same password-only scopes as plugin administration. The embedded UI uses its
existing session and CSRF token. Swagger uses HTTP Basic and the administrative CSRF header.

An active diagnostic asks one registered provider for a fresh health probe or one search page. It
uses ProviderCalls and ProviderExecutor, including the existing queue, deadlines, abandoned-call
limit and scoped scraper. Using the regular search service would involve caching, ranking and
pagination and could hide the current behavior of a provider. Calling plugins directly would bypass
admission and lifecycle checks.

Search returns counts and whether the provider indicated another page. Health returns the typed
status and time. Diagnostics omit provider free text, result metadata, opaque cursors, upstream
bodies and credentials. A process-local history retains ten typed failures per provider from shared
execution, including ordinary search and resolution. Metrics use the existing provider-call counters.

Circuit reset is a local network governor operation. It clears ordinary failure state only after the
cooldown and while the source is idle. It preserves challenge, access-denied and rate-limit
suspensions, including their probation after cooldown. It leaves rate limits, network policy,
provider lifecycle and cache refusal history in force. It sends no request to the source.
