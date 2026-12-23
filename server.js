// SkyCliff multiplayer: тот же подход, что horror-park (Node + ws, одна общая
// комната, welcome/join/pos/chat/leave, WebRTC-сигналинг голоса релеем).
// Отличия: 3D-позиция, анимация, пол, лимит 5 игроков, статика веб-экспорта.
const http=require('http'),fs=require('fs'),path=require('path'),zlib=require('zlib');
const gzCache=new Map();
const {WebSocketServer}=require('ws');
const PORT=process.env.PORT||3000;
const MAX_PLAYERS=5;
const WEB_DIR=path.join(__dirname,'web');
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript','.wasm':'application/wasm',
 '.png':'image/png','.json':'application/json','.pck':'application/octet-stream',
 '.audio.worklet.js':'text/javascript','.ico':'image/x-icon'};
const server=http.createServer((req,res)=>{
  if(req.url==='/health'){res.writeHead(200,{'Content-Type':'text/plain'});return res.end('ok');}
  let rel=req.url==='/'?'index.html':decodeURIComponent(req.url.split('?')[0].slice(1));
  const file=path.join(WEB_DIR,rel);
  if(!file.startsWith(WEB_DIR)){res.writeHead(403);return res.end();}
  fs.readFile(file,(e,d)=>{
    if(e){ // предсжатый вариант для репозитория (wasm/pck лежат как .gz)
      return fs.readFile(file+'.gz',(e2,gz)=>{
        if(e2){res.writeHead(404);return res.end('not found');}
        const headers={'Content-Type':MIME[path.extname(file)]||'application/octet-stream',
          'Cross-Origin-Opener-Policy':'same-origin',
          'Cross-Origin-Embedder-Policy':'require-corp'};
        if(/gzip/.test(req.headers['accept-encoding']||'')){
          headers['Content-Encoding']='gzip';res.writeHead(200,headers);return res.end(gz);
        }
        res.writeHead(200,headers);res.end(zlib.gunzipSync(gz));
      });
    }
    // Godot web: COOP/COEP нужны для SharedArrayBuffer (threads build)
    const headers={'Content-Type':MIME[path.extname(file)]||'application/octet-stream',
      'Cross-Origin-Opener-Policy':'same-origin',
      'Cross-Origin-Embedder-Policy':'require-corp'};
    if(/\.(wasm|pck|js)$/.test(file)&&/gzip/.test(req.headers['accept-encoding']||'')){
      if(!gzCache.has(file))gzCache.set(file,zlib.gzipSync(d,{level:9}));
      headers['Content-Encoding']='gzip';d=gzCache.get(file);
    }
    res.writeHead(200,headers);res.end(d);
  });
});
const wss=new WebSocketServer({server,maxPayload:128*1024});
let nextId=1;const players=new Map();
const pub=p=>({id:p.id,name:p.name,x:p.x,y:p.y,z:p.z,yaw:p.yaw,anim:p.anim,
  gender:p.gender,voice:!!p.voice,color:p.color,look:p.look});
// Внешность из редактора v26: цвета hex + причёска. Рисунок кистью не шлём.
const DEFAULT_LOOK={skin:'4a4468',hair:'ebe6db',shorts:'2e6b4f',
  eyes:'3a2d5c',gender:0,hair_style:0};
function cleanLook(raw,prev){
  const look={...(prev||DEFAULT_LOOK)};
  if(!raw||typeof raw!=='object')return look;
  for(const k of['skin','hair','shorts','eyes'])
    if(typeof raw[k]==='string'&&/^[0-9a-f]{6}$/i.test(raw[k]))
      look[k]=raw[k].toLowerCase();
  if(raw.gender===0||raw.gender===1)look.gender=raw.gender;
  if(Number.isInteger(raw.hair_style)&&raw.hair_style>=0&&raw.hair_style<=3)
    look.hair_style=raw.hair_style;
  return look;
}
function broadcast(obj,except){
  const s=JSON.stringify(obj);
  for(const [id,p] of players){if(id!==except&&p.ws.readyState===1)p.ws.send(s);}
}
wss.on('connection',ws=>{
  if(players.size>=MAX_PLAYERS){
    ws.send(JSON.stringify({type:'full',max:MAX_PLAYERS}));
    ws.close();return;
  }
  const id=nextId++;
  const p={id,ws,name:'Гость'+id,x:id-1,y:.03,z:2,yaw:0,anim:'Idle',gender:0,
    voice:false,look:{...DEFAULT_LOOK},
    color:'#'+Math.floor(Math.random()*0xffffff).toString(16).padStart(6,'0')};
  players.set(id,p);
  ws.send(JSON.stringify({type:'welcome',id,max:MAX_PLAYERS,
    players:[...players.values()].map(pub)}));
  broadcast({type:'join',player:pub(p)},id);
  ws.on('message',raw=>{
    let m;try{m=JSON.parse(raw);}catch(e){return;}
    if(m.type==='name'){
      p.name=String(m.name||p.name).slice(0,20);
      if(m.gender===0||m.gender===1)p.gender=m.gender;
      p.look=cleanLook(m.look,p.look);
      p.gender=p.look.gender;
      broadcast({type:'rename',id,name:p.name,gender:p.gender,look:p.look});
    }
    else if(m.type==='pos'){
      for(const k of['x','y','z','yaw'])if(typeof m[k]==='number'&&Math.abs(m[k])<1e4)p[k]=m[k];
      if(typeof m.anim==='string')p.anim=m.anim.slice(0,32);
      if(m.gender===0||m.gender===1){p.gender=m.gender;p.look.gender=m.gender;}
      broadcast({type:'pos',...pub(p)},id);
    }
    else if(m.type==='chat'){
      const text=String(m.text||'').slice(0,200);if(!text)return;
      broadcast({type:'chat',id,name:p.name,text});
    }
    else if(m.type==='voice-state'){
      p.voice=!!m.enabled;
      broadcast({type:'voice-state',id,enabled:p.voice},id);
    }
    else if(m.type==='rtc-offer'||m.type==='rtc-answer'||m.type==='rtc-ice'){
      // Как в horror-park: сервер только пересылает сигналинг, голос peer-to-peer.
      const target=players.get(Number(m.to));
      if(!target||target.id===id||target.ws.readyState!==1)return;
      const out={type:m.type,from:id};
      if(m.candidate!==undefined)out.candidate=m.candidate;
      if(m.description!==undefined)out.description=m.description;
      target.ws.send(JSON.stringify(out));
    }
  });
  ws.on('close',()=>{players.delete(id);broadcast({type:'leave',id});});
});
server.listen(PORT,()=>console.log('skycliff-web on '+PORT));
