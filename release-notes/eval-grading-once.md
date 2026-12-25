# Grade an eval run in one request at a time, however long it takes

- While one request grades an eval run, no other asks the same questions. That held for two minutes; it now holds until the grading is done.
- Each case's grades are stored as soon as its graders have answered. When grading is cut off, the next try asks only for the cases that have none. A case with several graders is stored when all of them have answered, so if one could not, the next try asks that case's others again.

Config changes: none.
