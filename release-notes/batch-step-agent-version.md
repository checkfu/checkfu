# A `batch` step cannot pin an Agent version that does not exist

Saving an Automation whose `batch` step pins a version its Agent does not have now answers `404` and names the Agent and the version, as an `agent` step already does. A pin on the Automation's own Agent gets the same message.

Breaking: such an Automation was saved before, and the items of its `batch` step failed on every run. Pin a version the Agent has, or give only the Agent's ID to use its latest version.

Config changes: none
