# POST /v1/runs spend limit is the run's cap

`model_spend_limit_micro_usd` on `POST /v1/runs` now means what it means on a session's runs: the strict run cap, where requests in flight count at their most and an unpriced request is not sent.

Config changes: none
