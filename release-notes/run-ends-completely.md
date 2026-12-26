# An automation run that ends always frees its slot and sends its event

When a run ends, Checkfu frees its slot, updates the run list, sends its webhook, tells a waiting parent run and starts the Automations that follow it. A failure in between, such as a deploy at that moment, used to lose the rest: the list showed the run as running and no webhook arrived. What is left is now done later, until it is complete. A follower still starts once for each run.

- Cancelling a run that is waiting now sends `automation_run.cancelled`. Before, only a run cancelled while it was working sent it.
- A cancel that arrives as a run ends does not replace the run's outcome or send a second event. The request answers `409` when the run has succeeded or failed.
- A run that fails for a reason that will not go away, such as an archived agent, pauses its Automation at most once. An Automation that you turned back on stays on.
- The usage of a run's last model request is delivered even when the run is interrupted while sending it.

Config changes: none
