# A write answered by something else than the API says that it may have been done

- When a write gets a good status with an answer that is not the API's, such as the web page of a sign-in network, the errors of the TypeScript SDK and the CLI now end with `It may have been done: look before you repeat it.` With your own idempotency key the SDK leaves the sentence out, and the CLI says to try again with the same key.
- `checkfu run` then names the session it had opened and says that the prompt may still be running.
- After a write that may have been done, the CLI names the server it used and no longer adds `Correct the address and run the command again.`

Config changes: none
