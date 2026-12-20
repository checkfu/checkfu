---
name: checkfu-setup
description: Set up Checkfu, open-source managed agents on Cloudflare, and run a first agent from the command line. Use when asked to install, deploy or connect Checkfu.
---

# Set up Checkfu

Follow these steps in order. Each links to the page that explains it; read that page when a step fails.

1. Install the CLI. It needs Node.js 22.18 or newer.

   ```sh
   npm install -g checkfu
   ```

2. Deploy to the person's Cloudflare account, or connect to a deployment that already exists. A deploy needs a Workers Paid account with R2 enabled, and it opens a browser to sign in to Cloudflare. Export a model provider key first (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY`). See [Deploy](https://docs.checkfu.com/self-hosting/deploy).

   ```sh
   checkfu deploy
   # or, for an existing deployment:
   checkfu --base-url https://<api-worker>.workers.dev login
   ```

3. Check the deployment. `checkfu doctor` reports what is missing. `--probe` also runs one no-op turn.

   ```sh
   checkfu doctor --probe
   ```

4. Create an agent. Pick `CHECKFU_MODEL_ID` from `checkfu models list`, which lists the models the provider key can use. See [Agents](https://docs.checkfu.com/concepts/agents).

   ```sh
   checkfu agents create --name Assistant --model "$CHECKFU_MODEL_ID" --transform id -r
   ```

5. Send a first prompt. `checkfu run` starts a session and prints the reply. See [Sessions](https://docs.checkfu.com/concepts/sessions).

   ```sh
   checkfu run --agent Assistant "Write a short status report."
   ```

6. Connect an MCP client. Add a Streamable HTTP server whose URL is the MCP address `checkfu deploy` printed (it ends in `/mcp`), with the header `Authorization: Bearer <API key>`. See [MCP server](https://docs.checkfu.com/reference/mcp).

Every endpoint is described in this deployment's [OpenAPI document](/openapi.json). Every command is listed in the [CLI reference](https://docs.checkfu.com/reference/cli).
