# A `batch` step cannot pin an Agent version that does not exist

Saving an Automation whose `batch` step pins a version its Agent does not have now answers `404`, as an `agent` step already does. The message names the step, the Agent and the version. A pin on the Automation's own Agent now names the Agent and the version too.

Breaking: creating or updating an Automation whose `batch` step pins an Agent version that does not exist answers 404. It was saved before, and the items of that step failed on every run. Pin a version the Agent has, or give only the Agent's ID to use its latest version. You can still rename, reschedule, pause and archive such an Automation as it is.

Config changes: none
