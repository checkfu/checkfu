# Workspace usage counts requests of unknown price

`GET /v1/usage` and `GET /v1/usage/series` now say when a cost is not known. `totals`, each group and each series bucket carry `unpriced_requests`, and each entry carries `unpriced`. `cost_micro_usd` is the known cost, as in a session's own usage. Before this, a request on a model with no price, such as one on a custom provider, read as costing nothing. Requests recorded before this change count as priced.

Config changes: none.
