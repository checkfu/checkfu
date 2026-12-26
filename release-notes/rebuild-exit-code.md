# `checkfu environments rebuild` exits with 1 when the setup fails

The command still prints the build, with `error_code` and `log_tail`, on `stdout`. The reason is on `stderr`. The API answer is unchanged.

Breaking: a script that runs `checkfu environments rebuild` now stops at a failed setup if it stops on errors. It exited with 0 before. To go on anyway, ignore the exit code and read `state`.

Config changes: none.
