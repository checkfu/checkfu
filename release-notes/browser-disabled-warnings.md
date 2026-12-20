# Agents and environments say when this deployment has no browser

On a deployment without CHECKFU_BROWSER_ENABLED, an agent with a `browser_toolset` and an environment with `browser: {type: "cloud"}` answer with `warnings: [{type: "browser_disabled", message}]`. The field is left out when there is nothing to warn about. They are still saved as sent, so `checkfu apply` moves them between deployments unchanged.

Config changes: none
