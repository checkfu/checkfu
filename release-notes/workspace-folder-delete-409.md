# Deleting or moving a workspace folder says it is a folder

`DELETE /v1/sessions/{session_id}/workspace/files` and `POST /v1/sessions/{session_id}/workspace/files/move` answer 409 for a folder, as the API description says, and the message names it as a directory. A path the saved workspace does not have still answers 404.

Breaking: both answered 404 with the code `workspace_path_not_saved` for a folder. A client that took that 404 as "already gone" now sees that the folder is still there.

Config changes: none.
