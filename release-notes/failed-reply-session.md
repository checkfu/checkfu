# A failed reply in a channel's log names its session

When an answer does not reach the chat, the `failed` event in the channel's log now has the `session_id` of the Session that wrote it, so you can read the answer there. This holds for a reply that the platform refuses, limits, does not take or does not confirm, one that is given up after 24 hours, and one whose credential has ended.

A message that is dropped before a Session takes it still has none.

Config changes: none
