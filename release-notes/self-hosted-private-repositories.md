# A private repository mounts on a self-hosted environment

A session on a `self_hosted` environment now takes a `github_repository` with an `authorization_token`. The runner's machine reaches GitHub through Checkfu's runner relay, and Checkfu adds the token there, only on that repository's paths. The token never enters the machine, the runner's memory or its disk. Machine credentials are still refused on `self_hosted`.

Config changes: none.
