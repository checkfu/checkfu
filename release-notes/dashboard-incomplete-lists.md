# The Dashboard stops when a list repeats a page

Channel setup now creates a vault only after confirming that the workspace has no channel vault. If the search cannot finish within ten pages, setup reports the problem and leaves the vaults alone.

A repeated or blank page token also stops the Dashboard from requesting provider credentials, vault usage or Automation tool results in a loop.

Config changes: none.
