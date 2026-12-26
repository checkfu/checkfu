# A run keeps how its agent's turn ended when the Session is archived

`first_turn` of an Automation run stays `completed`, `failed` or `interrupted` after its Session is archived. The `outcome` filter of the run list finds these runs under the same value as before. A turn that was still running or waiting for an answer when the Session was archived is `terminated`. This holds for runs that already ended too.

Config changes: none
