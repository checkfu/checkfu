# A finished model request counts against the session's spend limit once

A session now saves a finished model request and adds its cost to the session's own spend limit in one write. A restart at any point leaves both saved or neither, and a repeated report changes nothing.

Config changes: none
