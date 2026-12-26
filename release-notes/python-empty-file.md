# The Python client uploads an empty file

`client.files.upload` in the Python client takes a file without bytes, as the TypeScript client and `checkfu files upload` do. An open file that was already read to its end raises `ValueError` before anything is sent, and the error says to call `seek(0)` on it.

Config changes: none.
