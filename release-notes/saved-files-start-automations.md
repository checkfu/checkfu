# Automations now start for files that a session or a channel saves

Look at your Automations before you upgrade. An active Automation with the trigger `file.created` or `memory_store.created` now starts in these cases, where it did not start before, and its runs can spend:

- `file.created`: a session saves an output, or a channel saves an attachment.
- `memory_store.created`: an Agent gets its own memory store at its first session. The webhook for this event is now sent too.

Pause an Automation, or change its trigger, if it must not follow these events. Files uploaded through the API and memory stores created through the API start Automations as before, and nothing starts for events from before the upgrade.

An Automation does not start from its own work. This now also covers a file that is saved in answer to a workflow's message in another session, and the files and the `session.status_idled` event of a subagent. A chain of Automations still ends after three runs. An output that is saved again starts nothing, and nothing starts while the workspace is paused.

Config changes: none.
