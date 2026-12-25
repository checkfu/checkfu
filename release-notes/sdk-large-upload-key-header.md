# A large `files.upload` accepts an `Idempotency-Key` header

In the TypeScript SDK, `files.upload` of a file over 16 MiB failed with "files.createUpload takes no idempotency key" when the key was given as an `Idempotency-Key` header, though the same key given as the `idempotencyKey` option was accepted. Both forms are now accepted and left out: a file sent in parts needs no key, because each part is retried on its own.

Config changes: none
