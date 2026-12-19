# An output directory over its limits keeps the files that fit

When `/mnt/session/outputs` holds more than 500 files, or more than 4,000 files and folders, the capture now keeps the first 500 files in path order as Files and lists the rest under `skipped`, so the turn's outputs are still saved. Before, nothing was saved. When too many files are past the cap to name one by one, a single line counts them.

Config changes: none
