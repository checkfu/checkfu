# `checkfu apply` says which Environment settings stay, and blocks changes the API refuses

When an Environment's file leaves out `config.networking`, the config settings it does not name keep their saved values. The plan row now lists them in `reason`, for `unchanged` and for `update`. A row whose change the API would refuse now says `blocked` with the reason, in `--dry-run` too: a changed `config.type`, and packages whose registry a `limited` network cannot reach. An apply with such a row stops before it changes anything and exits with 2.

Config changes: none.
