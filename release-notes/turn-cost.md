# See what a turn cost where it ends

A `session.status_idle` event and a run now carry `cost`: `micro_usd`, `unpriced_requests` and `settled`. `micro_usd` is null when a request has no known price, and `settled: false` means a request was still open, so the number is a lower bound. The answer of a one-shot `POST /v1/runs` carries it too. The price needed a second call to the usage routes, which stay the source of truth. `GET /v1/capabilities` names this `turn_cost`.

Config changes: none
