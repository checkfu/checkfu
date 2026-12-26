# Keep token usage on failed Responses streams

Checkfu now records token counts when a provider sends them in a `response.failed` event and the adapter reports zero tokens. The turn still reports the provider error. Counts with inconsistent totals or cache usage are ignored.

Config changes: none.
