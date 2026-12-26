# An Agent or Environment that a batch step names stays until its Automation lets go

Archiving or deleting an Environment, or archiving an Agent, that a live Automation names only in a `batch` step now answers 409 with `automation_dependency_in_use` and the Automation's ID, as it does for an `agent` step. Change or archive that Automation first. Creating an Automation, or changing its steps, is refused when a `batch` step names an Agent or Environment that is archived or does not exist, with 409 or 404. If one that an existing `batch` step names is already gone, name another one with the next edit; pausing and archiving the Automation work without that.

Config changes: none.
