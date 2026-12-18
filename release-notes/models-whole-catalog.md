# GET /v1/models lists every model of the OpenAI and Anthropic catalogs, with display names

The list used to hold one model per provider, so an app could not offer the rest of the catalog without hard-coding ids. It now holds every model of the OpenAI and Anthropic catalogs that the deployment or the workspace holds a key for, and each model has a `display_name` (the catalog's name for it, such as Claude Opus 5.5, or null when it names none) beside its `provider`. The list is paged: search by id or follow `next_page`. `include_unusable` and retrieving a model by id cover the same catalog. Models of other providers are listed as before.

Config changes: none
