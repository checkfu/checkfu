# Repository mounts name what collides, and a taken path is not a clone

A session whose repositories share a URL (compared without case) or whose mount paths are equal or nested is refused with a 400 that names both resources and their paths. A repository whose mount path already holds a directory that is not a clone now fails its clone with a message saying so, instead of being counted as cloned.

Config changes: none
