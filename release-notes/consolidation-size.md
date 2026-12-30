# Keep the whole notes file when consolidation reaches its size limit

A consolidation step now rejects a model reply over 100,000 UTF-8 bytes. If combining the reply with an edit made during the run would exceed that limit, the step takes the conflict exit and keeps the edit intact. In both cases the affected messages remain available for a later run.

Config changes: none
