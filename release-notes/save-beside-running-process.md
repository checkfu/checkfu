# A workspace is saved while a process in it writes

A Session's workspace is saved also while a background process prints or a build writes files. A file that grows during the save is saved as it was when the save read it, and the next save adds the rest. If a file is rewritten, cut short or removed at that moment, the machine reads the workspace once more. When it saves an archive instead, a file that is rewritten at that moment can hold part of each version until the next save.

A file that is rewritten all the time, such as a database, can come back from such an archive as a mix of two versions. Stop its process, or export the data, before you rely on the copy.

Config changes: none
