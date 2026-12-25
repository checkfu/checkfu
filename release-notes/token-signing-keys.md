# Signing keys you can rotate

`CHECKFU_TOKEN_SIGNING_KEYS` takes an ordered list of keys for Session tokens, download links and connect links: the first one signs and every one verifies, so you can replace a key without refusing tokens that are still in use. Webhook signing secrets do not change.

You need to do nothing for this upgrade. A deployment without the variable goes on signing these tokens as release 0.0.9 does, so tokens and links from before the upgrade keep working, and a rollback to 0.0.9 accepts the ones from after it. The deploy also makes a secret of its own for them, `TokenSigningSecret`. This release accepts tokens signed with it but does not sign with it yet; a later release is planned to.

Three things to know when you set the variable:

- Once a key of your own comes first, release 0.0.9 refuses the new tokens and links after a rollback.
- Set it through a deploy, which checks it. A malformed value set directly on the Worker stops the whole API when it starts.
- If your webhook signing secret leaked, set the list to a new key alone. While the word `generated` is in the list, or the variable is unset, that secret can still sign these tokens. Tokens and links in use are refused then, so mint new ones.

Config changes: `CHECKFU_TOKEN_SIGNING_KEYS` is new and optional. Each key needs at least 32 characters, and the word `generated` stands for the deployment's own secrets.
