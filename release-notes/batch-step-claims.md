# An Agent or Environment that a batch step names stays while its Automation is live

Archiving or deleting an Environment, or archiving an Agent, that a live Automation names only in a `batch` step now answers 409 with `automation_dependency_in_use` and the Automation's ID, as it does for an `agent` step. Change or archive that Automation first. Creating an Automation, or naming another Agent or Environment in a `batch` step, answers 404 or 409 when that one is missing or archived.

An Automation can still name an Environment that an earlier release deleted. Its name, description, metadata and schedule can now be changed all the same. Changing the Agent, the default Environment or an `agent` step of such an Automation answers 404 until its default Environment and those of its `agent` steps exist.

Config changes: none.
