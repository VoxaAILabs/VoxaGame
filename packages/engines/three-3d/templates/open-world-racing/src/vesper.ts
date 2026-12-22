import * as T from 'three'
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js'
import {batchPanels} from './detail'
import type {Machine} from './drive'

// Four independent uprights and four rotating rims. Give each vertex
// one rigid joint so all four tyres, rotors, etc. batch by material, even
// though the two axles use different sizes and the faces are handed.
function runningGear(source:T.Group){
 const wheels=source.children.filter(o=>/wheel/i.test(o.userData.name??o.name))
 const frame=new T.Group(),bones:T.Bone[]=[]
 const batches=new Map<T.Material,T.BufferGeometry[]>()
 const axles=wheels.map(node=>{
  const hub=new T.Bone(),rim=new T.Bone()
  const {x,y:radius,z}=node.position
  hub.position.set(x,radius,z)
  hub.name=node.name+' hub'
  rim.name=node.name
  frame.add(hub);hub.add(rim)
  const joint=bones.length
  bones.push(hub,rim)
  node.traverse(o=>{
   if(!(o instanceof T.Mesh))return
   const geometry:T.BufferGeometry=o.geometry,m:T.MeshStandardMaterial=o.material
   const count=geometry.attributes.position.count
   const ids=new Uint16Array(count*4),weights=new Float32Array(count*4)
   const id=m.name.includes('caliper')?joint:joint+1
   for(let j=0;j<count*4;j+=4){ids[j]=id;weights[j]=1}
   geometry.translate(x,radius,z)
   geometry.setAttribute('skinIndex',new T.Uint16BufferAttribute(ids,4))
   geometry.setAttribute('skinWeight',new T.Float32BufferAttribute(weights,4))
   if(!batches.has(m))batches.set(m,[])
   batches.get(m)!.push(geometry)
  })
  node.removeFromParent()
  return {hub,rim,radius,front:z>0}
 })
 frame.updateMatrixWorld(true)
 const skeleton=new T.Skeleton(bones)
 for(const [m,geos] of batches){
  const group=new T.SkinnedMesh(mergeGeometries(geos)!,m)
  group.name='Vesper wheels '+m.name
  group.bind(skeleton,new T.Matrix4())
  // Always in the player camera. Avoid CPU skinning for culling bounds.
  group.frustumCulled=false
  group.boundingSphere=new T.Sphere(new T.Vector3(0,.36,0),2.2)
  frame.add(group)
  geos.forEach(g=>g.dispose())
 }
 frame.rotation.y=Math.PI
 return {frame,axles,animate(travel:number,steer:number){
  for(const {hub,rim,radius,front} of axles){
   if(front)hub.rotation.y=-steer*.39
   rim.rotation.x=travel/radius
  }
 }}
}

export function vesper(source:T.Group,drops:T.Texture,software=false){
 const car=new T.Group(),body=new T.Group(),gear=runningGear(source)
 // The artist used metres, Y up, nose towards +Z.
 source.rotation.y=Math.PI
 car.name='Vesper'
 car.add(body,gear.frame)
 body.add(source)
 // The rear script is written in local +X order on the -Z face. Flip
 // just this badge, bringing its relief clear of the curved fascia.
 const script=source.children.find(o=>o.name.includes('Vesper')) as T.Mesh<T.BufferGeometry,T.MeshStandardMaterial>
 script.scale.set(-1.25,1.25,1)
 script.position.set(0,-.13,-.018)
 script.material=script.material.clone()
 script.material.emissive.set('#adb8c5')
 batchPanels(source,source.children.filter(o=>o!==script))
 const wet=drops.clone()
 wet.channel=1
 const coats=new Set<T.MeshPhysicalMaterial>()
 let tail:T.MeshLambertMaterial|T.MeshStandardMaterial|T.MeshPhysicalMaterial|undefined
 const simplifyMat=(m:T.MeshPhysicalMaterial)=>{
  const next=new T.MeshLambertMaterial({
   name:m.name,
   color:m.color.clone(),
   map:m.map,
   emissive:m.emissive.clone(),
   emissiveIntensity:m.emissiveIntensity,
   transparent:m.transparent,
   opacity:m.opacity,
   side:m.side,
  })
  m.dispose()
  return next
 }
 if(software){
  const converted=new Map<T.Material,T.MeshLambertMaterial>()
  gear.frame.traverse(o=>{
   if(!(o instanceof T.Mesh))return
   const m=o.material as T.MeshPhysicalMaterial
   if(!converted.has(m))converted.set(m,simplifyMat(m))
   o.material=converted.get(m)!
  })
  source.traverse(o=>{
   if(!(o instanceof T.Mesh))return
   const m=o.material as T.MeshPhysicalMaterial
   if(!converted.has(m))converted.set(m,simplifyMat(m))
   const sm=converted.get(m)!
   o.material=sm
   if(sm.name.includes('Scarlet light guides')){
    o.position.z-=.012
    tail=sm
    tail.emissive.setRGB(1,.034,.049)
   }
  })
 }else{
  source.traverse(o=>{
   if(!(o instanceof T.Mesh))return
   const m:T.MeshPhysicalMaterial=o.material
   if(m.name.includes('Scarlet light guides')){
    o.position.z-=.012
    tail=m
    tail.emissive.setRGB(1,.034,.049)
   }
   if(!/multilayer enamel|solar-control glazing|obsidian roof/.test(m.name))return
   // Project rain in body space, independent of the authored weave, enamel
   // and window texture islands. Only the clear coat changes with weather.
   const pos=o.geometry.attributes.position,uv=new Float32Array(2*pos.count)
   for(let j=0;j<pos.count;j++){
    uv[2*j]=.54*(pos.getX(j)+.34*pos.getZ(j))
    uv[2*j+1]=.54*(pos.getY(j)-.86*pos.getZ(j))
   }
   o.geometry.setAttribute('uv1',new T.BufferAttribute(uv,2))
   m.clearcoatNormalMap=wet
   m.normalScale.setScalar(.32)
   coats.add(m)
  })
 }
 return {car,body,axles:gear.axles,update(p:Machine['state']['p'],rain:number){
  gear.animate(p.travel,p.steer)
  // Keep the tread on the road while the suspended shell reacts to load.
  const pitch=T.MathUtils.clamp(p.pitch,-.037,.037)
  const roll=T.MathUtils.clamp(p.roll,-.047,.047)
  body.rotation.set(pitch,0,roll)
  // The low splitter can bottom out under simultaneous braking and roll.
  body.position.y=Math.max(.007+.004*Math.sin(p.travel*2),2.43*Math.abs(pitch)+Math.abs(roll)-.093)
  for(const m of coats)m.clearcoatNormalScale.setScalar(.59*rain)
  if(tail)tail.emissiveIntensity=p.brake?9:3.7
 }}
}
