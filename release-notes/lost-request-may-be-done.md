# A connection error says when a request may have been done

When the connection breaks after a request that writes, such as a run or a new budget, the error of the CLI and of the TypeScript clients now ends with "It may have been done: look before you repeat it." It stays away when no connection was made, as with a refused connection or an unknown host, and for requests that only read.

Config changes: none.
