# Stop a capped consolidation when a model price is unknown

A consolidation step with `max_cost_micro_usd` now reports `budget_unavailable` when a request has no known cost. It keeps saved notes and sends no further requests on that step, even after a restart. A reported cost of zero still counts as free. If a merge needs a second request after the step reaches its limit, the step takes the conflict exit and leaves the chunk for a later run.

Config changes: none
