# A command writes only the mounted files that changed

Before a command, the session's Skills, Files, Artifacts and memory under `/mnt` are compared with what the machine has, and only files that differ are written. Files that are the same stay as they are, so a background process keeps reading its files, and lines it adds to a memory file it holds open are saved at the next command, at the end of the turn, or when the machine sleeps. A changed file is replaced whole: a reader sees the old text or the new one.

- When memory files are replaced or removed because the store changed, and a background process may be running, the next result names up to ten of them and counts the rest. A process that already had such a file open still writes to the old one, which is not saved.
- A memory file changed between the last save and the next command is left alone. The next save stores it, or says that the store has a newer text.
- A memory deleted in the store stays deleted, also when an earlier update of the folders did not finish.
- `process_start`, and a process started over the API, now get the newest mounts each time. When they cannot be put in place, the API's `503` says why.
- A memory that lies more than 64 folders deep is left out of the folders and named once, as one with a name that is too long already is. The read and edit tools reach it.
- A self-hosted image of your own needs Python at `/usr/bin/python3` to get these files.

Config changes: none.
