# Set one approval policy for a family of tools

MCP and OpenAPI tool configs accept `match: "prefix"` with a permission policy. A config with `match: "exclude"` sends one tool back to the toolset default. A policy on an exact name wins first, followed by exclusions, the longest prefix and the default. Existing names remain literal. Only exact configs can change whether tools are enabled or safe to retry.

Tool events keep `permission_source` and include the winning prefix or exclusion in `permission_rule`.

Config changes: optional match on connector tool configs.
