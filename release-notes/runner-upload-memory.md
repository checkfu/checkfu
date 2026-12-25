# A self-hosted runner no longer holds a whole upload in memory

The runner passes on a session's upload, such as a large `git push`, as fast as Checkfu reads it, and slows the machine down to that speed. One session's upload no longer grows the runner process that serves the others.

Config changes: none
