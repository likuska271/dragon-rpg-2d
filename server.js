'use strict';
/* Dragon RPG 2D — server.
   Serves index.html + assets/, and runs the shared world over WebSocket:
   public zones are split into random rooms of at most 5 riders, home and
   yard are private (no room, nobody else ever sees you there).
   Mobs, resources and dungeon chests live on the server per room. */
const http=require('http'),fs=require('fs'),path=require('path');
const {WebSocketServer}=require('ws');
const PORT=process.env.PORT||8080, ROOT=__dirname, ASSETS=path.join(ROOT,'assets');

const PRIVATE=new Set(['home','yard']);
const PUBLIC=['city','market','forest','forest2','forest3','dungeon'];
const LOCATIONS=[...PRIVATE,...PUBLIC];
const DANGEROUS=new Set(['forest','forest2','forest3','dungeon']);
const ZONE_SIZE={city:[2400,1500],market:[2400,1400],forest:[2600,1600],forest2:[2600,1600],forest3:[2600,1600],dungeon:[2600,1600]};
// Deeper = stronger creatures, better loot.
const MOB_TYPES={forest:['rat','rat','boar','wolf'],forest2:['boar','wolf','wolf','golem'],
  forest3:['wolf','golem','harpy','wolf'],dungeon:['skeleton','skeleton','imp','bat','ghoul','skeletonMage','wraith','boneKnight']};
const MOB_STATS={rat:{hp:42,dmg:9,meat:1,coins:2,xp:8},boar:{hp:78,dmg:16,meat:2,coins:4,xp:14},
  wolf:{hp:92,dmg:28,meat:2,coins:6,xp:20},golem:{hp:165,dmg:24,meat:0,coins:13,xp:32},
  harpy:{hp:105,dmg:22,meat:2,coins:11,xp:30},bat:{hp:56,dmg:15,meat:1,coins:5,xp:16},
  skeleton:{hp:110,dmg:24,meat:0,coins:10,xp:28},
  imp:{hp:70,dmg:18,meat:0,coins:8,xp:22},ghoul:{hp:130,dmg:30,meat:0,coins:12,xp:36},
  skeletonMage:{hp:100,dmg:34,meat:0,coins:14,xp:42},wraith:{hp:120,dmg:38,meat:0,coins:16,xp:50},
  boneKnight:{hp:220,dmg:44,meat:0,coins:26,xp:80}};
const RES_TYPES={forest:['herb','mushroom','flower','herb'],forest2:['mushroom','herb','crystal','flower'],
  forest3:['crystal','flower','mushroom','crystal'],dungeon:['crystal','mushroom','crystal','herb']};
const GATHER_MS={herb:2200,mushroom:2800,flower:3200,crystal:4500};
// Dungeon labyrinth walls — the client draws and collides with the same list.
const DUNGEON_WALLS=[[430,0,34,760],[900,420,34,760],[1370,0,34,760],[1840,420,34,760],[2310,0,34,760],
  [0,520,300,34],[620,1060,300,34],[1100,520,300,34],[1580,1060,300,34],[2050,520,300,34],
  [200,180,220,30],[700,1330,220,30],[1150,180,220,30],[1650,1330,220,30],[2150,180,220,30],
  [640,240,30,220],[1560,240,30,220],[640,1140,30,220],[2040,1140,30,220]];
const isDungeon=loc=>loc==='dungeon';
const inWall=(x,y,pad)=>DUNGEON_WALLS.some(w=>x>w[0]-(pad||0)&&x<w[0]+w[2]+(pad||0)&&y>w[1]-(pad||0)&&y<w[1]+w[3]+(pad||0));

const MIME={'.html':'text/html; charset=utf-8','.webp':'image/webp','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.svg':'image/svg+xml','.avif':'image/avif','.ico':'image/x-icon','.bmp':'image/bmp'};
function serveFile(res,file,cache){
  fs.readFile(file,(e,data)=>{if(e){res.writeHead(404);return res.end('not found');}
    res.writeHead(200,{'Content-Type':MIME[path.extname(file).toLowerCase()]||'application/octet-stream','Cache-Control':cache});res.end(data);});
}
const server=http.createServer((req,res)=>{
  let url;try{url=decodeURIComponent((req.url||'/').split('?')[0]);}
  catch(e){res.writeHead(400);return res.end('bad request');}
  if(url==='/health'){res.writeHead(200,{'Content-Type':'text/plain'});return res.end('ok');}
  if(url==='/'||url==='/index.html')return serveFile(res,path.join(ROOT,'index.html'),'no-cache');
  if(url.startsWith('/assets/')){
    const rel=url.slice('/assets/'.length);
    const ext=path.extname(rel).toLowerCase();
    if(!rel||rel.includes('\\')||rel.includes('\0')||!MIME[ext]||ext==='.html'){
      res.writeHead(404);return res.end('not found');}
    const file=path.resolve(ASSETS,rel);
    if(file!==ASSETS&&!file.startsWith(ASSETS+path.sep)){res.writeHead(403);return res.end('forbidden');}
    return fs.realpath(file,(e,real)=>{
      if(e){res.writeHead(404);return res.end('not found');}
      fs.realpath(ASSETS,(e2,realAssets)=>{
        if(e2||(real!==realAssets&&!real.startsWith(realAssets+path.sep))){res.writeHead(403);return res.end('forbidden');}
        fs.stat(real,(e3,st)=>{
          if(e3||!st.isFile()){res.writeHead(404);return res.end('not found');}
          serveFile(res,real,'public, max-age=86400');
        });
      });
    });
  }
  res.writeHead(404);return res.end('not found');
});

let nextId=1,nextRoom=1;
const clients=new Map();       // ws -> player
const rooms=new Map();         // roomId -> room
const worldChat=[];            // one chat for the whole world, author location attached
const chestOpenedAt=new Map(); // nick -> last chest time (chests cannot be farmed)
const wss=new WebSocketServer({server});
function send(ws,obj){if(ws.readyState===1)ws.send(JSON.stringify(obj));}
function sendToPlayer(player,obj){for(const[ws,p]of clients)if(p===player){send(ws,obj);return;}}
function broadcastAll(obj){for(const ws of clients.keys())send(ws,obj);}
function clean(s,n){return String(s||'').replace(/[<>&"]/g,'').trim().slice(0,n);}
const clampInt=(v,a,b)=>Math.max(a,Math.min(b,v|0));
const DRAGON_IDS=['red','blue','green','yellow','purple','brown','white','black','gold','silver'];
const ARMOR_KEYS=['helmet','armor','pants','gloves','boots','bracers'];
const RING_KINDS=['ember','leaf','stone','wind','luck','heart'];
function cleanProfile(m,p){
  p.nick=clean(m.nick,24)||'Всадник';
  p.level=clampInt(m.level||1,1,99);
  p.dragonColor=DRAGON_IDS.includes(m.dragonColor)?m.dragonColor:'green';
  p.dragonLevel=clampInt(m.dragonLevel||1,1,99);
  p.accompany=!!m.accompany;
  const app=m.app||{};
  p.app={gender:app.gender==='boy'?'boy':'girl',hair:clampInt(app.hair,0,3),color:clampInt(app.color,0,8)};
  p.gear={};ARMOR_KEYS.forEach(k=>{const id=m.gear&&m.gear[k];
    if(typeof id==='string'&&new RegExp('^'+k+'[123]$').test(id))p.gear[k]=id;});
  p.sword=!!m.sword;p.swordPlus=clampInt(m.swordPlus,0,3);p.shield=clampInt(m.shield,0,3);
  p.rings=(Array.isArray(m.rings)?m.rings:[]).slice(0,3)
    .map(r=>r&&RING_KINDS.includes(r.kind)?{kind:r.kind,tier:clampInt(r.tier||1,1,3)}:null);
  while(p.rings.length<3)p.rings.push(null);
  p.luck=clampInt(m.luck,0,9);
}
function publicPlayer(p){return{id:p.id,nick:p.nick,level:p.level,loc:p.loc,x:Math.round(p.x),y:Math.round(p.y),
  face:p.face<0?-1:1,app:p.app,dragon:p.dragonColor,dragonLevel:p.dragonLevel,accompany:p.accompany,
  gear:p.gear,sword:p.sword,swordPlus:p.swordPlus,shield:p.shield,rings:p.rings};}
function presence(){return[...clients.values()].map(publicPlayer);}
function broadcastPresence(){broadcastAll({t:'presence',players:presence()});}

/* ---------- rooms, mobs, resources, chests ---------- */
const MOB_COUNT={forest:9,forest2:10,forest3:11,dungeon:13};
const RES_MAX=7;
function freePoint(loc,avoid,minDist){
  const[w,h]=ZONE_SIZE[loc]||[2000,1200];let best=null,bestD=-1;
  for(let i=0;i<90;i++){
    const p={x:90+Math.random()*(w-180),y:110+Math.random()*(h-220)};
    if(isDungeon(loc)&&inWall(p.x,p.y,46))continue;
    const d=avoid&&avoid.length?Math.min(...avoid.map(q=>Math.hypot(q.x-p.x,q.y-p.y))):1e9;
    if(d>bestD){bestD=d;best=p;}
    if(d>=(minDist||0)&&Math.random()<0.5)break;
  }
  return best||{x:w/2,y:h/2};
}
function spawnMob(loc,avoid){
  const types=MOB_TYPES[loc],type=types[Math.floor(Math.random()*types.length)];
  const p=freePoint(loc,avoid,320),t=freePoint(loc,null,0),st=MOB_STATS[type];
  return{id:'m'+(nextId++),type,x:p.x,y:p.y,tx:t.x,ty:t.y,hp:st.hp,max:st.hp,
    state:'wander',windupUntil:0,biteAt:0,targetId:null,change:4000+Math.random()*6000,face:1};
}
function spawnRes(loc,existing){
  const types=RES_TYPES[loc],type=types[Math.floor(Math.random()*types.length)];
  const p=freePoint(loc,existing,240);
  return{id:'r'+(nextId++),type,rare:Math.random()<0.15,x:p.x,y:p.y};
}
// Chests are rare: usually none, sometimes one, rarely two, in far corners.
function rollChests(loc){
  if(!isDungeon(loc))return[];
  const roll=Math.random(),n=roll<0.62?0:roll<0.92?1:2;
  const spots=[[180,170],[1150,170],[2420,170],[180,1430],[1150,1430],[2420,1430],[660,800],[1900,800]]
    .sort(()=>Math.random()-0.5).slice(0,n);
  return spots.map(([x,y])=>({id:'ch'+(nextId++),x,y,opened:false}));
}
function makeRoom(loc,avoid){
  const room={id:loc+'-'+(nextRoom++),loc,players:new Set(),mobs:[],resources:[],warnings:[],chests:rollChests(loc)};
  if(DANGEROUS.has(loc)){
    for(let i=0;i<(MOB_COUNT[loc]||8);i++)room.mobs.push(spawnMob(loc,avoid));
    for(let i=0;i<RES_MAX;i++)room.resources.push(spawnRes(loc,room.resources));
  }
  rooms.set(room.id,room);return room;
}
function leaveRoom(p){
  if(p.room&&rooms.has(p.room)){const r=rooms.get(p.room);r.players.delete(p.id);
    if(r.players.size===0)rooms.delete(r.id);}
  p.room=null;
}
function assignRoom(p){
  leaveRoom(p);
  if(PRIVATE.has(p.loc))return null;                 // home & yard: only you
  const open=[...rooms.values()].filter(r=>r.loc===p.loc&&r.players.size<5);
  const room=open.length?open[Math.floor(Math.random()*open.length)]
                        :makeRoom(p.loc,[{x:p.x,y:p.y}]);
  room.players.add(p.id);p.room=room.id;return room;
}
function roomState(room){
  return{t:'room',room:room.id,loc:room.loc,
    players:[...clients.values()].filter(p=>p.room===room.id).map(publicPlayer),
    mobs:room.mobs.map(m=>({id:m.id,type:m.type,x:Math.round(m.x),y:Math.round(m.y),
      hp:Math.max(0,Math.round(m.hp)),max:m.max,state:m.state,face:m.face})),
    resources:room.resources,warnings:room.warnings,chests:room.chests};
}
function broadcastRoom(room){const s=roomState(room);
  for(const[ws,p]of clients)if(p.room===room.id)send(ws,s);}
// Respawn is never sudden: a warning ring shows first, far from riders.
function scheduleRespawn(room,delay){
  setTimeout(()=>{
    if(!rooms.has(room.id))return;
    const pts=[...clients.values()].filter(p=>p.room===room.id);
    const mob=spawnMob(room.loc,pts);
    const warn={id:'w'+(nextId++),type:mob.type,x:Math.round(mob.x),y:Math.round(mob.y)};
    room.warnings.push(warn);broadcastRoom(room);
    setTimeout(()=>{
      if(!rooms.has(room.id))return;
      room.warnings=room.warnings.filter(w=>w.id!==warn.id);
      const near=[...clients.values()].some(p=>p.room===room.id&&Math.hypot(p.x-mob.x,p.y-mob.y)<240);
      if(near){broadcastRoom(room);scheduleRespawn(room,2500);return;}
      room.mobs.push(mob);broadcastRoom(room);
    },3000);
  },delay);
}
function rollLoot(type,luck,depth){
  const strong=({rat:0,boar:0.04,wolf:0.08,harpy:0.12,golem:0.15,imp:0.07,skeleton:0.1,
    ghoul:0.13,skeletonMage:0.16,wraith:0.2,boneKnight:0.26}[type]||0)+(depth-1)*0.04;
  if(Math.random()<0.2+strong+(luck||0)*0.03){
    const roll=Math.random()+strong;
    return{kind:'ring',ring:{kind:RING_KINDS[Math.floor(Math.random()*RING_KINDS.length)],
      tier:roll>0.94?3:roll>0.7?2:1}};
  }
  if(Math.random()<0.07+strong*0.5){
    const roll=Math.random()+strong;
    return{kind:'shield',shield:{tier:roll>0.95?3:roll>0.74?2:1}};
  }
  if(Math.random()<0.3+(luck||0)*0.04)
    return{kind:'find',find:['herb','mushroom','flower','crystal'][Math.floor(Math.random()*4)]};
  return null;
}
const DEPTH={forest:1,forest2:2,forest3:3,dungeon:3};
function hitMob(p,m){
  const room=p.room&&rooms.get(p.room);if(!room)return;
  const now=Date.now();if(now-(p.lastHit||0)<110)return;p.lastHit=now;
  const mob=room.mobs.find(x=>x.id===m.id);if(!mob||mob.hp<=0)return;
  const dist=Math.hypot(mob.x-p.x,mob.y-p.y);
  const reach=m.fromDragon&&p.accompany?300:185;   // dragon strikes from beside you
  if(dist>reach)return;
  const dmg=Math.max(1,Math.min(130,+m.dmg||1));
  mob.hp-=dmg;mob.targetId=p.id;mob.state='chase';
  sendToPlayer(p,{t:'hitAck',id:mob.id,hp:Math.max(0,Math.round(mob.hp)),dmg:Math.round(dmg)});
  if(mob.hp>0){broadcastRoom(room);return;}
  room.mobs=room.mobs.filter(x=>x.id!==mob.id);
  const st=MOB_STATS[mob.type],depth=DEPTH[room.loc]||1;
  sendToPlayer(p,{t:'loot',type:mob.type,
    meat:Math.random()<0.75?st.meat:0,
    coins:Math.random()<0.85?Math.round(st.coins*(1+(depth-1)*0.4)):0,
    xp:st.xp,loot:rollLoot(mob.type,p.luck,depth)});
  scheduleRespawn(room,isDungeon(room.loc)?40000+Math.random()*30000:9000+Math.random()*6000);
  broadcastRoom(room);
}
function openChest(p,id){
  const room=p.room&&rooms.get(p.room);
  const chest=room&&(room.chests||[]).find(c=>c.id===id);
  if(!chest)return;
  if(chest.opened)return sendToPlayer(p,{t:'chestLoot',id,already:true});
  if(Math.hypot(chest.x-p.x,chest.y-p.y)>130)return sendToPlayer(p,{t:'chestLoot',id,far:true});
  if(Date.now()-(chestOpenedAt.get(p.nick)||0)<30*60*1000)
    return sendToPlayer(p,{t:'chestLoot',id,cooldown:true});
  chest.opened=true;chestOpenedAt.set(p.nick,Date.now());
  if(Math.random()<0.12){sendToPlayer(p,{t:'chestLoot',id,empty:true});}
  else sendToPlayer(p,{t:'chestLoot',id,coins:60+Math.floor(Math.random()*70),
    meat:Math.random()<0.6?2:0,crystals:1+(Math.random()<0.5?1:0),
    loot:rollLoot('boneKnight',p.luck,4)});
  broadcastRoom(room);
}

/* ---------- mob brains: wander, chase, telegraph, bite hard ---------- */
setInterval(()=>{
  const now=Date.now();
  for(const room of rooms.values()){
    if(!room.players.size)continue;
    const riders=[...clients.values()].filter(p=>p.room===room.id);
    for(const m of room.mobs){
      const st=MOB_STATS[m.type];
      let prey=riders.find(p=>p.id===m.targetId)||null;
      if(!prey||Math.hypot(prey.x-m.x,prey.y-m.y)>520){
        prey=null;let bd=270;                       // aggro radius
        for(const p of riders){const d=Math.hypot(p.x-m.x,p.y-m.y);if(d<bd){bd=d;prey=p;}}
        m.targetId=prey?prey.id:null;
      }
      if(m.state==='windup'){
        if(now>=m.windupUntil){
          m.state='chase';m.biteAt=now+1700;        // bite cooldown
          if(prey&&Math.hypot(prey.x-m.x,prey.y-m.y)<102)
            sendToPlayer(prey,{t:'bite',id:m.id,type:m.type,dmg:st.dmg});
        }
        continue;                                    // rooted while winding up: dodge it
      }
      let tx,ty,speed;
      if(prey){
        m.state='chase';tx=prey.x;ty=prey.y;speed=118;
        const d=Math.hypot(tx-m.x,ty-m.y);
        if(d<66&&now>=m.biteAt){                     // "!" flashes, then the bite
          m.state='windup';m.windupUntil=now+450;m.face=tx<m.x?-1:1;continue;
        }
        if(d<44)speed=0;
      }else{
        m.state='wander';speed=42;m.change-=100;
        if(m.change<=0||Math.hypot(m.tx-m.x,m.ty-m.y)<14){
          const t=freePoint(room.loc,null,0);m.tx=t.x;m.ty=t.y;
          m.change=5000+Math.random()*7000;
          if(Math.random()<0.25){m.tx=m.x;m.ty=m.y;m.change=2200;}
        }
        tx=m.tx;ty=m.ty;
      }
      const dx=tx-m.x,dy=ty-m.y,d=Math.hypot(dx,dy);
      if(d>4&&speed>0){
        const step=Math.min(d,speed*0.1),nx=m.x+dx/d*step,ny=m.y+dy/d*step;
        if(!(isDungeon(room.loc)&&inWall(nx,ny,26))){m.x=nx;m.y=ny;}
        else if(!prey)m.change=0;
        if(Math.abs(dx)>6)m.face=dx<0?-1:1;
      }
    }
    broadcastRoom(room);
  }
},100);

wss.on('connection',ws=>{
  const p={id:'p'+(nextId++),nick:'Всадник',level:1,dragonColor:'green',dragonLevel:1,
    accompany:false,app:{gender:'girl',hair:0,color:0},gear:{},sword:false,swordPlus:0,
    shield:0,rings:[null,null,null],luck:0,loc:'home',room:null,x:800,y:600,face:1,
    lastChat:0,lastHit:0,gather:null};
  clients.set(ws,p);
  send(ws,{t:'welcome',id:p.id,chat:worldChat,players:presence()});
  ws.on('message',raw=>{
    let m;try{m=JSON.parse(raw);}catch(e){return;}
    if(!m||typeof m.t!=='string')return;
    if(m.t==='hello'){cleanProfile(m,p);broadcastPresence();
      const room=p.room&&rooms.get(p.room);if(room)broadcastRoom(room);}
    else if(m.t==='loc'&&LOCATIONS.includes(m.loc)){
      p.loc=m.loc;
      const size=ZONE_SIZE[m.loc]||[1600,1000];
      p.x=Math.max(40,Math.min(size[0]-40,+m.x||size[0]/2));
      p.y=Math.max(40,Math.min(size[1]-40,+m.y||size[1]/2));
      const room=assignRoom(p);
      send(ws,{t:'loc',loc:p.loc,room:room?room.id:null,chat:worldChat,players:presence()});
      if(room)send(ws,roomState(room));
      broadcastPresence();
    }
    else if(m.t==='pos'){
      const size=ZONE_SIZE[p.loc]||[1600,1000];
      p.x=Math.max(10,Math.min(size[0]-10,+m.x||p.x));
      p.y=Math.max(10,Math.min(size[1]-10,+m.y||p.y));
      p.face=(+m.face)<0?-1:1;
    }
    else if(m.t==='chat'){
      const now=Date.now();if(now-p.lastChat<400)return;p.lastChat=now;
      const text=clean(m.text,240);if(!text)return;
      const msg={id:'c'+(nextId++),nick:p.nick,text,loc:p.loc,time:new Date().toISOString()};
      worldChat.push(msg);if(worldChat.length>100)worldChat.shift();
      broadcastAll({t:'chat',msg});
    }
    else if(m.t==='hit')hitMob(p,m);
    else if(m.t==='gather'&&p.room)p.gather={id:m.id,at:Date.now()};
    else if(m.t==='collect'&&p.room&&rooms.has(p.room)){
      const room=rooms.get(p.room),i=room.resources.findIndex(r=>r.id===m.id);
      if(i<0)return;
      const r=room.resources[i],need=(GATHER_MS[r.type]||3000)*(r.rare?2.2:1);
      const waited=p.gather&&p.gather.id===r.id?Date.now()-p.gather.at:0;
      if(Math.hypot(r.x-p.x,r.y-p.y)<120&&waited>=need*0.85){
        room.resources.splice(i,1);p.gather=null;
        send(ws,{t:'collected',kind:r.type,rare:r.rare,n:r.rare?2:1});
        setTimeout(()=>{if(rooms.has(room.id)&&room.resources.length<RES_MAX){
          room.resources.push(spawnRes(room.loc,room.resources));broadcastRoom(room);}},
          35000+Math.random()*40000);
        broadcastRoom(room);
      }
    }
    else if(m.t==='chest')openChest(p,m.id);
  });
  ws.on('close',()=>{leaveRoom(p);clients.delete(ws);broadcastPresence();});
});
server.listen(PORT,'0.0.0.0',()=>console.log('Dragon RPG 2D on '+PORT));
