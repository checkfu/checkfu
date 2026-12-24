# Rotate vault keys with one command

`checkfu custody rewrap` now sweeps every stored secret in one run and prints the totals. Before, it did one page and you repeated it with `--cursor`. It exits with an error when a secret is still locked, so a script does not go on to remove the old key. If it stops halfway, it prints the cursor to continue from.

Config changes: none
