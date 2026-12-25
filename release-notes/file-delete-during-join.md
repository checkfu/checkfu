# Deleting a file and joining its uploaded parts take turns

When a file uploaded in parts is deleted, or its upload is given up, while its parts are being joined, the deletion now waits for the join and then removes the joined bytes.

Config changes: none
