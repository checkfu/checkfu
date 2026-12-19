# Large mounted files no longer stop a session's machine from starting

Artifact, file and skill mounts are written into the machine from storage in 4 MiB parts instead of being read whole first, so an artifact of up to 1 GiB mounts without holding its bytes in memory. The mounted files are unchanged.

Config changes: none
