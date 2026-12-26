# CLI errors do not repeat an unexpected value

An error of the CLI does not repeat the value of an argument it did not expect. It names the command and points to its `--help`. An error for a value that a flag refuses names the flag and what it expects. When the variable of `--token-env` or `--signing-secret-env` is not set, the error names the flag.

A mistyped flag or command is still named, with a suggestion where one is close.

Config changes: none.
