# `checkfu apply` names a lockfile that works for a second workspace

When a lockfile belonged to another workspace, `checkfu apply project` advised a new `--lock-file` name, and then refused that name when you ran it from the folder above the project. Both messages now give the whole path, such as `--lock-file "project/checkfu-lock.second.json"`, which works as printed.

Config changes: none
