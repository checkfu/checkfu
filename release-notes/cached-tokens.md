# Session usage reports cached tokens

`GET /v1/sessions/{session_id}/usage` and its request list now say how many input tokens the provider read from its cache (`cache_read_input_tokens`) and wrote to it (`cache_creation_input_tokens`, with the 5 minute and 1 hour parts). Before, both were always 0, so a provider's invoice could not be matched. `input_tokens` still counts every input token, cached ones included. The note "Cached tokens count at the input price where a model lists no cached price" says what they cost. Requests recorded before this release keep 0.

The workspace's usage report by day does not split out cached tokens.

Config changes: none.
