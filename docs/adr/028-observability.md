# ADR 028: Metrics and structured logs

Status: accepted (issue #9)

## Context

Whoever runs Trickstarr has to see whether a source refuses, a queue is full or a limit is too tight, without reading
what was searched for. The services already report events with bounded dimensions (`instrumentation.ts`), and logs are
JSON. What was missing was a way to read the counts from outside, the way of a request through the network governor,
and a link between a log line of a provider and the request that caused it.

## Decision

### `/metrics` for Prometheus, behind the API key

- **The text format of Prometheus, version 0.0.4, written by this application.** It takes about 50 lines. The histograms
  and counters take about 100. `prom-client` would be one more dependency with global state of its own.
- **It takes the API key,** as `X-API-Key` or as a bearer token, which every version of Prometheus can send. The bearer
  form works here only. Metrics name the installed providers and show how much the service is used, so they are not
  public like `/healthz`. The password would open administration to a monitoring system.
- **It is not subject to the limits of the API.** Those are what one wants to look at once they are reached. Wrong keys
  count together with those of the API.
- **Counting and publishing are apart.** The application counts events (`createMetricsRecorder`) and reads the present
  state when asked (`createServiceMetrics`). Only the API layer knows the format. Collecting asks no provider or source.

### Labels are bounded by construction

A label is a value of a fixed set in the code, the pattern of a route, or the ID of a registered provider. A path that
matches no route counts as `unmatched` with the method `any`, because a client could make up as many as it likes. No
label or value is taken from a query, a release, a host or an error message.

### Logs

- **One JSON object per line,** with the level as a word and the time in ISO 8601. Until now they were a number and
  milliseconds, while fatal errors at startup already had the word.
- **`requestId` is in every line that a request has caused,** also in those of providers and the network. It is carried
  by `AsyncLocalStorage`, so contracts, the SDK included, do not change. A provider cannot set it. Work that several
  requests share names the one that started it.
- **Everything is scrubbed at the root logger,** also what Fastify logs on its own: addresses, magnet links, and values
  that follow the name of a credential. Fields with such a name are replaced, and objects are left out unless a
  serializer reduces them to what is harmless.
- **Of an error only its type, code and stack frames are logged,** never its message, which can quote a page, a
  query or a credential. That includes startup and shutdown. Problems this application describes itself, such as an
  invalid setting, are listed as `issues`.
- **A crash writes one such line** and ends with status 1, instead of the text that Node.js prints.

## Alternatives

- **OpenTelemetry** needs a collector and many packages. The recorder is the place to add it if somebody needs it.
- **Metrics on a port of their own without a credential** need another setting, and leak if that port is published.
- **Summaries with quantiles** cannot be added up, and cost more while counting.
- **Comparing each log line with the real secrets** would find those that nothing announces, but needs them in memory as
  text. `Secret` keeps only a digest on purpose.

## Consequences

- Names of metrics and labels are an interface: changing them breaks dashboards and alerts, and belongs into the
  release notes.
- Counts start at zero with every start. Prometheus handles that.
- Whatever parsed the old level or time in the log has to be adjusted.
- Scrubbing works by pattern. A secret that a plugin logs without naming it is not recognized. Plugins are trusted code
  (ADR 013).
- Memory and CPU time are those of the server process. The browser needs the metrics of the container.
