# Slack channel setup says when it needs HTTPS

A Slack channel on a deployment without a public HTTPS address told you to "create the app from setup.manifest", but there was no manifest. It now says the app needs a public HTTPS receiver URL. `checkfu channels add slack` no longer repeats the remaining steps and the deadline.

CLI flags that take an ID now read, for example, "Automation run ID" in `--help`. Before, they read "automation run id parameter". A missing decision key no longer mentions a "decide node" when you call `POST /v1/decisions` directly.

Config changes: none
