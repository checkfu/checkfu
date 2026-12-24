# A run start that fails can be retried, and never keeps a slot

- A one-time schedule whose start failed is tried again and runs. Before, the retry was taken for a duplicate, so the Automation paused without ever having run.
- A start cut before its run existed no longer holds a concurrency slot for good. An Automation at capacity checks its older runs every five minutes and frees the slots of runs that never started or have ended.
- A poll that started a run but could not save its cursor finds that run the next time instead of starting a second one for the same items.

Config changes: none
