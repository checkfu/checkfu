# A model that sends nothing is tried again before the turn fails

When a model sends nothing for the Agent's `stream_idle_timeout_seconds` before its answer starts, the turn now moves to the next model in `model.fallbacks`. Without one, the same model is asked once more. The turn fails with `model_stream_idle` only when that request stays silent too, so it can wait twice the timeout. The provider may charge for the request that stayed silent. A silence after the answer has started still ends the turn.

Config changes: none
