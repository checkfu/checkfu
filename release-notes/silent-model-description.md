# The API description says what happens when a model stays silent

The description of `stream_idle_timeout_seconds` said that a silent model fails the turn. It now says what the turn does first: it moves to the next model in `model.fallbacks`, or asks the same model once more when none is left. It also names the cases in which the turn fails. The behavior is unchanged.

Config changes: none
