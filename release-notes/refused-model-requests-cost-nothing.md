# A refused model request costs nothing

A model request that a provider answers with an error status, such as `429`, `503`, `400` or `401`, is recorded with a cost of 0. Under a Session's or run's `model_spend_limit_micro_usd`, an Automation run's budget or a blocking workspace budget, the retry, the backup model and every later request go on.

The cost of a request stays unknown when it got no answer, when its connection was lost, when its answer was cut, and when a gateway answered `504` or `524`: the model may have answered behind it. A `model` or `consolidate` step that ends with `504` or `524` counts as unpriced too.

Such a request used no tokens either. `GET /v1/sessions/{session_id}/usage/requests` lists it with a `usage` of 0 tokens instead of `null`, and `unreported_usage_requests` in a Session's usage does not count it. A request whose cost stays unknown for one of the reasons above still counts there, with a `usage` of `null`.

What an earlier version recorded stays as it is. A Session stopped by such a request goes on once its `model_spend_limit_micro_usd` is set to `null`, and a workspace budget once you raise its `hard_limit`, pause it, or its window ends.

Config changes: none
