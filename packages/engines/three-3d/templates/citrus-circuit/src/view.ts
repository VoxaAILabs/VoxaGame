import * as T from 'three'
import {trails} from './trails'
import {sculpt,finishes} from './sculpt'
import {canvasTexture,coast,meshData} from './coast'
import {pos,heading,bend,clamp,Race} from './race'
const {PI,sin,cos,min,max,abs}=Math
const up=new T.Vector3(0,1,0)
function parts(scene:T.Scene,id:number,shadow:T.Texture){
 const root=new T.Group(),rig=new T.Group()
 scene.add(root);root.add(rig)
 const nodes:Record<string,T.Mesh>={}
 const painters:((finish:number[][])=>void)[]=[]
 for(let b of sculpt(id)){
   let g=meshData(b.p,b.n,b.c,b.i)
   if(b.strips.length){
     const colors=g.getAttribute('color'),strips=b.strips
     painters.push(finish=>{
       for(const {start,count,tone,shade} of strips){
         const [r,g,b]=finish[tone]
         for(let i=start;i<start+count;i++)colors.setXYZ(i,r*shade,g*shade,b*shade)
       }
       colors.needsUpdate=true
     })
   }
   const m=new T.Mesh(g,new T.MeshPhongMaterial({vertexColors:true,specular:b.name==='head'?0x17121d:0x383746,shininess:b.name==='head'?27:33,side:b.name==='bandanna'?T.DoubleSide:T.FrontSide}))
   // A soft cool edge and a warm key reflection on the vinyl.
   m.material.onBeforeCompile=shader=>{
     shader.fragmentShader=shader.fragmentShader.replace('#include <opaque_fragment>',`float edge = pow(1.0 - clamp(dot(normal,normalize(vViewPosition)),0.0,1.0),3.6);
     outgoingLight += edge * mix(vec3(.04,.028,.058),vec3(.35,.235,.14),max(0.,normal.y));
     #include <opaque_fragment>`)
   }
   m.position.set(b.pivot[0],b.pivot[1],b.pivot[2])
   m.name=b.name==='head'?['raccoon','rabbit','fox','bear'][id]+' driver head':b.name;nodes[b.name]=m;rig.add(m);m.castShadow=true;m.receiveShadow=true
 }
 const cloth=nodes.bandanna.geometry.getAttribute('position') as T.BufferAttribute
 const rest=cloth.array.slice()
 const under=new T.Mesh(new T.PlaneGeometry(4,4.47),new T.MeshBasicMaterial({map:shadow,transparent:true,depthWrite:false}))
 under.rotation.x=-PI/2;under.position.y=.068;root.add(under)
 let wheel=Object.keys(nodes).filter(k=>k.startsWith('wheel'))
 return {root,rig,nodes,repaint(index:number){for(const apply of painters)apply(finishes[index])},
   animate(t:number,v:number,spin:number,yaw:number,steer:number,front:boolean,jet:number,reduced:boolean){
    const flutter=reduced?0:1
    rig.position.y=.021+.012*sin(t*23)*min(1,v*.1)*flutter
    nodes.head.rotation.set(-.044+.042*sin(t*3.9)*flutter,front?.413+.061*sin(t*2.3)*flutter:yaw*.29,-.11*sin(t*2.32)*Number(front)*flutter+yaw*.24)
    if(nodes.tail)nodes.tail.rotation.set(.16*sin(t*6)*flutter,-.14+.21*cos(t*4)*flutter,.06)
    nodes.bandanna.rotation.y=front?-1.04:.24+yaw*.47
    nodes.bandanna.position.x=front?-.339:.367
    nodes.bandanna.rotation.x=front?-.27:-.06-jet*.13
    nodes.bandanna.scale.z=front?.86:1
    for(let k=0;k<cloth.count;k++){
      const z=rest[k*3+2]
      cloth.setY(k,rest[k*3+1]+flutter*z*(.097-.05*jet)*sin(z*5-t*(9+v*.46)))
      cloth.setZ(k,z*(1+jet*.41))
    }
    cloth.needsUpdate=true
    for(let k of wheel){
      const frontWheel=k.startsWith('wheel_f')
      nodes[k].rotation.set(-spin/(frontWheel?.348:.421),frontWheel?(front?.15:-steer*.31-yaw*.54):0,0,'YXZ')
    }
 }}
}
export function stage(ctx:any,r:Race,banner:string){
 const scene:T.Scene=ctx.scene,camera:T.PerspectiveCamera=ctx.camera,renderer=ctx.renderer
 renderer.toneMapping=T.NoToneMapping
 renderer.shadowMap.enabled=true;renderer.shadowMap.type=T.PCFSoftShadowMap
 const light=new T.DirectionalLight(0xffedce,2.04)
 light.castShadow=true
 light.shadow.mapSize.set(1536,1536);light.shadow.bias=-.00029;light.shadow.normalBias=.029
 Object.assign(light.shadow.camera,{left:-19,right:19,top:19,bottom:-19,near:1,far:78})
 const rim=new T.DirectionalLight(0xfffada,1.46);rim.position.set(1,2,-4)
 scene.add(new T.HemisphereLight(0xfffaff,0xffd6ed,1.9),light,light.target,rim)
 const {updateCoast,setBanner}=coast(scene,banner)
 const shadow=canvasTexture(128,128,g=>{
   let grad=g.createRadialGradient(64,64,15,64,64,64)
   grad.addColorStop(0,'rgba(24,14,48,.85)');grad.addColorStop(.5,'rgba(32,18,52,.57)');grad.addColorStop(1,'rgba(56,42,78,0)')
   g.fillStyle=grad;g.fillRect(0,0,128,128)
 })
 const karts=[0,1,2,3].map(id=>parts(scene,id,shadow))
 const hero=karts[0]
 const trackMarks=trails(scene,hero.root,r)
 ctx.setFocalObject(hero.rig)
 const exhaust=new T.Group()
 hero.root.add(exhaust)
 const jets=new T.Group()
 exhaust.add(jets)
 const nozzle:T.Group[]=[]
 for(let sign of [-1,1]){
   let mouth=new T.Group();mouth.position.set(sign*.526,.465,1.515)
   nozzle.push(mouth);jets.add(mouth)
   for(let j=0;j<3;j++){
     let g=new T.LatheGeometry([new T.Vector2(.073,0),new T.Vector2(.173,.08),new T.Vector2(.18,.19),new T.Vector2(.142,.35),new T.Vector2(.07,.66),new T.Vector2(0,1)],12)
     let fire=new T.Mesh(g,new T.MeshBasicMaterial({color:[0xff4b05,0xffbf02,0xffffba][j]}))
     fire.scale.set(1.56-j*.37,1-j*.203,1.5-j*.31);fire.position.y=.073*j;fire.rotation.x=PI/2-.14-j*.06;mouth.add(fire)
   }
 }
 const updateSparks=createSparks(exhaust)
 let frontTime=0
 const confetti=new T.Group()
 scene.add(confetti)
 const mat=[0xff5949,0xffda10,0x29debd,0xffffff,0x339cff].map(color=>new T.MeshBasicMaterial({color,side:T.DoubleSide}))
 const paper=new T.PlaneGeometry(.086,.163)
 for(let j=0;j<76;j++)confetti.add(new T.Mesh(paper,mat[j%mat.length]))
 let jetReach=0,kartPaint=0
 function setPaint(value:number){
   const index=clamp(Math.round(value||0),0,finishes.length-1)
   if(index===kartPaint)return
   hero.repaint(index)
   kartPaint=index
 }
 function paint(menu:boolean,dt:number,tuning:any){
   setPaint(tuning.kartPaint)
   const portrait=clamp((1.17-camera.aspect)/.7,0,1),done=r.final
   let reduced=tuning.reducedMotion||matchMedia('(prefers-reduced-motion: reduce)').matches,front=menu||done
   if(front)frontTime+=dt
   else frontTime=0
   const t=front?frontTime:r.clock,p=r.player
   const power=r.boost?min(1,r.boost*4):0

   let lift=done||menu?0:Math.atan2(pos(p.s+2).y-pos(p.s-2).y,4)
   for(let car of r.cars){
      let model=karts[car.i],root=model.root
      root.visible=!front&&!car.time&&car.s>=p.s-5||!car.i
      if(!root.visible)continue
      if(front){
        root.position.set(1.56*(1-portrait)-.056*portrait,0,0);root.rotation.set(0,PI-.69,0);model.rig.rotation.z=0
      }else{
        root.position.copy(pos(car.s,car.x))
        root.rotation.set(Math.atan2(pos(car.s+2).y-pos(car.s-2).y,4),heading(car.s)+car.yaw,0,'YXZ')
        model.rig.rotation.z=reduced?0:-car.yaw*.041
      }
      model.animate(t,front?0:car.v,front?0:car.spin,front?0:car.yaw,car.steer,front,power,reduced)
   }
   const focus=hero.root.position
   const aim=new T.Vector3()
   camera.near=.12;camera.far=520
   if(front){
     let size=4.71+4.16*portrait
     camera.fov=2*Math.atan(size/13)*180/PI
     camera.position.set(-1.02*portrait,1.825,6.5)
     aim.set(0,1.46+.15*portrait,0)
   }else{
     let kick=reduced?0:power*r.boostPower,dist=8.51+portrait*1.48
     camera.fov=54+portrait*12+kick*6
     let chase=heading(p.s+2,5)
     let right=new T.Vector3(1,0,0).applyAxisAngle(up,chase)
     camera.position.set(0,4.36+portrait*.66-lift*dist,dist).applyAxisAngle(up,chase).add(focus)
     camera.position.addScaledVector(right,clamp(-p.x*.17-p.yaw*.54,-1,1))
     aim.set(0,1.34+portrait*.23+lift*6,-6.4).applyAxisAngle(up,chase).add(focus).addScaledVector(right,clamp(bend(p.s+4)*13-p.x*.31,-1.49,1.49))
     if(!reduced&&r.hit>.3)camera.position.y+=.09*sin(t*59)
   }
   camera.updateProjectionMatrix();camera.lookAt(aim)
   light.target.position.copy(focus)
   light.position.copy(focus).add(new T.Vector3(-16,26,12))
   updateCoast(t,camera.position,front)
   jets.visible=!front&&power>0
   jetReach=power*Number(tuning.jetLength)*(1+.27*r.boostPower)
   nozzle.forEach((m,j)=>{
     m.rotation.y=(j?1:-1)*.094
     m.scale.set(1,1,jetReach*(1+(reduced?0:.084*sin(t*41+j*4))))
   })
   updateSparks(r,t,front,power,reduced)
   trackMarks(t,power,reduced)
   confetti.visible=done&&!reduced
   if(done)confetti.children.forEach((m,j)=>{
     m.position.set(4.4*sin(977*j),5.65-((j*.613+t*.88)%6.28),cos(j*2)*2.8)
     m.rotation.set(t*2+j,j+t,j+t*1.5)
   })
 }
 return {paint,setPaint,setBanner,hero:hero.nodes.chassis,get jetReach(){return jetReach},get kartPaint(){return kartPaint}}
}

// Stream both rear wheels' sparks as a single vertex-colored particle mesh.
// Keep the local space of the exhaust so the plume follows the chassis.
function createSparks(exhaust:T.Group){
  const count=64
  const shard=new T.OctahedronGeometry(1)
  const vertices=shard.getAttribute('position')
  const geometry=new T.BufferGeometry()
  const attribute=()=>new T.BufferAttribute(new Float32Array(count*vertices.count*3),3).setUsage(T.DynamicDrawUsage)
  const positions=attribute(),colors=attribute()
  geometry.setAttribute('position',positions)
  geometry.setAttribute('color',colors)
  const mesh=new T.Mesh(geometry,new T.MeshBasicMaterial({vertexColors:true}))
  mesh.frustumCulled=false
  exhaust.add(mesh)
  const glow=[0xff7316,0xffdc20,0xfffeda,0x55faff].map(color=>new T.Color(color))
  const pose=new T.Object3D(),point=new T.Vector3()
  return (r:Race,t:number,front:boolean,power:number,reduced:boolean)=>{
    mesh.visible=!front&&!!(r.drifting||r.boost||r.hit)
    if(!mesh.visible)return
    for(let j=0;j<count;j++){
      const f=(j*.387+t*(r.boost?2.8:2.23))%1,s=j%2?1:-1
      const mag=r.boost?1:.44+.56*r.charge
      const glowStar=j%8<2&&r.full
      pose.position.set(s*((r.boost?.58:1.01)+f*(.35+.93*abs(sin(j)))),
        (r.boost?.47:.1)+sin(f*PI)*(.098+.68*abs(sin(j*1.7))),.98+f*(r.boost?3.36:2.31))
      const w=(1-f)*mag*(reduced?.53:1)
      pose.scale.set(.068*w,.069*w,(glowStar?.48:.32)*w)
      pose.rotation.set(.59*cos(f*PI),s*.46,0)
      pose.updateMatrix()
      const color=glow[r.charge<.35&&!power&&!r.hit?3:j%3]
      for(let k=0;k<vertices.count;k++){
        const index=j*vertices.count+k
        point.fromBufferAttribute(vertices,k).applyMatrix4(pose.matrix)
        positions.setXYZ(index,point.x,point.y,point.z)
        colors.setXYZ(index,color.r,color.g,color.b)
      }
    }
    positions.needsUpdate=true
    colors.needsUpdate=true
  }
}
