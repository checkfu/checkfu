# `secret()` refuses a value that is not a string

In the TypeScript SDK, `secret(process.env.SERVICE_API_KEY!)` throws when the environment variable is not set and says so. No request is sent.

If a script saved a credential while its variable was not set, save the credential again with the real value.

Breaking: `secret(undefined)` and `secret(null)` of the TypeScript SDK throw a `TypeError`. In scripts that pass an environment variable, make sure that it is set.

Config changes: none
