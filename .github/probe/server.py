import http.server, time
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def do_GET(self):
        if self.path.startswith("/slow"):
            time.sleep(6)
            body = b"window.n=(window.n||0)+1"
            ctype = "text/javascript"
        else:
            tags = "".join(f"<script async src='/slow{i}.js' onerror=\"window.e=(window.e||0)+1\"></script>" for i in range(14))
            body = ("<html><head>" + tags + "</head><body>x</body><script>addEventListener('load',()=>{document.title='ok='+(window.n||0)+' err='+(window.e||0)})</script></html>").encode()
            ctype = "text/html"
        self.send_response(200); self.send_header("Content-Type", ctype); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("127.0.0.1", 8000), H).serve_forever()
