# Torznab

For applications that speak Torznab. Add an indexer of the type _Torznab_ (often called _Generic Torznab_ or
_Torznab Custom_) with:

- **URL:** `<public URL>/torznab`, and as API path `/api`. Some applications want both in one:
  `<public URL>/torznab/api`.
- **API key:** `TRICKSTER_API_KEY`.

Set `TRICKSTER_PUBLIC_URL` to the address **under which the application reaches Trickster**, because the links in the
results start with it. In a network of containers that may be `http://trickster:8080`. Without it, and without a
fixed address to listen on, searches fail with an error that says so. Addresses are never guessed from a request.

## Functions

| `t`        | Categories | Parameters                                                       |
| ---------- | ---------- | ---------------------------------------------------------------- |
| `caps`     |            |                                                                  |
| `search`   | all        | `q`, `cat`, `offset`, `limit`                                    |
| `tvsearch` | TV         | the same and `season` (`1`, `S01`), `ep` (`2`, `E02`) and `year` |
| `movie`    | movies     | the same and `year`                                              |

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

A link leads back to Trickster, which asks the provider when it is opened: the answer is a file with torrent metadata
or a redirect to a magnet link. Trickster never fetches the content.

**Links contain no API key, but work without one:** a signature replaces it for this one release until the link
expires, by default after 24 hours. Treat them like a password for that time. They end when the API key is changed.

A torrent file or magnet link is untrusted, and so are the trackers in it. That it was checked says that it is well
formed and which torrent it is, not that its content is safe or authentic.

## Limits

- **No list of new releases.** A request without `q` gets an empty feed, because no provider can be asked for what is
  new. Automatic checks for new releases therefore find nothing, and an application may complain about an empty
  answer when it tests the indexer. Use it for searches.
- **No search by IMDb, TMDB or TVDB numbers.** They are not advertised, and ignored beside `q`. Alone they are an
  error, as are a season or episode without `q`.
- **No daily episodes** (`season=2024&ep=05/13`).
- **`offset` goes no further than `search.maxResults`** (500 by default). Beyond that the feed is empty. The total is
  stated only if it is known.
- **`limit` is at most 100.** Greater ones count as 100.
- **At most ten searches for one request.** With providers of very small pages a feed can be shorter than `limit`
  although there is more.
- A feed has what was found in time. If no provider could answer, it is an error and not an empty feed.
- No JSON (`o=json`), and no functions for music, books or details.

**Tested** with requests written after the public description of the protocol, and with a strict XML parser. **Not
tested** with the applications themselves.

## Errors

`<error code="…" description="…"/>`, with the HTTP status of the [REST API](api.md#errors) and not always 200.

| Code     | Meaning                                            |
| -------- | -------------------------------------------------- |
| 100      | Wrong API key or signature                         |
| 200, 201 | A parameter is missing or wrong                    |
| 202, 203 | No such function, or no enabled provider for it    |
| 300      | The release is gone, or its link has expired       |
| 500      | Too many requests or wrong keys. See `Retry-After` |
| 900      | Anything else, such as a source that fails         |
