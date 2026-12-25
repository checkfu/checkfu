# The CLI says where a secret goes when it is given as a flag

A field that carries a secret, such as `auth` of `vaults:credentials create`, is read only from stdin. Given as a flag, it was refused as an unrecognized flag with no reason. The command now says to send it on stdin as JSON or YAML, which keeps it out of your shell history.

Config changes: none.
