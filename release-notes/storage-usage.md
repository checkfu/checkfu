# Usage counts each workspace's stored bytes once a day

Once a day each workspace's stored bytes are counted: its files, the current version of each artifact, and the memories in its memory stores. `GET /v1/usage` answers the latest count as `storage`, and each `/v1/usage/series` bucket answers the count taken on its day. Both are null before the first count and for a read filtered by agent, session or automation. Session workspace snapshots are not counted yet. The first count is taken the night after a workspace next stores a file, an artifact or a memory.

Config changes: none.
