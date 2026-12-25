# An experiment counts a session whose create was repeated

A session belongs to its agent's experiment also when the request that created it was cut short and then repeated with the same `Idempotency-Key` or `key`. Its runs count in the experiment's results. When two people create a session with one `key` at the same moment, it counts for the version it opened with.

Config changes: none
