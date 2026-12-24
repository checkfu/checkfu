# SDK fixes for long text and long waits

- The Python client no longer breaks an event that contains a line separator character (U+2028, U+2029 or U+0085). The stream raised a JSON error before.
- The Python client waits 600 seconds by default, like the TypeScript one. It waited 60, as long as `agents.message` may hold a request, so a call could time out as its answer arrived.
- `runWithLocalTools` cuts a tool result longer than 16,384 characters and marks the cut. The API refused such a result before, which failed the call after the tool had run. The returned tool runs still hold the whole text.

Config changes: none
