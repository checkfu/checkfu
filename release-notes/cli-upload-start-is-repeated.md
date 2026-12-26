# `checkfu files upload` repeats every request of an upload in parts

For a file over 16 MiB, `checkfu files upload` sent only the parts again after a lost connection, a `408`, a `429` or a `5xx`. A failure of the request that starts the upload, or of the one that completes it, ended the command. Both are now sent up to three more times, as the parts are.

Config changes: none.
