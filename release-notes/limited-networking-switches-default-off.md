# Limited networking's two switches default to off

A `limited` networking config may now leave out `allow_mcp_servers` and `allow_package_managers`. Each defaults to `false`, which matches the docs' "when `true`". Environments still read back with both fields.

Config changes: none
