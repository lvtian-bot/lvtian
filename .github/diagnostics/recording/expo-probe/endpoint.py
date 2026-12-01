from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import hashlib
import json
import re

root = Path(__file__).parent

class Handler(BaseHTTPRequestHandler):
    def send_response_body(self, status, payload=b'', content_type='application/octet-stream'):
        self.send_response(status)
        self.send_header('Content-Length', str(len(payload)))
        self.send_header('Content-Type', content_type)
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == '/tone.m4a':
            self.send_response_body(200, root.joinpath('tone.m4a').read_bytes(), 'audio/mp4')
        else:
            self.send_response_body(404)

    def do_POST(self):
        if self.path == '/log':
            body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
            print('PROBE', body.decode(), flush=True)
            self.send_response_body(204)
        else:
            self.send_response_body(404)

    def do_PUT(self):
        if re.fullmatch(r'/dav/(fixture|recording)-(original|media|export)', self.path) is None:
            self.send_response_body(404)
            return
        if self.headers.get('Transfer-Encoding', '') == 'chunked':
            parts = []
            while size := int(self.rfile.readline().split(b';')[0], 16):
                parts.append(self.rfile.read(size))
                self.rfile.read(2)
            self.rfile.read(2)
            body = b''.join(parts)
        else:
            body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        print('PUT', json.dumps({'path': self.path,'bytes': len(body),'sha256': hashlib.sha256(body).hexdigest()}), flush=True)
        self.send_response_body(201)

ThreadingHTTPServer(('127.0.0.1', 18884), Handler).serve_forever()
