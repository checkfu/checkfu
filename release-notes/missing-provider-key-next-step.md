# A missing provider key says what to do

When a turn fails with `missing_api_key_error` because the deployment has no key for a built-in provider, the message names the variable and the next step: set it in the deployment's environment and deploy again, or, for a provider that takes one, save a provider credential.

Config changes: none.
