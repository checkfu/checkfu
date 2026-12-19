# A workspace can archive the heavy events of old turns

Set `event_archive_after_turns` on a workspace to keep that many settled turns of each session inline. When a turn ends, the tool calls, tool results and thinking of older turns move to the artifact bucket, a few turns at a time, so a long-lived session's object stays small. Every event is still listed and read by sequence, forks copy them in full, and messages stay searchable. Off by default.

Config changes: none
