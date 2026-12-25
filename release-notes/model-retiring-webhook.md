# A webhook ahead of a model's retirement

`model.retiring` is sent about 30 days and again about 7 days before a model's provider stops serving it, once for each Agent whose current version runs on the model or falls back to it. `data.id` is the Agent, with `model`, `retires_on` and `replaced_by`. A webhook subscribed to `*` receives it too.

Config changes: the API Worker gains a daily Cron Trigger. It reads Agents only on days when a notice is due.
