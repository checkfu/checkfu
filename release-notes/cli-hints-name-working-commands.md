# CLI hints name commands that run as written

- A hint to sign in again prints `checkfu --base-url https://<your-worker>.workers.dev login`, or the deployment's own URL when the CLI knows it. `checkfu login` needs the URL.
- `checkfu run --agent <name>` for a name no agent has suggests `checkfu agents create --name "<name>" --model <model-id>`. `agents create` needs a model.
- `checkfu channels finish` on a channel that is not pending says to revoke it with `checkfu inbound-channels revoke --channel-id <id>` and add it again.
- `checkfu deploy --edge` on `live`, `production` or a stage that holds a release says to pass `--stage <name>`, and the flag's help says it needs one.

Config changes: none
