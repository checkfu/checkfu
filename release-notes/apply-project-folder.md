# `checkfu apply project` works from outside the project

`checkfu apply` with one folder that has its own `checkfu-lock.json` now applies that project. Before, it refused the folder as a nested or outside project, so the documented `checkfu export` then `checkfu apply project --dry-run` did not work. `checkfu export` also takes the folder as an argument, as `apply` does; `--path` still works.

Config changes: none
