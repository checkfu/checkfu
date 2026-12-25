# The CLI's help shows how to write JSON flags whose objects need a type

The help of a JSON flag whose objects need a `type`, such as `--matcher` of `checkfu goals create`, now ends with one example for each type and the fields it must have. This covers matchers, graders, schedules, resources, tools, MCP servers, skills, memory stores, senders and session events, among others. A workflow's `--nodes` lists its types only, because the examples would fill the screen.

`checkfu agents change-experiment` reads the experiment itself when the answer to a saved change has only an `id`, and says so on stderr. If that read fails, the command still succeeds and prints the `id`.

Config changes: none.
