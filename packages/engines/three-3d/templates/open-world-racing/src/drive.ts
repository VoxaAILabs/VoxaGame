import {garage,VESPER} from './garage'
import {getStrings,type Locale} from './locale'
import {B,limit} from './street'
import {rand} from './paint'
// North–south and east–west signals share a cycle with an amber clearance.
export function phase(time:number,vertical:boolean){
 const t=(time+(vertical?0:12))%24
 return t>=10?0:t>=8?1:2
}
export const route=[[0,0],[0,-B],[B,-B],[2*B,-B],[2*B,0],[2*B,B],[B,B],[0,B],[0,80]]
export const clamp=(x:number,min=0,max=1)=>Math.max(min,Math.min(x,max))
export const angle=(a:number)=>Math.atan2(Math.sin(a),Math.cos(a))
export const local=(x:number)=>x-B*Math.round(x/B)
export const timeText=(t:number)=>Math.floor(t/60)+':'+(t%60).toFixed(2).padStart(5,'0')
export const newPlayer=()=>({x:-2.5,z:80,h:0,s:0,slide:0,steer:0,yaw:0,pitch:0,roll:0,vp:0,vr:0,travel:0,brake:false})
export function machine(initialLocale:Locale='en'){
 let copy=getStrings(initialLocale)
 let state={p:newPlayer(),seed:0,traffic:[] as any[],time:0,racing:false,finished:false,clock:0,gate:0,place:1,best:0,car:VESPER,rain:.68,weather:0,drift:false,points:0,hit:0,crashes:0,msg:'',ttl:0,paused:false,cam:0,going:false}
 const lanes=new Map<string,any[]>()
 let axis={value:0},look={x:0,y:0,held:false}
 let keys=new Set<string>()
 function setLocale(locale:Locale){copy=getStrings(locale)}
 function announce(txt:string,t=1.55){state.msg=txt;state.ttl=t}
 function reset(seed:number,race=false,car:number=VESPER){
 const r=rand(seed);keys.clear();axis.value=0;look.x=look.y=0;look.held=false
 Object.assign(state,{p:newPlayer(),seed,rain:state.weather==1?1:state.weather==2?0:.68,time:0,clock:0,racing:race,finished:false,gate:0,place:1,car,drift:false,points:0,hit:0,crashes:0,msg:'',ttl:0,paused:false,cam:0,going:false})
 let cars:any[]=state.traffic=[];lanes.clear()
 // independent parallel lanes, continuous wrapped routes in the district
 for(let i=0;i<104;i++){
 let vert=i%2===0,dir=Math.floor(i/2)%2?1:-1,
 ln=(Math.floor(i/4)%7-3)*B+(i%3?7.25:2.63)*dir*(vert?1:-1),
 v=r()*672-336
 for(let j=0;j<16;j++){
 if((Math.abs(ln)>10||Math.abs(v-(vert?80:0))>48)&&!cars.some(c=>c.vert===vert&&c.ln===ln&&Math.abs(c.v-v)<19))break
 v=(v+336+97)%672-336
 }
 cars.push({x:vert?ln:v,z:vert?v:ln,h:vert?dir<0?0:Math.PI:dir*Math.PI/2,s:7+r()*7,vert,dir,ln,v,id:i})
 }
 cars.push({x:-7.15,z:34,h:0,s:9.2,vert:true,dir:-1,ln:-7.15,v:34,id:104},{x:2.5,z:7,h:Math.PI,s:9.7,vert:true,dir:1,ln:2.5,v:7,id:105})
 for(let c of cars){
 let key=Number(c.vert)+'/'+(Math.round(c.ln*2)/2)
 if(!lanes.has(key))lanes.set(key,[])
 let peers=lanes.get(key)!
 c.laneKey=key;peers.push(c)
 }
 if(race){
 for(let i=0;i<2;i++)cars.push({x:i?2.54:-7.36,z:i?78:80,h:0,s:0,gate:0,rival:true,id:106+i})
 announce(copy.announceGo,1.05)
 }
 }
 function recover(){
 let {p,gate:g,racing}=state
 if(racing){
 let a=g?route[g-1]:[0,80],b=route[g]
 state.p={...newPlayer(),x:a[0],z:a[1],h:Math.atan2(b[0]-a[0],a[1]-b[1])}
 }else{
 let h=Math.round(p.h/(Math.PI/2))*Math.PI/2
 if(Math.abs(local(p.x))<Math.abs(local(p.z))){
 h=Math.cos(h)>=0?0:Math.PI;p.x-=local(p.x)+Math.cos(h)*2.5
 }else{h=Math.sin(h)>=0?Math.PI/2:-Math.PI/2;p.z-=local(p.z)+Math.sin(h)*2.5}
 state.p={...newPlayer(),x:p.x,z:p.z,h}
 }
 look.x=look.y=0;look.held=false;state.hit=0;state.drift=false;state.cam=state.p.h;announce(copy.announceRecover)
 }
 function step(dt:number){
 const a=state,p=a.p;if(a.paused)return
 if(!look.held){let u=Math.exp(-dt*5.25);look.x*=u;look.y*=u}
 a.time+=dt;a.ttl-=dt;a.hit=Math.max(0,a.hit-dt)
 a.rain=a.weather==1?1:a.weather==2?0:clamp(.49+.57*Math.sin(a.time*.051+.34))
 const yes=(x:string,y='')=>keys.has(x)||keys.has(y)
 let gas=yes('KeyW','ArrowUp'),stop=yes('KeyS','ArrowDown'),steer=+yes('KeyD','ArrowRight')-+yes('KeyA','ArrowLeft')||axis.value
 let abs=Math.abs(p.s),reverse=stop&&p.s<=.05
 if(gas||reverse)a.going=true
 p.brake=stop&&!reverse||yes('Space')
 const spec=garage[a.car],hull=spec.hull
 const slip=yes('Space')&&abs>6
 let drive=(gas?(p.s<-.1?18:spec.power*(1-.007*abs)):0)-(stop?(reverse?7:20):0)
 let drag=Math.sign(p.s)*((gas||stop?.37:1.9)+p.s*p.s*.00155+(yes('Space')?6:0))
 p.s=clamp(p.s+(drive-drag)*dt,-11,spec.top)
 if(!gas&&!stop&&Math.abs(p.s)<.14)p.s=0
 p.steer+=(steer-p.steer)*(1-Math.exp(-dt*(steer?7.5:11)))
 const turning=clamp(abs/5),grip=1-a.rain*.12
 let yaw=p.steer*Math.sign(p.s)*turning*(slip?2.21:spec.turn/(1+abs*.037))*grip
 p.yaw+=(yaw-p.yaw)*(1-Math.exp(-dt*9))
 p.h+=p.yaw*dt
 p.slide+=(p.s*p.yaw-p.slide*(slip?2.65:spec.grip*grip))*dt
 p.slide=clamp(p.slide,-abs*.82,abs*.82)
 p.s*=Math.exp(-Math.abs(p.slide)*.024*dt)
 a.drift=Math.abs(p.slide)>3&&abs>7
 if(a.drift)a.points+=Math.abs(p.slide)*dt*10
 p.travel+=p.s*dt
 let sn=Math.sin(p.h),co=Math.cos(p.h)
 p.x+=(sn*p.s-co*p.slide)*dt;p.z-= (co*p.s+sn*p.slide)*dt
 // damped pitch and roll from changing axle load
 p.vp+=((drive*.00175-p.pitch)*155-p.vp*16)*dt
 p.vr+=((p.yaw*abs*.00245-p.roll)*140-p.vr*14)*dt
 p.pitch+=p.vp*dt;p.roll+=p.vr*dt
 function impact(nx:number,nz:number,pen:number,other=0){
 p.x+=nx*pen;p.z+=nz*pen
 let v=sn*nx-co*nz,right=co*nx+sn*nz
 let delta=p.s*v-p.slide*right-other
 if(delta>=0)return
 if(delta< -3&&a.hit<=0){a.hit=.39;a.crashes++;p.vp=-.61}
 p.s-=v*delta*1.17;p.slide+=right*delta*1.17
 p.s*=.99
 }
 for(const {offset,side,radius} of hull.walls){
 let x=p.x+sn*offset+co*side,z=p.z-co*offset+sn*side,dx=local(x),dz=local(z)
 let qx=Math.max(0,10.65-Math.abs(dx)),qz=Math.max(0,10.65-Math.abs(dz)),len=Math.hypot(qx,qz)
 if(len<radius){
 if(len>.001)impact(-Math.sign(dx)*qx/len,-Math.sign(dz)*qz/len,radius-len)
 else if(Math.abs(dx)<Math.abs(dz))impact(-Math.sign(dx),0,Math.abs(dx)-(10.63-radius))
 else impact(0,-Math.sign(dz),Math.abs(dz)-(10.63-radius))
 }
 const bound=limit+10.6-radius
 if(Math.abs(x)>bound)impact(-Math.sign(x),0,Math.abs(x)-bound)
 if(Math.abs(z)>bound)impact(0,-Math.sign(z),Math.abs(z)-bound)
 }
 let rank=1
 if(a.racing)a.clock+=dt
 for(let car of a.traffic){
 if(car.rival){
 let target=route[car.gate]
 if(!target){rank++;continue}
 let dx=target[0]-car.x,dz=target[1]-car.z,d=Math.hypot(dx,dz)
 let diff=angle(Math.atan2(dx,-dz)-car.h)
 car.h+=clamp(diff,-1.64*dt,1.64*dt)
 let corner=[1,3,5,7].includes(car.gate)
 let top=(Math.abs(diff)>.42?10:corner&&d<38?13:car.id===106?27:24)
 car.s+=clamp(top-car.s,-14*dt,7.7*dt)
 car.x+=Math.sin(car.h)*car.s*dt;car.z-=Math.cos(car.h)*car.s*dt
 if(car.gate>a.gate||car.gate===a.gate&&d<Math.hypot(p.x-target[0],p.z-target[1]))rank++
 if(d<(corner?8:6))car.gate++
 }else{
 let gap=car.dir*((car.vert?p.z:p.x)-car.v),clearance=car.vert?p.x:p.z
 let avoid=Math.abs(car.ln-clearance)<2.13&&gap>0&&gap<18
 let cruise=avoid?clamp((gap-5.4)*1.75,0,car.s):car.s
 let toCentre=-local(car.v)*car.dir
 if(toCentre<0)toCentre+=B
 if(phase(a.time,car.vert)<2&&toCentre>15.65&&toCentre<39&&Math.abs(car.v+car.dir*toCentre)<limit+1){
 cruise=Math.min(cruise,Math.max(0,(toCentre-17.9)*1.32))
 }
 for(let next of lanes.get(car.laneKey)!){
 let ahead=(next.v-car.v)*car.dir
 if(ahead>0&&ahead<21)cruise=Math.min(cruise,Math.max(0,(ahead-5.48)*1.44))
 }
 car.speed=(car.speed??car.s)+clamp(cruise-(car.speed??car.s),-18*dt,5*dt)
 car.v+=car.dir*car.speed*dt
 if(Math.abs(car.v)>limit+5)car.v=-car.dir*(limit+5)
 car[car.vert?'z':'x']=car.v
 }
 if((car.x-p.x)**2+(car.z-p.z)**2>25)continue
 let mx=0,mz=0,dist=0,overlap=0
 let sx=Math.sin(car.h),cz=Math.cos(car.h)
 for(const {offset,side,radius} of hull.traffic)for(let v of [-1.15,0,1.15]){
 let dx=p.x+offset*sn+side*co-car.x-v*sx,dz=p.z-offset*co+side*sn-car.z+v*cz,d=Math.hypot(dx,dz)
 const depth=radius+hull.trafficRadius-d
 if(depth>overlap&&d>.001){mx=dx;mz=dz;dist=d;overlap=depth}
 }
 if(overlap>0){
 impact(mx/dist,mz/dist,overlap,clamp((sx*mx-cz*mz)/dist*(car.speed??car.s),-6,6))
 if(!car.rival)car.v+=car.dir*.09
 }
 }
 if(a.racing){
 let [x,z]=route[a.gate];a.place=rank
 if(Math.hypot(p.x-x,p.z-z)<13){
 a.gate++
 if(a.gate===route.length){
 a.finished=true;a.racing=false
 if(!a.best||a.best>a.clock)a.best=a.clock
 announce(copy.announceFinish(rank,timeText(a.clock)),4)
 }else announce(copy.announceCheckpoint(a.gate),.82)
 }
 }
 let delta=angle(p.h-Math.atan2(p.slide,Math.max(7,abs))*.57-a.cam)
 a.cam+=delta*(1-Math.exp(-dt*6.2))
 }
 return {state,step,reset,axis,look,keys,announce,recover,setLocale}
}
export type Machine=ReturnType<typeof machine>

