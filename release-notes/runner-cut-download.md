# A download that breaks off fails behind a self-hosted runner

When a server stops sending in the middle of an HTTP answer, the runner's proxy closes the machine's connection, so the program in the machine sees a failed download. This holds for every plain HTTP download that passes through the proxy, and for the machine's own traffic with Checkfu. HTTPS connections to other hosts pass through unread, as before.

A request that fails before its answer starts gets `502` with the reason, as before.

Update the runner to get this.

Config changes: none
