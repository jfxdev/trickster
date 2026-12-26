# Torznab

For applications that speak Torznab. Add an indexer of the type _Torznab_ (often called _Generic Torznab_ or
_Torznab Custom_) with:

- **URL:** `<public URL>/torznab`, and as API path `/api`. Some applications want both in one:
  `<public URL>/torznab/api`.
- **API key:** `TRICKSTARR_API_KEY`.

Set `TRICKSTARR_PUBLIC_URL` to the address **under which the application reaches Trickstarr**, because the links in the
results start with it. In a network of containers that may be `http://trickstarr:8080`. Without it, and without a
fixed address to listen on, searches fail with an error that says so. Addresses are never guessed from a request.

**Prowlarr, Sonarr and Radarr accept the indexer only if it has something to show for a search without a title.** They
ask for new releases, which no provider can be asked for. So name something that your sources are certain to have:

```yaml
torznab:
  feed: # up to three titles for each category
    movie: [Title of a movie]
    series: [Title of a series]
```

Sonarr needs a title under `series`, Radarr one under `movie`, and Prowlarr either. Without the setting they refuse the
indexer and show that `torznab.feed` is missing. See [New releases](#new-releases) for what it does and does not do.

## Functions

| `t`        | Categories | Parameters                                                       |
| ---------- | ---------- | ---------------------------------------------------------------- |
| `caps`     |            |                                                                  |
| `search`   | all        | `q`, `cat`, `offset`, `limit`                                    |
| `tvsearch` | TV         | the same and `season` (`1`, `S01`), `ep` (`2`, `E02`) and `year` |
| `movie`    | movies     | the same and `year`                                              |

A **year at the end of `q`** is searched in both ways if movies are searched and `year` is missing: `Some Title 2021` finds
`Some Title` of 2021, and what a source finds for the whole text. Radarr writes the year there. For series the text
stays as it is.

`caps` lists only what an enabled provider can do. Whether a source filters by season or year itself depends on its
provider; results that state another season, episode or year are left out either way.

| Category                   | Number           | Remark                                                                   |
| -------------------------- | ---------------- | ------------------------------------------------------------------------ |
| Movies                     | 2000             | Subcategories stand for qualities. They are accepted and mean all movies |
| TV                         | 5000             | As with movies                                                           |
| Console, PC, PC/Games      | 1000, 4000, 4050 | By the platform a source states                                          |
| Games, platform not stated | 100000           | Torznab has no category for them. Found under the others, too            |

## Results

- **`guid`** stays the same for a release, unlike the link. It is not a link itself. Changing the API key changes all
  of them ([ADR 017](adr/017-release-identity.md)).
- **`pubDate`** is the release date if the source states one, else the time of the answer. Clients refuse an entry
  without a date, so **the age that an application shows can be wrong**.
- **`size`** and **`seeders`** are missing if unknown. `enclosure` has the length 0 then, because RSS requires one.
- **`infohash`** is stated only after this server has computed it from torrent metadata, not when a source merely
  claims it.
- Also `season`, `episode`, `year`, `imdb`, `imdbid`, `tmdbid`, `language` and `genre`, if known.

Everything else, such as alternatives, provenance and the reasons of the ranking, is only in the [REST API](api.md).

## Links

A link leads back to Trickstarr, which asks the provider when it is opened: the answer is a file with torrent metadata
or a redirect to a magnet link. Trickstarr never fetches the content.

**Links contain no API key, but work without one:** a signature replaces it for this one release until the link
expires, by default after 24 hours. Treat them like a password for that time. They end when the API key is changed.

A torrent file or magnet link is untrusted, and so are the trackers in it. That it was checked says that it is well
formed and which torrent it is, not that its content is safe or authentic.

## Limits

- **No real list of new releases.** See [below](#new-releases).
- **No search by IMDb, TMDB or TVDB numbers.** They are not advertised, and ignored beside `q`. Alone they are an
  error, as are a season or episode without `q`. The applications then search by title, so they can mix up works
  with the same one. Radarr adds the year, Sonarr does not. IMDb and TMDB numbers **in results** are passed on if the
  source states them; there is no place for a TVDB number in the metadata yet.
- **No daily episodes** (`season=2024&ep=05/13`).
- **`offset` goes no further than `search.maxResults`** (500 by default). Beyond that the feed is empty. The total is
  stated only if it is known.
- **`limit` is at most 100.** Greater ones count as 100.
- **At most ten searches for one request.** With providers of very small pages a feed can be shorter than `limit`
  although there is more.
- A feed has what was found in time. If no provider could answer, it is an error and not an empty feed.
- No JSON (`o=json`), and no functions for music, books or details.

## New releases

A request without `q` gets what the titles in `torznab.feed` find, each release once. **It is a search for the same
titles again and again, not a list of what is new.** The automatic check of Sonarr and Radarr (_RSS Sync_) therefore
notices new releases of these titles only. For everything else use their searches.

- A category without a title has an empty feed. With no title at all the answer is error 203 with the HTTP status 200,
  because the applications show the text of an error only with that status.
- Each check costs one search for each title. The answers are cached like those of other searches.
- Choose titles that will still be there in a year. If a source has nothing for them any more, the applications report
  the indexer as broken the next time they test it.

A list of what is new needs providers that can be asked for one, and thus a change of the SDK.

## Tested applications

[`scripts/interop.mjs`](../scripts/interop.mjs) runs the real applications against two invented sources, without access
to the internet. CI runs it when the server or the SDK changes.

| Checked on 2026-12-25                                                | Prowlarr 3.2.1.5871 | Sonarr 4.0.20.3014                 | Radarr 7.1.2.11103            |
| -------------------------------------------------------------------- | ------------------- | ---------------------------------- | ----------------------------- |
| Refuses a server without `torznab.feed`, and says why                | Yes                 | Yes                                | Yes                           |
| Registration, capabilities and categories                            | Yes                 | Yes                                | Yes                           |
| The operator password as API key is refused                          | Yes                 | Yes                                | Yes                           |
| Searches                                                             | `search`            | `tvsearch` with season and episode | `search` with the year in `q` |
| Several pages with `offset`                                          |                     | Yes, 130 releases                  |                               |
| Torrent metadata arrives unchanged, magnet links with the right hash | Yes                 | Yes                                | Yes                           |
| RSS sync takes a release of a title in the feed                      |                     | Yes                                | Yes                           |
| Given the indexer by Prowlarr                                        |                     | Yes                                | Yes                           |

Also checked: GUIDs stay the same after a restart with a new version of the provider while old links end with 410, a
forged `Host` header changes nothing, and neither the log nor the XML contain the API key, the password, a passkey of a
tracker or a reference of a provider. The log contains no signed link either.

**Not tested:** other versions, other applications, transfers by a real download client (the test saves the files to a
folder), daily episodes and anime, and searches that Prowlarr offers for one category.

**With TLS,** the [acceptance of the image](final-acceptance.md) registers the same three behind nginx, and searches and downloads
through Prowlarr. An application must trust the certificate. For one of your own authority, the images of LinuxServer take a
file with all authorities in `SSL_CERT_FILE`.

## Errors

`<error code="…" description="…"/>`, with the HTTP status of the [REST API](api.md#errors). The only error with status 200 is
the one for a missing `torznab.feed`.

| Code     | Meaning                                                            |
| -------- | ------------------------------------------------------------------ |
| 100      | Wrong API key or signature                                         |
| 200, 201 | A parameter is missing or wrong                                    |
| 202, 203 | No such function, no enabled provider for it, or no `torznab.feed` |
| 300      | The release is gone, or its link has expired                       |
| 500      | Too many requests or wrong keys. See `Retry-After`                 |
| 900      | Anything else, such as a source that fails                         |
