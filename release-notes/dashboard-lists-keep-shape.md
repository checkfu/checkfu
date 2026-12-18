# The dashboard's lists keep their shape while they load

A list that was loading showed one line, "Loading sessions…", then jumped to its rows, and a filter change on Sessions or on a catalog (Agents, Environments, Automations, Artifacts, Memory) replaced the whole list with that line. A list now shows its table with rows of bars at the height of real rows until its first answer comes, and keeps the rows it has drawn while a new answer for a changed filter or page is on the way. Sessions also keeps its filters and its New session button when there are no sessions, and says so under them, where it used to replace the filters with a "Start a session" block.

Config changes: none
