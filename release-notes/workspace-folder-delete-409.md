# Deleting or moving a workspace folder says it is a folder

`DELETE /v1/sessions/{session_id}/workspace/files` and `POST /v1/sessions/{session_id}/workspace/files/move` answer 409 for a folder, as the API description says, and the message names it as a directory. A path the saved workspace does not have still answers 404.

Config changes: none.
