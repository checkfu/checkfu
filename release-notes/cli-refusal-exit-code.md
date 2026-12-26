# `checkfu run` exits 1 when a turn ends in a refusal

A refusal means that the model declined, or that it repeated one tool call as often as the Agent's `max_identical_tool_calls` allows. `checkfu run` and `checkfu sessions wait` now say so on standard error and exit 1, so a script or CI job does not go on as if the work was done. The text of the refusal still goes to standard output, also with `-r` and `--transform`.

Breaking: `checkfu run` exits 1 when the turn ends in a refusal, where it exited 0. A script that treats a refusal as a normal answer has to accept exit code 1 and read `stop_reason.type` in the JSON output, which is `refusal`.

Config changes: none.
