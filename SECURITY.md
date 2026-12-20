# Security

## Report a vulnerability

Report it privately through GitHub: on this repository's **Security** tab, choose **Report a vulnerability**. Do not open a public issue or pull request for it.

Include what you found, the steps to reproduce it, the Checkfu version (`checkfu --version`, or the deployed release) and what an attacker could do with it.

We aim to acknowledge a report within 3 working days and to agree on a fix and disclosure date with you after that. We credit reporters who want to be named.

## Scope

In scope:

- The API Worker, the MCP Worker and the Dashboard in `apps/`
- The `checkfu` CLI and the self-hosted runner
- The SDK in `packages/sdk`
- The sandbox image built from `packages/pi/container`

Out of scope:

- A self-hoster's own Cloudflare account, credentials and deployment settings
- Attacks that need control of the machine running the CLI or the runner
- Findings in third-party services Checkfu calls, which belong with those services
