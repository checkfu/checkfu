# One unreadable image no longer fails every later turn

When a model provider refuses a request because of an image in it, the request is sent once more with its images replaced by a line of text, and those images are left out of the session's later requests.

Config changes: none
