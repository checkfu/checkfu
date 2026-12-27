# Keep Dockerfile variables in order

A later `ENV` assignment no longer changes the value earlier setup steps
use. The Dockerfile importer now reports assignments it cannot preserve,
such as introducing a new variable after a setup command. Strict import
refuses those files.

Config changes: none
