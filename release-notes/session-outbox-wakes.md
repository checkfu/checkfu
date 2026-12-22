# Avoid empty Session retries

Sessions now wait until the next eligible delivery when a retry is backing off. Newly queued work can still bring the wake forward, including after a restart.

Config changes: none
