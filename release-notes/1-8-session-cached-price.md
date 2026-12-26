# Cached tokens count at the input price where a model lists no cached price

A Session's request now counts cached tokens at the model's input price when the built-in price list has no price for them. This holds for tokens read from the cache and written to it, and for long-context prices. `GET /v1/models` shows the same rates.

A Session on such a model costs more in usage than before, so budgets and `model_spend_limit_micro_usd` are reached sooner. Requests already counted keep their cost. A cost that the provider states, a price the operator sets and a refreshed price table are used as they are.

Config changes: none
