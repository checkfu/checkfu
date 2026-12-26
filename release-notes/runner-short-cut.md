# A short network cut no longer loses a command's result

When a self-hosted runner lost its connection just as a command ended, it gave up reporting the result after about 6 seconds, though Checkfu waits 30 seconds for it. The agent was then told that the command may or may not have run. The runner now keeps trying until the result arrives or nobody waits for it. When it is stopped meanwhile, it sends the result it has. Update the CLI on the machine that runs the runner.

`checkfu apply` now says to pull when someone else applied a commit you do not have first, and that lockfile entries of both sides need a comma between them. `checkfu plan` points to `checkfu apply --dry-run`.

Config changes: none
