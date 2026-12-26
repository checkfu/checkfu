# A message's image is read again before the turn fails

When storage does not hand over an image of a message or of a custom tool's result, the turn reads it up to six times, over about 15 seconds, before it fails. One failed read used to end the turn. No model request has been sent for that step yet, so none is paid twice.

The error is still `image_unavailable`, but its message now says which case it is: the image `could not be read`, and to send the message again and then to upload the image again, or it is `no longer available`, because its file was deleted. A deleted image still fails the turn at once. An interrupt ends the turn before the next try, as interrupted.

Config changes: none.
