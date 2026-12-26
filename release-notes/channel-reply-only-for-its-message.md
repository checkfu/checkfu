# A channel answers a chat only for the chat's own messages

A chat gets a turn's answer, and its approval requests, only while a message of that chat is in the turn. When the message is taken back and the turn goes on for another message, nothing is sent to the chat. When the session is archived during such a turn, a chat whose message is in it still hears once that the request stopped.

Config changes: none
