# Write File and Save Artifact send their events

Look at your Automations and webhooks before you upgrade. A workflow step that writes a File now sends `file.created`, and one that saves an Artifact sends `artifact.version_added`, as the API does. Both sent nothing before. An active Automation with one of these triggers now starts after such a step, and its runs can spend: one run for each File or version. Pause it, or change its trigger, if it must not. A budget with `action: "block"` limits the total; without one, nothing does.

An Automation does not start from its own steps, and a chain of Automations still ends after three runs. A step that finds its File or version already saved sends nothing again.

Config changes: none.
