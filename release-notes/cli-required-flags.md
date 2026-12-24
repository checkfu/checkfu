# `checkfu <command> --help` says which flags are required

The help of every API command now starts a required flag's description with "Required." Before, nothing marked them, and a command such as `checkfu coding-tasks delegate-task` named one missing flag per attempt. A flag that only some kinds of request need is not marked. Values can still come from JSON or YAML on stdin.

Config changes: none
