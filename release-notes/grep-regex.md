# grep takes a regular expression when asked

The built-in `grep` tool accepts `regex: true` and reads its `query` as a JavaScript regular expression. A plain query is still matched as written. An invalid pattern is refused with the parser's error. A pattern over 1,000 characters, or one that repeats a group which itself repeats, such as `(a+)+`, is refused before it runs. Results keep the byte, line and match limits a literal search has.

Config changes: none
