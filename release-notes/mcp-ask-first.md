# MCP refuses a body that an endpoint would drop

Over MCP, a call to an endpoint that takes no body is refused when it carries one, and nothing is sent. Pausing an Automation with an `until` date used to answer `200` and pause it with no end. An empty body is still fine.

- The description of pausing an Automation says that a pause lasts until you unpause it.
- The description of updating an Agent says that an Automation keeps the Agent version it was given, so a cheaper model reaches it only when you update the Automation too.
- The MCP server tells clients to ask a person before a paid or final call the person did not ask for, and where to look when scheduled work did not arrive.

Breaking: over MCP, a call that sends a body to an endpoint that takes none is refused, where the body was dropped and the call was made. If a saved prompt or script sends one, leave the body out.

Config changes: none.
