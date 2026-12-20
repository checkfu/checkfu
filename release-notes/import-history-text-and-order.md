# Imported messages pass the sent-message checks

`POST /v1/sessions/{id}/import-history` refuses, with 400:
- a message whose text is empty or over 16,384 characters, as for a sent `user.message`;
- a message whose `at` is earlier than the message before it, in the same call or at the end of the previous call. The log's times then run oldest first, as `messages` says.

Config changes: none.
