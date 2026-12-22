# Stop reading cancelled uploads

Cancelling an upload now releases its stream reader and asks the source to stop. Closing the Promise client or interrupting the Effect fiber also stops a pending read. A cancelled read sends no file bytes to Checkfu.

Config changes: none
