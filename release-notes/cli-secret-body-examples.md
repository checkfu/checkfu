# Clearer connection errors, and examples for secrets on stdin

- When a request gets no answer, the TypeScript SDK now says why, such as `ECONNREFUSED` or `ENOTFOUND`, and tells you to check the address. The CLI uses the same sentence, and now names the reason on Node.js too.
- The CLI and the SDK refuse a base URL without `https://` or `http://` and show an example.
- `--help` of a command that reads a secret only from stdin, such as `checkfu vaults:credentials create`, now shows what to write in the file.

Config changes: none
