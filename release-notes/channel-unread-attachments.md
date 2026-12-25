# Chat messages arrive even when their attachment does not

A Slack message whose image could not be read, or whose Agent's model takes no images, now names that image and the reason in the text the Agent gets. Before, a message with a text arrived without a word about the image, and an image sent alone was dropped without an answer or an event.

While an attachment cannot be read for now, its message waits until two minutes after it was sent and then arrives without it. A message whose turn in the conversation comes later than that gets one try, and a second if the first failed quickly. Before, it waited ten minutes and was then dropped as `message_expired`.

Config changes: none
