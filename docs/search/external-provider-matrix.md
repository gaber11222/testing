# FIELDER external music search: source and compliance matrix

This document describes the live-search design in the isolated Cloudflare Worker preview. It is not a claim that every song in every territory is indexed.

## Search architecture

- Search responses are requested live from providers. FIELDER does not download provider catalogues or save search responses as permanent catalogue records.
- Identical in-flight requests are coalesced in Worker memory only while those requests are running. No search result is written to D1, a static JSON catalogue, or a durable cache.
- The fast page response uses Apple Search. Slower providers are queried separately and appended through Server-Sent Events (SSE). The UI displays provider availability and distinguishes zero matches from a provider outage.
- Results are ranked by normalized title, artist credit, aliases supplied by the source, and requested version markers. Arabic diacritics and common alef/yaa/taa marbuta variants are normalized for matching; original source spelling is retained for display.
- Cross-source merging requires a shared identifier (ISRC / MusicBrainz ID) or a sufficiently strong title + artist + version + duration match. Artist names alone are not a merge key. Live, remix, cover, acoustic, demo, remaster, radio edit, and similar versions remain separate when identified.
- A Wikidata musical work is not presented as a confirmed recording. Internet Archive entries are displayed only as archival references, not as official songs or albums.
- There is no audio playback, streaming proxy, audio download, preview, or lyrics feature.

## Provider matrix

| Provider | Current use | Limits / terms to observe | Failure behaviour |
|---|---|---|---|
| Apple iTunes Search API | Main fast search for songs, albums and artists; ID / UPC lookup for item details. English text uses the US storefront; Arabic text uses the Egypt storefront. | Apple's documentation says the Search API is limited to approximately 20 calls per minute (subject to change). Promotional artwork is only for promoting the corresponding store content; use a store badge and link proximate to the artwork. Apple describes artworkUrl100 as 100×100, so FIELDER requests the larger documented image variant where the URL supports it. | A per-isolate queue spaces requests; 429 / 503 responses trigger a cooldown using Retry-After when present. Other providers remain independent. |
| MusicBrainz | Recording, artist and release-group search; exact entity lookup; one MB search request per search. It is also used as a source of cross-provider IDs. | The API is free for non-commercial use, has no API key requirement, needs a meaningful User-Agent, and requires no more than one request per second. Commercial usage requires a commercial plan or agreement. Core database license and supplementary-data licenses are not identical; review the current licensing page before commercial use. A Worker-origin 503 may be a rate limit or service protection response. | One request is queued per Worker isolate, and repeated 403 / 429 / 5xx failures open a cooldown. Apple / Wikidata / Audius continue; a clicked item uses identifier-based Wikidata / exact Apple / exact Audius fallback where possible. The per-isolate queue is not a global cross-isolate rate limiter. |
| Wikidata | Arabic / English entity search, aliases, artist / performer links, and MBID cross-references. Musical works are kept separate from individual recordings. | Wikidata structured data is CC0. Use the official Action API and query service responsibly, keep batches small, use a descriptive User-Agent, and respect 429 / Retry-After. Entity type and statements must be inspected; search labels alone do not prove a song recording. | Requests are serialized at no more than one per second per Worker isolate, 429 / 503 causes a Retry-After cooldown, and an outage is shown as a provider status rather than taking down other search results. Wikimedia recommends sequential requests, low concurrency, a meaningful User-Agent and following Retry-After. |
| Audius | Read-only search for tracks and artist/user profiles; artwork / metadata can be supplied by the source. No Audius audio/stream URLs are used. | Official documentation says most read-only endpoints work without credentials; API keys provide higher limits. A published free API plan lists 10 requests/second and 500,000 requests/month. Plan terms and limits may change. Treat metadata/artwork as source-supplied, not a verified universal catalogue. | Bounded per-request timeout. Failure is reported independently; results from other sources remain visible. |
| Internet Archive | Metadata-only search of audio items as a supplemental archive discovery path. | An archive item may be a concert, broadcast, interview, album upload, or other archival object. Its presence does not prove that it is an official single recording or that artwork/content can be reused. FIELDER does not request or play audio files. | Always shown in a separate archival-reference group; never promoted into a confirmed song identity. |
| Openverse | Not enabled in the music identity search. Potential future use is limited to artwork discovery. | The API is openly accessible subject to rate limits and its Terms of Service. It prohibits scraping. Openverse does not guarantee each work's license or the generated attribution; each asset must be independently verified and attributed. It is not a commercial music catalogue and is not evidence that a track exists. | Not queried in the current release. Do not use an Openverse image unless an asset's license, source, and attribution have been checked. |

## Sources

- MusicBrainz API and commercial-use FAQ: https://musicbrainz.org/doc/MusicBrainz_API
- MusicBrainz rate limiting: https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting
- MusicBrainz data licenses: https://musicbrainz.org/doc/About/Data_License
- Apple iTunes Search API and promotional-asset terms: https://performance-partners.apple.com/search-api
- Wikidata data access: https://www.wikidata.org/wiki/Wikidata:Data_access
- Wikidata API etiquette / limits: https://www.wikidata.org/wiki/Wikidata:Creating_a_bot#Requesting_data
- Audius API reference and plans: https://docs.audius.co/api/ and https://docs.audius.co/sdk/
- Internet Archive Advanced Search: https://archive.org/help/aboutsearch.htm
- Openverse API Terms of Service: https://docs.openverse.org/terms_of_service
- Openverse license-verification note: https://openverse.org/about

## Remaining limitations

1. MusicBrainz sometimes returns 503 from Cloudflare Worker egress even when an interactive client can reach it. The result is a provider outage, not proof that the recording does not exist.
2. Apple is a storefront-specific catalogue. Switching between Egypt and US improves coverage but does not represent every country or territory.
3. Audius has strong independent / user-uploaded coverage but is not a universal rights-cleared catalogue.
4. Wikidata is structured reference data, not a comprehensive recording database. Some entries are works, not recordings; some performer/artist relations are missing.
5. Internet Archive discovery can find archival items that are not official commercial releases.
6. Some records have no licensed or valid cover image. FIELDER displays a branded placeholder in that case, rather than fabricating an album cover.
7. If FIELDER becomes commercial, review MusicBrainz commercial-use permission and all provider terms again before monetization.
