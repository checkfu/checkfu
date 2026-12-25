# A memory store says how many memories it holds

A memory store holds at most 1000 memories, but nothing told how full it was before a write was refused. `memory_count` on a memory store now gives the number, in every answer that returns a store and in `GET /v1/memory_stores`. A create repeated with the same `Idempotency-Key` answers `0`, however many the store holds. A client that reads an older server finds the field missing.

Config changes: none.
