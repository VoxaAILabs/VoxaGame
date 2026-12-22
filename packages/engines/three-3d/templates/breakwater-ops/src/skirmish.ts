import {V,rng} from './visual'
export const targetScore=12
export const names=['RIFT','MARS','VEX','KAI','NOVA','JET']
export function squads(enemies:any[],nav:any,audio:any){
 const {trace,dist,route,move,nodes,trail,debris}=nav
 const allies=enemies.filter(e=>e.ally)
 let rand=rng()
 const squad=(s:any)=>[s,...allies]
 const live=(e:any)=>e.hp>0&&!e.respawn
 function init(seed:number){
   rand=rng(seed+348)
   for(const e of enemies)Object.assign(e,{shield:35,quiet:0,respawn:0,immune:0,kills:0,deaths:0,target:null,focus:0,active:true,delay:.9+rand()*.6})
 }
 function frag(s:any,by:any,e:any){
  const friendly=by===s||by.ally
  s.score[+!friendly]++
  if(by!==s)by.kills++
  e.deaths++;e.respawn=3;e.hp=e.dead=0;e.path=[]
  s.feed.unshift({time:s.time,killer:by.id,down:e.id,friendly})
  s.feed.length=Math.min(s.feed.length,3)
  if(e===s){s.reload=s.flash=s.kick=s.recoil=s.sprint=s.ads=0;s.aim=false}
  else if(by!==s&&friendly)audio.play('next',0,4)
 }
 function revive(s:any,e:any){
   const blue=e===s||e.ally,foes=blue?enemies.slice(0,3):squad(s)
   let best=-1,x=0,d=0
   for(const X of [-9,-5.9,0,5.9,9]){
    const D=blue?-4.8:24.8
    let value=rand()*2+Math.min(30,...foes.filter(live).map(t=>Math.hypot(X-t.x,D-t.d)-(trace(X,D,1.4,t.x-X,t.d-D,0,1)===1?5:0)))
    if([s,...enemies].some(t=>t!==e&&live(t)&&Math.hypot(t.x-X,t.d-D)<2))value-=20
    if(value>best){x=X;d=D;best=value}
   }
   Object.assign(e,{x,d,hp:100,shield:35,respawn:0,immune:1.24,quiet:0,hurt:0,duck:0,dead:2,flashT:0,path:[],target:null,focus:0,strategy:0,delay:.84,burst:0})
   if(e===s){
     Object.assign(s,{yaw:Math.atan2(-x,14.8),pitch:0,ammo:30,reserve:150,vx:0,vd:0,speed:0,crouch:0,eye:1.56,hit:0,slide:0})
     audio.play('radio')
   }
 }
 function clock(s:any,dt:number){
  if(!s.active)return
  s.round+=dt
  for(const e of [s,...enemies]){
   if(e.respawn>0){
     e.respawn-=dt
     if(e.respawn<=0)revive(s,e)
     continue
   }
   if(e!==s)e.quiet+=dt
   e.immune=Math.max(0,e.immune-dt)
   if(e.quiet>3.65)e.shield=Math.min(35,e.shield+dt*22)
   if(e!==s&&e.quiet>5)e.hp=Math.min(100,e.hp+dt*14)
  }
 }
 function wound(s:any,e:any,by:any,damage:number){
   if(!live(e)||e.immune>0||Math.max(...s.score)>=targetScore||s.round>=180&&s.score[0]!==s.score[1])return false
   const shield=e.shield,loss=Math.min(shield,damage)
   e.shield-=loss;e.hp=Math.max(0,e.hp-damage+loss);e.quiet=0;e.hurt=1
   if(shield&&!e.shield)audio.play('break',0,e===s||by===s?0:dist(s,e))
   if(e===s){
    s.damageAngle=Math.atan2(by.x-s.x,by.d-s.d);audio.play('hurt')
   }
   if(!e.hp)frag(s,by,e)
   return true
 }
 function brain(s:any,e:any,dt:number){
  e.seen=trace(e.x,e.d,1.36-e.duck*.38,s.x-e.x,s.d-e.d,s.eye-1.36+e.duck*.38,1)===1
  if(!s.active){
    e.angle=e.ally?Math.atan2(-e.x*.89,-6):Math.atan2(-e.x,e.d)
    return
  }
  const options=(e.ally?enemies.slice(0,3):squad(s)).filter(live)
  const visible=(t:any)=>trace(e.x,e.d,1.34-e.duck*.38,t.x-e.x,t.d-e.d,(t===s?s.eye:1.34-t.duck*.38)-(1.34-e.duck*.38),1)===1
  const cost=(t:any)=>dist(e,t)+(visible(t)?0:14)+(t.immune?12:0)-(e.target===t?4:0)
  let t,nearest=Infinity
  for(const o of options){const score=cost(o);if(score<nearest){t=o;nearest=score}}
  if(!t){e.step*=.88;return}
  if(t!==e.target){e.target=t;e.delay=Math.max(.49,e.delay);e.focus=0}
  const range=dist(e,t),can=visible(t)
  e.focus=can?e.focus+dt:0
  e.strategy-=dt
  if(e.strategy<=0){
    const side=e.id%2?1:-1
    const retreat=e.hp<44,flank=!can||range>14||e.id%3===2
    const desired=retreat?{x:e.x,d:e.d+(e.ally?-5:5)}:flank?{x:t.x+side*5,d:t.d+(t.d>e.d?-5:5)}:{x:e.x+(rand()<.5?-4:4),d:e.d+(t.d-e.d)*.16}
    const choices=nodes.filter((n:any)=>(!e.ally||s.round>4||n.x*e.x>3)&&dist(n,e)>1&&dist(n,e)<14&&dist(n,t)>3)
    const value=(n:any)=>dist(n,desired)+(retreat===visible({...n,duck:0})?2:0)+(flank?.45*dist(n,t):0)
    let goal,best=Infinity
    for(const choice of choices){const score=value(choice);if(score<best){goal=choice;best=score}}
    e.path=route(e,!can&&rand()<.44||!goal?{x:t.x,d:t.d}:goal)
    e.strategy=1.59+rand()*1.69;e.cover=!!e.path.length
    if(e.cover&&!e.ally){s.coverMoves++;if(flank)s.flankMoves++}
  }
  const prev={x:e.x,d:e.d}
  for(const o of [s,...enemies])if(o!==e&&live(o)){
   const L=dist(o,e)
   if(L<1&&L>.001)move(e,(e.x-o.x)/L*(1-L)*.29,(e.d-o.d)/L*(1-L)*.29,.33)
  }
  const n=e.path[0]
  if(n){
    const step=Math.min(1,(can?2.34:3.97)*dt/(dist(n,e)||1))
    move(e,(n.x-e.x)*step,(n.d-e.d)*step,.33)
    if(dist(n,e)<.14)e.path.shift()
    else if(dist(prev,e)<.001){e.path=[];e.strategy=.15}
  }
  const stride=dist(prev,e)
  e.walk+=stride*5.27;e.step+=(+(stride>.003)-e.step)*dt*12
  e.duck+=((can&&e.cover&&!n&&e.strategy>.47?1:0)-e.duck)*dt*8
  e.angle=Math.atan2((!can&&n?n:t).x-e.x,e.d-(!can&&n?n:t).d)
  if(!can||!visible(t)){e.delay=Math.max(.35,e.delay);return}
  e.delay-=dt
  if(e.delay>0||t.immune>0)return
  e.delay=++e.burst%4===0?1.12+rand()*.68:.155
  const hit=rand()<(range<6?.67:range<15?.47:.34)*(t.sprint>.4?.55:1)
  const from=V(e.x,1.34-e.duck*.38,-e.d)
  const to=V(t.x+(hit?0:rand()*2-1),hit?(t===s?s.eye:1.22-t.duck*.38):1.87+rand()*.7,-t.d)
  const delta=to.clone().sub(from)
  const cut=trace(e.x,e.d,from.y,delta.x,-delta.z,delta.y,1)
  e.flashT=.088
  const p=from.clone().lerp(to,cut)
  trail(from,p,.013,e.ally?0x48eaff:0xff633a,.092)
  const pan=Math.sin(Math.atan2(e.x-s.x,e.d-s.d)-s.yaw)
  audio.play('gun',pan,dist(s,e)+7)
  if(hit&&cut===1){
    if(t!==s||t.quiet>.14)wound(s,t,e,t===s?17:23)
    if(t!==s)debris(p,true)
  }else if(cut<1)debris(p)
 }
 return {init,clock,wound,brain}
}
