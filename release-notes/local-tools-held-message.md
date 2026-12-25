# Local tools stop waiting for a message that is held back

When an earlier turn ends with a refusal or at a spend limit, the messages behind it wait for the Session's next message. `runWithLocalTools` in the TypeScript SDK and `run_with_local_tools` in the Python SDK waited without end for such a message. They now return with the earlier turn's stop reason, such as `refusal` or `budget_reached`, and an empty `text`.

The Session still has the prompt, so do not send it again: the next message starts it too. After a stop at a spend limit, raise the limit first.

Config changes: none.
