# Cancelling an automation run also stops the turn it is just sending

When a run is cancelled while an agent step sends its first message or a revision, or a `batch` step sends an item's message, that turn is stopped as well. A `batch` step starts no further item then.

Config changes: none
