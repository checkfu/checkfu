# Sessions wait quietly for a runner that is away, and list outputs without a machine

- A session whose machine cannot be reached, as when its self-hosted runner was stopped, is no longer tried every idle time without end. After four failed tries the next ones come further and further apart, up to six hours. A command in the session brings the normal idle time back. So when a runner comes back, the unsaved files of a session nobody uses may be saved up to six hours later.
- After a session's machine was lost, one turn starts a machine to list the session's outputs. The turns after it use that list until a command runs, where each of them started a machine before.

Config changes: none.
