# Faster type checks with `@checkfu/sdk/fetch`

A call with `@checkfu/sdk/fetch` no longer makes TypeScript work out the types of every operation. A small program with one call needs 38,012 type instantiations, where it needed 2,090,018. The types accept and refuse the same calls as before.

You no longer need to install `effect` to compile code that uses this entry.

Config changes: none
