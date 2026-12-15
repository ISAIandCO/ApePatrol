# MaxPatrol SIEM compatibility

The DOM adapter uses 27.3 fixtures. Event search follows the API available at the configured origin, independently of the UI version. On 27.6.40521 the native UI was observed using v3. A generic v2 HTTP 400 does not establish that v2 was removed or identify which field was rejected.

## Event search in 3.4.31

The first real search uses v3. No probe or count request is sent. A missing route (404, 405, 410, 501) or an explicit JSON code `UnsupportedApiVersion` on 400 allows one attempt with the other contract. The code check is defensive and has only been simulated. A 404 or 410 for a continuation token can mean it expired and does not trigger a switch. Plain BadRequest, invalid PDQL, authentication, rate limiting, network failures, timeouts and malformed pages do not trigger version selection. The client remembers the version after a valid page and forgets it on cache reset or reload. Concurrent initial searches share the decision.

| Property | v3 | v2 |
|---|---|---|
| POST | `/api/events/v3/events` | `/api/events/v2/events` |
| JSON filter | `filter(normalized = true) \| select(time, event_src.host) \| sort(time asc)` | object with `where`, `select`, `orderBy` and empty grouping options |
| Time | `timeFrom`, `timeTo` in Unix seconds | same |
| Query | `offset`, `limit`, `noCount=true`, optional next-page `token` | `limit`, `offset` |
| Response | `events`, possible `errors`, `token`, `totalCount` | `events` |
| Authentication | Firefox session, credentialed background XHR | same |

The 27.6.40521 browser capture confirms the slashless POST, query order, `x-request-initiator: siem`, JSON content type and a string pipeline ending in `sort(time desc)`. Tests use a shortened projection and synthetic values. The graph retains its own time window and ascending order. Standard process IDs and msgid use quoted text on v3. Without metadata, the graph omits `event_src.os` and `event_src.product`, absent from the capture. A capture of a successful request alone cannot identify which difference triggered HTTP 400.

The v3 token is optional. Only a full page can seed the next offset for an identical body. The client keeps up to eight continuations in memory and ignores tokens older than one minute. Counts can be absent, so the existing ApeShareCore graph pager stops at a short page or its configured bounds. Both versions still accept a legacy array. Invalid event rows and nonempty errors are surfaced.

The adapter forwards the existing search scope fields on both paths. No fallback removes the scope. Check selected sources, group IDs and multiple sort keys on the target installation. The public examples cover default searches and do not establish deployment-specific scope semantics.

### Contract references and live checks

- [PT field types](https://help.ptsecurity.com/en-US/projects/siem/8.2/help/2203906443), [quoted Windows msgid example](https://github.com/Security-Experts-Community/mp-events-monitor/blob/2bc2facb0fbef32b500534804610a6a41894e9d3/tests/test_events_diagnostics.py#L67-L68), [Core error envelope in filter validation](https://github.com/GenRockeR/mpsiemlib/blob/a0d9ac2ff9a1c7e503039a6ea41ae3ed605604fc/mpsiemlib/modules/Filters.py#L618-L684). These are supporting examples, not a guarantee of how every event-search installation validates filters.
- [mpsiemlib 1.7.0 for 26.0–27.6.x](https://github.com/GenRockeR/mpsiemlib/blob/v1.7.0/CHANGELOG.md), [both POST bodies and pagination](https://github.com/GenRockeR/mpsiemlib/blob/v1.7.0/mpsiemlib/modules/EventsAPI.py#L206-L400), [SDK test examples](https://github.com/GenRockeR/mpsiemlib/blob/v1.7.0/tests/unit_events_api.py#L100-L151).
- [PDQL filter and sort stages](https://github.com/sb0rka/ir/blob/0520934bf5d3679869913d10ebafaaec32cacd43/apps/gateway/internal/adapters/proxy/maxpatrol/correlations.go), [v3 response example from a later installation](https://github.com/wowcrise54/iris-web-utmn/blob/46b5d81630a967b183fad608b3443c80da5382c4/docs/maxpatrol-api-28-research.md).
- [Positive Technologies 27.6 release announcement](https://ptsecurity.com/about/news/maxpatrol-siem-27-6-improved-analytical-tools-and-double-acceleration-of-maxpatrol-bad/) describes product changes without specifying a v2 shutdown.

The extension tests use synthetic responses. On a live instance, compare the same host and time interval in the native UI and the graph, check offsets 0 and 250 and operations at 0 and 25, then repeat with selected sources. Verify that a bad predicate generates one error and no broader search. On a v2-only instance, verify that subsequent searches go directly to v2.

## Endpoint inventory

| Method | Path | Feature | Access | Fallback |
|---|---|---|---|---|
| GET | `/api/events/v2/events_metadata` | taxonomy/capability | read | feature hidden |
| POST | `/api/events/v3/events?offset=&limit=&noCount=true` | event/process search | read | v2 on unavailable route |
| POST | `/api/events/v2/events?limit=&offset=` | legacy event/process search | read | v3 on unavailable route |
| POST | `/api/events/v2/events/count_distinct_field_values` | grouped investigation | read | feature hidden |
| GET | `/api/tenants/v2/menu` | registered apps/KB/EDR hints | read | no app link |
| GET | `/api/events/v2/table_lists` | Table Lists/IOC mapping | read | tools disabled |
| GET | `/api/account/userinfo` | current user/IOC description | read | IOC feature disabled |
| GET | `/api/siem/v2/rules/correlation/{name}` | correlation metadata | read | native UI only |
| GET | `/api/v2/events/filters_hierarchy` | filter capability | read | local query links |
| GET | `/api/v3/events/filters/{id}` | saved filter | read | unavailable |
| POST | `/api/assets_temporal_readmodel/v1/assets_grid` | assets | read | event fields only |
| POST | `/api/whitelists/{token}/insert` | Table List add / IOC | write | native workflow preserved |
| POST | `/api/whitelists/{token}/remove` | Table List remove | write | unavailable |

Calls use an authenticated background XHR so Firefox does not bind long-running searches to the SIEM page lifecycle. Process search uses the documented `limit`/`offset` pair in bounded seed/expansion ranges; each page is read-only, cancellable and deduplicated before graph rebuild. The generic proxy accepts only declared read method/path pairs from a configured SIEM tab and always resolves them against that tab's exact origin. `/api/whitelists/{token}/insert|remove` are excluded from that generic route set and available only through specialized confirmed actions which reload Table List metadata and verify the token. Calls check UTF-8 body size and HTTP status; cross-origin redirects are rejected, 401/403 are not retried, 404 becomes `unsupported` with the event search exception above, and timeouts, invalid JSON and network errors are distinct. Cached metadata is cleared after relevant live settings changes.

## Native overlap

- native correlation description: ApePatrol does not add a second description;
- native PDQL/event action menu: ApePatrol skips that field;
- native autocomplete: the adapter detects it; 3.0 does not overlay a second autocomplete;
- EDR integration: optional disable works by hiding detected UI, not suppressing requests.

## Verification status

DOM adapter behaviour is covered by sanitised fixtures. API payloads and security boundaries are unit/build tested. A real MP SIEM 27.3 deployment is intentionally not emulated in CI; every row in `MANUAL_TESTS.md` must be completed before the first signed release. Mutating incident actions are not implemented until a real 27.3 API/semantics check is recorded.
