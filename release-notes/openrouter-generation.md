# Recover an omitted OpenRouter charge

For direct OpenRouter Chat Completions requests with a generation ID and no reported price, Checkfu now makes one metadata request to the OpenRouter generation endpoint. It uses the returned charge only when the ID matches and the provider reports no separate upstream key. An unavailable receipt leaves existing pricing in effect.

The lookup skips saved credentials and custom endpoints. It sends no prompt or response text.

Config changes: none.
