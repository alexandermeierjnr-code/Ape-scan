// Small web server for hosting ApeScan (anywhere that runs Node 18+).
// It serves the page and the same /api/check function that Netlify uses. No dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { handler } = require('./netlify/functions/check.js');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const TYPES = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };

function sendFile(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }

  if (url.pathname === '/api/check') {
    const out = await handler({ queryStringParameters: Object.fromEntries(url.searchParams) });
    res.writeHead(out.statusCode, out.headers);
    return res.end(out.body);
  }

  // Only the page and the assets folder are public. The function source (it holds the API key) is never served.
  if (url.pathname === '/' || url.pathname === '/index.html') return sendFile(res, path.join(ROOT, 'index.html'));
  if (url.pathname.startsWith('/assets/')) {
    const file = path.normalize(path.join(ROOT, url.pathname));
    if (!file.startsWith(path.join(ROOT, 'assets') + path.sep)) { res.writeHead(404); return res.end('Not found'); }
    return sendFile(res, file);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
}).listen(PORT, () => console.log('ApeScan running on port ' + PORT));
