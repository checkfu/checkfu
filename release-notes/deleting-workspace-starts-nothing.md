# A workspace that is being deleted starts no new work

Incoming events, schedules and queued messages no longer start automation runs or session turns in a workspace whose deletion has started. Before, they could start and cost model calls until the background deletion reached them. An incoming event gets the same `workspace_paused` answer as in a paused workspace. A tool call approved with a chat button after the deletion started does not run; the chat says the request can no longer be answered. A turn that is already running still ends, and its usage is still counted.

Config changes: none.
