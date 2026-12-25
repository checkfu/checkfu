# A self-hosted runner can give sessions folders of its machine

`checkfu runner --mount <absolute path>:<name>` puts a folder of the runner's machine into every session of that environment at `/mnt/host/<name>`. It is read-only unless `:rw` follows, and the flag can be given up to eight times. Only the runner's command line names folders; nothing sent through the API can. Folders inside one another are refused, and an environment's setup packages, which install as root, can write to a `:rw` folder too. The folders are not part of the workspace, so Checkfu does not save, compare or restore them. It needs Docker 25 or newer on the same machine. The folders are tested with Docker on Linux, not on macOS.

Config changes: none.
