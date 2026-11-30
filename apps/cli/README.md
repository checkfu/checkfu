# checkfu

The Checkfu command-line client. Requires Node.js 22.0.0 or later.

Build and install the package using the [deployment guide](https://docs.checkfu.com/self-hosting/deploy#install-the-cli). Run `checkfu --help` to see the available commands.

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

After installing the checkout-built CLI package, run this command from any directory.

```sh
checkfu deploy
```

The CLI signs in to your Cloudflare account, deploys Checkfu, and saves the connection. It prompts privately for a model provider key if you have not configured a provider or registered a custom harness. Your account needs Workers Paid and R2 enabled. The installed launcher downloads its deployment runtime and dependencies into its private cache.

`checkfu deploy` fetches the latest `origin/main` commit and uses that commit throughout the deployment. Run it again to update the server; no CLI update is needed for ordinary server changes. To update the CLI itself, build and install the package from a current checkout.

Run `checkfu deploy` again to update the same deployment using its saved key, stage, and account. Each server revision is supported on a fresh stage. Test the new revision on a separate stage before updating a stage that holds data you need. Use `--stage staging` to create or select a separate deployment. The CLI remembers the last selected stage. Settings and credentials live under `~/.config/checkfu` (or `CHECKFU_CONFIG_DIR`), separately from the source cache and installed CLI.

To permanently delete a deployment and its data, explicitly name the stage:

```sh
checkfu destroy --stage live
checkfu deploy --stage live
```

Destroy asks for confirmation. Pass `--yes` to approve it in a script. The second command creates the live stage again. Destroy uses the recorded source revision and both sandbox image digests. If an upgrade was interrupted, run `checkfu deploy --stage <name>` from the same configuration directory to finish it. Run it again afterwards to pick up newer commits. Use `deploy` for updates.

Non-interactive deployments require `--yes` before preparation begins. For unattended initial deployment, export `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Supply a model provider key such as `OPENAI_API_KEY`, or export both `CHECKFU_CUSTOM_HARNESS_URL` and `CHECKFU_CUSTOM_HARNESS_TOKEN` for a harness that manages its own model credentials. Run `checkfu deploy --yes`. The CLI generates and saves a stable Checkfu API key. Export `CHECKFU_API_KEY` as well if you need to supply your own. Deployment on macOS and Linux arm64/x64 is supported; Windows deployment is not yet qualified.

See the [project documentation](https://github.com/checkfu/checkfu#readme) for provider configuration and project examples.
