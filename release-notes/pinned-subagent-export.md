# Export Agents that use earlier versions as subagents

`checkfu export` keeps pinned subagent IDs and versions when rewriting them as file paths would create a cycle. It lists the affected files so you can replace those IDs and versions before moving the project to another workspace.

Config changes: none
