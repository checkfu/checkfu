# An inbound channel says when a message was too long

An inbound channel takes messages of up to 16,384 characters. A longer one from a sender the channel admits starts nothing, and now says so: the channel's event log gets a `failed` event with the reason `message_too_long` and the sender, and the workspace's webhooks get `inbound_channel.delivery_failed` with the same reason. When the platform delivers the message again, the webhook event is not repeated. On Discord the person is told that the message is too long. On other platforms the person in the chat gets no message, and the platform gets the same HTTP answer as before. A long message from a sender the channel does not admit is logged as `ignored` with `sender_not_admitted`, like any other of theirs.

Breaking: the `checkfu` command and the TypeScript Effect client of release 0.0.9 or older do not know the reason `message_too_long` and fail to read a page of `GET /v1/inbound_channels/{channel_id}/events` that has it. Such an event appears only after a message over the limit, and stays for up to 14 days. Upgrade both together with the server. The Promise client and the Python client do not check answers. Webhook receivers that use the SDK's signature check are not affected: it takes any reason.

Config changes: none.
