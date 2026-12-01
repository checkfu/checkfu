# DeepSeek Durable Objects

A durable DeepSeek agent loop for a SQLite-backed Cloudflare Durable Object. The runtime persists the native session log, recovers interrupted turns, and resumes parked tools.

Import `openDeepSeekSession` from `deepseek-durable-objects`. Construct one runtime per Durable Object and pass its storage, a stable session ID, the initial model configuration, and a tool host. Keep the provider and model fixed for that runtime. Call `submit`, `settle`, and `abort` from the host's turn lifecycle. The host drives recovery when the Durable Object alarm fires.

Add `deepSeekWorkerdBuild` from `deepseek-durable-objects/workerd` to the Worker's bundler plugins and enable `nodejs_compat`. The plugin adapts the published DeepSeek SDK entry points for workerd. For Alchemy, load it in the Worker source provider so it runs in the build sidecar.

The host supplies credentials, authorizes tools, and decides how to publish text and usage. Tool results carry rendered text and an error flag. A paused tool carries a serializable host action that the runtime stores alongside its native call. A usage ledger can scope each SDK request with `withDeepSeekDispatch` from `deepseek-durable-objects/transport`.

## Repository extraction

The workspace package uses registry dependencies and a small structural storage interface. The package directory can move with its manifest, TypeScript configuration, and tests. Add a release workflow in the standalone repository. Once a release is available, replace Checkfu's workspace dependency with the published version.

Checkfu owns model admission, workspace tools, application approvals and tool results, usage receipts, and the Alchemy adapter for its Worker. The Checkfu adapter passes its existing native session identifier and preserves its persisted log and operation keys.
