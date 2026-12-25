# `checkfu channels add` refuses a `--setting` the channel does not have

`checkfu channels add telegram --setting domian=example.com` ignored the misspelled setting and created the channel with the default. It now exits 2 before anything is stored or created, naming the unknown setting and the ones the channel takes.

Breaking: `checkfu channels add` for a new channel with a `--setting` key the channel does not have exits 2 where it exited 0 and ignored the key. Correct or remove the key.

Config changes: none
