# Deleting a session deletes the images sent inside its messages

An image sent as base64 inside a message is stored as a File. Deleting the session now deletes that File too, and a `file.deleted` webhook is sent for each one. The File stays when something else uses it: a fork of the session, a request that names its `file_id` in a message, a mount, an automation or a channel, or a download link made for it. Files you uploaded, files a session saved, images from chat channels, and images stored before this release stay as they are.

Creating a channel whose `resources` name a File that does not exist now answers 404, instead of making a channel that cannot open a session.

Breaking: an app that kept the `file_id` of such an image, without naming it in one of those requests, gets 404 for it after the session is deleted. To keep an image for longer, upload it with `POST /v1/files` and send its `file_id`.

Config changes: none.
