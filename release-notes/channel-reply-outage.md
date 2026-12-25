# A chat reply outlasts an outage of several minutes

When a chat platform answers `429` or `5xx`, a channel now sends the reply again up to 10 times over about 18 minutes, with waits that grow from 2 seconds to 5 minutes. Before, it gave up after about a minute, or within seconds when the platform named a short `Retry-After`. A longer `Retry-After` is still kept.

Config changes: none
