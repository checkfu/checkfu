# Saving many session outputs uses less memory

Checkfu retains up to 4 MiB of small files between workspace reads. It reads additional files again while saving them and skips any whose contents changed. If another turn starts during that second read, Checkfu skips the output list. Files already saved remain available, just as they do when saving large files.

Config changes: none
