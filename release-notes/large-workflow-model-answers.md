# A workflow model answer that is too large counts as unpriced

When the provider answers a `model` step with more than 512 KB, or with bytes that are not UTF-8 text, the step now ends with `workflow_model_incomplete` instead of `workflow_model_unavailable`, and the request counts as unpriced, since the provider bills it. Under a blocking spend budget, later requests then wait until you act on the budget: raise its `hard_limit` or pause it.

Config changes: none
