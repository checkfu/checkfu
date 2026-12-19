# Not-found and archived errors carry their code and the resource's id

A 404 for a missing resource now carries `error.code: "resource_not_found"`. A 409 for an archived one carries `resource_archived`, an unknown route carries `route_not_found`, and a path a session's workspace has not saved carries `workspace_path_not_saved`. `error.resource_id` names the resource when the request did.

Config changes: none
