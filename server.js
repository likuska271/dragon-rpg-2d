'use strict';
/* Драконий город (Doom format) — server.
   Static only: serves index.html + assets/ (textures & sprites).
   No WebSocket, no dependencies — the game is a single-player
   first-person raycaster with two locations: city and home. */
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 8080, ROOT = __dirname, ASSETS = path.join(ROOT, 'assets');

const MIME = { '.html':'text/html; charset=utf-8', '.webp':'image/webp', '.png':'image/png',
  '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.gif':'image/gif', '.svg':'image/svg+xml',
  '.avif':'image/avif', '.ico':'image/x-icon', '.bmp':'image/bmp' };
function serveFile(res, file, cache){
  fs.readFile(file, (e, data) => {
    if(e){ res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] ||
      'application/octet-stream', 'Cache-Control': cache });
    res.end(data);
  });
}
const server = http.createServer((req, res) => {
  let url;
  try { url = decodeURIComponent((req.url || '/').split('?')[0]); }
  catch(e){ res.writeHead(400); return res.end('bad request'); }
  if(url === '/health'){ res.writeHead(200, { 'Content-Type':'text/plain' }); return res.end('ok'); }
  if(url === '/' || url === '/index.html')
    return serveFile(res, path.join(ROOT, 'index.html'), 'no-cache');
  if(url.startsWith('/assets/')){
    const rel = url.slice('/assets/'.length);
    const ext = path.extname(rel).toLowerCase();
    if(!rel || rel.includes('\\') || rel.includes('\0') || !MIME[ext] || ext === '.html'){
      res.writeHead(404); return res.end('not found');
    }
    const file = path.resolve(ASSETS, rel);
    if(file !== ASSETS && !file.startsWith(ASSETS + path.sep)){
      res.writeHead(403); return res.end('forbidden');
    }
    return fs.realpath(file, (e, real) => {
      if(e){ res.writeHead(404); return res.end('not found'); }
      fs.realpath(ASSETS, (e2, realAssets) => {
        if(e2 || (real !== realAssets && !real.startsWith(realAssets + path.sep))){
          res.writeHead(403); return res.end('forbidden');
        }
        fs.stat(real, (e3, st) => {
          if(e3 || !st.isFile()){ res.writeHead(404); return res.end('not found'); }
          serveFile(res, real, 'public, max-age=86400');
        });
      });
    });
  }
  res.writeHead(404); res.end('not found');
});
server.listen(PORT, '0.0.0.0', () => console.log('Dragon City (Doom format) on ' + PORT));
