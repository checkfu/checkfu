# `checkfu channels add` refuses a `--setting` the channel does not have

`checkfu channels add telegram --setting domian=example.com` ignored the misspelled setting and created the channel with the default. It now exits 2 before anything is stored or created, naming the unknown setting and the ones the channel takes.

Config changes: none
