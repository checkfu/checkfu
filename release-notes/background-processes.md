# Agents can run processes in the background

Six new built-in tools let an agent start a command in the background and keep working: `process_start`, `process_read`, `process_write`, `process_stop`, `process_list` and `process_watch`. A process's output goes to `/workspace/.checkfu/processes/<id>.log`. `process_watch` waits, for up to 600 seconds, until the process prints a line that matches a pattern or exits. The machine stays awake while a background process runs. Like the other built-in tools, they can be turned off in the agent's toolset.

Config changes: none
