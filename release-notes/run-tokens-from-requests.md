# A run that ended with its session has its tokens

A run had 0 `input_tokens` and `output_tokens` in `GET /v1/runs` when its session was archived in the middle of the turn, or when a failure ended the session, even if it had made model requests and showed their cost.

A run's tokens now come from its model requests, as its cost does. `input_tokens` still leaves cached tokens out. Runs that ended before this release keep the numbers they have.

Config changes: none
