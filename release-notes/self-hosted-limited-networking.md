# A self_hosted environment can use limited networking

A `self_hosted` environment may now set `networking.type: "limited"`; it used to answer `400`. Each work item a runner leases carries the environment's allowlist (`allowed_hosts`, plus the package registries when `allow_package_managers` is set) as `allowed_hosts`, and the runner's proxy holds that session's container to it. A change to the environment applies from the session's next command. The runner's own `--allowed-hosts` still applies, and a host must be allowed by both. A blocked request answers `403` naming the host. Runners older than this release ignore the field and keep only their own `--allowed-hosts`, so update the runner before relying on an environment's allowlist.

Config changes: none.
