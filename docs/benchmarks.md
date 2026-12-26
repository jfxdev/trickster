# Benchmarks

**These numbers come from a virtual server and not from an Intel N5105.** One of those was not available.
[Below](#on-other-hardware) is how to measure one. No number here is a promise.

## Setup

|           |                                                                                                                                                                |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine   | 4 virtual CPUs of an Intel Xeon at 2.30 GHz, 16 GB of memory, Ubuntu 24.04, kernel 6.18, Docker 29.10.2                                                        |
| Container | `docker/compose.yaml` unchanged: 2 CPUs, 2 GiB without swap, 512 processes, read-only                                                                          |
| Image     | Commit `8209c83`. The [release candidate](final-acceptance.md#the-release-candidate) differs from it only in how declarative mode keeps a copy of its lockfile |
| Plugins   | 11, except where it says otherwise                                                                                                                             |
| Source    | Synthetic, over TLS, on the same machine. A page of 20 releases; for searches over HTTP after 20 ms                                                            |
| Clients   | On the same machine. They share its processors, but not the 2 of the container                                                                                 |
| Settings  | Paces that do not hold the measurement up: 10 requests per second and source, 50 in total. The defaults are lower                                              |

[`scripts/bench-container.mjs`](../scripts/bench-container.mjs) did it, and [the raw results](evidence/benchmarks.json) are kept.
_n_ is the number of measurements. p95 needs at least 20 of them, p99 at least 100.

## Results

| Starts and stops, in ms                        | n   | p50   | p95   | p99 | Most  |
| ---------------------------------------------- | --- | ----- | ----- | --- | ----- |
| Cold start: new container, files not in memory | 6   | 2,999 |       |     | 3,120 |
| Warm start: same container                     | 20  | 2,442 | 2,693 |     | 2,718 |
| Start in safe mode                             | 10  | 1,621 |       |     | 1,652 |
| Stop, idle                                     | 20  | 280   | 304   |     | 316   |
| Stop and start that activate the only plugin   | 10  | 2,254 |       |     | 2,429 |

| Requests, one at a time, in ms       | n   | p50  | p95  | p99  | Most |
| ------------------------------------ | --- | ---- | ---- | ---- | ---- |
| Search over HTTP, source needs 20    | 300 | 29   | 33   | 36   | 49   |
| Search of 8 sources at once, 20 each | 150 | 37   | 43   | 44   | 52   |
| Search with Chromium                 | 100 | 90   | 104  | 119  | 167  |
| The same search again, from memory   | 500 | 1.79 | 2.24 | 2.81 | 3.91 |
| The same, from Redis                 | 200 | 2.4  | 3.56 | 4.38 | 13   |
| Resolve and check torrent metadata   | 100 | 10   | 12   | 12   | 40   |
| Resolve and check a magnet link      | 100 | 6.89 | 8    | 9.85 | 11   |
| Search over HTTP with Redis          | 60  | 29   | 32   |      | 33   |
| … while Redis hangs                  | 60  | 531  | 533  |      | 534  |
| … after Redis was killed             | 60  | 29   | 30   |      | 30   |
| Install a plugin of 132 KiB          | 20  | 18   | 43   |      | 76   |
| Remove it                            | 19  | 8.42 |      |      | 15   |

Not in the table, because each happens once: the first search with Chromium, which has to start, took 300 ms. Stopping
during a search of two seconds took 1,968 ms, because the search was finished first. Enabling a plugin took 33 ms.

| Five minutes of everything at once, in ms | n     | p50 | p95  | p99 | Most |
| ----------------------------------------- | ----- | --- | ---- | --- | ---- |
| Search of 8 sources, one client           | 722   | 61  | 234  | 266 | 325  |
| Search with Chromium, two clients         | 1,220 | 474 | 696  | 757 | 923  |
| From memory, one client                   | 2,812 | 2.6 | 4.56 | 12  | 273  |
| Resolve, one client                       | 289   | 222 | 425  | 479 | 488  |

No request failed. The container used 0.73 of its 2 processors and at most 84 of its 512 processes and threads. Four clients that search
with Chromium without a pause get 6.54 searches in a second, with 700 ms at p50 and 0.98 processors.

| Memory                           | Server  | Container |
| -------------------------------- | ------- | --------- |
| Idle, safe mode, no plugin       | 295 MiB | 243 MiB   |
| Idle, 11 plugins, no browser yet | 404 MiB | 353 MiB   |
| Idle, browser open               | 388 MiB | 471 MiB   |
| Most during the five minutes     |         | 466 MiB   |

**Memory does not keep growing.** The same load without the resolutions for 25 minutes ([minute by minute](evidence/soak.json)): 25,000 requests, none failed. The
cache reached its limit after seven minutes. From then on the server had between 423 and 441 MiB, 432 MiB on average in minutes 8 to 15 and
435 MiB in minutes 17 to 24. The other rows ran while the cache was still filling.

The server is resident memory (RSS), with pages shared with others. The container is what counts for its limit.

## What follows

- **It fits into the limits** of `docker/compose.yaml` on this machine: a quarter of the memory and less than half of the processors
  under the load above.
- **Trickstarr itself adds about 10 ms** to a search over HTTP, and the second of eight sources costs hardly more than the
  first. The wait is for the source.
- **Chromium is the bottleneck.** One search takes about 90 ms of work, and a source gets one page at a time. More clients
  wait longer, and nothing fails.
- **Plugins cost memory:** with 11 of them the server used 110 MiB more than in safe mode with none.
- **A Redis that hangs is worse than none:** half a second for each search, a quarter for reading and another for writing.

## Limits of this

- The source answers at once and is next door. Real searches mostly wait for the source and for its pace.
- The page for Chromium is small. Real ones take more time and memory; [exhausted memory](final-acceptance.md#matrix) is part of the acceptance.
- 25 minutes are not a week. A leak of a few MiB in an hour would not have been noticed.
- One run. Between runs, numbers differed by up to a fifth.

## On other hardware

For a mini PC with an Intel N5105, 16 GB and `amd64` Linux. It takes about 15 minutes. It needs Docker with Compose 2.24,
Node.js 26, pnpm 10, `openssl` and `skopeo`.

```sh
git checkout <commit> && pnpm install --frozen-lockfile && pnpm build
scripts/container-build.sh image.tar
skopeo copy oci-archive:image.tar docker-daemon:trickstarr:local
pnpm container:accept trickstarr:local acceptance.json
sudo node scripts/bench-container.mjs trickstarr:local benchmarks.json 1800
```

1. Stop everything else, and let the machine idle for five minutes. Plug it in, and note the setting of
   `/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor`, the kind of disk and the cooling.
2. Run the acceptance first. If only checks with a deadline fail, repeat them with `ACCEPTANCE_JOBS=1`.
3. `sudo` is only for emptying the cache of the disk before cold starts. Without it, `pageCacheDropped` is `false`.
   1800 is the length of the sustained load in seconds: long enough for a small case to get warm.
4. Add a column to the tables above, with commit and digest.

It is good enough if no search or resolution of the sustained load fails, the container stays below 1.5 GiB, stops within 10 seconds, and
is ready within 15 seconds after a cold start, which is what the health check allows. If Chromium is too
slow, set `scraper.browserContexts: 1`.

A limit of one processor (`BENCH_CPUS=1`) on a faster machine is **not** a substitute: it says nothing about
the memory, disk and heat of the other one.
