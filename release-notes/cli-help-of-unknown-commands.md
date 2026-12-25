# The CLI refuses an unknown command when `--help` follows it

- `checkfu sessions:files --help` and `checkfu agents make --help` name a command that does not exist. They now fail with a usage error and exit code 2. They used to print the help of the level above and exit with 0. For a group such as `sessions:files`, the error names the help that lists the groups of `sessions`.
- `checkfu files --help` lists `sessions:workspace`, which has the files that an agent wrote in its session.
- When an Automation is refused because it has no Environment, the CLI names the command that lists them.

Breaking: a script that runs `--help` on a command that does not exist now gets exit code 2.

Config changes: none
