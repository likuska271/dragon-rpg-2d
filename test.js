'use strict';
/* Local checks: HTTP serving + safety, WebSocket rooms (max 5, private
   home), world chat with location, mob hits (far rejected / near works),
   gathering timing, chest distance guard. Run: node test.js */
const {spawn}=require('child_process');
const path=require('path');
const WebSocket=require('ws');
const PORT=+(process.env.TEST_PORT||0)||21000+Math.floor(Math.random()*8000);
const BASE='http://127.0.0.1:'+PORT;
let failures=0;
function check(name,cond){
  console.log((cond?'  ok  ':'FAIL  ')+name);
  if(!cond)failures++;
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function waitHealth(){
  for(let i=0;i<60;i++){
    try{const r=await fetch(BASE+'/health');if(r.ok&&(await r.text())==='ok')return true;}
    catch(e){}
    await sleep(200);
  }
  return false;
}
function client(){
  return new Promise((resolve,reject)=>{
    const ws=new WebSocket('ws://127.0.0.1:'+PORT);
    const c={ws,msgs:[],waiters:[],
      send(o){ws.send(JSON.stringify(o));},
      waitFor(pred,timeout){
        const found=c.msgs.find(pred);
        if(found)return Promise.resolve(found);
        return new Promise(res=>{
          const w={pred,res};c.waiters.push(w);
          setTimeout(()=>res(null),timeout||4000);
        });
      }};
    ws.on('message',raw=>{
      let m;try{m=JSON.parse(raw);}catch(e){return;}
      c.msgs.push(m);
      c.waiters=c.waiters.filter(w=>{if(w.pred(m)){w.res(m);return false;}return true;});
    });
    ws.on('open',()=>resolve(c));
    ws.on('error',reject);
  });
}
const hello=(nick)=>({t:'hello',nick,level:3,dragonColor:'purple',dragonLevel:2,
  accompany:true,app:{gender:'girl',hair:1,color:4},gear:{armor:'armor2'},
  sword:true,swordPlus:2,shield:1,rings:[{kind:'ember',tier:2},null,null],luck:2});

(async()=>{
  const server=spawn(process.execPath,['server.js'],{
    cwd:__dirname,env:{...process.env,PORT:String(PORT)},stdio:'pipe'});
  try{
    check('server starts, /health = ok',await waitHealth());
    const index=await (await fetch(BASE+'/')).text();
    check('index.html served with game canvas',index.includes('id="game"')&&index.includes('dragonRpg2dSaveV1'));
    const img=await fetch(BASE+'/assets/dragon-purple.webp');
    check('asset image served as webp',img.ok&&(img.headers.get('content-type')||'').includes('image/webp'));
    const trav=await fetch(BASE+'/assets/../server.js');
    check('path traversal outside assets blocked',trav.status===403||trav.status===404);
    const secret=await fetch(BASE+'/server.js');
    check('server.js itself is not public',secret.status===404);
    const noimg=await fetch(BASE+'/assets/does-not-exist.webp');
    check('missing asset is 404',noimg.status===404);

    const a=await client(),b=await client();
    a.send(hello('Лика'));b.send(hello('Саша'));
    await sleep(150);

    // home is private: no room, the other rider never appears there
    a.send({t:'loc',loc:'home',x:800,y:600});
    const aHome=await a.waitFor(m=>m.t==='loc'&&m.loc==='home');
    check('home has no shared room',!!aHome&&aHome.room===null);
    b.send({t:'loc',loc:'home',x:800,y:600});
    const bHome=await b.waitFor(m=>m.t==='loc'&&m.loc==='home');
    check('second rider home is private too',!!bHome&&bHome.room===null);

    // world chat carries the author location
    a.send({t:'chat',text:'привет из дома'});
    const chat=await b.waitFor(m=>m.t==='chat'&&m.msg.text==='привет из дома');
    check('world chat delivered with author location',!!chat&&chat.msg.loc==='home'&&chat.msg.nick==='Лика');

    // forest: both riders land in the same room (max 5), mobs/resources exist
    a.send({t:'loc',loc:'forest',x:1300,y:1400});
    const aRoom=await a.waitFor(m=>m.t==='room'&&m.loc==='forest');
    b.send({t:'loc',loc:'forest',x:1300,y:1400});
    const bRoom=await b.waitFor(m=>m.t==='room'&&m.loc==='forest'&&m.players.length>=2);
    check('forest room shared by both riders',!!aRoom&&!!bRoom&&aRoom.room===bRoom.room);
    check('room has mobs and resources',!!bRoom&&bRoom.mobs.length>=5&&bRoom.resources.length>=3);
    check('other rider visible with dragon profile',
      !!bRoom&&bRoom.players.some(p=>p.nick==='Лика'&&p.dragon==='purple'&&p.gear.armor==='armor2'));

    // hitting from across the map is rejected (no hitAck, hp unchanged)
    const mob=bRoom.mobs[0];
    a.send({t:'pos',x:60,y:80,face:1});await sleep(150);
    a.msgs.length=0;
    a.send({t:'hit',id:mob.id,dmg:50});
    await sleep(350);
    check('far hit rejected',!a.msgs.some(m=>m.t==='hitAck'&&m.id===mob.id));

    // walk up to the mob and hit for real
    a.send({t:'pos',x:mob.x,y:mob.y,face:1});await sleep(150);
    a.send({t:'hit',id:mob.id,dmg:9999});
    const ack=await a.waitFor(m=>m.t==='hitAck'&&m.id===mob.id);
    check('near hit accepted, damage clamped',!!ack&&ack.dmg<=130&&ack.hp<mob.max);

    // gathering: instant collect is rejected, patient collect works
    const res=(await a.waitFor(m=>m.t==='room'&&m.resources.length>0)).resources[0];
    a.send({t:'pos',x:res.x,y:res.y,face:1});await sleep(120);
    a.send({t:'gather',id:res.id});
    a.send({t:'collect',id:res.id});
    await sleep(300);
    check('instant collect rejected (gather time enforced)',
      !a.msgs.some(m=>m.t==='collected'));
    await sleep(5200);
    a.send({t:'collect',id:res.id});
    const got=await a.waitFor(m=>m.t==='collected',3000);
    check('collect after gathering time works',!!got&&got.kind===res.type);

    // dungeon chest guard: opening from far away is refused
    a.send({t:'loc',loc:'dungeon',x:220,y:800});
    const dRoom=await a.waitFor(m=>m.t==='room'&&m.loc==='dungeon');
    check('dungeon room has skeleton-family mobs',
      !!dRoom&&dRoom.mobs.length>=8&&dRoom.mobs.every(m=>
        ['skeleton','imp','bat','ghoul','skeletonMage','wraith','boneKnight'].includes(m.type)));
    if(dRoom&&dRoom.chests.length){
      a.send({t:'chest',id:dRoom.chests[0].id});
      const far=await a.waitFor(m=>m.t==='chestLoot');
      check('chest from far away refused',!!far&&far.far===true);
    }else console.log('  --  no chest rolled this run (rare by design), distance guard untested');

    // rooms cap at five riders
    const extra=[];
    for(let i=0;i<6;i++){
      const c=await client();extra.push(c);
      c.send(hello('Гость'+i));
      c.send({t:'loc',loc:'city',x:1200,y:800});
    }
    await sleep(700);
    const cityRooms=new Set();
    let maxInRoom=0;
    extra.forEach(c=>c.msgs.filter(m=>m.t==='room'&&m.loc==='city')
      .forEach(m=>{cityRooms.add(m.room);maxInRoom=Math.max(maxInRoom,m.players.length);}));
    check('city rooms hold at most 5 riders',maxInRoom>0&&maxInRoom<=5);
    check('sixth rider got a second room',cityRooms.size>=2);

    [a,b,...extra].forEach(c=>{try{c.ws.close();}catch(e){}});
  }catch(e){
    console.error('test crashed:',e);failures++;
  }finally{
    server.kill();
  }
  console.log(failures?('\n'+failures+' check(s) FAILED'):'\nAll checks passed');
  process.exit(failures?1:0);
})();
