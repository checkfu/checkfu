# Signing keys you can rotate

Session tokens, download links and connect links are now signed with their own generated secret, separate from the one webhook signing secrets come from. `CHECKFU_TOKEN_SIGNING_KEYS` takes an ordered list of keys: the first one signs and every one verifies, so you can replace a key without refusing tokens that are still in use. Webhook signing secrets do not change. Tokens and links issued before this upgrade keep working until they expire.

Config changes: `CHECKFU_TOKEN_SIGNING_KEYS` is new and optional. Each key needs at least 32 characters, and the word `generated` stands for the deployment's own secret.
