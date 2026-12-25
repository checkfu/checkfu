# The CLI says in words what three answers mean

- In a terminal, `checkfu budgets` commands add a line in dollars for a budget that counts spend, such as "Team: $0.00 used of $5.00, warning at $4.00." It goes to stderr. Nothing is added with `--format json`, `jsonl`, `yaml` or `raw`, or when the output goes to a file or another program.
- `checkfu automation-runs list --status failed` with an empty answer adds a line on stderr that names `--outcome failed`, which finds runs whose agent's turn failed.
- A command that gets an agent's name where it needs an ID, such as `checkfu sessions create --agent Helper`, points to `checkfu agents list`.

Config changes: none
