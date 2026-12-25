# The model list includes the providers you saved a key for

`GET /v1/models` and `checkfu models list` now list the models of DeepSeek, Google Gemini, Groq, Mistral, Together and xAI in a workspace that holds a key for that provider, and `GET /v1/models/{model_id}` answers for each of them. An ID such as `groq/openai/gpt-oss-120b` is the one an Agent takes. The list comes from the tables in this release, with limits, and with prices where they are known, so it needs no new save for a key you already have.

A model outside those tables still runs under its ID without being listed. Vercel AI Gateway has no table, so its models are not listed.

Config changes: none.
