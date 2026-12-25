# Commands run in sessions whose memory stores or artifacts have names in any script

- A memory store or artifact whose folder name has letters outside English, a space, or more than 128 characters, such as `/mnt/memory/顧客メモ`, is placed in the session's machine like any other. Before, every command of that session failed.
- A memory with a file name longer than 255 bytes, which no Linux file system can hold, is left out of the machine and stays in its store. Before, it made every command fail. A store or artifact with such a folder name is left out the same way. The result of the next command names the memory that was left out, once, and says that the `read` and `edit` tools still reach it.

Config changes: none
