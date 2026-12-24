# An automation run that ends always gives its slot back

When a run ends, Checkfu releases its slot, updates the run list, sends its webhook and tells a waiting parent run. A failure between those steps, such as a deploy at that moment, used to lose the rest for good: the Automation kept the slot, the list showed the run as running and no webhook arrived. The run now keeps what is left to do and finishes it from its alarm.

- Cancelling a run that is waiting now sends `automation_run.cancelled`. Before, only a run cancelled while it was working sent it.
- The usage of a run's last model request is delivered even when the run is cut while sending it.

Config changes: none
