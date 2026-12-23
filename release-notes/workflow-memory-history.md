# What a workflow writes to memory has a version history

A `memory` step and a `consolidate` step now save a version with every write, with `automation_run:<id>` as its author. Before, their writes changed the memory but left no version. They could not be read back later, and redacting a memory that only a workflow had written failed with "The memory has no saved version to redact".

Memories written by a workflow before this change get a version the next time they are written.

Config changes: none
