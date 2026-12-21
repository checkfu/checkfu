# Fit large message images to a model turn

Upload a large photo as a file and send its file ID in a message. If the combined input exceeds the turn limit, the API can send a scaled JPEG copy while preserving the original upload. Images that already fit are unchanged. Oversized GIFs and images that cannot be converted still return 400. Request body and queue limits still apply.

Config changes: the API worker uses the MESSAGE_IMAGES binding for image transformations. Transformations may incur usage charges on the deployment account.
