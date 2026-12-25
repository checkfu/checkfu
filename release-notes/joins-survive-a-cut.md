# Finish a run that is interrupted while it takes a child's result

A workflow run that waits for another automation, for a list of them or for parallel branches could be interrupted just as it took their result. It then ended as failed, although the other runs had succeeded. It now takes the result again and goes on. The same holds for a run interrupted just before its wait was opened.

Config changes: none
