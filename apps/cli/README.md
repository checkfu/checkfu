# checkfu

The Checkfu command-line client. Requires Node.js 22.0.0 or later.

```sh
npm install -g checkfu
```

Run `checkfu --help` to see the available commands.

Connect to your staging deployment. The key is entered privately when using a terminal; scripts can export `CHECKFU_API_KEY`.

```sh
checkfu --base-url https://your-api.workers.dev login
checkfu run "Summarize the latest changes"
checkfu run --session SESSION_ID "Follow up on the second item"
checkfu agents list
checkfu sessions connect SESSION_ID
```

Author agents, environments, automations, memory stores, and vaults in YAML, JSON, or Markdown, preview the changes, then apply them:

```sh
checkfu agent info agents/assistant.md
checkfu apply . --dry-run
checkfu apply . --yes
```

Commit `checkfu-lock.json` with the project. For one API URL, each entry links a file to its remote resource kind, ID, and configuration fingerprint. By default, `apply` blocks writes when the remote resource differs from both the lock fingerprint and your file; pass `--force` to overwrite remote edits. To pin an agent version, use `agent: { type: agent, id: agent_ID, version: 3 }` or `{ path: ../agents/assistant.md, version: 3 }`.

To start a project from resources made in the dashboard, `checkfu export project` writes each live agent, environment, automation, memory store, vault, webhook, budget and channel as the file `apply` reads, plus a matching `checkfu-lock.json`. Then `checkfu apply project --dry-run` reports every one unchanged. Automations name the exported resources by file. Export omits Vault credentials and the memories in a Memory Store. Environment variables, including those in setup steps, are written in plain text. Review the files named by the export warning before committing them. Keep secrets in a Vault.

Use `--format json` for scripts, `--transform id` to extract fields, and `--help` on any command to inspect its flags.

The installed CLI runs on Node.js without Bun and ignores `.env` and Bun configuration files in the current directory. It saves connections in `CHECKFU_CONFIG_DIR` when that is set, otherwise in the first of `$XDG_CONFIG_HOME/checkfu`, `%APPDATA%\checkfu` (Windows), `~/.config/checkfu` and `%USERPROFILE%\.config\checkfu` whose variable is set. Use `checkfu logout` to remove a saved connection.

## Deploying a Checkfu server

Run `deploy` from any directory:

```sh
checkfu deploy
```

`deploy` signs in to your Cloudflare account (Workers Paid and R2 required), deploys Checkfu, and saves the connection. Add a model provider key under **Models** in the dashboard after deployment (or export one before deploying). The launcher caches its runtime and dependencies privately.

The installed `checkfu deploy` selects the latest immutable, qualified release. Use `--release v1.2.3` to pin a release or `--edge --stage staging` to try current `origin/main` on a separate development stage. Run `checkfu deploy` again to update using the saved key, stage, and account, and `npm install -g checkfu@latest` to update the CLI itself. Test a new server revision on a separate stage (`--stage staging`) before updating a stage with data you rely on. The CLI remembers the last selected stage.

To permanently delete a deployment and its data, explicitly name the stage:

```sh
checkfu destroy --stage live
checkfu deploy --stage live
```

`destroy` prompts for confirmation unless `--yes` is passed, using the recorded source revision and sandbox image digests. If an upgrade was interrupted, run `checkfu deploy --stage <name>` from the same configuration directory to finish it before starting a newer update.

Non-interactive runs require `--yes`. For unattended initial deployment, export `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and a model provider key (such as `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`), then run `checkfu deploy --yes`. Export `CHECKFU_API_KEY` if you want to supply your own API key rather than generating one. macOS and Linux (`arm64`/`x64`) are supported.

See the [project documentation](https://github.com/checkfu/checkfu#readme) for provider configuration and project examples.
