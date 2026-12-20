# Runs count their unpriced model requests

`GET /v1/runs` rows and `group_by` groups now include `unpriced_requests`: the model requests that have no known price. Before, a run on an unpriced model read as costing 0. `cost_micro_usd` still sums only priced requests, so above 0, `unpriced_requests` means the cost is not the whole cost. Runs recorded before this change read 0.

Config changes: none. Tenant storage gains a `unpriced_requests` column on the run index (migration 43).
