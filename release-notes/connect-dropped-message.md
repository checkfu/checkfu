# `sessions connect` ends when its message is dropped

`checkfu sessions connect` with piped input stops waiting when its message is dropped after an hour in the queue for a running slot. It says so and exits with an error. Other messages it sent are still waited for.

Config changes: none.
