import * as T from 'three'
export const clamp=T.MathUtils.clamp
const {sin,abs,sign,max,min}=Math
const curve=new T.CatmullRomCurve3([
 [0,0,0],[2,0,-20],[21,0,-48],[54,.45,-54],[78,1.8,-44],[107,3.1,-48],[140,3.8,-71],[170,2.7,-61],[176,1,-28],
 [144,0,2],[100,0,12],[87,.6,44],[60,1.2,65],[24,.2,59],[1,0,33],[1.25,0,15]
].map(a=>new T.Vector3(...a)),true)
curve.arcLengthDivisions=1600
export const length=curve.getLength()
export const gate=19
const count=Math.round(length*4)
const road=Array.from({length:count},(_,i)=>curve.getPointAt(i/count))
export function pos(s:number,x=0,y=0){
 const u=((s/length%1+1)%1)*count,i=Math.floor(u)%count
 const p=road[i].clone().lerp(road[(i+1)%count],u-Math.floor(u))
 p.y+=y
 if(x){const a=road[(i+count-4)%count],b=road[(i+4)%count]
 const r=x/Math.hypot(b.z-a.z,b.x-a.x)
 p.x+=(a.z-b.z)*r;p.z+=(b.x-a.x)*r}
 return p
}
export function heading(s:number,gap=1){
 const d=pos(s+gap).sub(pos(s-gap))
 return Math.atan2(-d.x,-d.z)
}
export function bend(s:number){
 const a=heading(s-4)-heading(s+9)
 return Math.sin(a)/13
}
export const colors=['#ff9e00','#11baff','#ff5176','#86cf28']
// Arc distances on the coastal spline. Linked bends share a single exit.
// Each row marks turn-in, the last apex and the end of the run-out.
const corners=[
 [0,17,33],[42,89,101],[102,143,159],[164,184,201],[210,251,269],
 [275,302,317],[319,344,360],[365,411,430],[441,486,499]
].map(([entry,apex,end])=>({entry,apex,end,side:sign(bend(apex))}))
function cornerAt(s:number){
 const lapS=s%length
 return corners.find(c=>lapS>=c.entry&&lapS<c.end)
}
function kart(i:number){return {i,s:[0,7,11,8][i],x:[0,-3.44,0,3.44][i],v:0,vx:0,yaw:0,steer:0,spin:0,time:0}}
export type Driver=ReturnType<typeof kart>
export type Inputs={left:boolean,right:boolean,drift:boolean,brake:boolean}
export class Race{
 cars=[0,1,2,3].map(kart)
 player=this.cars[0]
 clock=0;lap=1;lapTime=0;place=4;hit=0;impact=0;boosts=0;charge=0;boost=0;boostMax=0;drifting=0;held=false;short=false;full=false;boostPower=0
 final=false;seed=0
 strongBoosts=0;wide=false;steer=0
 private grip=0
 private lastTurn=-1
 private spent=-1
 sounds:string[]=[]
 get corner(){
   const c=cornerAt(this.player.s)
   return c&&this.spent!==c.entry?c:undefined
 }
 get exitReady(){
   const c=this.corner,x=this.player.x
   return !!c&&this.player.s%length>=c.apex&&this.full&&this.drifting===c.side&&
     this.steer!==-c.side&&x*c.side> -1.35&&abs(x)<4.55&&!this.hit
 }
 get strong(){return this.boost>0&&this.boostPower===1}
 get order(){return this.cars.slice().sort((a,b)=>a.time&&b.time?a.time-b.time:b.s-a.s)}
 reset(seed:number){Object.assign(this,new Race());this.seed=seed}
 release(){
   if(!this.held)return
   this.short=this.charge<.33
   if(!this.short&&!this.hit&&abs(this.player.x)<4.9){
     const strong=this.exitReady
     if(strong){
       this.strongBoosts++
       this.spent=this.corner!.entry
     }
     this.boosts++
     this.boostMax=this.boost=strong?.78:.36
     this.boostPower=strong?1:min(.42,this.charge)
     this.player.v=max(this.player.v,strong?29:20.5)
     this.sounds.push('jet')
   }
   this.cancelSkid()
 }
 cancelSkid(){this.drifting=0;this.charge=0;this.full=false;this.held=false;this.grip=0}
 step(dt:number,input:Inputs){
   if(this.final)return
   this.clock+=dt
   const p=this.player
   this.boost=max(0,this.boost-dt)
   this.hit=max(0,this.hit-dt)
   const k=bend(p.s),steer=+input.right-+input.left
   const turn=cornerAt(p.s),side=turn?.side||0
   this.steer=steer
   if((turn?.entry??-1)!==this.lastTurn){
     this.lastTurn=turn?.entry??-1
     this.spent=-1
     this.cancelSkid()
   }
   const wrong=side*steer<0
   this.wide=wrong||abs(p.x)>4.4||p.x*side< -2.65
   if(input.drift){
     this.held=true
     if(!this.drifting&&this.corner&&this.boost<=.14&&!this.hit){
       this.drifting=steer||side
       this.sounds.push('skid')
     }
     if(this.drifting&&steer)this.drifting=steer
     if(this.drifting&&p.v>3){
       // Assisted drifts only make a small puff. Earn grip by steering through
       // this bend, with a brief allowance for releasing the two controls apart.
       const carving=steer===side&&!input.brake&&!this.wide
       this.grip=clamp(this.grip+dt*(carving?1:wrong||input.brake?-4:-.85),0,.84)
       const assisted=wrong||input.brake?0:min(.42,this.charge+dt*.88)
       this.charge=max(assisted,min(1,this.grip/.59))
       const full=this.charge===1
       if(full&&!this.full)this.sounds.push('full')
       this.full=full
     }
   }else this.release()
   const drift=this.drifting
   p.steer+=(steer-p.steer)*min(1,dt*13)
   // The assist damps lateral motion. Letting go runs wide, while holding the
   // inside line counters the curve without pulling novices into the rail.
   const load=clamp(k*44,-1,1)
   const following=side*steer>0
   const recenter=following?1.62:steer?.64:1.06
   const desire=p.steer*(drift?6.5:7.4)-load*3.65-p.x*recenter
   p.vx+=(desire-p.vx)*dt*(drift?5.6:9.6)
   p.x+=p.vx*dt*min(1,p.v/4)
   if(abs(p.x)>5.76){
     p.x=sign(p.x)*5.74
     p.vx=-sign(p.x)*4.4
     if(!this.hit){
       p.v*=.62;this.boost=0;this.hit=.56;this.impact++;this.cancelSkid()
       this.sounds.push('hit')
     }
   }
   const boost=this.boost>0
   const outside=max(0,-p.x*load)
   const scrub=outside*1.22+max(0,abs(p.x)-3.95)*3.5+(wrong?5:0)
   const cruise=20.6-(drift?1.1:0)-(!following?abs(load)*1.35:0)
   const target=input.brake?7:max(8,(boost?(this.strong?34:21.6):cruise)-scrub)
   p.v+=(target-p.v)*dt*(boost||input.brake?5:p.v<target?2.85:1.9)
   const yaw=drift?-.62*drift-p.steer*.094:-p.vx*.038
   p.yaw+=(yaw-p.yaw)*dt*(boost?13:8)
   const end=2*length+gate
   for(let c of this.cars){
     if(c.time)continue
     let turn=bend(c.s)
     if(c.i){
       const f=.17*this.seed+c.i*43
       let line=[0,-2.93,0,2.93][c.i]+.63*sin(this.clock*1.8+f)+clamp(turn*27,-.85,.85)
       let v=[0,20.35,21.85,21.05][c.i]+.87*sin(this.clock*1.2+f)+.37*sin(this.clock*.6-f)
       const ds=c.s-p.s
       // Rivals tuck in on corners and catch a short tow when following nearby.
       v+=clamp((-ds-8)/25,0,1)*2.65-clamp((ds-17)/43,0,1)*1.42
       if(abs(ds)<8.2&&abs(line-p.x)<2.86){
         let side=abs(p.x)>3?-sign(p.x):sign(c.x-p.x)||1
         line=clamp(p.x+side*2.9,-5.46,5.46)
         if(abs(c.x-p.x)<2.26&&ds<0&&ds<-1)v=min(p.v*.88,v)
       }
       c.v+=(v-c.v)*dt*2.35
       c.vx=clamp((line-c.x)*3,-6,6);c.x+=c.vx*dt
       c.yaw=-turn*4-c.vx*.036
     }
     const delta=c.v*dt/(1-clamp(turn*c.x,-.16,.16))
     c.s+=delta;c.spin+=c.v*dt
     if(c.s>=end){
       c.time=this.clock-(c.s-end)/delta*dt
       c.s=end
     }
   }
   // Reserve side clearance as the bumpers approach, resolving crowded packs in lateral order.
   const pack=this.cars.filter(c=>!c.time).sort((a,b)=>a.x-b.x)
   for(let pass=0;pass<7;pass++)for(let i=0;i<pack.length;i++)for(let j=i+1;j<pack.length;j++){
     const a=pack[i],b=pack[j],gap=abs(a.s-b.s)
     if(gap>=5.8)continue
     const reach=(2.72+.64*(abs(a.yaw)+abs(b.yaw)))*clamp((5.8-gap)/2.6,0,1)
     const overlap=reach-(b.x-a.x)
     if(overlap<=0)continue
     const share=!a.i?.32:!b.i?.68:.5
     a.x=max(-5.75,a.x-overlap*share);b.x=min(5.75,b.x+overlap*(1-share))
     if(a===p&&p.vx>0)p.vx*=.75
     if(b===p&&p.vx<0)p.vx*=.75
   }
   if(p.s>=length+gate&&this.lap===1){this.lap=2;this.lapTime=this.clock;this.sounds.push('lap')}
   this.place=this.order.indexOf(p)+1
   if(p.time){
     this.final=true;this.boost=0;this.cancelSkid();this.sounds.push('finish')
   }
 }
}
