# checkfu sessions list --metadata can be repeated

`checkfu sessions list --metadata team=x` lists the sessions holding that pair, and repeating `--metadata` requires every pair, as the help said. Before, any use of the flag failed.

Config changes: none
