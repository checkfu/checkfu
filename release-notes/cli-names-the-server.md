# The CLI names the server when it does not answer or refuses the key

When a connection fails or the server refuses the API key, the CLI now adds one line: the server it used, whether the address came from `--base-url`, `CHECKFU_BASE_URL`, the saved login or the default, and what to do next. It never prints the key.

Config changes: none
