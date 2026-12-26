# Send an environment's files and Dockerfile up to their own limits

Creating or updating an environment and importing a Dockerfile now take a request of up to 2 MiB, so the limits of `config.files` (256 KiB each, 1 MiB together) and of a Dockerfile (256 KiB) apply as documented. A list of environments with large files may return fewer than `limit` in one page; follow `next_page` as before.

Config changes: none.
