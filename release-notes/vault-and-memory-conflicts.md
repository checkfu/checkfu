# Vault and memory conflicts say what to do next

When a vault or a memory store no longer has the `configuration_sha256` a request sent, the 409 says to send the hash of what it holds now. When another change lands during the request, the 409 says so and asks to try again.

A memory that changed, a path that is taken and a store that is full are answered with the memory, the path or the limit, and the next step. Status codes are unchanged.

Config changes: none.
