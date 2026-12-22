# Repository garbage collection

Run `bun run bench --repo-gc 2048` from the repository root. An optional positive integer of at least two sets the shared history length. Each invocation builds two identical SQLite files from scratch and checks both results. One trial reopens SQLite before collection and the other uses the connection that wrote the fixture. Reopening drops the SQLite connection cache. The OS file cache can remain warm.

The history keeps two live forks, a shared file, one pending fork revision and an uncommitted upload protected by a grant. A deleted branch adds another quarter of the history in unreachable commits with distinct pending uploads. Each trial checks the surviving uploads by hash and content, checks a dead blob is gone and reads a shared file from the middle fork. The test suite also fails R2 deletion once, checks the pending queue and retries.

## Local observations

Three fresh invocations at each size on macOS arm64 with Bun 1.4.2, alternating 256 and 2,048. All 12 collections passed. Wall times varied under substantial concurrent host load. These are descriptive measurements only.

| Shared commits | SQLite connection | Wait range, ms | Hold median, ms | Hold range, ms | Mark and scan share |
| ---: | --- | ---: | ---: | ---: | ---: |
| 256 | Reopened | 0.43–0.70 | 192 | 32–214 | 80–98% |
| 256 | Warm | 0.008–0.111 | 110 | 25–129 | 33–87% |
| 2,048 | Reopened | 0.53–1.08 | 352 | 187–1,706 | 71–91% |
| 2,048 | Warm | 0.012–0.052 | 449 | 321–2,669 | 84–91% |

Wait measures the uncontended interval from the call to the first SQL statement inside the exclusive section. Hold measures from there to promise resolution. These estimates include scheduling and instrumentation overhead. Mark and scan ends when the first R2 deletion starts. SQL rows count results materialized by the store. The harness cannot observe SQLite's internal page visits.

| Shared commits | Allocated bytes before | Free bytes after | SQL statements | Rows returned | Pending before → after | Fake R2 batches / keys |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 256 | 589,824 | 77,824 | 1,162 | 2,061 | 66 → 2 | 1 / 64 |
| 2,048 | 3,801,088 | 581,632 | 9,226 | 16,397 | 514 → 2 | 6 / 512 |

Counts repeated exactly. The larger runs spent most of the exclusive interval walking roots and scanning candidate rows. The in-memory R2 port counts submitted deletes, including keys still awaiting upload. Real R2 latency and production lock contention remain unmeasured. The timing spread leaves the effect of connection warmth inconclusive.

Keep the current collector. Consider a bounded sweep if representative lineages repeatedly exhaust the object CPU budget or delay concurrent writes past their latency budget. Persist the mark cursor with a root generation covering both refs and grants. Before each deletion batch, reacquire exclusive access, restart marking if the generation changed and keep writes out through R2 deletion and the SQLite transaction that removes the corresponding outbox rows. Retry incomplete batches idempotently.
