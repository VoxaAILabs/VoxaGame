import {effects} from "./effects"
import {enamel,consolidate,rainDrops} from "./detail"
import {vesper} from './vesper'
import {garage,VESPER} from './garage'
import {kit} from "./kit"
import {transit} from "./transit"
import {dragons} from "./kit"
import * as T from 'three'
import {createConfiguredGltfLoader} from '@pressmake/three-runtime'
import manifest from './assets.manifest.json'
import {city} from './city'
import {street} from './street'
import {rand,soft,sheet,tex,cityLight} from './paint'
import {route,Machine,local,clamp} from './drive'

const LAZY_CAR_SLOTS=new Set(garage.slice(0,VESPER).map(spec=>spec.slot))
let sharedLoader:ReturnType<typeof createConfiguredGltfLoader>|null=null
function getGltfLoader(){
 if(!sharedLoader)sharedLoader=createConfiguredGltfLoader()
 return sharedLoader
}

export async function loadCars(){
 const loader=getGltfLoader()
 const bootModels=manifest.slots.filter(s=>s.kind==='model3d'&&!LAZY_CAR_SLOTS.has(s.slotId))
 return Object.fromEntries(await Promise.all(bootModels.map(async s=>[s.slotId,(await loader.loadAsync('./'+s.adoptedPath)).scene] as const)))
}

async function loadOptionalModel(slotId:string):Promise<T.Group|null>{
 const entry=manifest.slots.find(s=>s.kind==='model3d'&&s.slotId===slotId)
 if(!entry)return null
 const gltf=await getGltfLoader().loadAsync('./'+entry.adoptedPath)
 return gltf.scene
}

// Intersect the camera arm with the four solid corners of the local
// intersection. This also handles near-parallel views along a kerb.
export function armLimit(x:number,z:number,h:number,reach:number){
 const a=local(x),b=local(z),dx=-Math.sin(h),dz=Math.cos(h),edge=10.48
 let hit=reach
 for(const sx of [-1,1])for(const sz of [-1,1]){
  let t0=0,t1=hit
  const u=dx*sx,v=dz*sz
  if(Math.abs(u)<1e-7){if(a*sx<edge)continue}
  else if(u>0)t0=Math.max(t0,(edge-a*sx)/u)
  else t1=Math.min(t1,(edge-a*sx)/u)
  if(Math.abs(v)<1e-7){if(b*sz<edge)continue}
  else if(v>0)t0=Math.max(t0,(edge-b*sz)/v)
  else t1=Math.min(t1,(edge-b*sz)/v)
  if(t0<t1)hit=t0
 }
 return Math.max(.89,hit)
}

function disposeObjectTree(root:T.Object3D){
 const seenMaterials=new Set<T.Material>()
 const seenTextures=new Set<T.Texture>()
 root.traverse((obj:any)=>{
  if(obj.geometry&&typeof obj.geometry.dispose==='function')obj.geometry.dispose()
  const mats=Array.isArray(obj.material)?obj.material:obj.material?[obj.material]:[]
  for(const mat of mats){
   if(!mat||seenMaterials.has(mat))continue
   seenMaterials.add(mat)
   for(const value of Object.values(mat)){
    if(value&&typeof value==='object'&&(value as T.Texture).isTexture&&!seenTextures.has(value as T.Texture)){
     seenTextures.add(value as T.Texture)
     ;(value as T.Texture).dispose()
    }
   }
   if(typeof mat.dispose==='function')mat.dispose()
  }
 })
}

export function world(ctx:any,models:Record<string,T.Group>,game:Machine,software=false){
 let disposed=false
 let {scene,camera,renderer}=ctx,gpu=renderer?.isWebGLRenderer!==true
 scene.background=new T.Color('#83a2cf')
 scene.fog=new T.FogExp2('#476189',.0084)
 if(!software){
  scene.environment=cityLight(false)
  scene.environmentIntensity=1.28
 }
 const hemi=new T.HemisphereLight(0xe0eeff,0x384056,software?1.65:1.16),sun=new T.DirectionalLight(0xffe3d1,software?2.1:1.4)
 const pivot=new T.Object3D()
 sun.target=pivot;scene.add(hemi,sun,pivot)
 const shadow=new T.Mesh(new T.PlaneGeometry(2.97,5.91),new T.MeshBasicMaterial({map:soft(.68),color:"#000416",transparent:true,opacity:.54,depthWrite:false}))
 shadow.rotation.order='YXZ';scene.add(shadow)
 let fly=dragons(scene,models.ryujin,gpu,software);let road=street(scene,gpu,software),town=city(scene,models.garden,models.hikari,gpu,software),r=rand(83)
 let player=new T.Group();scene.add(player)
 const vehicle=new T.Group();player.add(vehicle);ctx.setFocalObject?.(vehicle)
 const glow=soft(),shade=soft(.59)
 let red=new T.SpriteMaterial({map:glow,color:0xff0033,blending:T.AdditiveBlending,depthWrite:false,opacity:.83})
 function lamp(parent:T.Object3D,x:number,y:number,z:number,material:T.SpriteMaterial,w:number,h=w){
 let s=new T.Sprite(material);s.scale.set(w,h,1);s.position.set(x,y,z);parent.add(s);return s
 }
 function decal(parent:T.Object3D,x:number,z:number,w:number,h:number,color:string,opacity:number,shadow=false){
 let s=new T.Mesh(new T.PlaneGeometry(w,h),new T.MeshBasicMaterial({color,opacity,map:shadow?shade:glow,transparent:true,depthWrite:false,blending:shadow?T.NormalBlending:T.AdditiveBlending}))
 s.rotation.x=-Math.PI/2;s.position.set(x,.026,z);parent.add(s);return s
 }
 const drops=rainDrops(software),custom=vesper(models[garage[VESPER].slot],drops,software)
 vehicle.add(custom.car)
 const cars:(T.Group|null)[]=garage.slice(0,VESPER).map(()=>null)
 const skins:(((rain:number)=>void)|null)[]=garage.slice(0,VESPER).map(()=>null)
 const wheels:(T.Object3D[]|null)[]=garage.slice(0,VESPER).map(()=>null)
 const loading:(Promise<void>|null)[]=garage.slice(0,VESPER).map(()=>null)
 const lights:T.MeshStandardMaterial[]=[]
 function attachStockCar(i:number,obj:T.Group){
  if(disposed){disposeObjectTree(obj);return}
  consolidate(obj);vehicle.add(obj)
  obj.visible=false
  obj.traverse((child:any)=>{
   if(!child.isMesh)return
   let m=child.material
   m.normalScale.setScalar(.34)
   if(m.name==='Brake'){m.emissive.setRGB(2,.012,.038);lights.push(m)}
   if(m.name==='Light')m.emissive.setRGB(3,3,3)
   if(m.name==='Pearl'){m.color.set(i?'#ff620a':'#e4ebfa');m.metalness=.56;m.roughness=.18}
   if(m.name==='Glass'){m.color.set('#122135');m.roughness=.09}
  })
  cars[i]=obj
  skins[i]=enamel(obj,i,drops)
  wheels[i]=['fl','fr','rl','rr'].map(n=>obj.getObjectByName('wheel_'+n)!)
 }
 for(let i=0;i<VESPER;i++){
  const preloaded=models[garage[i].slot]
  if(preloaded)attachStockCar(i,preloaded)
 }
 function ensureStockCar(i:number){
  if(i<0||i>=VESPER||cars[i]||loading[i]||disposed)return
  loading[i]=loadOptionalModel(garage[i].slot)
   .then(sceneObj=>{if(sceneObj)attachStockCar(i,sceneObj)})
   .catch(()=>{loading[i]=null})
 }
 let rearLight=new T.PointLight('#ff214a',1.3,2.3);rearLight.position.set(0,.76,3.14);player.add(rearLight)
 const stockLamps=new T.Group()
 player.add(stockLamps)
 const ribbon=red.clone(),projector=red.clone()
 const reflections:T.MeshBasicMaterial[]=[]
 projector.color.set('#a6e4ff');projector.opacity=.42
 for(let s of [-1,1]){
 lamp(custom.body,s*.54,.616,2.293,ribbon,1.31,.32)
 lamp(custom.body,s*.72,.617,2.244,ribbon,.7,.56)
 lamp(custom.body,s*.65,.535,-2.285,projector,1.14,.56)
 for(let x of [.46,.732])lamp(stockLamps,s*x,.74,2.469,red,.9,.79)
 lamp(stockLamps,s*.6,.739,2.471,red,1.82,.147)
 reflections.push(decal(player,s*.7,3.56,1.33,4.87,'#ff0033',.58).material)
 decal(player,s*.72,-6,5.5,14,'#addfff',.51)
 decal(player,s*.998,.29,.97,4.45,'#1ee8ff',.67)
 let l=new T.PointLight(s>0?'#59d6ff':'#ff2243',22,5)
 l.position.set(s*2,1.44,1.76);player.add(l)
 }
 decal(player,0,0,3.35,6.65,'#010310',.94,true)
 const wake=effects(scene,player,game,custom.axles)
 const others=transit(scene,models.transit,glow,gpu,software)
 const rainCount=software?320:1140
 let rainGeo=new T.BufferGeometry(),raindata=new Float32Array(6*rainCount),rainInit=Float32Array.from({length:raindata.length},r)
 rainGeo.setAttribute('position',new T.BufferAttribute(raindata,3))
 let rain=new T.LineSegments(rainGeo,new T.LineBasicMaterial({transparent:true,opacity:.2,depthWrite:false,color:'#b8dcf6'}))
 rain.frustumCulled=false;scene.add(rain)
 let gate=new T.Group();scene.add(gate)
 const turn=new T.Group();gate.add(turn)
 let dir=sheet(1024,184)
 for(let j=0;j<9;j++){
 let x=24+110*j
 dir.fillStyle='#ebff44';dir.shadowColor='#e5ff2a';dir.shadowBlur=16
 dir.beginPath();dir.moveTo(x,22);dir.lineTo(x+47,22);dir.lineTo(x+98,92);dir.lineTo(x+47,162);dir.lineTo(x,162);dir.lineTo(x+51,92);dir.fill()
 }
 let arrows=new T.Mesh(new T.PlaneGeometry(12.5,2.26),new T.MeshBasicMaterial({map:tex(dir),transparent:true,depthWrite:false,side:T.DoubleSide,blending:T.AdditiveBlending}))
 arrows.position.set(0,1.68,-9.43);turn.add(arrows)
 let finish=sheet(1024,160)
 finish.fillStyle='#10182a';finish.fillRect(0,0,1024,160)
 finish.fillStyle='#e3ff38';finish.font="italic 900 112px Arial";finish.textAlign='center';finish.fillText('FINISH',512,122)
 for(let r=0;r<4;r++)for(let i=0;i<7;i++)for(let d of [-1,1])if((i+r)%2===0)finish.fillRect(d===1?i*40:984-i*40,r*40,40,40)
 let banner=new T.Mesh(new T.PlaneGeometry(18,2.81),new T.MeshBasicMaterial({map:tex(finish),side:T.DoubleSide}));banner.position.y=5.42;gate.add(banner)
 
 for(let side of [-1,1]){
 let marker=kit(models.garden)('Pylon');let colors=marker.attributes.color;for(let n=0;n<colors.count;n++)if(colors.getY(n)>1)colors.setXYZ(n,.91,1,.03)
 let s=new T.Mesh(marker,new T.MeshBasicMaterial({vertexColors:true}));s.position.set(side*9,0,0);gate.add(s)
 let m=new T.SpriteMaterial({map:glow,color:0xbcff20,blending:T.AdditiveBlending,opacity:.9,depthWrite:false})
 lamp(gate,side*9,3,0,m,2.9,10)
 }
 let lastPlayer=game.state.p,lastTime=-1,compression=0
 camera.near=.215;camera.far=1510
 function draw(){
 if(disposed)return
 const a=game.state,p=a.p
 if(a.car<VESPER)ensureStockCar(a.car)
 const stockReady=a.car<VESPER&&cars[a.car]!==null
 pivot.position.set(p.x,0,p.z)
 sun.position.set(p.x-9,21,p.z-7);shadow.position.set(p.x+.3,.017,p.z+.25);shadow.rotation.set(-Math.PI/2,-p.h,0)
 player.position.set(p.x,0,p.z);player.rotation.y=-p.h
 cars.forEach((obj,i)=>{
 if(!obj)return
 obj.visible=stockReady&&i===a.car
 if(!obj.visible)return
 skins[i]?.(a.rain)
 obj.rotation.set(p.pitch,0,p.roll)
 obj.position.y=.018+.004*Math.sin(p.travel*2)
 wheels[i]?.forEach((w,j)=>{
 w.rotation.order='YXZ';w.rotation.y=j<2?-p.steer*.41:0;w.rotation.x=-p.travel/.367
 w.position.y=.367+obj.rotation.x*w.position.z-obj.rotation.z*w.position.x
 })
 })
 const imported=!stockReady
 custom.car.visible=imported
 stockLamps.visible=!imported
 if(imported){
  custom.update(p,a.rain)
  ribbon.opacity=p.brake?.99:.67
  rearLight.position.set(0,.64,2.95)
 }else rearLight.position.set(0,.76,3.14)
 for(const m of reflections)m.opacity=imported?(.24+.47*a.rain)*(p.brake?1.55:1):.58
 lights.forEach(m=>m.emissive.setRGB(3,p.brake?.18:.02,p.brake?.096:.035))
 red.opacity=p.brake?.84:.56;rearLight.intensity=p.brake?3:.95
 road(a.rain)

 scene.fog.density=.00665+.0034*a.rain
 scene.fog.color.setRGB(.126-.073*a.rain,.223-.11*a.rain,.373-.129*a.rain)
 sun.intensity=(software?2.4:1.88)-a.rain*.69
 hemi.intensity=(software?1.75:1.33)-a.rain*.41
 if(!software)scene.environmentRotation.y=p.h*.19+.048*Math.sin(p.travel*.126)
 let ratio=ctx.container?.clientWidth/ctx.container?.clientHeight||innerWidth/innerHeight

 let low=(ctx.container?.clientHeight||innerHeight)<=512,portrait=ratio<1,vel=Math.min(1,Math.abs(p.s)/48)
 let idle=clamp(1-Math.abs(p.travel)/25)
 let h=a.cam-.045*idle+game.look.x
 let orbit=Math.min(1,Math.abs(game.look.x))
 const span=Math.abs(Math.sin(h-p.h))
 const close=imported?1-orbit:0
 const ideal=(portrait?8.86+4.71*span:low?7:6.45)+.68*vel+.47*orbit-(portrait?.55:.36)*close
 const limit=armLimit(p.x,p.z,h,ideal)
 const dt=Math.max(0,a.time-lastTime)
 const blocked=ideal-limit
 if(p!==lastPlayer||lastTime<0||a.time<lastTime||ctx.tuning?.reducedMotion)compression=blocked
 else compression=Math.max(blocked,compression*Math.exp(-dt*9.1))
 lastPlayer=p;lastTime=a.time
 const distance=Math.max(.89,ideal-compression)
 let rise=game.look.y+Math.max(0,ideal-distance-.45)*(portrait?1.34:.94)
 camera.position.set(p.x-Math.sin(h)*distance,1.96+.36*vel+rise-(portrait?0:.105)*close,p.z+Math.cos(h)*distance)
 camera.fov=(portrait?69:low?60:55)+Math.min(17,Math.max(0,ideal-distance)*3.45)+(ctx.tuning?.reducedMotion?0:vel*8)
 camera.rotation.order='YXZ'
 camera.rotation.set((low?-.071:-.055)-.041*orbit-Math.atan2(rise,Math.max(distance,2)),-h,0);camera.updateProjectionMatrix()
 const width=Math.tan(camera.fov*Math.PI/360)*ratio
 others(a,h,distance,width)
 fly(camera.position.x,camera.position.z,a.time,h,width)
 town(p.x,p.z,a.time,a.rain,h,camera)
 wake(h,ctx.tuning?.reducedMotion||false)
 for(let j=0;j<raindata.length;j+=6){
 let k=(rainInit[j+1]*16-a.time*18)%16;if(k<0)k+=16
 let x=p.x+rainInit[j]*34-17+.064*k,z=p.z+rainInit[j+2]*34-17
 raindata[j]=x;raindata[j+1]=k;raindata[j+2]=z
 raindata[j+3]=x+.019+Math.sin(h)*p.s*.009;raindata[j+4]=k+.24;raindata[j+5]=z-.024-Math.cos(h)*p.s*.009
 }
 rainGeo.attributes.position.needsUpdate=true;rainGeo.setDrawRange(0,Math.floor(a.rain*(rainCount-30))*2);rain.visible=a.rain>.03;rain.material.opacity=.19*a.rain
 gate.visible=a.racing
 if(a.racing){
 const g=route[a.gate],prev=route[a.gate-1]||[0,80]
 gate.position.set(g[0],0,g[1]);gate.rotation.y=-Math.atan2(g[0]-prev[0],prev[1]-g[1]);turn.visible=a.gate%2===1;banner.visible=a.gate===8
 }
 }
 function dispose(){
  if(disposed)return
  disposed=true
  road.dispose()
  if(scene.environment&&typeof scene.environment.dispose==='function')scene.environment.dispose()
  disposeObjectTree(scene)
  drops.dispose()
  glow.dispose()
  shade.dispose()
 }
 return {draw,gpu,dispose}
}
