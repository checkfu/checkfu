# A turn waits out a model provider's bad minutes

A model request that fails before any output is now tried again eight times over two to three minutes. It was twice, over about three seconds, so a short outage or rate limit ended a long turn. A provider's `Retry-After` is honoured up to five minutes, from 20 seconds. An interrupt or the turn's deadline ends the wait.

Config changes: none
