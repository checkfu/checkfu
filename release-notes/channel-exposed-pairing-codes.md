# Keep exposed pairing codes out of the agent's conversation

When someone mentions the bot in a room with a live pairing code or quotes a code in a longer message, the channel revokes the code and ignores the message, including redeliveries. Previously the agent could receive the message if the sender was already admitted. To link an account, send the code alone in a direct message.

Config changes: none
