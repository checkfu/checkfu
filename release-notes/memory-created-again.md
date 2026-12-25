# A memory created again starts its own history

When you delete a memory and create one at the same path, listing the new memory's versions and reading one of them start after the deletion. Versions from before it are no longer listed, but you can still redact them by ID. A deletion is no longer listed as a version, and a memory whose deletion was refused keeps its versions.

Redacting without a `version_id` redacts the version whose content the memory has now.

Breaking: once a memory was deleted and created again at its path, reading a version from before the deletion answers 404, also with its version ID. On 0.0.9 these versions could be read. If you need the content of one, read it before the upgrade.

Config changes: none.
