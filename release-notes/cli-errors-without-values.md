# CLI errors do not repeat a value that may be a secret

An error of the CLI does not repeat the value of an argument it did not expect. It names the command and points to its `--help`. The same holds for a value that a flag refuses, and for `--token-env` and `--signing-secret-env` when the variable is not set: a secret passed there by mistake stays out of the terminal and the CI log.

Config changes: none.
