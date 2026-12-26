# A summary of a long conversation has room for the model's thinking

When a conversation fills the model's context window, Checkfu has the model summarize the older part. That summary now has the same output limit as an answer: up to 32,000 tokens, thinking included, or the model's own maximum when it is lower. It was 13,107 tokens.

When a summary stops at its limit, Checkfu asks once more for the same text with the least thinking the model allows. If thinking alone uses up the limit again, the summary fails at once. If the text did not fit the window, or the summary was cut off while it was being written, Checkfu splits the text and summarizes the parts, as before.

When a backup model takes over, it is asked for no more output than it can write.

A session whose summary kept failing at the old limit tries again with its next message.

A spend limit or a blocking budget holds back what a summary may cost at most. That amount is higher now, so a summary can be refused earlier when little is left.

Config changes: none
