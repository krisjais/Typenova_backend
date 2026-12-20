const {randomUUID, randomInt} = require('node:crypto');
const jwt=require('jsonwebtoken');
const User=require('../models/User');
const ClashMatch=require('../models/ClashMatch');

const ROUND=60000, GRACE=15000;
const codes='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const actions=new Set(['letter','advance','retreat','guard','dash','switch','special']);
function fighter(user){
  return {...user,hp:100,x:0,score:0,hits:0,correct:0,total:0,chain:0,energy:0,
    word:'tap',index:0,heavy:false,ready:false,seq:0,recover:0,defend:0,dash:0,pose:'idle',poseUntil:0,offline:0,credit:8,lastInput:0};
}
function accuracy(p){return p.total?Math.round(100*p.correct/p.total):100}
function snapshot(r){
  return {code:r.code,phase:r.phase,start:r.start,now:Date.now(),remaining:r.remaining,winner:r.winner,reason:r.reason,saved:r.saved,
    players:r.players.map(p=>({id:p.id,name:p.name,hp:p.hp,x:p.x,ready:p.ready,online:!p.offline,score:p.score,accuracy:accuracy(p),word:p.word,index:p.index,seq:p.seq,pose:p.pose,chain:p.chain,energy:p.energy,heavy:p.heavy}))};
}
module.exports=function registerClash(io){
  const n=io.of('/clash');
  const rooms=new Map(),seats=new Map(),connections=new Map();
  let queue=[];
  n.use(async(socket,next)=>{
    try{
      const secret=process.env.JWT_SECRET;if(!secret)return next(new Error('Duels need a configured server secret.'));
      const token=socket.handshake.auth?.token;if(typeof token!=='string'||token.length>4096)throw Error();
      const {id}=jwt.verify(token,secret,{algorithms:['HS256']});
      const u=await User.findById(id).select('username').lean();if(!u)throw Error();
      socket.data.user={id:String(u._id),name:u.username};next();
    }catch{next(new Error('Sign in again to join a duel.'))}
  });
  const send=r=>n.to(r.code).emit('state',snapshot(r));
  function removeRoom(r){
    for(const p of r.players){if(seats.get(p.id)===r)seats.delete(p.id)}
    n.in(r.code).socketsLeave(r.code);rooms.delete(r.code);
  }
  function finish(r,winner,reason){
    if(r.phase==='result')return;
    r.phase='result';r.winner=winner;r.reason=reason;r.saved='saving';r.ended=Date.now();
    const played=r.players.every(p=>p.total>0);
    if(!played){r.saved='unranked';send(r);return}
    const id=r.matchId;
    ClashMatch.updateOne({matchId:id},{$setOnInsert:{matchId:id,winner,reason,players:r.players.map(p=>({user:p.id,username:p.name,score:p.score,hits:p.hits,accuracy:accuracy(p)}))}},{upsert:true})
      .then(()=>{if(r.matchId===id){r.saved='verified';send(r)}})
      .catch(()=>{if(r.matchId===id){r.saved='save failed';send(r)}});
    send(r)
  }
  function seat(r,s){
    r.players.push(fighter(s.data.user));seats.set(s.data.user.id,r);s.join(r.code);send(r)
  }
  function create(s){
    let code;do{code=Array.from({length:6},()=>codes[randomInt(codes.length)]).join('')}while(rooms.has(code));
    const r={code,phase:'lobby',players:[],remaining:ROUND,created:Date.now(),start:0,winner:null,reason:'',saved:'',matchId:randomUUID()};
    rooms.set(code,r);seat(r,s);return r
  }
  function leave(s){
    const id=s.data.user.id;queue=queue.filter(q=>q!==s);
    const r=seats.get(id);if(!r)return;
    if(r.phase==='fight'||r.phase==='countdown')finish(r,r.players.find(p=>p.id!==id)?.id||null,'Opponent left');
    n.to(r.code).emit('closed','Room closed. You can join another duel.');removeRoom(r)
  }
  n.on('connection',s=>{
    const {id}=s.data.user;
    const previous=connections.get(id);connections.set(id,s);if(previous && previous!==s)previous.disconnect(true);
    const old=seats.get(id);
    if(old){const p=old.players.find(p=>p.id===id);p.offline=0;s.join(old.code);send(old)}
    let commands=0,windowStart=0;
    s.on('lobby',payload=>{
      const now=Date.now();if(now-windowStart>1000){commands=0;windowStart=now}if(++commands>8)return;
      const action=payload?.action,r=seats.get(id);
      if(action==='leave'){leave(s);s.emit('waiting',false);return}
      if(action==='ready' && r?.phase==='lobby'){
        r.players.find(p=>p.id===id).ready=true;
        if(r.players.length===2 && r.players.every(p=>p.ready&&!p.offline)){
          r.phase='countdown';r.start=now+3000;r.last=now;r.players[0].x=38;r.players[1].x=62;
        }send(r);return
      }
      if(action==='rematch' && r?.phase==='result' && r.saved!=='saving' && r.players.every(p=>!p.offline)){
        r.players.find(p=>p.id===id).rematch=true;
        if(r.players.every(p=>p.rematch)){
          r.players=r.players.map(p=>fighter({id:p.id,name:p.name}));r.matchId=randomUUID();r.remaining=ROUND;r.phase='lobby';r.reason='';r.winner=null;r.saved='';r.created=now;send(r)
        }else s.emit('notice','Waiting for the other rematch vote.');return
      }
      if(r)return;
      queue=queue.filter(q=>q!==s && q.connected && !seats.has(q.data.user.id));
      if(action==='create'){create(s);return}
      if(action==='join'){
        const target=typeof payload.code==='string' && rooms.get(payload.code.toUpperCase());
        if(!target || target.players.length!==1 || target.phase!=='lobby'){s.emit('notice','This room is full or unavailable.');return}
        seat(target,s);return
      }
      if(action==='queue'){const rival=queue.shift();if(rival)seat(create(rival),s);else{queue.push(s);s.emit('waiting',true)}}
    });
    s.on('input',ev=>{
      const r=seats.get(id);if(!r || r.phase!=='fight' || r.players.some(p=>p.offline) || !ev || !actions.has(ev.action))return;
      const p=r.players.find(p=>p.id===id),other=r.players.find(p=>p!==p),now=Date.now();
      if(!Number.isSafeInteger(ev.seq)||ev.seq!==p.seq+1)return;
      p.seq=ev.seq;p.credit=Math.min(8,p.credit+(now-p.lastInput)*.022);p.lastInput=now;
      if(p.credit<1)return;p.credit--;
      const facing=other.x>=p.x?1:-1;
      const pose=(state,ms)=>{p.pose=state;p.poseUntil=now+ms};
      if(ev.action==='letter'){
        if(typeof ev.key!=='string'||! /^[a-z]$/.test(ev.key))return;
        p.total++;if(ev.key!==p.word[p.index]){p.index=0;p.chain=0;return}
        p.correct++;p.index++;p.energy=Math.min(100,p.energy+4);
        if(p.index<p.word.length)return;
        p.index=0;if(now<p.recover)return;
      }else if(now<p.recover)return;
      else if(ev.action==='switch'){p.heavy=!p.heavy;p.word=p.heavy?'hammer':'tap';p.index=0;p.recover=now+180;return}
      else if(ev.action==='special'){if(p.energy<60)return;p.energy-=60}
      else if(ev.action==='guard'){p.defend=now+430;p.recover=now+650;pose('guard',430);return}
      else{const dash=ev.action==='dash';p.x=Math.max(5,Math.min(95,p.x+facing*(ev.action==='retreat'?-9:dash?16:8)));p.recover=now+(dash?550:150);if(dash)p.dash=now+190;pose(dash?'dodge':'running',200);return}
      const special=ev.action==='special';p.recover=now+(p.heavy?440:245);pose(special?'launcher':p.heavy?'heavy':'attacking',240);
      if(Math.abs(other.x-p.x)> (special?29:19) || other.dash>now){p.chain=0;return}
      const damage=Math.max(1,(special?32:p.heavy?20:11)-(other.defend>now?(p.heavy?6:10):0));
      p.hits++;p.chain++;p.score+=Math.min(other.hp,damage)*10;other.hp=Math.max(0,other.hp-damage);other.pose='hurt';other.poseUntil=now+150;
      if(!other.hp)finish(r,id,'Knockout')
    });
    s.on('disconnect',()=>{
      if(connections.get(id)!==s)return;connections.delete(id);queue=queue.filter(q=>q!==s);
      const r=seats.get(id);if(r){r.players.find(p=>p.id===id).offline=Date.now();send(r)}
    })
  });
  const timer=setInterval(()=>{
    const now=Date.now();
    for(const r of rooms.values()){
      const lost=r.players.find(p=>p.offline && now-p.offline>GRACE);
      if(lost && r.phase!=='result'){
        if(r.phase==='fight'){finish(r,r.players.find(p=>p!==lost && !p.offline)?.id||null,'Disconnect');continue}
        n.to(r.code).emit('closed','A player disconnected.');removeRoom(r);continue
      }
      if(r.phase==='result'){if(now-r.ended>120000) {n.to(r.code).emit('closed','Room expired.');removeRoom(r)}continue}
      if(r.phase==='lobby'){if(now-r.created>600000){n.to(r.code).emit('closed','Room expired.');removeRoom(r)}continue}
      if(r.players.some(p=>p.offline)){if(r.phase==='countdown')r.start=now+3000;r.last=now;continue}
      if(r.phase==='countdown'){if(now>=r.start){r.phase='fight';r.last=now}send(r);continue}
      r.remaining=Math.max(0,r.remaining-(now-r.last));r.last=now;
      for(const p of r.players){if(now>p.poseUntil)p.pose='idle'}
      if(r.remaining===0){const [a,b]=r.players;finish(r,a.hp===b.hp?null:(a.hp>b.hp?a:b).id,'Time limit')}else send(r)
    }
  },100);
  timer.unref();io.httpServer.once('close',()=>clearInterval(timer))
};
