# Stop a background process immediately after starting it

A stop request can arrive before the new process has its own group. Checkfu now retries the termination signal until the group accepts it or the existing grace period ends. Previously the command could keep working for five seconds and then be killed without a chance to finish cleanup.

Reading output as the command exits now returns its exit code even when it finishes during the status check.

Config changes: none.
