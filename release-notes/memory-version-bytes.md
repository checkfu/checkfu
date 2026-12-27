# Memory history preserves leading byte order marks

Importing a memory with `--content @file` keeps every character in the file. Reading a saved memory version now returns the original text, including a leading UTF-8 byte order mark. A version containing only that mark no longer appears empty.

Config changes: none
