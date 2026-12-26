# CLI commands that wait for a run exit with its result

`checkfu sessions:runs create --wait`, `checkfu runs create`, `checkfu agents message` and `checkfu inbound-channels test` now end like `checkfu run`, with the reason on standard error: 6 when the model provider rejected its key, 1 for another failure, a refusal or a spend limit, 3 when a tool call waits for an answer, and 7 when the run is still going after `--timeout-ms`. `runs create` stops the run at its timeout and exits 1. Standard output does not change.

A reply that does not match `--output-schema`, or a `--verify` command that does not pass, exits 1. `checkfu sessions wait` does the same for the last run. The run's own status stays `completed`.

`agents message` cannot tell a refusal from a reply, because its answer has no stop reason. It exits 0 for both.

Breaking: these commands used to exit 0 whenever the API answered. A script that reads `status`, `output_grade` or `verification` from the JSON output has to accept a non-zero exit code first, for example with `|| true` under `set -e`.

Config changes: none.
