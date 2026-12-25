# Files are deleted when their lifetime ends

A File uploaded with `expires_in_seconds` is now deleted, its bytes erased and `file.deleted` sent when its `expires_at` is reached, also when nobody reads or lists Files. From that moment every place that takes a File ID treats it as deleted, the uploads directory of a Session that mounts it included. A File that reached its `expires_at` before the update is deleted within a day of it. After a rollback and a second update, a File uploaded in between is deleted within a day of its `expires_at`.

Config changes: none
