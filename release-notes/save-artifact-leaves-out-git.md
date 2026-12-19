# save_artifact leaves out .git

The built-in `save_artifact` tool now leaves out any `.git` folder or file, and its result says so ("with 1 file; .git was left out"). Saving a cloned repository keeps its own files, not its git internals and remote URL. A folder that holds nothing but `.git` is refused as holding no files.

Config changes: none.
