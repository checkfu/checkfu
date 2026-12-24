# A turn that ends or pauses is always announced

A session writes the end of a turn, or its pause for an approval, in one step. Before, a restart in the middle could leave the session `idle` or `paused` without its `session.status_idle` event, lose the `session.status_idled` webhook, or count the turn's tokens twice in its usage. That webhook still leaves as soon as the turn ends, and is now sent again until the workspace's delivery queue has it.

Config changes: none
