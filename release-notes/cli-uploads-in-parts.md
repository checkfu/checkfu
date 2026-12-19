# The CLI uploads files of up to 500 MiB

`checkfu files upload` sends a file over 16 MiB in parts read from disk one at a time, retrying a failed part on its own, and checks the whole file by SHA-256 when it completes. `--idempotency-key` applies to files of up to 16 MiB.

Config changes: none
