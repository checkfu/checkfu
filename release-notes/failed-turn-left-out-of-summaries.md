# A turn that kept no answer stays out of the model's context

When a turn keeps no answer, the model should not see it in later turns. Its text could still reach the model through a summary: one made by a compact that began while the turn ran, or one made while Pi answered a message that reached the turn too late. In the second case an ordinary, answered turn was affected too: the conversation before it could be replaced by a summary of that late work.

The conversation before such a turn now comes back word for word, whoever made the summary. A summary that covers only what came before the turn is kept, and so is a reset.

A compact that arrives just as a turn starts is now refused with `409`, like one that arrives while the turn runs. It costs nothing, and the same request, with the same `Idempotency-Key`, works once the session is idle. A turn that fails or is stopped does not wait for a running compact.

Config changes: none
