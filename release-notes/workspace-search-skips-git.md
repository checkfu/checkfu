# Workspace search skips .git

`GET /v1/sessions/{id}/workspace/search` no longer searches files inside a `.git` directory, so a repository's own files are no longer crowded out by its git config and logs. A search whose `path` is inside a `.git` directory still searches it.

Config changes: none.
