# Reuse the starting checkout of a coding task

Pass source_task when delegating another coding task in the same workspace with the same agent, cloud environment, repository and checkout. The new task starts on its own branch from the source's saved pre-turn workspace, including environment setup. It keeps the original revision even if the remote branch advances. Omit source_task to fetch again.

Supply the repository credential again when the source required one. No conversation, credentials or later agent edits are inherited. A missing baseline returns 409. Deleting the source prevents new requests from using it. Existing branches remain independent.

Config changes: none.
