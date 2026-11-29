# checkfu

The Checkfu command-line client. Requires Node.js 22.0.0 or later.

```sh
npm install -g checkfu
checkfu --help
```

Connect to your staging deployment. The key is entered privately when using a terminal; scripts can export `CHECKFU_API_KEY`.

```sh
checkfu --base-url https://your-api.workers.dev login
checkfu agents list
checkfu sessions connect SESSION_ID
```

Author agents, environments and automations in YAML, JSON or Markdown, preview the changes, then apply them:

```sh
checkfu agent info agents/assistant.md
checkfu apply . --dry-run
checkfu apply . --yes
```

Keep `checkfu-lock.json` with the project. For one API URL, each settled entry links a project file to its remote resource kind, ID, and configuration fingerprint. By default, apply blocks writes when the remote configuration differs from both the recorded fingerprint and the authored definition. Use `--force` to apply the authored configuration over those remote edits. To pin an agent revision, put a reference such as `agent: { type: agent, id: agent_ID, version: 3 }` in the automation definition.

Use `--format json` for scripts, `--transform id` to extract fields, and `--help` on any command to inspect its inputs.

The npm CLI runs without Bun and ignores `.env` and Bun configuration files in the current directory. It saves connections in the user's Checkfu configuration directory. Use `checkfu logout` to remove a saved connection.

## Deploying a Checkfu server

[Build and install the CLI from the deployment source](https://github.com/checkfu/checkfu#quickstart), then run this command from any directory.

```sh
checkfu deploy
```

The CLI signs in to your Cloudflare account, prompts privately for a model provider key, deploys Checkfu, and saves the connection. Your account needs Workers Paid and R2 enabled. The installed launcher downloads its deployment runtime and dependencies into its private cache.

`checkfu deploy` fetches the server revision recorded in the CLI package from the upstream repository. To update a stage, build and install the CLI from a clean checkout of the target upstream revision first.

Run `checkfu deploy` again to update the same deployment, preserving its key, stage, account, and stored data. Use `--stage staging` to create or select a separate deployment; subsequent deploys remember the last selected stage. Settings and credentials live under `~/.config/checkfu` (or `CHECKFU_CONFIG_DIR`), separately from the source cache and globally installed npm package.

To permanently delete a deployment and its data, explicitly name the stage:

```sh
checkfu destroy --stage live
checkfu deploy
```

Destroy asks for confirmation. Pass `--yes` to approve it in a script. Deploying afterwards creates the selected stage again. Destroy uses the last applied source revision and sandbox image, or the attempted pair if the first apply was interrupted. If an interrupted upgrade may have changed the stage, retry deploy with the CLI built for the attempted revision before running destroy. An upgrade refused before apply leaves the last applied source in place. Use `deploy` for updates.

Non-interactive deployments require `--yes` before preparation begins. For unattended initial deployment, export a model provider key (for example `OPENAI_API_KEY`), `CLOUDFLARE_API_TOKEN`, and `CLOUDFLARE_ACCOUNT_ID`, then run `checkfu deploy --yes`. The CLI generates and saves a stable Checkfu API key. Export `CHECKFU_API_KEY` as well if you need to supply your own. Deployment on macOS and Linux arm64/x64 is supported; Windows deployment is not yet qualified.

See the [project documentation](https://github.com/checkfu/checkfu#readme) for provider configuration and project examples.
