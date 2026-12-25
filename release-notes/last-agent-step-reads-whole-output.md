# Give the last agent step the whole output of earlier steps

A workflow that ends in an agent step without exits starts a session with that step's prompt. An earlier step's output larger than 2 KB was missing from this prompt: `{{nodes.fetch.output.body}}` became empty text. The prompt now holds the whole output. Agent steps with exits were not affected.

A run that was interrupted just before or while it started this session failed some minutes later, even if the session had started. The run now starts the session, or finds the one it had started, and ends as `started`. The session gets the message once.

Config changes: none
