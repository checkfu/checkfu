# Explain held messages sent to an agent

When `checkfu agents message` waits and the receipt says queued, the CLI reads the run once. If a previous turn stopped and the message needs intervention, the CLI reports the reason and exits with code 1. The compact receipt stays on standard output. With `--no-wait`, the CLI skips the read.

Config changes: none
