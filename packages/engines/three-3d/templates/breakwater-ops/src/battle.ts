import * as T from 'three'
import {V,sprite,pi,rng,paint} from './visual'
import {shieldEffects} from './feedback'
import {squads} from './skirmish'
import {attachSmoothOutline} from '@pressmake/three-runtime/cel-material'
import {raider,operatorMaterial} from './raider'
import {sat} from './carbine'
export function combat(scene:T.Group,port:any,audio:any,getKillToast?:(head:boolean)=>string){
 const {walls,halo,arena}=port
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
   return (arena?Math.abs(x)<14-r&&d>r-6&&d<26-r:Math.abs(x)<13-r&&d>r-4.9&&d<67-r)&&!walls.some((b:any)=>b.h>0&&Math.abs(b.x-x)<b.w+r&&Math.abs(b.d-d)<b.l+r)
 }
 function move(o:any,vx:number,vd:number,r=.36){
   if(o.stage!==undefined&&!o.rig){
     for(const e of enemies){
       if(!e.active||e.hp<=0)continue
       let x=o.x+vx-e.x,d=o.d+vd-e.d,L=Math.hypot(x,d)
       if(L<.91&&L>.0001){
         vx+=(.91-L)*x/L;vd+=(.91-L)*d/L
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
 const model=(team:number,style:number)=>raider(team,style).map(p=>{
   const geo=new T.BufferGeometry()
   geo.setAttribute('position',new T.Float32BufferAttribute(p.pos,3));geo.setAttribute('color',new T.Float32BufferAttribute(p.rgb,3))
   geo.setAttribute('surface',new T.Float32BufferAttribute(p.surface,3));geo.setIndex(p.idx);geo.computeVertexNormals()
   return {name:p.name,t:p.t,parent:p.parent,geo}
 })

 const smudge=paint(96,96,c=>{const g=c.createRadialGradient(48,48,0,48,48,48);g.addColorStop(0,'#000d');g.addColorStop(1,'#0000');c.fillStyle=g;c.fillRect(0,0,96,96)})
 const standard=arena?[]:model(0,0)
 const enemies=(arena?[[0,12,0],[-2.4,15.7,0],[2.4,15.7,0],[-2.58,3.57,0],[2.63,4.06,0]]:[[0,11.5,0],[-4.16,16,0],[3.97,21.39,0],[-1.39,34,1],[3.39,38,1],[.24,49,3],[4.49,53.5,3],[-5.81,56,3],[1.43,62,3]]).map(([x,d,stage],id)=>{
   const rig:any={},root=new T.Group(),mat=operatorMaterial()
   const ally=arena&&id>=3
   for(const p of (arena?model(ally?1:2,id%3):standard)){
    const mesh=new T.Mesh(p.geo,mat)
    mesh.castShadow=!!arena
    if(arena&&(p.name==='Head'||p.name==='Spine'))attachSmoothOutline(mesh,{color:0x162039,thickness:.0023})
    rig[p.name]=mesh;mesh.position.fromArray(p.t);(rig[p.parent]||root).add(mesh)
   }
   scene.add(root)
   const flash=sprite(rig.Aim,halo,ally?0x56eaff:0xffa14a,.094,0,.897,1.77)
   const eye=sprite(rig.Head,halo,ally?0x57ffff:0xff6418,0,.164,.193,.39,.185,.44)
   const shadow=new T.Mesh(new T.PlaneGeometry(1.75,1.42),new T.MeshBasicMaterial({map:smudge,transparent:true,depthWrite:false}))
   shadow.rotation.x=-pi/2;shadow.position.y=.019;root.add(shadow)
   return {id,ally,stage,x0:x,d0:d,root,rig,mat,flash,eye} as any
 })
 // A soft edge and luminous core share one projected strip per effect.
 const fx=Array.from({length:110},()=>({center:V(),axis:V(),v:V(),color:new T.Color(),width:0,t:0,duration:0}))
 const ribbons=new T.BufferGeometry(),capacity=fx.length*2*6
 const points=new T.BufferAttribute(new Float32Array(capacity*3),3).setUsage(T.DynamicDrawUsage)
 const colors=new T.BufferAttribute(new Float32Array(capacity*4),4).setUsage(T.DynamicDrawUsage)
 ribbons.setAttribute('position',points);ribbons.setAttribute('color',colors)
 const sparks=new T.Mesh(ribbons,new T.MeshBasicMaterial({toneMapped:false,side:T.DoubleSide,transparent:true,depthWrite:false,vertexColors:true}))
 sparks.frustumCulled=false;sparks.material.forceSinglePass=true;scene.add(sparks)
 const tangent=V(),vertex=V(),a=V(),b=V(),view=V(),forward=V()
 // Clip each live segment against the *rendered* eye, including bob, before
 // expanding in width. A hit can end exactly at the player position. Expanding
 // there first used to put ribbon corners on opposite sides of the near plane.
 function drawSparks(camera:T.PerspectiveCamera){
  const eye=camera.position
  forward.set(0,0,-1).applyQuaternion(camera.quaternion)
  const pixelWorld=2*Math.tan(camera.fov*pi/360)/Math.max(240,innerHeight)
  let count=0
  for(const p of fx)if(p.t>0){
   const life=p.t/p.duration,hot=sat(life*1.4)
   const c=p.color,isSpark=p.v.lengthSq()>0
   a.copy(p.center).addScaledVector(p.axis,-.5)
   b.copy(p.center).addScaledVector(p.axis,.5)
   const cut=isSpark?.41:.78
   let z0=view.subVectors(a,eye).dot(forward),z1=view.subVectors(b,eye).dot(forward)
   if(Math.max(z0,z1)<=cut)continue
   if(z0<cut){a.lerp(b,(cut-z0)/(z1-z0));z0=cut}
   else if(z1<cut){b.lerp(a,(cut-z1)/(z0-z1));z1=cut}
   tangent.crossVectors(p.axis,forward)
   if(tangent.lengthSq()<1e-10)tangent.set(1,0,0).applyQuaternion(camera.quaternion)
   else tangent.normalize()
   for(let j=0;j<2;j++){
    for(let k of [0,1,2,0,2,3]){
     const head=k===1||k===2,depth=head?z1:z0
     const px=depth*pixelWorld,fade=sat((depth-cut)/.82)
     const width=Math.min(px*(isSpark?2.6:1.75),Math.max(px*.67,p.width*hot))
     vertex.copy(head?b:a).addScaledVector(tangent,(k<2?-1:1)*width*(head?1:.48)*(j?.55:1.55))
     points.setXYZ(count,vertex.x,vertex.y,vertex.z)
     const core=j?.29:0
     colors.setXYZW(count,c.r+core,c.g+core,c.b+core,fade*hot*(j?.95:.33)*(head?1:.62));count++
    }
   }
  }
  sparks.visible=count>0;ribbons.setDrawRange(0,count)
  points.needsUpdate=colors.needsUpdate=true
  shield?.present(eye)
 }
 const holes=new T.InstancedMesh(new T.CircleGeometry(.048,10),new T.MeshBasicMaterial({map:smudge,transparent:true,depthWrite:false,color:0x000000,side:T.DoubleSide}),38)
 holes.frustumCulled=false;holes.count=0;scene.add(holes)
 const mark=new T.Object3D()
 let fxi=0,hi=0,random=rng()
 function trail(a:any,b:any,width:number,c:any,life:number,v:any=null){
   const p=fx[fxi++%fx.length]
   p.t=p.duration=life;p.v.copy(v||V());p.color.set(c)
   p.axis.subVectors(b,a);p.center.lerpVectors(a,b,.5);p.width=width
 }
 function debris(pos:any,blood=false){
   for(let i=0;i<(arena?16:9);i++){
    const v=V(random()-.5,random()-.2,random()-.5).multiplyScalar(5)
    trail(pos,pos.clone().addScaledVector(v,.039),blood?.017:.009,blood?(arena?(i%3?0x44eaff:0xffffff):(i%4?0x912f1a:0xffb764)):(i%2?0xffc561:0xffedbe),.13+random()*.21,v)
   }
 }
 const shield=arena?shieldEffects(scene,halo):null
 const team=arena?squads(enemies,{dist,trace,route,move,nodes,trail,debris},audio):null
 function reset(seed:number,checkpoint:any){
   random=rng(seed||699);fxi=hi=0;team?.init(seed);shield?.reset()
   fx.forEach(p=>p.t=0);holes.count=0;sparks.visible=false;ribbons.setDrawRange(0,0)
   for(const e of enemies){
     Object.assign(e,{x:e.x0,d:e.d0,hp:checkpoint&&e.stage<3?0:100,active:false,dead:2,hurt:0,walk:0,path:[],strategy:e.id===0?.95:0,delay:1.2+random()*.68,flashT:0,step:0,dist:100,angle:0,heading:null,cover:false,duck:0,seen:false,burst:0})
     e.root.visible=false
   }
 }
 function shoot(s:any,cam:any,tip:any,puff:(p:T.Vector3)=>void){
   const spread=(s.ads>.6?.0018:.005)+s.speed*.008+.011*s.kick
   const aim=V((random()-.5)*spread,(random()-.5)*spread,-1).normalize().applyQuaternion(cam.quaternion)
   const from=cam.position
   let length=trace(from.x,-from.z,from.y,aim.x,-aim.z,aim.y)
   let victim=null,head=false
   for(const e of enemies){
    if(e.hp<=0||!e.active||e.ally||e.immune>0)continue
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
   const start=tip.clone().lerp(end,.18)
   trail(start,end,.009,arena?0x72efff:0xffd479,.063)
   if(length<119){
    debris(end,!!victim)
    s.impacts++
    if(!victim){
     if(length>1.6&&length<40)puff(end)
     mark.position.copy(end).addScaledVector(aim,-.013)
     mark.lookAt(from);mark.updateMatrix();holes.setMatrixAt(hi++%38,mark.matrix)
     holes.count=Math.min(38,hi);holes.instanceMatrix.needsUpdate=true
     audio.play('impact',0,length)
    }
   }
   if(victim){
    const e=victim
    if(team){
      const amount=head?78:36
      s.damageNum=Math.min(Math.ceil(e.hp+e.shield),amount)+(s.victim===e&&s.numTime>0?s.damageNum:0)
      s.victim=e;s.numTime=.61;s.precise=head;s.crack=e.shield>0&&amount>=e.shield
      if(s.crack&&!s.reduce)shield?.burst(end,from)
      team.wound(s,e,s,amount)
    }else e.hp-=head?110:45
    e.hurt=1;e.delay=Math.max(.13,e.delay);s.hits++
    e.strategy=Math.min(e.strategy,.26)
    s.hit=.169;s.fatal=e.hp<=0
    audio.play(s.fatal?'kill':'hit')
    if(s.fatal){s.foe=e.id;e.dead=0;s.kills++;s.lastKill=s.time;s.toastKey=head?'headshot':'kill';s.toast=getKillToast?getKillToast(head):(head?'精准击倒':'击倒');s.toastTime=.76}
   }
 }
 function update(s:any,dt:number,damage:any){
   shield?.tick(dt)
   for(const p of fx)if(p.t>0){
    p.t-=dt
    if(p.v.lengthSq()>0){p.v.y-=dt*9;p.center.addScaledVector(p.v,dt);p.axis.copy(p.v).multiplyScalar(.039)}
   }
   for(const e of enemies){
    e.active=s.stage===e.stage
    const alive=e.hp>0
    e.root.visible=alive?e.active:e.dead<1.95
    if(!e.root.visible)continue
    const dx=s.x-e.x,dz=s.d-e.d,D=e.dist=dist(e,s)
    e.hurt=Math.max(0,e.hurt-dt*5);e.flashT-=dt
    if(!alive)e.dead+=dt
    else if(team)team.brain(s,e,dt)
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
    pose(e,s,alive,D,dt)
   }
 }
 return {move,shoot,update,reset,enemies,team,drawSparks}
}

// Separate the pelvis from the aim frame. The chest can lean while the
// sights and the visor track the target. Each foot has an independent sole.
function pose(e:any,s:any,alive:boolean,D:number,dt:number){
 const A=e.rig,f=alive?0:sat(e.dead*2.24),duck=e.duck,step=e.step
 const phase=e.walk,bend=Math.sin(phase)*step
 const breathing=s.reduce?0:Math.sin(s.time*3.6+e.id*1.7)
 const aim=e.angle
 if(e.heading===null||!s.active)e.heading=aim
 const diff=aim-e.heading
 e.heading+=Math.atan2(Math.sin(diff),Math.cos(diff))*(1-Math.exp(-dt*23))
 e.root.position.set(e.x,alive?0:-Math.max(0,e.dead-1.23)*1.52,-e.d)
 e.root.rotation.y=e.heading
 e.flash.scale.setScalar((s.reduce?.6:1)*(s.team?1.8:1.65))
 e.flash.visible=alive&&e.flashT>0&&D>1.37
 e.eye.visible=alive
 const reaction=e.hurt,shot=sat(e.flashT/.085)
 const stance=e.id%2?1:-1
 const crouch=.274*duck
 A.Core.position.set(.026*bend,.862-f*.677-crouch-.038*Math.abs(bend)+.003*breathing,-f*.36-.084*duck)
 A.Core.rotation.set(-f*1.54,-.21+.091*bend,.024*bend)
 const pitch=.105-reaction*.276+duck*.23+step*.159
 A.Spine.rotation.set(pitch,.21-.043*bend,stance*.036+.069*bend+.016*breathing)
 const target=s.team?e.target:s
 const y=target&&target!==s?1.32-target.duck*.38:s.eye-.18
 const slope=target?Math.atan2(1.338-crouch-y,Math.max(1,Math.hypot(target.x-e.x,target.d-e.d))):0
 const near=sat((1.47-D)*2.3)
 A.Aim.rotation.set(-pitch*.91+near*.79+f*.42+slope-.079*shot-.08*reaction+(s.active?0:.155+e.id*.017)+.013*breathing,
    stance*(s.active?.025:.24)-.04*bend,-.04+.025*bend)
 A.Aim.position.z=.012-shot*.029
 A.Head.rotation.set(-pitch*.86+slope*.65+reaction*.267-.02+.017*breathing,.053*breathing-.06,-stance*.042)
 for(const side of [-1,1]){
   const hip=A['Hip'+(side+1)],knee=A['Knee'+(side+1)],boot=A['Boot'+(side+1)]
   const stride=.265*side*bend+side*(1-step)*.145
   const lift=Math.max(0,Math.cos(phase)*side)*.146*step
   const drop=A.Core.position.y-.093-lift
   const spread=side*(.121+duck*.15)
   const reach=Math.hypot(drop/Math.cos(spread),stride)
   const half=Math.acos(Math.min(1,reach/.797))
   const lean=half+Math.atan2(stride,drop)
   hip.rotation.set(-lean+.033,0,spread,'ZXY')
   knee.rotation.x=2*half-.066+f*.46
   boot.rotation.set(lean-2*half+.033+lift*side,-side*.07,-spread)
 }
 e.mat.emissive.setRGB(e.ally?.002:reaction*.19+.015,e.immune?.164:e.ally?.004+reaction*.16:.005,e.ally?.011+reaction*.21:.005)
}
