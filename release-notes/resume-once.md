# Resume a failed workflow run only once

Two requests to resume the same failed run that arrived together, such as a double click or a client's retry, could each start a new run, and the steps after the failed one ran twice. This happened even when both sent the same `Idempotency-Key`. Now the first starts the run and the other answers with it. A resume that was cut off before it was recorded no longer starts a second run either.

Config changes: none.
