# A machine credential's placeholder variable is now random

The placeholder a session's machine sees in a credential's environment variable is now made at random each time the machine's host starts, so it no longer names the credential or repeats across sessions. The SDK no longer exports `machineCredentialPlaceholder`.

Config changes: none
