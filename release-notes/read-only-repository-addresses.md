# A read_only repository is held at every address GitHub reads as it

`access: "read_only"` holds for a repository's API paths however they are written, for its wiki, its release files on `uploads.github.com`, and its agent tasks and team access in the GitHub API. Reads work as before.

Breaking: while a session has a `read_only` repository, a request that changes a repository named by number, such as `POST https://api.github.com/repositories/123/issues`, answers 403. Name the repository as `/repos/<owner>/<name>`.

Config changes: none
