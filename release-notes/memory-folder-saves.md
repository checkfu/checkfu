# Memory files in a machine are saved and refreshed one step at a time

A Session's memory stores appear as folders under `/mnt/memory` in its machine. A stored memory is now removed only when its file was removed after the folders were completely written. Commands of one message that run side by side share the same folders. What a background process wrote after the last command is saved before the next command gets fresh folders. If that save fails because the folder cannot be read or the store does not answer, the folders stay as they are for one command and the next one tries again. A memory change that the store does not accept no longer holds back the other changes. The command's result names it, or the next command's when the turn had ended.

Config changes: none
