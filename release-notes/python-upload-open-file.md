# Python uploads an open file

`client.files.upload` in the Python client takes a file opened with `"rb"` as well as bytes, on `Checkfu` and `AsyncCheckfu`. It reads the file from where it stands, one part of 8 MiB at a time, so the file is never in memory as a whole. A part that fails is sent again as before. When the upload fails for good, the file stands where it stood before, so it can be passed again.

Config changes: none.
