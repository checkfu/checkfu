# Local tools stop when the message was dropped from the queue

When a workspace queues messages at its running limit, a message that waits an hour is dropped and gets no turn. `runWithLocalTools` and Python's `run_with_local_tools` then waited forever. They now throw an error that says the message was dropped.

`run_with_local_tools` on the Python `Checkfu` client refuses an `async` function with a `TypeError` that names `AsyncCheckfu`. Before, the function never ran and the agent got the text of a coroutine object as the answer.

Config changes: none.
