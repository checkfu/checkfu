# A chat channel tells the sender when a restart stopped their turn

A turn that stops before it answers because its runtime restarted, and not because someone interrupted it, now replies in the channel with the same short notice as a turn that fails: "I stopped before I could finish that request. You can ask again." Before, the sender got no reply at all. A turn that someone interrupts through the API or the dashboard still posts no notice, and a message that arrived during the stopped turn is still answered in a turn of its own.

Config changes: none.
