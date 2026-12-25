# The TypeScript SDK keeps streaming when the server sends a new event type

`sessions.events.stream` now yields an event type it does not know as `unknown_event`, with the event as sent under `raw`. Before, the stream failed unless you passed `allowUnknownEventTypes: true`, so an app on an older SDK could break when the server was upgraded. The option is gone: delete it from your calls. An event the SDK does know but that lacks required fields still fails the stream.

`checkfu sessions:events stream` prints such an event as it was sent.

Breaking: an SDK or CLI of release 0.0.9 or older stops reading a session's stream at an event type it does not know, and a server of this release sends six of them: `session.machine_used`, `session.model_fallback`, `session.status_queued`, `session.subagent_idle`, `session.agent_updated` and `user.message_steered`. `session.machine_used` is written in any session whose turn uses its machine. The other five appear only with fallback models, subagents, `admission: "queue"`, a move to another agent version, or a steered message. On an SDK of 0.0.9 or older, pass `allowUnknownEventTypes: true` to `sessions.events.stream` before the server is upgraded; then upgrade the SDK and delete the option. The CLI of 0.0.9 has no such option: upgrade it together with the server.

Breaking: `allowUnknownEventTypes` is gone from the SDK of this release, and TypeScript refuses a call that still passes it. Delete it when you upgrade the SDK.

Config changes: none
