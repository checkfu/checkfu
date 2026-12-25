# One definition for a local tool and the agent that calls it

The model sees a local tool only when the agent declares it. The `inputSchema` of a `defineTool` result now has the type `agents.create` takes for a custom tool's `input_schema`, so one definition can serve both. `@checkfu/sdk` also exports the types `ErasedLocalToolDefinition`, which `defineTool` returns, and `LocalToolJsonValue`, which a tool receives and returns.

The `stopReason` that `runWithLocalTools` returns now names the known reasons in its type. It still accepts any string, because a newer server may send another reason.

Config changes: none.

Breaking: a schema typed so that a field may be `undefined` no longer compiles as `inputSchema`. Leave such a field out.
