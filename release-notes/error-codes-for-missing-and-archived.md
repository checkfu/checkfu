# Error codes for an unknown route, a missing or archived resource and an unsaved path

Errors now carry `route_not_found`, `resource_not_found`, `resource_archived` or `workspace_path_not_saved` in `error.code`, and `error.resource_id` names the resource when the request did, so a client no longer has to read the English message to tell them apart.

Config changes: none
