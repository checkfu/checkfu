# Models say whether the workspace can run them, and what they cost

Each model from `GET /v1/models` and `GET /v1/models/{model_id}` now carries its `provider`, `usable`, `unusable_reason`, `context_window`, `max_output_tokens` and `pricing`. `GET /v1/models?include_unusable=true` also lists suggested models whose provider has no key yet, and retrieving such a model returns it with `usable: false` instead of 404.

Config changes: none
