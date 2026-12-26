# `checkfu apply` updates an Environment's variables, files and services

When an Environment's file leaves out `config.networking`, `checkfu apply` now compares and sends every config field the file sets, including `env`, `files` and `services`. Fields the file leaves out keep their saved values, as before. The next apply updates an Environment whose file already differs in one of these fields; `checkfu apply --dry-run` shows the change first.

Config changes: none.
