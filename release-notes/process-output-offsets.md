# `process_watch` says from which offset to go on after a match

- After a matching line, `process_watch` names the offset to read or watch on from, so the next watch does not find the same line again.
- Its pattern is described as what it is, a JavaScript regular expression, and a refused pattern says how to write it.
- A read of long process output, by the tool or the API, ends between two characters instead of inside one.

Config changes: none
