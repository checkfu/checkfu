# save_artifact says why a large artifact is not saved

`save_artifact` saves an artifact of at most 256 files. When a save would hold more, such as one with `save_to` for a mounted artifact that has 300 files, the message now gives the tool's limit and how many files the artifact would hold, and says that an artifact with more files is saved through the API. It said that an artifact holds 1 to 256 files, but one saved through the API holds up to 1,000. Mounting a larger artifact with `read_write` stays allowed.

Config changes: none
