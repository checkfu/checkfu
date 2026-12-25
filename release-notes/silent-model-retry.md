# A model that sends nothing is tried again before the turn fails

When a model sends nothing for the Agent's `stream_idle_timeout_seconds` before its answer starts, the turn now moves to the next model in `model.fallbacks`. Without one left, the same model is asked once more. The turn fails with `model_stream_idle` only when that request stays silent too.

Each silent request takes the whole timeout. Without backups one answer can take twice the timeout. With three silent backups it can take five times. The provider may charge for each silent request.

Nothing is sent again when a spend cap applies: a run's or Session's `model_spend_limit_micro_usd`, an Automation run's budget, or a blocking workspace budget on model spend. What the silent request cost is unknown, so another request could pass the cap. The turn ends with `model_stream_idle` after the first silence, as before.

A silence after the answer has started still ends the turn.

Config changes: none
