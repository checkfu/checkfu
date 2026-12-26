# An approval request outlasts an outage of the chat platform

A channel posts **Approve** and **Deny**, or a text notice, when a tool call waits for a person. When the chat platform answers that request with `429` or `5xx`, the channel now sends it again on the schedule of a reply: up to 10 times over about 18 minutes, while the call still waits. It was sent once, so a short outage left the call waiting with nothing in the chat. A platform that posts a request and still answers `5xx` can show it more than once; every copy carries the same buttons, and the call is answered once.

A request that got no answer is not sent again, because it may have arrived. That, and a request the platform keeps refusing or putting off, is now a `failed` event in the channel's log and an `inbound_channel.delivery_failed` webhook. The event carries the `session_id` of the Session that waits, where the call can be approved or denied.

Config changes: none
