# Store a file again after an interrupted repository clean-up

If the clean-up of a session's repository was interrupted while it deleted unused files, saving a file with the same content later could skip the upload, and the file could not be read afterwards. The file is now stored again.

Config changes: none
