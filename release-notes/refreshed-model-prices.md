# Model prices can be refreshed without a release

A table of refreshed prices stored as `prices/refreshed.json` in the artifact bucket prices the models it holds for every session opened after it is stored; the built-in tables price every other model. Each request keeps the prices it was dispatched with, and its pricing `source` names the table. With `CHECKFU_PRICE_REFRESH=openrouter` a daily job on the API Worker rewrites the table from OpenRouter's published prices for the `openrouter` provider; it is off by default.

Config changes: the harness Worker's session object reads the artifact bucket; new optional `CHECKFU_PRICE_REFRESH` (`off` or `openrouter`) adds a daily Cron Trigger to the API Worker.
