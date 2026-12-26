# A chat says when a limit was reached, a conversation ended, or an answer was cut

When a spend limit or a budget stops a turn before it answers, the person in the chat reads "I can't answer now: a usage limit was reached. Whoever runs this assistant can raise it."

When a failed turn ended the conversation's Session, that turn and each later message get one notice: "I can't go on in this conversation. Whoever runs this assistant can start a new one." The event log names the Session in `session_unavailable`; archive it to let the chat go on. A notice the platform puts off is sent again like a reply, and one that may have arrived is not repeated.

An answer that is longer than the chat takes ends with "(The rest was too long for this chat.)". This is so for a text message over 1,600 characters, an answer of more than 10 messages, and one over 16,384 characters.

Config changes: none
