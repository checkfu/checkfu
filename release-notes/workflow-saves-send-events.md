# Automations now start for Files and Artifacts that a workflow step saves

Look at your Automations before you upgrade. Automations on `file.created` and `artifact.version_added` start more often after it, and that can cost money. An active Automation now starts in these cases, where it did not start before:

- `file.created`: a workflow step writes a File.
- `artifact.version_added`: a workflow step saves an Artifact version.

The webhooks for these two events are now sent too.

Each File or version starts one run. One `each` step can write up to 50 Files, so it can start up to 50 runs of the same Automation.

To limit this:

- Pause the Automation, or remove its trigger, if it must not follow what workflow steps save.
- Set `run_budget_micro_usd` on the Automation to limit what one run may spend on models.
- Create a workspace or Agent budget with `action: "block"` to limit the total. Without one, nothing limits the total.

An Automation does not start from its own work. This also covers what a helper Automation saves for it. A chain of Automations still ends after three runs. A step that runs again and finds its File or version already saved starts nothing. During the upgrade, some of these events can start no Automation.

Breaking: an active Automation on `file.created` or `artifact.version_added` now also starts for each File and each Artifact version that a workflow step saves. Each run can cost money. Before you upgrade, look at the active Automations with `file.created` or `artifact.version_added` in `platform_triggers`: pause each one that must not follow these, or create a budget with `action: "block"`.

Config changes: none.
