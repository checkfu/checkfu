# Agents know when to post in a chat themselves

A Channel posts the Agent's answer to a chat message by itself. In a turn that something else started, such as a workflow's `message` step or a scheduled follow-up, the Agent posts with `send_channel_message`. The tool's description now says this, and the Channels page explains how to allow it.

Every request of an Agent that has this tool carries the description, which is about 25 tokens longer.

Config changes: none.
