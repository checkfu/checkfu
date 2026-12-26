# A run finishes with the prompt, Environment and Session inputs it started with

An edit of an Automation no longer changes a run that is already under way, such as one that waits for an approval, a time or a signal. The run's Agent steps use the default Agent, prompt, Environment and Session inputs (`resources`, `vault_ids`, credentials, custom tools and approvals) of the revision that it names in `automation_revision`, as they already did for its steps.

This also holds for runs that wait while you update. If the old Environment or Agent was archived after the edit, the run fails at the step that needs it. To run with the edited values, cancel the waiting run and start a new one.

Config changes: none
