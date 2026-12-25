# Waiting for the repair of a stored setup has a limit

A Session that has to build a damaged stored setup again no longer waits without end when the file storage refuses its request to start the repair. After ten minutes the start of the machine fails with the storage's error.

Config changes: none.
