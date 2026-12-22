# Catch malformed definitions before applying a directory

`checkfu apply` now reports broken YAML that declares a supported resource type, even on the first directory scan. Fix the named file before applying changes.

Config changes: none
