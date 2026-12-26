# A spend limit no longer hides why a model request failed

When a model request may have cost something that nobody can tell, a spend limit lets nothing more run until you lift it. The turn of that request now ends with the provider's own error, such as a connection that failed, instead of `budget_unavailable`. The request is not sent again and does not move to a backup model, and the next message says that the limit holds the Session. A quota error that a provider sends inside an answer is reported the same way.

The cost of a request that a gateway answered with `520`, `522` or `527` is now unknown, as it is for `504` and `524`, because the model may have answered behind the gateway. A `521`, `523`, `525`, `526` or `530` says that no connection was made, and costs nothing.

Config changes: none
