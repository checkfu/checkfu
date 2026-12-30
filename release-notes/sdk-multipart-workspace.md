# TypeScript uploads keep the workspace you started with

The Promise SDK now uses the original request options for every part of a file over 16 MiB. Changing a shared headers object after calling `files.upload` can no longer send the upload to another workspace.

Config changes: none
