# The CLI says when the dashboard refused a browser sign-in

When the dashboard refused a browser credential, at `checkfu login --browser` or when a command renewed an expired browser grant, the CLI reported that the dashboard "could not complete the browser grant" and suggested checking the deployment URLs. It now says the dashboard refused the credential and prints the command that signs in again. A dashboard that cannot be reached is reported as such, with its address. `checkfu logout` says when the dashboard did not confirm that the grant is revoked, and removes the saved connection all the same.

Config changes: none
