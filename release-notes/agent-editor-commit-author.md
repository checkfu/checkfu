# The Agent editor sets the commit author

The Agent editor has a Commits section with Author name and Author email. They set the agent's `git_identity`, so its sessions commit with that author. Leave both empty to commit as Checkfu; clearing them on an existing agent sends `git_identity: null`. A concurrent edit of the agent keeps your author change and names a competing one.

Config changes: none.
