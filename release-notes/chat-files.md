# Send files to a chat conversation

`POST /v1/inbound_channels/{channel_id}/conversations/{conversation_id}/messages` takes `files: [{ file_id }]`, and the `send_channel_message` tool takes `files` as up to 4 paths in the workspace. Each file is added to the message as its name and a download link that works for 24 hours for anyone who has it. Before, a message was text only, so a file the agent made had to be fetched through the API or the Dashboard. The approval for the tool names the files.

An agent cannot send files from a channel made before this release until the channel is next updated.

Config changes: none
