# `checkfu apply` says which environment settings it keeps

When `checkfu apply` stops because an environment changed elsewhere, the message now says that `config` settings your file leaves out are not listed and keep their remote values, even with `--force`. This applies to files that do not set `config.networking`.

Config changes: none
