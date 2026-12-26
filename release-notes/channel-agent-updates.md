# Channel conversations follow their Agent's version

An inbound channel has a new setting, `agent_updates`. With `follow`, an open conversation moves to its Agent's current version before its next message, so a published version reaches people who are already talking to the Agent. While an experiment of the Agent runs, open conversations do not move. With `keep`, a conversation stays on the version it was opened with.

- A channel created from this release on follows, unless you create it with `agent_updates: "keep"`.
- A channel that existed before keeps its conversations on their versions and answers `agent_updates: "keep"`. Set `follow` with `POST /v1/inbound_channels/{channel_id}` to change that.
- The move is the one that `agent_version` makes on a session: the log gets `session.agent_updated`, the audit log records it, and an earlier turn still replays on the version it ran on.
- A turn that runs or waits for an answer finishes on its version. A later message makes the move.
- A session that cannot run on the new version keeps its old one and still answers. The channel shows the last such case in `refused_agent_update`, with the session, the version and the reason. That session is tried again before a message that comes an hour later or more, or once the Agent has a newer version. Setting `keep` clears `refused_agent_update`.
- A thread that an Automation run answers in stays on that run's version.

Config changes: none.
