# Automations now start for files that a session or a channel saves

Look at your Automations before you upgrade. Automations on `file.created` start more often after it, and that can cost money. An active Automation now starts in these cases, where it did not start before:

- `file.created`: a session saves an output, or a channel saves an attachment.
- `memory_store.created`: an Agent gets its own memory store at its first session. The webhook for this event is now sent too.

Each saved file starts one run. A turn can save up to 500 files, so one turn can start up to 500 runs of the same Automation, at most 50 at a time.

To limit this:

- Pause the Automation, or remove its `file.created` trigger, if it must not follow every saved file.
- Use the `session.outputs_recorded` trigger instead to start one run for all the files a turn saves.
- Set `run_budget_micro_usd` on the Automation to limit what one run may spend on models.
- Create a workspace or Agent budget with `action: "block"` to limit the total. Without one, nothing limits the total.

Files uploaded through the API, files that an agent saves with its artifact tool, and memory stores created through the API start Automations as before, and nothing starts for events from before the upgrade. During the upgrade, some of these events can start no Automation.

An Automation does not start from its own work. This now also covers a file that is saved in answer to a workflow's message in another session, and the files of a subagent. A chain of Automations still ends after three runs. An output that is saved again starts nothing, and nothing starts while the workspace is paused.

Breaking: an active Automation on `file.created` now also starts for each output file that is kept from a turn and for each attachment that a channel saves, and one on `memory_store.created` for the memory store an Agent gets at its first session. Each run can cost money. Before you upgrade, look at the active Automations with `file.created` or `memory_store.created` in `platform_triggers`: pause each one that must not follow these, or create a budget with `action: "block"`.

Breaking: An Automation on `session.status_idled` or `session.status_terminated` no longer starts when a subagent of its own session becomes idle or ends. Before, such an Automation could start itself this way. Other Automations still start, and `trigger.body.automation_id` then names the Automation the subagent worked for.

Config changes: none.
