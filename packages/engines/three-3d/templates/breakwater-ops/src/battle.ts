import * as T from 'three'
import {V,sprite,pi,rng,paint} from './visual'
import {raider} from './raider'
import {sat} from './carbine'
export function combat(scene:T.Scene,port:any,audio:any,getKillToast?:(head:boolean)=>string){
 const {walls,halo}=port
 // One set of world bounds for locomotion, line of sight and fire.
 function trace(x:number,d:any,y:number,dx:number,dz:number,dy:number,max=120,pad=0){
  let best=max
  dx=dx||1e-8;dz=dz||1e-8;dy=dy||1e-8
  for(const b of walls){
   if(!b.h)continue
   const xx=(b.x-x)/dx,zz=(b.d-d)/dz,ww=(b.w+pad)/Math.abs(dx),ll=(b.l+pad)/Math.abs(dz)
   const t=Math.max(0,xx-ww,zz-ll,dy<0?(b.h-y)/dy:-y/dy)
   if(t<best&&t<Math.min(xx+ww,zz+ll,dy<0?-y/dy:(b.h-y)/dy))best=t
  }
  if(dy<0)best=Math.min(best,-y/dy)
  return best
 }
 function free(x:number,d:any,r:number){
   return Math.abs(x)<13-r&&d>r-4.9&&d<67-r&&!walls.some((b:any)=>b.h>0&&Math.abs(b.x-x)<b.w+r&&Math.abs(b.d-d)<b.l+r)
 }
 function move(o:any,vx:number,vd:number,r=.36){
   if(o.stage!==undefined&&!o.rig){
     for(const e of enemies){
       if(!e.active||e.hp<=0)continue
       let x=o.x+vx-e.x,d=o.d+vd-e.d,L=Math.hypot(x,d)
       if(L<.73&&L>.0001){
         vx+=(.73-L)*x/L;vd+=(.73-L)*d/L
       }
     }
   }
   if(free(o.x+vx,o.d,r))o.x+=vx
   if(free(o.x,o.d+vd,r))o.d+=vd
 }
 // Visibility graph at cover corners. Recheck edges after the floodgate lifts.
 const nodes:any[]=[]
 for(let b of walls)for(const i of [-1,1])for(const j of [-1,1]){
   const x=b.x+i*(b.w+.49),d=b.d+j*(b.l+.49)
   if(free(x,d,.38))nodes.push({x,d})
 }
 function clear(a:any,b:any){return trace(a.x,a.d,.55,b.x-a.x,b.d-a.d,0,1,.35)===1}
 const dist=(a:any,b:any)=>Math.hypot(a.x-b.x,a.d-b.d)
 const links=nodes.map(a=>nodes.filter(b=>b!==a&&dist(a,b)<12&&clear(a,b)))
 function route(e:any,target:any){
  if(clear(e,target))return [target]
  const cost=new Map(),prev=new Map(),queue=[]
  for(const n of nodes)if(dist(e,n)<15&&clear(e,n)){cost.set(n,dist(e,n));queue.push(n)}
  while(queue.length){
   queue.sort((a,b)=>cost.get(b)+dist(b,target)-cost.get(a)-dist(a,target))
   const n=queue.pop()
   if(clear(n,target)){
    const res=[target]
    for(let m=n;m;m=prev.get(m))res.unshift(m)
    return res
   }
   for(const k of links[nodes.indexOf(n)]){
    let f=cost.get(n)+dist(k,n)
    if(f<(cost.get(k)??1e5)){cost.set(k,f);prev.set(k,n);queue.push(k)}
   }
  }
  return []
 }
 const parts=raider().map(p=>{
   const geo=new T.BufferGeometry()
   geo.setAttribute('position',new T.Float32BufferAttribute(p.pos,3));geo.setAttribute('color',new T.Float32BufferAttribute(p.rgb,3))
   geo.setIndex(p.idx);geo.computeVertexNormals()
   return {...p,geo}
 })
 const enemyMat=new T.MeshPhongMaterial({vertexColors:true,specular:0x262321,shininess:22})
 const smudge=paint(96,96,c=>{const g=c.createRadialGradient(48,48,0,48,48,48);g.addColorStop(0,'#000d');g.addColorStop(1,'#0000');c.fillStyle=g;c.fillRect(0,0,96,96)})
 const enemies=[[0,11.5,0],[-4.16,16,0],[3.97,21.39,0],[-1.39,34,1],[3.39,38,1],[.24,49,3],[4.49,53.5,3],[-5.81,56,3],[1.43,62,3]].map(([x,d,stage],id)=>{
   const rig:any={},root=new T.Group(),mat=enemyMat.clone()
   for(const p of parts){
    const mesh=new T.Mesh(p.geo,mat)
    rig[p.name]=mesh;mesh.position.fromArray(p.t);(rig[p.parent]||root).add(mesh)
   }
   scene.add(root)
   const flash=sprite(root,halo,0xffa14a,.09,1.34,.972,1.77)
   const eye=sprite(rig.Head,halo,0xff4918,0,.164,.217,.54,.28)
   const shadow=new T.Mesh(new T.PlaneGeometry(1.75,1.42),new T.MeshBasicMaterial({map:smudge,transparent:true,depthWrite:false}))
   shadow.rotation.x=-pi/2;shadow.position.y=.019;root.add(shadow)
   return {id,stage,x0:x,d0:d,root,rig,mat,flash,eye} as any
 })
 const bullet=new T.CylinderGeometry(1,1,1,5)
 const fx=Array.from({length:110},()=>{
   const obj=new T.Mesh(bullet,new T.MeshBasicMaterial({toneMapped:false,transparent:true,depthWrite:false}))
   scene.add(obj);obj.visible=false;return {obj,t:0,v:V(),length:0,duration:0}
 })
 const mark=new T.CircleGeometry(.048,10),holes=Array.from({length:38},()=>{
  const o=new T.Mesh(mark,new T.MeshBasicMaterial({map:smudge,transparent:true,depthWrite:false,color:0x000000,side:T.DoubleSide}))
  scene.add(o);o.visible=false;return o
 })
 let fxi=0,hi=0,random=rng()
 function trail(a:any,b:any,width:number,c:any,life:number,v:any=null){
   const p=fx[fxi++%fx.length],o=p.obj
   p.t=p.duration=life;p.v.copy(v||V());o.visible=true;o.material.color.set(c)
   const dir=b.clone().sub(a)
   o.position.lerpVectors(a,b,.5);o.quaternion.setFromUnitVectors(V(0,1,0),dir.normalize())
   o.scale.set(width,dir.length(),width)
 }
 function debris(pos:any,blood=false){
   for(let i=0;i<9;i++){
    const v=V(random()-.5,random()-.2,random()-.5).multiplyScalar(5)
    trail(pos,pos.clone().addScaledVector(v,.039),blood?.017:.008,blood?(i%4?0x912f1a:0xffb764):(i%2?0xffc561:0xffedbe),.13+random()*.21,v)
   }
 }
 function reset(seed:number,checkpoint:any){
   random=rng(seed||699)
   fx.forEach(p=>{p.obj.visible=false;p.t=0});holes.forEach(o=>o.visible=false)
   for(const e of enemies){
     Object.assign(e,{x:e.x0,d:e.d0,hp:checkpoint&&e.stage<3?0:100,active:false,dead:2,hurt:0,walk:0,path:[],strategy:e.id===0?.95:0,delay:1.2+random()*.68,flashT:0,step:0,dist:100,angle:0,cover:false,duck:0,seen:false,burst:0})
     e.root.visible=false
   }
 }
 function shoot(s:any,cam:any,tip:any){
   const spread=(s.ads>.6?.0018:.005)+s.speed*.008+.011*s.kick
   const aim=V((random()-.5)*spread,(random()-.5)*spread,-1).normalize().applyQuaternion(cam.quaternion)
   const from=cam.position
   let length=trace(from.x,-from.z,from.y,aim.x,-aim.z,aim.y)
   let victim=null,head=false
   for(const e of enemies){
    if(e.hp<=0||!e.active)continue
    const dx=e.x-from.x,dz=-e.d-from.z
    const range=(dx*aim.x+dz*aim.z)/(aim.x**2+aim.z**2)
    const y=from.y+range*aim.y
    const side=Math.hypot(dx-range*aim.x,dz-range*aim.z)
    const height=y+e.duck*.38
    const assist=Math.min(.14,.006*range)
    if(range<.05||range>=length||height>1.84+assist||y<0||side>(height>1.52?.174:.327)+assist)continue
    if(trace(from.x,-from.z,from.y,dx,-dz,y-from.y,1)<.98)continue
    length=range;victim=e;head=height>1.5
   }
   const end=from.clone().addScaledVector(aim,length)
   trail(tip.clone().lerp(end,.12),end,.005,0xffd479,.063)
   if(length<119){
    debris(end,!!victim)
    s.impacts++
    if(!victim){
     const o=holes[hi++%holes.length];o.visible=true;o.position.copy(end).addScaledVector(aim,-.013)
     o.lookAt(from);audio.play('impact',0,length)
    }
   }
   if(victim){
    const e=victim
    e.hp-=head?110:45;e.hurt=1;e.delay=Math.max(.13,e.delay);s.hits++
    e.strategy=Math.min(e.strategy,.26)
    s.hit=.169;s.fatal=e.hp<=0
    audio.play(s.fatal?'kill':'hit')
    if(s.fatal){e.dead=0;s.kills++;s.lastKill=s.time;s.toastKey=head?'headshot':'kill';s.toast=getKillToast?getKillToast(head):(head?'精准击倒':'击倒');s.toastTime=.76}
   }
 }
 function update(s:any,dt:number,damage:any){
   for(const p of fx)if(p.t>0){
    p.t-=dt;p.obj.visible=p.t>0;p.obj.material.opacity=sat(1.5*p.t/p.duration)
    if(p.v.lengthSq()>0){p.v.y-=dt*9;p.obj.position.addScaledVector(p.v,dt)}
   }
   for(const e of enemies){
    e.active=s.stage===e.stage
    const alive=e.hp>0
    e.root.visible=alive?e.active:e.dead<1.95
    if(!e.root.visible)continue
    const dx=s.x-e.x,dz=s.d-e.d,D=e.dist=dist(e,s)
    e.hurt=Math.max(0,e.hurt-dt*5);e.flashT-=dt
    if(!alive)e.dead+=dt
    else{
     e.angle=Math.atan2(dx,-dz)
     const clearShot=trace(e.x,e.d,1.37-e.duck*.38,dx,dz,s.eye-1.37+e.duck*.38,1)===1
     e.seen=clearShot
     if(s.active&&(e.stage!==1||s.d>24)){
      e.strategy-=dt
      if(e.strategy<=0){
       e.strategy=1.52+random()*1.84
       const side=(e.id%2?1:-1)
       let goal
       if(e.stage===3&&e.d>45&&s.d<43){
         const entry=e.id===5||e.id===6||s.time-s.lastKill>6.2
         goal=entry?{x:e.id%2?1.12:-1.12,d:39.5+random()*1.6}:{x:e.id%2?-2.14:2.14,d:46.75}
       }
       else if(!clearShot||D>16||e.id%3===2&&D>6){
        const desired={x:s.x+side*4.5,d:s.d+(e.d>s.d?4:-4)}
        const options=nodes.filter(n=>Math.abs(n.d-e.d)<13&&dist(n,s)<D&&dist(n,s)>2&&Math.abs(n.x)<9)
        goal=options.sort((a,b)=>dist(a,desired)-dist(b,desired))[0]||{x:s.x,d:s.d}
       }else if(D>4){
        const choices=nodes.filter(n=>dist(e,n)<7&&dist(n,s)>4&&dist(n,s)<17&&Math.abs(n.x)<9&&n.d>3)
        goal=choices.length?choices[Math.floor(random()*choices.length)]:null
       }
       if(e.stage===1&&(!goal||goal.d<30||goal.d>42))goal={x:e.id===3?-1.1:1,d:e.id===3?32:38}
       if(goal&&free(goal.x,goal.d,.34))e.path=route(e,goal)
       e.cover=!!goal
       if(e.path.length&&goal){if(nodes.includes(goal))s.coverMoves++;if(Math.abs(e.x-s.x)>2.5&&dist(goal,s)<D)s.flankMoves++}
      }
      // Keep a shoulder width clear when paths converge in a doorway.
      for(const mate of enemies){
        if(!mate.active||mate.hp<=0||mate===e)continue
        let X=e.x-mate.x,Z=e.d-mate.d,L=Math.hypot(X,Z)
        if(L>=.89||L<.0001)continue
        const spacing=(.89-L)*.43/L
        move(e,X*spacing,Z*spacing,.33)
      }
      let walking=false
      if(e.path.length&&D>1.42){
       const n=e.path[0],delta=dist(e,n)
       if(delta<.12)e.path.shift()
       else{
        const f=Math.min(1,(e.stage===3?2.81:1.97)*dt/delta)
        const before={x:e.x,d:e.d}
        move(e,(n.x-e.x)*f,(n.d-e.d)*f,.33)
        if(dist(before,e)<.001)e.path=[]
        else {e.walk+=dist(before,e)*6.7;walking=true}
       }
      }
      e.step+=(+walking-e.step)*dt*11
      e.duck+=((!walking&&e.cover&&e.strategy>.54?1:0)-e.duck)*dt*7
      if(clearShot&&D<34){
       e.delay-=dt
       if(e.delay<=0&&trace(e.x,e.d,1.34-e.duck*.38,s.x-e.x,s.d-e.d,s.eye-1.34+e.duck*.38,1)===1){
        e.delay=++e.burst%3===0?1.64+random()*.94:.216
        const hit=random()<(D<6?.57:.39)*(s.sprint>.35?.6:1)
        e.flashT=.089
        const from=V(e.x,1.34-e.duck*.38,-e.d),to=V(s.x+(hit?0:random()*2-1),hit?s.eye:1.72+random(),-s.d)
        const dir=to.clone().sub(from)
        const fraction=trace(from.x,-from.z,from.y,dir.x,-dir.z,dir.y,1)
        const p=from.clone().lerp(to,fraction)
        trail(from,p,.012,0xff9742,.114)
        if(fraction<1)debris(p)
        const pan=Math.sin(Math.atan2(-dx,-dz)-s.yaw)
        audio.play('gun',pan,D,s.d>28&&s.d<43)
        if(hit&&fraction===1)damage(e)
       }
      }else e.delay=Math.max(.46,e.delay)
     }
    }
    const f=alive?0:sat(e.dead*2.24),A=e.rig,bend=Math.sin(e.walk)*e.step,duck=e.duck
    e.root.position.set(e.x,0,-e.d);e.root.rotation.y=e.angle;e.root.position.y=-Math.max(0,e.dead-1.23)*(alive?0:1.52)
    e.flash.visible=alive&&e.flashT>0&&trace(e.x,e.d,1.34-e.duck*.38,dx,dz,s.eye-1.34+e.duck*.38,1)===1;e.flash.position.y=1.34-duck*.38;e.eye.visible=alive
    A.Core.rotation.x=-f*1.52;A.Core.position.y=.89-f*.69-duck*.32-.055*Math.abs(bend)
    A.Core.position.z=-f*.35
    A.Spine.rotation.x=.06-e.hurt*.34-f*.08+duck*.23+e.step*.08;A.Spine.rotation.z=.078*bend
    A.Head.rotation.x=-.084+e.hurt*.31
    for(let i of [-1,1]){
      const a=bend*i
      A['Hip'+(i+1)].rotation.x=-.15+a*.56-duck-.14*e.step
      A['Knee'+(i+1)].rotation.x=.19+Math.max(0,-a)*.61+duck*1.58+f*.48
    }
    e.mat.emissive.setRGB(e.hurt*.35+.022,.012,.005)
   }
 }
 return {move,shoot,update,reset,enemies}
}
