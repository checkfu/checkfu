# The channel bridge helpers need only `@checkfu/sdk`

`@checkfu/sdk/ChannelBridge` (`channelBridgeOptions`, `signChannelBridgeMessage`, `readChannelBridgeReply`) imported `effect`, which the SDK does not install, so a bridge built on an install of `@checkfu/sdk` alone failed at import. The helpers now load nothing outside the SDK.

A message that cannot be signed is refused with a `TypeError` that names the field. `channelBridgeOptions` still refuses an address that is not HTTPS or carries credentials, a query or a fragment; that the address is public is checked by the API when the channel is created, as before.

Config changes: none
