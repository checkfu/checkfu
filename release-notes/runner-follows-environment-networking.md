# A self-hosted runner follows its environment's networking

Started without `--allowed-hosts`, `checkfu runner` now lets an `unrestricted` environment's sessions reach any public host. Loopback and private addresses stay blocked. Before, such a runner refused every outbound request, so repositories never cloned. `--allowed-hosts` still narrows every session, and an empty list still blocks all egress. `--unrestricted-egress` is now the default and changes nothing. A refusal names both the environment's `allowed_hosts` and the runner's `--allowed-hosts`, and the start line says which egress the runner allows.

Config changes: none.
