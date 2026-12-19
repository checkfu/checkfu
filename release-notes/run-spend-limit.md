# A run can cap its own model spend

`POST /v1/sessions/{id}/runs` accepts `model_spend_limit_micro_usd`, a cap on what that one run may spend on models, on top of any Session limit. Before each model request, Checkfu adds what the run has spent, its requests in flight at the most they may cost, and the new request at its most (its estimated input plus its largest output at the saved price). If that total would pass the cap, the request is not sent and the run stops with `budget_reached`. A request with no known price is not sent under a run cap (`budget_unavailable`). The next run on the Session starts without the cap. A run with a cap starts its own turn, so it cannot steer. The Session-wide `model_spend_limit_micro_usd` works as before.

Config changes: none
