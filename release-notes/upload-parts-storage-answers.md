# An upload in parts says to retry when storage is unavailable

Starting, reading, sending a part of and completing an upload in parts now answer 503 with "File storage is unavailable. Retry the request." when file storage fails, as a plain file upload does. The parts already received stay, so the upload goes on from there.

Config changes: none.
