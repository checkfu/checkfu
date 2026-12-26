# A credential for a GitHub repository covers its address with and without .git

A Vault credential whose prefix is `https://github.com/acme/api.git` is used for `https://github.com/acme/api` too, and the other way round, when no other credential of the session's machine covers the address as it is written and only one covers the other spelling. The saved prefix stays as you wrote it.

Config changes: none
