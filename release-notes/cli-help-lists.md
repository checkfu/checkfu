# Shorter help in the CLI

- `checkfu --help` starts its commands with the first steps: `login`, `deploy`, `run`, `apply` and `doctor`. The exit codes are the last section.
- A list of commands shows the first sentence of each. The command's own `--help` has the full text.
- The global flags are described in `checkfu --help` only. Other help pages point there.
- `checkfu apply --help` shows what an agent file holds.

Config changes: none
