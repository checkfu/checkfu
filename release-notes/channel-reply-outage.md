# A chat reply outlasts an outage of several minutes

When a chat platform answers `429` or `5xx`, a channel sends the reply again up to 10 times over about 18 minutes, with waits that grow from 2 seconds to 5 minutes. A longer `Retry-After` is kept. Later replies of the same conversation wait for it, so they arrive in order. Other conversations are not held up.

Config changes: none
