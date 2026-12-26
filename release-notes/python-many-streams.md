# One Python client follows hundreds of sessions at once

`Checkfu` and `AsyncCheckfu` no longer limit how many connections are open at the same time. Each open event stream, waiting run and `run_with_local_tools` call holds one, and the client can now always send beside them. Before, it opened at most 100 and any further call waited for one to become free. The limit is now the number of open files your system allows a process, so limit a burst of hundreds of calls yourself, for example with an `asyncio.Semaphore`.

The guide also names the right place of the retry mark in the route table, and one limit for reconnects of an open stream.

Config changes: none.
