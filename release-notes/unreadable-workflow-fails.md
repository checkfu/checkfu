# A workflow run that cannot be read ends as failed

A workflow saved by a newer version of Checkfu can hold steps that the version now running does not know, for example after a rollback. A run of such a workflow now ends as `failed` with the error type `graph_unusable` and a message that says so. It starts none of the workflow's further steps. Before, such a run could end as `succeeded` although steps were left out. Runs that have already ended keep their result.

Such a run now sends `automation_run.failed` instead of `automation_run.succeeded`, so webhooks and Automations that follow failed runs react to it.

Config changes: none
