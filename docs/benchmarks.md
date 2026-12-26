# Benchmarks

**These numbers come from a virtual server and not from an Intel N5105.** One of those was not available.
[Below](#on-other-hardware) is how to measure one. No number here is a promise.

## Setup

|           |                                                                                                                   |
| --------- | ----------------------------------------------------------------------------------------------------------------- |
| Machine   | 4 virtual CPUs of an Intel Xeon at 2.30 GHz, 16 GB of memory, Ubuntu 24.04, kernel 6.18, Docker 29.10.2           |
| Container | `docker/compose.yaml` unchanged: 2 CPUs, 2 GiB without swap, 512 processes, read-only                             |
| Image     | The [release candidate](final-acceptance.md#the-release-candidate), 2026-12-26, with Debian's Chromium 156        |
| Plugins   | 11, except where it says otherwise                                                                                |
| Source    | Synthetic, over TLS, on the same machine. A page of 20 releases; for searches over HTTP after 20 ms               |
| Clients   | On the same machine. They share its processors, but not the 2 of the container                                    |
| Settings  | Paces that do not hold the measurement up: 10 requests per second and source, 50 in total. The defaults are lower |

[`scripts/bench-container.mjs`](../scripts/bench-container.mjs) did it, and [the raw results](evidence/benchmarks.json) are kept.
_n_ is the number of measurements. p95 needs at least 20 of them, p99 at least 100.

## Results

| Starts and stops, in ms                        | n   | p50   | p95   | p99 | Most  |
| ---------------------------------------------- | --- | ----- | ----- | --- | ----- |
| Cold start: new container, files not in memory | 6   | 3,198 |       |     | 3,646 |
| Warm start: same container                     | 20  | 3,083 | 3,229 |     | 3,303 |
| Start in safe mode                             | 10  | 1,730 |       |     | 2,076 |
| Stop, idle                                     | 20  | 325   | 368   |     | 383   |
| Stop and start that activate the only plugin   | 10  | 2,745 |       |     | 3,079 |

| Requests, one at a time, in ms       | n   | p50  | p95 | p99  | Most |
| ------------------------------------ | --- | ---- | --- | ---- | ---- |
| Search over HTTP, source needs 20    | 300 | 32   | 35  | 38   | 41   |
| Search of 8 sources at once, 20 each | 150 | 44   | 50  | 54   | 60   |
| Search with Chromium                 | 100 | 127  | 140 | 169  | 222  |
| The same search again, from memory   | 500 | 3.78 | 4.6 | 5.64 | 20   |
| The same, from Redis                 | 200 | 4.08 | 5.8 | 6.92 | 18   |
| Resolve and check torrent metadata   | 100 | 13   | 15  | 43   | 46   |
| Resolve and check a magnet link      | 100 | 8.72 | 10  | 14   | 18   |
| Search over HTTP with Redis          | 60  | 33   | 35  |      | 39   |
| … while Redis hangs                  | 60  | 535  | 538 |      | 548  |
| … after Redis was killed             | 60  | 32   | 34  |      | 36   |
| Install a plugin of 132 KiB          | 20  | 26   | 67  |      | 102  |
| Remove it                            | 19  | 13   |     |      | 33   |

Not in the table, because each happens once: the first search with Chromium, which has to start, took 415 ms. Stopping
during a search of two seconds took 2,008 ms, because the search was finished first. Enabling a plugin took 18 ms.

| Five minutes of everything at once, in ms | n     | p50 | p95 | p99 | Most |
| ----------------------------------------- | ----- | --- | --- | --- | ---- |
| Search of 8 sources, one client           | 739   | 70  | 84  | 148 | 204  |
| Search with Chromium, two clients         | 1,212 | 487 | 633 | 699 | 769  |
| From memory, one client                   | 2,882 | 3.8 | 10  | 119 | 272  |
| Resolve, one client                       | 297   | 234 | 377 | 415 | 428  |

No request failed. The container used 1.09 of its 2 processors and at most 82 of its 512 processes and threads. Four clients that search
with Chromium without a pause get 6.56 searches in a second, with 468 ms at p50 and 1.4 processors.

| Memory                           | Server  | Container |
| -------------------------------- | ------- | --------- |
| Idle, safe mode, no plugin       | 289 MiB | 245 MiB   |
| Idle, 11 plugins, no browser yet | 393 MiB | 349 MiB   |
| Idle, browser open               | 351 MiB | 445 MiB   |
| Most during the five minutes     |         | 485 MiB   |

**Memory does not keep growing.** The same load without the resolutions for 25 minutes ([minute by minute](evidence/soak.json)), on an earlier image with Google's Chromium 161. Its server
differs only in the repair of plugins and in how it knows its version: 25,000 requests, none failed. The
cache reached its limit after seven minutes. From then on the server had between 423 and 441 MiB, 432 MiB on average in minutes 8 to 15 and
435 MiB in minutes 17 to 24. The other rows ran while the cache was still filling.

The server is resident memory (RSS), with pages shared with others. The container is without the file cache, as `docker stats` shows it. That
cache counts for the limit as well, but the kernel gives it up when memory gets short.

## What follows

- **It fits into the limits** of `docker/compose.yaml` on this machine: a quarter of the memory and about half of the processors
  under the load above.
- **Trickstarr itself adds about 12 ms** to a search over HTTP, and the second of eight sources costs hardly more than the
  first. The wait is for the source.
- **Chromium is the bottleneck.** One search takes about 130 ms of work, and a source gets one page at a time. More clients
  wait longer, and nothing fails.
- **Plugins cost memory:** with 11 of them the server used 104 MiB more than in safe mode with none.
- **A Redis that hangs is worse than none:** half a second for each search, a quarter for reading and another for writing.

## Limits of this

- The source answers at once and is next door. Real searches mostly wait for the source and for its pace.
- The page for Chromium is small. Real ones take more time and memory; [exhausted memory](final-acceptance.md#matrix) is part of the acceptance.
- 25 minutes are not a week. A leak of a few MiB in an hour would not have been noticed.
- One run. Between runs on the same day, numbers differed by up to a fifth, and short ones by more.
- An earlier image had Google's Chromium 161, and a search with it took 90 ms at p50. In that run searches from memory were faster, too, and they
  need no browser. So the difference is not only that of the browsers.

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
