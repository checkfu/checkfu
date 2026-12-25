# The CLI says when the dashboard refused a browser sign-in

When the dashboard refused a browser credential, at `checkfu login --browser` or when a command renewed an expired browser grant, the CLI reported that the dashboard "could not complete the browser grant" and suggested checking the deployment URLs. It now says the dashboard refused the credential and prints the command that signs in again. A dashboard that cannot be reached is reported as such, with its address. `checkfu logout` says when the dashboard refused to revoke the grant and that the saved connection was kept.

Config changes: none
