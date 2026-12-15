'use strict';
/* Local checks: HTTP serving + safety, both locations and the door
   present in the client, every referenced texture/sprite file exists.
   Run: node test.js */
const { spawn } = require('child_process');
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = 18741, ROOT = __dirname;
let failures = 0;
function check(name, ok){
  console.log((ok ? 'ok   ' : 'FAIL ') + name);
  if(!ok) failures++;
}
function get(p){
  return new Promise((resolve, reject) => {
    http.get({ host:'127.0.0.1', port:PORT, path:p }, res => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => resolve({ status:res.statusCode, body,
        type:res.headers['content-type'] || '' }));
    }).on('error', reject);
  });
}
async function main(){
  /* static checks on the client */
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  check('city map present', html.includes("'#HHWH...PWDP...SSWS#'"));
  check('house map present', html.includes("'I.....D....I'"));
  check('door transition present', html.includes('function useDoor()'));
  check('WASD + arrows + touch present',
    html.includes('KeyW') && html.includes('ArrowLeft') && html.includes('joyMove'));
  const names = [...new Set([...html.matchAll(/'(tex-[a-z-]+|spr-[a-z-]+)'/g)].map(m => m[1]))];
  check('textures/sprites referenced: ' + names.length, names.length >= 30);
  for(const n of names)
    check('asset exists: ' + n, fs.existsSync(path.join(ROOT, 'assets', n + '.webp')));
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  check('server has no ws dependency', !serverSrc.includes("require('ws')"));

  /* live server checks */
  const srv = spawn(process.execPath, ['server.js'],
    { cwd:ROOT, env:{ ...process.env, PORT:String(PORT) }, stdio:'ignore' });
  try{
    let health = null;
    for(let i = 0; i < 40 && !health; i++){
      try{ health = await get('/health'); }catch(e){
        await new Promise(r => setTimeout(r, 150)); }
    }
    check('GET /health -> ok', !!health && health.status === 200 && health.body === 'ok');
    const index = await get('/');
    check('GET / -> game html', index.status === 200 && index.body.includes('Драконий город'));
    const tex = await get('/assets/tex-door.webp');
    check('GET texture webp', tex.status === 200 && tex.type.includes('image/webp'));
    const spr = await get('/assets/spr-dragon.webp');
    check('GET sprite webp', spr.status === 200 && spr.type.includes('image/webp'));
    const trav = await get('/assets/../server.js');
    check('path traversal blocked', trav.status !== 200 || !trav.body.includes('createServer'));
    const trav2 = await get('/assets/%2e%2e%2fserver.js');
    check('encoded traversal blocked', trav2.status !== 200);
    const missing = await get('/assets/nope.webp');
    check('missing asset -> 404', missing.status === 404);
  } finally { srv.kill(); }

  console.log(failures ? failures + ' FAILURES' : 'ALL OK');
  process.exit(failures ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
