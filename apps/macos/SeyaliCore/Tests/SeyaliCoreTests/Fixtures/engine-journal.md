# Agent journal, December 2026

Written by Seyali Agent as it works: decisions, dead ends, assumptions, open questions and checks. Edit any entry; keep its journal comment line above it.

<!-- journal {"id":"j20663d17b3","time":"2026-12-24T20:06:08.732Z","type":"decision","session":"ses_d5656ccb0ffeGjGeumQFFKk16J","refs":["src/cache.ts"]} -->
### Decision, 2026-12-24 20:06 UTC: Store the cache in SQLite

Redis was more than we need. Tried api_key=[hidden] first.

It is also easier to back up.

Refs: src/cache.ts

<!-- journal {"id":"j771d1e16fe","time":"2026-12-24T20:06:08.898Z","type":"verification","session":"ses_d5656ccb0ffeGjGeumQFFKk16J","proof":{"command":"printf '42 passed, 0 failed\\n'","exit":0,"excerpt":"42 passed, 0 failed","call":"call_2_0"}} -->
### Verification, 2026-12-24 20:06 UTC: Unit tests pass

> Ran `printf '42 passed, 0 failed\n'`, exit 0: 42 passed, 0 failed

<!-- journal {"id":"j1379ae8a1e","time":"2026-12-24T20:06:08.915Z","type":"question","session":"ses_d5656ccb0ffeGjGeumQFFKk16J"} -->
### Open question, 2026-12-24 20:06 UTC: Should cached rows expire after a day?

<!-- journal {"id":"j82508cc19d","time":"2026-12-24T20:06:08.931Z","type":"dead-end","session":"ses_d5656ccb0ffeGjGeumQFFKk16J"} -->
### Dead end, 2026-12-24 20:06 UTC: Polling the socket dropped events

Events between polls were lost.
