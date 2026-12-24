# Name the commit of a file edit after the edit

A file written, deleted or moved with `POST` or `DELETE /v1/sessions/{session_id}/workspace/files` is saved as a commit named for it, such as `Deleted /workspace/notes.md`. Before, every such commit read `Files written in turn 3` or `workspace checkpoint`, so the list of commits to restore did not say which one held the file.

Config changes: none.
