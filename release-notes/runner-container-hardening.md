# The self-hosted runner starts containers with fewer privileges and within limits

`checkfu runner` now starts each session's container with every capability dropped except `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `KILL`, `SETGID` and `SETUID`, with `no-new-privileges`, a process limit (`--pids-limit`, default 4096) and a memory limit with no extra swap (`--memory`, default `4g`). `--read-only-root` mounts the image read-only, with `/tmp` and `/run` in memory; package setup cannot install then, so it is off by default. A container that needs more memory than before must be given it with `--memory`.

Config changes: new runner flags `--memory`, `--pids-limit` and `--read-only-root`.
