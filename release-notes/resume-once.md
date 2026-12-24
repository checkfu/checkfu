# Resume a failed workflow run only once

Two requests to resume the same failed run that arrived together, such as a double click or a client's retry, could each start a new run, and the steps after the failed one ran twice. This happened even when both sent the same `Idempotency-Key`. Now only one of them starts a run, and a later request answers with it. A resume that was cut off before it was recorded no longer starts a second run either.

A repeated run, rerun or resume could also answer with a run that did not exist, when the first request was still starting it or had been cut off. That now answers `429` with `Retry-After`, and a start that was cut off is started again after five minutes.

Config changes: none.
