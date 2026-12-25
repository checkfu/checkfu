# A webhook ahead of a model's retirement

`model.retiring` is sent about 30 days and again about 7 days before a model's provider stops serving it, once for each Agent whose current version runs on the model or falls back to it. An Agent on `workspace-default` or `workspace-fast` counts with the model its workspace names. `data.id` is the Agent, with `model`, `retires_on` and `replaced_by`. A webhook subscribed to `*` receives it too.

Config changes: a deploy adds one more Cron Trigger to the API Worker, `43 4 * * *` (04:43 UTC every day). On a day with no notice due the job stops before it reads anything.
