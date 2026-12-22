# MCP rejects queries and fragments embedded in paths

Read and write batches now fail before the first call if any path contains `?` or `#`. Put parameters such as an expected version in the separate `query` field and omit fragments.

Config changes: none
