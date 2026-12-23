# Fork, compact and other actions no longer need an empty body

`client.sessions.fork(session.id)` works as the README shows. Forking, compacting or resetting a Session, minting a Session token, publishing an Agent draft and creating a Vault connect link now accept a request without a body, and their SDK params are optional. Before, each answered 400 `Expected object` unless you sent `{}`.

Config changes: none
