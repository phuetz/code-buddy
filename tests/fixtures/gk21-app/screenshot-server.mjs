import http from 'node:http';

http.createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.end('<!doctype html><title>Shot app</title><h1>Welcome</h1>');
}).listen(Number(process.env.PORT), '127.0.0.1');
