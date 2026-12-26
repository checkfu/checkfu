# A summary of a long conversation has room for the model's thinking

When a conversation fills the model's context window, Checkfu has the model summarize the older part. That summary now has the same output limit as an answer: up to 32,000 tokens, thinking included, or the model's own maximum when it is lower. It was 13,107 tokens.

When thinking still uses up the limit, Checkfu asks once more for the same text with the least thinking the model allows. It no longer splits the text and asks for each part.

A spend limit or a blocking budget holds back what a summary may cost at most. That amount is higher now, so a summary can be refused earlier when little is left.

Config changes: none
