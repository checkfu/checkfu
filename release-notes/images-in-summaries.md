# A summary of a long conversation knows where images were

When the older part of a conversation is summarized, the model that writes the summary now reads `[image]` wherever a message or a tool result had one. Before, images were left out without a word, and a message that was only an image was missing, so the summary could not say that one was sent. The images themselves are still not part of the summary.

Config changes: none
