# Keep the environment and vault you chose for channel setup

When resuming setup, `checkfu channels add` checks that the channel matches `--environment` before storing a token. If several channels match, select a pending one with `checkfu channels finish` and its ID. The printed finish command and retry instructions now carry your vault selection. If you cancel while entering a token, the CLI tells you which channel is still pending.

Config changes: none
