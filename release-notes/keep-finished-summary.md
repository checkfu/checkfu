# A failed turn keeps the summary of the earlier conversation

When a long conversation no longer fits into the model's context window, the Session summarizes its older part and goes on. If that turn then failed, for example because the provider's answer broke off, the summary was dropped and the full history came back. The next turns could pay for another summary, or fail with a conversation that is too long, also after the provider was back.

The summary now stays when it covers only what came before the failed turn. The newest messages before that turn stay word for word, and nothing of the failed turn is kept. After a failed turn a larger model therefore also starts from the summary. Every event stays readable.

Config changes: none
