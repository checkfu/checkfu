# The SDK can decode an artifact download's error answer

`@checkfu/sdk/FileTransfer` exports `decodeArtifactContentResponse`, next to `decodeFileContentResponse`. `checkfu artifacts download` uses it to read the raw response: it streams a 200 to the file and refuses a 206 or 304 it did not ask for.

Config changes: none.
