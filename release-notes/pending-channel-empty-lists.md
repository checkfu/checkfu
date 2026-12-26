# A pending channel answers empty lists

`GET /v1/inbound_channels/{channel_id}/conversations` and `GET /v1/inbound_channels/{channel_id}/identities` answer an empty list for a channel that waits for its credential and signing secret. They answered `404`, as for a channel that does not exist. `404` now means only that: there is no such channel in the workspace.

`POST /v1/inbound_channels/{channel_id}/identities` and `POST /v1/inbound_channels/{channel_id}/pairing_codes` answer `409` for such a channel, also in place of `404`, and the message says to finish the channel first.

Config changes: none
