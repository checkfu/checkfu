# One definition for a local tool and the agent that calls it

The model sees a local tool only when the agent declares it. The `inputSchema` of a `defineTool` result now has the type `agents.create` takes for a custom tool's `input_schema`, so one definition can serve both, as the TypeScript SDK reference shows. `@checkfu/sdk` also exports the types `ErasedLocalToolDefinition`, which `defineTool` returns, and `LocalToolJsonValue`, which a tool receives and returns.

The SDK pages say how to follow a later message: a stream without `after` starts at the Session's first event, so pass the `seq` of the newest event read before you send.

Config changes: none.

Breaking: a schema typed so that a field may be `undefined` no longer compiles as `inputSchema`. Leave such a field out.
