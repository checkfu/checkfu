# Watching a process reads all of its output

`process_watch` reads up to 48 KB of a process's output at a time. It now reads the rest before it answers that a process ended without a matching line, and it no longer waits between two reads while more output is ready.

Config changes: none
