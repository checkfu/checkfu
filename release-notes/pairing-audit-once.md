# One audit record for each sender who links with a code

When a sender links with a pairing code and the channel stops in the middle, the channel finishes the link again. The audit log then holds one `channel_identity.created` record for it. The webhook event keeps its ID, and the sender gets one answer.

Config changes: none
