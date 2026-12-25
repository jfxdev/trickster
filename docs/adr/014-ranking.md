# ADR 014: ranking and metadata enrichment

Status: accepted (issue #15)

## Context

The merge of ADR 004 takes turns between providers. That is fair, but a good match can end up below bad
ones. An order by relevance must not undo what the merge and the cursor guarantee: every provider gets its
share, no source is crawled, and no release is lost or returned twice.

## Decision

The application owns a port, [`Ranker`](../../apps/server/src/application/ranking/ranker.ts), and one
implementation, a weighted mean. It is a function of the request, the releases and its configuration: no
network, clock, randomness or knowledge of particular providers.

### Page-local

**Ranking orders one page. It does not decide what is on the page.** The merge fills a page as before, and the
ranker then sorts it. The candidate window is the page: 25 releases by default, 100 at most.

- Each provider keeps its share of every page, whatever its priority or scores.
- Ranking causes no provider call and buffers nothing. What a search may cost does not change.
- A cursor means what it did before. It continues after the merge, not after the last ranked release.
- **The order is not global.** The second page can have a better match than the first, and nothing is known
  about pages not fetched yet. A larger `pageSize` gives a larger window.

### Score

The score is the weighted mean of the signals that apply to the request, from 0 to 1000. Each signal is
between 0 and 1. A release that does not say counts as ½: worse than a match, better than a mismatch. Equal
scores keep the order of the merge: turns, then priority, then ID.

| Signal         | Weight | Applies                     | Value                                                                                           |
| -------------- | -----: | --------------------------- | ----------------------------------------------------------------------------------------------- |
| `title`        |    100 | always                      | 1 same as the title, 0.95 same as an alias, up to 0.8 similar. The best one counts, not the sum |
| `year`         |     25 | year requested              | 1 same, 0.4 one year off, 0.2 two, else 0                                                       |
| `language`     |     25 | language requested          | 1 same tag, 0.8 compatible (`pt` for `pt-BR`), else 0. Unknown if a label is no language tag    |
| `episode`      |     40 | season or episode           | One signal for both: 0 if either differs, 1 if all are confirmed, 0.75 if one is                |
| `platform`     |     25 | game, preference            | 1 same label, 0.75 more specific than asked, unknown if less specific, else 0                   |
| `edition`      |     10 | movie or game, preference   | As `platform`                                                                                   |
| `quality`      |     10 | movie or series, preference | As `platform`                                                                                   |
| `availability` |      4 | always                      | 0 for no seeders, then 0.6 to 1 by the number of digits. Not reported is unknown                |
| `priority`     |      3 | always                      | The configured priority, from -100 to 100                                                       |
| `completeness` |      2 | always                      | Share of descriptive fields present, without those another signal already judges                |

- **Title before popularity.** The last three weigh 9 together. The same title or alias is worth at least 15
  more than a similar title, so they never lift a similar title above it. What the user asked for can: with a
  requested year, a similar title of that year beats the same title of a clearly different year.
- **Bounds.** Weights are whole numbers. `title` takes 50 to 100, the last three at most 15, the others at most
  50 and 0 turns one off. So in any configuration an exact title beats an unrelated one that does equally well by
  what was requested.
- **Explained.** Every item has `relevance`: its score and the value of each signal, `null` for unknown.
  Scores of different searches are not comparable.

### Filters, preferences and category

Filters stay what they were: a release known not to match is left out before ranking (ADR 004), however
good its title is. A provider that claims to filter by itself is trusted, so what it returns against its claim
stays and moves down. The category is a hard constraint of the executor and therefore no signal.

The SDK query has no platform, edition or quality. They are `preferences` of the application's search request,
which only affect the order, are not sent to providers and need no SDK change. A strict platform filter would be
a new search field and an SDK change.

### Identity

The ranker does not read the info hash. A source's claim is no evidence of what a release is, nor that it equals
another. It also does not see `alternatives`: a score judges the one description it stands next to, so it does
not depend on how the collector groups releases (#4, #5).

### Titles

For comparison only, titles are case folded, decomposed (NFKD), freed of apostrophes and punctuation, and split
into words. Names in results keep their spelling.

- Accents are ignored on Latin and Greek letters only. Elsewhere such marks make other letters or are vowels.
- "Lighthouse, The" equals "The Lighthouse", for English and Portuguese articles.
- Similarity is the better of two measures: shared words, without common English and Portuguese function words,
  and shared pairs of letters. The second one sees through typing errors and works without spaces.
- Translations are different titles. Only an alias in the query connects them. `II` is not `2`.
- Similarity looks at 32 words and 200 letters of a title. Equality looks at all of it.

### Cursors

The binding of the cursor (ADR 005) now also covers the ranker's version and weights, the preferences and the
priority of each provider. After a change of any of them a cursor yields `CURSOR_MISMATCH`. Its positions would
still be valid, but the pages would be ordered by different rules. Cursors issued before this change are refused
in the same way.

### Metadata enrichment

[`MetadataProvider`](../../apps/server/src/application/metadata/metadata-provider.ts) is a port for services that
know about works. It is separate from the providers of releases and their SDK. **None is included, none can be
configured, and searching and ranking do not call it.** `enrich` defines how one would be used:

- It receives the category, name, date and recommended attributes. Not the source, the reference or the hash.
- **The release always wins**, whatever the provenance of its value. Only gaps are filled. Each filled value is
  listed with its provenance, and each differing one is listed as a conflict and not used. The release itself is
  not changed.
- The answer is untrusted: it is validated like a release, and used whole or not at all.
- It ends at the deadline or on cancellation even if the service ignores both. Every failure is typed and leaves
  the metadata of the release.

Whoever adds a service has to decide where it runs within the time of a search, how it is cached and rate
limited, and whether filled values may affect the score.

## Alternatives

- **A larger window than the page** ranks better for small pages. It has to fetch more from every source, and
  the cursor would have to describe a partly used window, whose order changes when a source does. A client can
  ask for a larger page instead.
- **Ranking within the merge** (the best of the providers' next releases) lets a source with many good titles
  crowd out the others.
- **Leaving unknown signals out of the mean** rewards a release for saying nothing.
- **Edit distance** is quadratic in the length of titles from untrusted sources.
- **Adding platform to the SDK query** would turn a preference into a contract every provider sees.
- **Letting a more trusted service overwrite a release** hides who said what.

## Consequences

- With equal relevance a higher priority comes first on the page. It still gets no larger share of it.
- 256 bytes per requested item are reserved in the 4 MiB of a response (ADR 004).
- Numbers of seeders are claims. A false one can win at most among similarly good titles.
- Letters that are not composed, such as `ø` and `ł`, do not equal `o` and `l`.
- The weights are judgement, tested with synthetic releases. They have not been tuned on real searches.

`pnpm bench:ranking` ranks synthetic releases. Medians of 60 runs on 4 virtual CPUs with Node.js 22:

| Releases                                         | Median | Slowest |
| ------------------------------------------------ | -----: | ------: |
| 25                                               | 0.6 ms |    3 ms |
| 100, the most a search ranks                     |   2 ms |    4 ms |
| 100 with missing or malformed metadata           |   1 ms |    5 ms |
| 100 hostile ones, longest query with ten aliases |  31 ms |   51 ms |
| 2000, for comparison                             |  55 ms |  107 ms |

This time is synchronous. Ranking 100 complete releases allocates about 2 MiB, hostile ones about 7 MiB.
