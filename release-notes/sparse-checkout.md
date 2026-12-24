# Check out only part of a repository

A `github_repository` resource takes `sparse_paths`, up to 64 folders such as `packages/api`. The clone checks out those folders, the files in the repository's root and the files in each folder's parents, and leaves the rest out of the workspace. Before, a repository was always checked out whole. A Session's saved workspace, its commits and a restore hold the same folders.

`GET /v1/capabilities` lists `sparse_checkout` on servers that have this.

Config changes: none.
