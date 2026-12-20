# Search earlier sessions for the same person

Enable `history_search` and `history_read` in the reader agent's tool configuration. Both are off by default. With the root API key, use `PUT /v1/history_stores/{reader_session_id}` to grant that session access. For example, send `{"name":"Support","actor":"user_42","members":[{"type":"agent","id":"agent_support"}]}`. A member can also have type `session`.

Use a dedicated reader session for each person. Actor labels come from callers. Only give access to the reader session to people allowed to see the shared messages. The tools check the current turn's actor against the grant. Search considers the 50 most recent matching member sessions in the workspace's retained run index, up to eight at once. It returns user and agent messages from settled turns where every user message names that actor. Tool outputs and offloaded content stay out.

Use `POST` on the store's `/search` path with `query`, then `/read` with a returned `session_id` and `seq`. A search reports skipped sessions and whether more members matched. Delete the store to stop further reads. Previously returned messages stay in the reader session.

Config changes: none.
