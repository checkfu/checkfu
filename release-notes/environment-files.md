# An environment writes files for its machine

An environment's config takes `files`: up to 100 text files, each with an absolute path, its content and an optional `executable`, written as root after the packages and before the setup script or steps. A file holds up to 256 KiB, and all files together up to 1 MiB. Environments without files keep their setup layers.

Config changes: none
