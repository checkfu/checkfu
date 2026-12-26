# See on a run how full the conversation is

A Session run has `context`: `used_tokens`, the tokens of its last model request, and `compacted`, whether the older part of the conversation was summarized during the run. It is null while the run is queued or running, and when no model request reported its tokens.

Config changes: none
