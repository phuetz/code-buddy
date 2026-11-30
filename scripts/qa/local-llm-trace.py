#!/usr/bin/env python3
"""Relais de preuve pour Ollama local : requêtes JSON et réponses brutes, aucun en-tête stocké.

Écoute uniquement 127.0.0.1 sur un port libre ; destination fixe 127.0.0.1:11434.
Les requêtes peuvent contenir du code et des résultats d'outils : utiliser
uniquement avec un projet synthétique et un HOME isolé.
"""
import argparse
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import itertools
import json
from pathlib import Path
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--artifacts', type=Path, required=True)
args = parser.parse_args()
args.artifacts.mkdir(parents=True, exist_ok=True)
sequence = itertools.count(1)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def forward(self):
        identifier = next(sequence)
        body = self.rfile.read(int(self.headers.get('Content-Length', '0')))
        (args.artifacts / f'{identifier:04d}.request.json').write_text(json.dumps({
            'time': time.time(), 'method': self.command, 'path': self.path,
            'body': json.loads(body) if body else None,
        }, ensure_ascii=False, indent=2))
        connection = http.client.HTTPConnection('127.0.0.1', 11434, timeout=1800)
        try:
            headers = {'Accept-Encoding': 'identity'}
            if body:
                headers['Content-Type'] = self.headers.get('Content-Type', 'application/json')
            connection.request(self.command, self.path, body=body or None, headers=headers)
            response = connection.getresponse()
            self.send_response(response.status)
            self.send_header('Content-Type', response.getheader('Content-Type', 'application/json'))
            self.send_header('Connection', 'close')
            self.end_headers()
            with (args.artifacts / f'{identifier:04d}.response').open('wb') as output:
                while chunk := response.read1(65536):
                    output.write(chunk)
                    output.flush()
                    try:
                        self.wfile.write(chunk)
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError):
                        break
        finally:
            connection.close()

    do_GET = forward
    do_POST = forward


server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
status = {'host': '127.0.0.1', 'port': server.server_port, 'upstream': 'http://127.0.0.1:11434'}
(args.artifacts / 'server.json').write_text(json.dumps(status, indent=2))
print(json.dumps(status), flush=True)
try:
    server.serve_forever()
except KeyboardInterrupt:
    pass
finally:
    server.server_close()
