# An answered approval request keeps what was asked

When someone presses **Approve** or **Deny** in a chat, the message now keeps the request, with the tool and what it was called with, followed by the answer. In a group in Slack and Discord it also names who pressed. Before, the whole message became `Approved.` or `Denied.`. On platforms whose messages cannot be edited, the new message with the answer repeats the request in the same way.

A press more than 24 hours after the message now says that the request expired, and that someone with access to the workspace can still approve or deny the call. It said that the request was already answered. This holds for requests sent from this release on, for seven days after they were sent. A press on an older one, or on one whose session was deleted, says that the request can no longer be answered.

Config changes: none
