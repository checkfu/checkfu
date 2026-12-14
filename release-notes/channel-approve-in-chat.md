# Approve a tool call from the conversation

When a channel turn waits for a tool call to be approved and the channel supports buttons, the conversation now gets a message with Approve and Deny buttons in place of the text notice. Only a sender the channel admits can answer, and each press counts once. A press answers the call the same way a `user.tool_confirmation` event does. The buttons are then replaced with the decision on channels that can edit a message; other channels get a short follow-up line. The turn then continues and replies as usual. A press for a call that was already answered, or whose wait ended, gets "This request was already answered." Channels without buttons still get the text notice.

Config changes: none
