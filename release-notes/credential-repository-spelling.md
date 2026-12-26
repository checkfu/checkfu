# A credential for a GitHub repository covers its address with and without .git

A Vault credential whose prefix is `https://github.com/acme/api.git` is used for `https://github.com/acme/api` too, and the other way round. The saved prefix stays as you wrote it. The two addresses count as one: a session whose machine has a separate credential for each gets 403 for that repository, so bind only one of them.

Config changes: none
