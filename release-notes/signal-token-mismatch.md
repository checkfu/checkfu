# A wrong signal token answers its own error

Resuming a signal wait with a token that is not the wait's own answered 409 "The wait already ended with another outcome." while the wait was still open, so a caller stopped trying. It now answers 400 with the code `signal_token_mismatch`, "The signal token does not match this wait.", and the run keeps waiting. The 409 stays for a wait another answer already ended.

Config changes: none
