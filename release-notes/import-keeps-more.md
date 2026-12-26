# An imported conversation continues from more of it

After `POST /v1/sessions/{session_id}/import-history`, the agent's first turn reads the newest 80,000 characters of the import, with the `summary` counted in, however many messages they are. It read at most 16 exchanges and 32,768 characters. Text in a script that takes several bytes a character, such as Chinese, keeps fewer characters, and never fewer than 32,768.

**The first turn after a long import costs more:** it reads about 20,000 tokens of history, where it read about 8,000 or fewer. Later turns send that history again until it is summarized, as with every conversation. To pay for less, import fewer messages and give a `summary`.

When the conversation nears the model's context window, Checkfu summarizes the older part of the import by itself. The history a fork starts with can now be summarized in smaller parts too.

Conversations imported before the upgrade stay as they are.

Config changes: none
