# A self-hosted machine reaches GitHub through Checkfu

`checkfu runner` now points git in each machine at GitHub through Checkfu: git's requests to `https://github.com/` go to `http://checkfu-relay.internal/github.com/` on the runner's egress proxy, which relays them, with the session it came from, to Checkfu's runner relay endpoint. Checkfu adds the session's repository token there, so the token never reaches the runner or the machine. Only a session's own machine can relay, and only https destinations with plain paths are accepted.

Config changes: none.
