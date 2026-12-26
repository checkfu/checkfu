# Move a session to another Agent version

`POST /v1/sessions/{session_id}` takes `agent_version`. The session runs that version of its Agent from the next turn on, newer or older, and keeps its conversation.

- The move works only while no turn runs or waits for an answer. Otherwise it answers `409`. Moving to the version the session already has answers `200` and changes nothing.
- A session that an eval run, an Automation run or a parent session started keeps its version, so that its result belongs to that version. The move answers `409` and names the owner. Fork the session and move the fork instead.
- The Agent version's instructions, model, tools, MCP servers, Skills, memory stores and subagents apply. What the session was given itself stays: its own resources, its overrides, its chosen model and its spend limit. A Skill or memory store counts as the Agent's when the old version lists the same Skill version, or the same store with the same access and instructions. So a store that you gave the session yourself leaves with the old version when that version lists it the same way.
- The answer and the event name what left in `removed_resources`. To get a mount back, list it in a newer Agent version and move there, or move back to the old version. A memory store or Skill cannot be added to a session that exists.
- Credentials for MCP servers are matched again in the session's vaults. A server that keeps its name and URL keeps its credential.
- A version on `workspace-default` or `workspace-fast` runs on the model the workspace names at the time of the move, and the session keeps that model.
- A move that needs a Skill or memory store the session cannot mount answers `409`, and the session stays as it was. Taking a memory store out of a session deletes nothing in the store.
- The log gets a `session.agent_updated` event with `from_version`, `to_version` and `removed_resources`, and the audit log records the change.
- Subagent sessions that already exist keep their version. The new roster counts for the ones started later.
- A fork at an earlier event, and a replay of an earlier turn, run the version in force then.

The SDK of release 0.0.9 or older refuses event types it does not know when it reads a session's stream, unless you pass `allowUnknownEventTypes: true`. Update the SDK before you move sessions that it follows.

After a rollback, the previous release shows the move event as an unreadable event (`session.error`). A session that ran a turn on this release runs no more turns on 0.0.9.

Config changes: none.
