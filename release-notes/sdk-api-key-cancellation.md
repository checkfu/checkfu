# Cancel requests while the SDK waits for a key

The TypeScript Promise client now honors request deadlines, caller cancellation and `client.close()` while waiting for an asynchronous API key. A late key cannot start a cancelled request. A retry asks the provider for a fresh key.

Config changes: none
