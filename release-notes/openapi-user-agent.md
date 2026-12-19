# OpenAPI toolset calls name Checkfu in their User-Agent

Every call an OpenAPI toolset makes, with or without a vault credential, sends `User-Agent: Checkfu-Tools/1.0` unless the operation sets its own. APIs that refuse requests without one, such as GitHub's REST API (and so the catalog's `github` toolset), now answer.

Config changes: none
