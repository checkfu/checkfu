# A refused HTTPS request on a self-hosted machine names the setting to change

When the runner refuses a machine's HTTPS request, its answer now holds the reason: the host, and that it belongs in the environment's `allowed_hosts` or the runner's `--allowed-hosts`. It stands in the status line and in the body, as it already did in the body for HTTP. Programs that print the status line, such as those written with Python's `urllib`, show it. `curl` and `git` still print only the status 403.

Config changes: none.
