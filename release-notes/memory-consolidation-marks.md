# Workspace storage for memory consolidation marks

The workspace now records, for each memory file, how far it has folded in each of an agent's sessions. It can list the agent's settled sessions with events the file has not folded in yet, oldest first. It moves the marks in one transaction with the file's write, so a write refused by its precondition moves no marks. The consolidate step of automations that uses this comes next.

Config changes: none. Tenant storage gains a `memory_consolidation_marks` table (migration 37).
