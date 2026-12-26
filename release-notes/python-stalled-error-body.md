# The Python client does not wait for the rest of an error

When an error answer stops after its headers, `Checkfu` and `AsyncCheckfu` wait two seconds for its body and then raise the error of its status, such as `NotFoundError`, or send the request again where that is safe. They used to wait for the whole `timeout`, ten minutes without one, on each try. The same holds for an error whose body breaks off, and for a stream that is refused. An answer that succeeds keeps the full `timeout`.

An upload that fails after its file was closed raises the error that made it fail, not `I/O operation on closed file`.

Config changes: none.
