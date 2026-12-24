# The TypeScript SDK keeps streaming when the server sends a new event type

`sessions.events.stream` now yields an event type it does not know as `unknown_event`, with the event as sent under `raw`. Before, the stream failed unless you passed `allowUnknownEventTypes: true`, so an app on an older SDK could break when the server was upgraded. The option is gone: delete it from your calls. An event the SDK does know but that lacks required fields still fails the stream.

`checkfu sessions:events stream` prints such an event as it was sent.

Config changes: none
