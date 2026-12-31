import http from 'node:http';

// Deliberately broken home page and clean destination for the browser oracle.
const home = '<!doctype html><title>GK21 Mini App</title>' +
  '<h1>GK21 Mini App</h1><form id="greet-form"><input name="name"></form>' +
  '<a id="nav-about" href="/about">About</a>' +
  '<script>console.error("GK21 voluntary console error")</script>';
const about = '<!doctype html><title>About GK21</title>' +
  '<h1 id="about-heading">You navigated here</h1>';

http.createServer((request, response) => {
  process.stdout.write(`GK21 hit ${request.url}\n`);
  if (request.url === '/favicon.ico') {
    response.writeHead(204).end();
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(request.url === '/about' ? about : home);
}).listen(Number(process.env.PORT), '127.0.0.1');
