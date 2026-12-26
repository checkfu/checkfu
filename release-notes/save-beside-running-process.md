# A workspace is saved while a process in it writes

A Session's workspace is saved also while a background process prints or a build writes files. A file that grows during the save is saved as it was when the save read it, and the next save adds the rest. If a file is rewritten, cut short or removed at that moment, the machine reads the workspace once more. When it saves an archive instead, a file that is rewritten at that moment can hold part of each version until the next save.

Config changes: none
