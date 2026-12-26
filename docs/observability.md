# Metrics, logs and health

The reasons are in [ADR 028](adr/028-observability.md).

## Health

| Question                            | Where to look                                                            |
| ----------------------------------- | ------------------------------------------------------------------------ |
| Does the process answer?            | `GET /healthz`. If not, restart it                                       |
| Does it accept work?                | `GET /readyz`. It is 503 only while it stops                             |
| Is a source refusing or failing?    | `trickstarr_source_health`, `/api/v1/providers`                          |
| What went wrong with one provider?  | [Provider diagnostics](provider-diagnostics.md)                          |
| Which request does a log line mean? | `requestId`, which every error in JSON repeats. Torznab errors have none |

**A failing source changes neither `/healthz` nor `/readyz`,** because a restart does not help against it. It would also
forget the cooldown and ask the source again too early.

## Metrics

`GET /metrics` takes the API key, as `X-API-Key` or as a bearer token:

```yaml
scrape_configs:
  - job_name: trickstarr
    authorization: { credentials_file: /etc/prometheus/trickstarr-api-key }
    static_configs: [{ targets: ['127.0.0.1:8080'] }]
```

### Prometheus

Trickstarr needs no monitoring. If you want some and have no Prometheus yet, there is a small example that keeps 30 days and
raises an alert for most of the [signs below](#what-to-look-at):

```sh
docker compose -f docker/compose.yaml -f docker/compose.monitoring.yaml up -d
```

Open <http://127.0.0.1:9090/alerts>. It has no login, so leave the port on this machine. It uses up to 512 MiB of memory on top
of Trickstarr, and gets the API key as a file. **Name every Compose file that you use,** because Compose forgets the earlier ones: with
[secrets in files](container.md#secrets-in-files), add `-f docker/compose.secrets.yaml` before the last one, and change the last lines of
[`compose.monitoring.yaml`](../docker/compose.monitoring.yaml) as the comment there says. To be told about alerts, add an
Alertmanager. For a Prometheus of your own, take [`alerts.yaml`](../docker/monitoring/alerts.yaml).

[Acceptance](final-acceptance.md) runs exactly these files with a real Prometheus.

Labels name providers, routes and fixed values. No metric has a query, a title, a release, an address or a secret. All
counts begin at zero when the server starts. Counts and histograms with labels appear with the
first event. Gauges, and the totals of queues and caches, are there from the start.

| Metric                                                                   | Labels                             | Meaning                                                                                |
| ------------------------------------------------------------------------ | ---------------------------------- | -------------------------------------------------------------------------------------- |
| `trickstarr_build_info`, `trickstarr_ready`                              | `version`; none                    | Version; 1 while the service accepts work                                              |
| `trickstarr_http_requests_total`                                         | `method`, `route`, `status`        | Answered requests                                                                      |
| `trickstarr_http_request_duration_seconds`                               | `route`                            | Histogram                                                                              |
| `trickstarr_http_requests_refused_total`                                 | `reason`                           | `rate` (429) or `overload` (503): the [limits of the API](api.md#limits)               |
| `trickstarr_wrong_credentials_total`                                     | `credential`                       | `api-key` or `password`                                                                |
| `trickstarr_searches_total`                                              | `page`, `outcome`                  | Pages by `complete`, `partial`, `failed` or `cancelled`                                |
| `trickstarr_search_duration_seconds`                                     |                                    | Histogram, for one page over all providers                                             |
| `trickstarr_search_results_total`, `trickstarr_search_duplicates_total`  |                                    | Releases returned; releases merged into another one                                    |
| `trickstarr_searches_refused_total`                                      | `reason`                           | `overloaded`, `closing`, `invalid-request`, `invalid-cursor`                           |
| `trickstarr_ranking_duration_seconds`                                    | `category`                         | Histogram                                                                              |
| `trickstarr_provider_calls_total`                                        | `provider`, `operation`, `outcome` | `ok` or an error code, such as `CANCELLED`. A call to `search` is one page             |
| `trickstarr_provider_call_duration_seconds`                              | `provider`, `operation`            | Histogram, including the wait for a slot                                               |
| `trickstarr_provider_calls_running`                                      | `provider`, `state`                | `active`, or `abandoned`: given up, but the code of the provider has not returned      |
| `trickstarr_provider_truncated_total`                                    | `provider`, `reason`               | More pages were left: `repeated-cursor`, `depth-limit`, `result-limit`                 |
| `trickstarr_cache_requests_total`                                        | `provider`, `operation`, `outcome` | `hit`, `miss`, `stale`, or `coalesced`: shared the call of another request             |
| `trickstarr_cache_entries`, `trickstarr_cache_bytes`                     | `cache`                            | `search`, `releases` (known metadata) and `providers` (their own cache)                |
| `trickstarr_cache_evictions_total`                                       | `cache`                            | Values dropped to make room                                                            |
| `trickstarr_shared_cache_unavailable_total`                              |                                    | Commands to Redis that failed or were not tried                                        |
| `trickstarr_resolutions_total`                                           | `outcome`                          | `verified`, `declared` or an error code                                                |
| `trickstarr_resolutions_coalesced_total`                                 |                                    | Shared the call of an identical one                                                    |
| `trickstarr_resolution_duration_seconds`                                 |                                    | Histogram                                                                              |
| `trickstarr_source_calls_total`                                          | `provider`, `outcome`              | `success`, `failure`, `rate-limited` (429), `challenge`, `denied`, `neutral`           |
| `trickstarr_source_calls_refused_total`                                  | `provider`, `reason`               | Held back here: `suspended`, or `rate-limit` if it left no time                        |
| `trickstarr_source_retries_total`                                        | `provider`                         | Requests sent again after a passing failure                                            |
| `trickstarr_source_health`                                               | `provider`, `health`               | The present state is 1, the others are 0                                               |
| `trickstarr_source_breaker`                                              | `provider`, `state`                | The same for `closed`, `open`, `half-open`                                             |
| `trickstarr_source_cooldown_seconds`                                     | `provider`                         | Until a suspended source is tried again                                                |
| `trickstarr_wait_seconds`                                                | `for`                              | Histogram: `provider-slot`, `source-slot`, `rate-limit`                                |
| `trickstarr_queue_length`, `trickstarr_queue_limit`                      | `queue`                            | `providers` (calls of providers) and `sources` (network)                               |
| `trickstarr_queue_refused_total`                                         | `queue`                            | Refused because the queue was full                                                     |
| `trickstarr_slots_used`, `trickstarr_slots_limit`                        | `queue`, `slot`                    | `call`; `http` and `browser`                                                           |
| `process_cpu_seconds_total`, `process_resident_memory_bytes`, and others |                                    | The server process **without the browser**. For both, use the metrics of the container |

### What to look at

| Sign                                                                       | Likely cause, and what to do                                                                                |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `trickstarr_source_health{health="rate-limited"}` is 1                     | The source answers 429. Wait for the cooldown. If it happens often, lower `scraper.requestsPerSecond`       |
| `trickstarr_source_health{health="blocked"}` is 1                          | The source asks for a challenge or denies access. Look at it yourself. Trickstarr does not get around it    |
| `trickstarr_provider_calls_total{outcome=~"PARSE_FAILED\|INVALID_OUTPUT"}` | The source has changed. Look for a new version of the plugin                                                |
| `trickstarr_provider_calls_running{state="abandoned"}` stays above 0       | The plugin ignores cancellation. After four such calls it gets no more. Report it, and restart              |
| `trickstarr_queue_refused_total` grows                                     | More searches than the sources can serve. Search less at once before you raise [limits](search.md#settings) |
| `trickstarr_wait_seconds_sum{for="rate-limit"}` makes up most of a search  | Working as intended: sources are asked slowly. Longer cache lifetimes help                                  |
| `trickstarr_cache_evictions_total` grows and there are few hits            | `cache.maxBytes` is too small                                                                               |
| `trickstarr_shared_cache_unavailable_total` grows                          | Redis cannot be reached. Searches go on with the cache in memory                                            |
| `trickstarr_wrong_credentials_total` grows                                 | An application still has an old key, or somebody is guessing                                                |

## Logs

One JSON object per line on standard output. Only what ends the process goes to standard error, in the same form.

```json
{"level":"info","time":"2026-01-01T12:00:00.000Z","requestId":"…","method":"POST","route":"/api/v1/search","statusCode":200,"durationMs":412,"msg":"request completed"}
{"level":"warn","time":"2026-01-01T12:00:00.000Z","providerId":"example-id","health":"rate-limited","retryAfterMs":60000,"requestId":"…","msg":"source health changed"}
```

| Field        | Meaning                                                                                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `level`      | `debug`, `info`, `warn`, `error`, `fatal`. Set the lowest with `TRICKSTARR_LOG_LEVEL`                                                                                  |
| `requestId`  | The request that caused the line. If several share a call of a provider, the one that started it. Absent at startup                                                    |
| `providerId` | The provider that wrote the line, or that it is about                                                                                                                  |
| `err`        | Type, code and stack frames of an error. Its message is left out, because it may quote anything. Problems with settings and plugins at startup are in `issues` instead |

Not logged: queries, paths, headers, release IDs and the addresses of clients. Credentials, magnet links and the queries of
URLs and paths are removed from all texts, also from those of plugins.

**This works by pattern.** A plugin that writes a secret without saying that it is one is not noticed. Look at the
output of a new plugin at the level `debug` once, and do not publish logs without reading them.
