import * as T from 'three'
import {kit} from './kit'
import {B} from './street'
import {rand,soft} from './paint'
import {angle,clamp,type Machine} from './drive'
import {falloff,layer} from './scenery'

export function transit(scene:T.Scene,models:T.Group,glow:T.Texture,gpu:boolean,software=false){
 const part=kit(models)
 const traffic=['#cccdd4','#491b43','#163560','#af2649','#138481','#009fff','#ffb812'].map((color,i)=>part(i>4?"Club":i%3==0?"Shuttle":"Saloon",{Pearl:color},false))
 const autoMat=software?new T.MeshLambertMaterial({vertexColors:true}):new T.MeshStandardMaterial({vertexColors:true,metalness:.36,roughness:.31})
 const red=new T.Color('#ff0021'),white=new T.Color('#d3faff'),light=new T.Color()
 const o=new T.Object3D(),bins:T.InstancedMesh[]=[]
 function batch(geo:T.BufferGeometry,material:T.Material,num:number){
  const b=new T.InstancedMesh(geo,material,num)
  b.frustumCulled=false
  bins.push(b);scene.add(b)
  return (color?:T.Color)=>{
   o.updateMatrix()
   if(color)b.setColorAt(b.count,color)
   b.setMatrixAt(b.count++,o.matrix)
  }
 }
 const shadow=batch(new T.PlaneGeometry(3.3,5.87),new T.MeshBasicMaterial({color:'#010210',map:soft(.57),opacity:.92,transparent:true,depthWrite:false}),128)
 const lens=batch(new T.PlaneGeometry(2.7,1.6),new T.MeshBasicMaterial({map:glow,transparent:true,depthWrite:false,blending:T.AdditiveBlending,fog:false}),512)
 const vehicles=traffic.map(geo=>batch(geo,autoMat,128))
 function fadeCar(){
  const material=autoMat.clone()
  material.transparent=true;material.depthWrite=false
  const mesh=new T.Mesh(traffic[0],material)
  scene.add(mesh)
  return mesh
 }
 const fading=Array.from({length:8},fadeCar)
 const walkers=layer(gpu,{vertexColors:true,side:T.DoubleSide},[59,97])
 const cranes=layer(gpu,{vertexColors:true,side:T.DoubleSide},[105,171])
 const torso=batch(part('Runner',{Teal:'#d2dfff'}),walkers,192)
 const arm=batch(part('Sleeve',{Teal:'#d2dfff'}),walkers,384)
 const leg=batch(part("Stride"),walkers,384)
 const canopy=batch(part("Parasol",{Plum:'#fff'}),walkers,192)
 const body=batch(part("Courier",{},false),autoMat,64),scan=batch(part("Scanner",{},false),autoMat,64)
 const bird=batch(part("Heron"),cranes,56),wing=batch(part("Plumes"),cranes,112)

 const r=rand(77),suits=['#f22a56','#535a83','#a5bbca','#edb03e','#141c3c','#516478','#155161'].map(c=>new T.Color(c))
 // A section of pavement owns its population. Crossing a street must never
 // reassign a pedestrian or a courier to a different block.
 type Person={v:number,d:number,side:number,k:number,col:T.Color,umbrella:number}
 const sections:{axis:boolean,lane:number,along:number,people:Person[]}[]=[]
 for(let i=-3;i<=3;i++)for(let j=-4;j<4;j++)for(let axis of [true,false]){
  const along=(j+.5)*B,lane=i*B
  const people=Array.from({length:16},(_,n)=>({
   v:r()*.83+.5,d:r()*160,side:n%2===0?1:-1,k:r(),col:suits[Math.floor(r()*7)],umbrella:r()
  }))
  sections.push({axis,lane,along,people})
 }
 return (a:Machine['state'],hCam:number,boom:number,halfWidth:number)=>{
  const sn=Math.sin(hCam),cs=Math.cos(hCam),p=a.p,t=a.time
  const eyeX=p.x-sn*boom,eyeZ=p.z+cs*boom
  function outside(x:number,z:number,radius:number){
   const dx=x-eyeX,dz=z-eyeZ,depth=dx*sn-dz*cs
   return depth< -radius||Math.abs(dx*cs+dz*sn)>(depth+radius)*halfWidth+radius
  }
  for(const b of bins)b.count=0
  o.rotation.order="YXZ"
  let used=0
  for(const c of a.traffic){
   if(outside(c.x,c.z,4))continue
   const distance=Math.hypot(c.x-eyeX,c.z-eyeZ)
   if(distance>=178)continue
   const depth=-(c.x-p.x)*sn+(c.z-p.z)*cs
   const side=Math.abs((c.x-p.x)*cs+(c.z-p.z)*sn)
   // Fade across the camera corridor, all the way to zero if the camera
   // actually intersects a vehicle. Simulation and collisions remain live.
   const width=1.48+Math.abs(Math.sin(c.h-hCam))*1.22
   const overlap=falloff(side,[width,width+1.1])*(1-falloff(depth,[.78,2.45]))*falloff(depth-boom,[2.55,3.6])
   const alpha=(1-overlap)*falloff(distance,[114,178])
   if(alpha<.002)continue
   const kind=c.rival?5+c.id%2:c.id%5
   if(alpha<.999){
    if(used===fading.length)fading.push(fadeCar())
    const mesh=fading[used++]
    mesh.visible=true;mesh.geometry=traffic[kind];mesh.material.opacity=alpha
    mesh.position.set(c.x,0,c.z);mesh.rotation.y=-c.h
   }else{
    o.position.set(c.x,0,c.z);o.scale.setScalar(1);o.rotation.set(0,-c.h,0);vehicles[kind]()
   }
   if(alpha>.96&&distance<120){
    o.position.set(c.x,.018,c.z);o.scale.setScalar(falloff(distance,[70,120]))
    o.rotation.set(-Math.PI/2,-c.h,0);shadow()
   }
   const carSin=Math.sin(c.h),carCos=Math.cos(c.h)
   o.rotation.set(0,-hCam,0);o.scale.setScalar(1)
   for(const dir of [-1,1]){
    light.copy(dir===1?red:white).multiplyScalar(alpha*falloff(distance,[56,162]))
    for(const s of [-1,1]){
     o.position.set(c.x+s*.65*carCos-dir*2.276*carSin,.65,c.z+s*.65*carSin+dir*2.276*carCos)
     lens(light)
    }
   }
  }
  for(;used<fading.length;used++)fading[used].visible=false

  for(const {axis,lane,along,people} of sections){
   if(Math.abs((axis?eyeX:eyeZ)-lane)>112||Math.abs((axis?eyeZ:eyeX)-along)>141)continue
   for(const {side,d,v,k,col,umbrella} of people){
    const u=(d+t*v)%160,walk=along+40-Math.abs(80-u),across=lane+side*(11.76+k*.84)
    const x=axis?across:walk,z=axis?walk:across
    if(outside(x,z,3)||(x-eyeX)**2+(z-eyeZ)**2>100**2)continue
    const swing=Math.sin(u*5)*.41,w=.927+.172*k,y=.177+Math.abs(swing)*.075
    const h=(axis?0:Math.PI/2)+(u>80?Math.PI:0)
    function place(dx=0,dy=0,rotation=0){
     o.position.set(x+Math.cos(h)*dx*w,y+dy*w,z-Math.sin(h)*dx*w)
     o.rotation.set(rotation,h,0);o.scale.setScalar(w)
    }
    const wet=clamp((a.rain-.07-umbrella*.31)*8)
    place();torso(col)
    if(wet>0&&umbrella<.62){
     o.scale.x=o.scale.z=w*wet;canopy(suits[Math.floor(k*7)])
    }
    for(const sign of [-1,1]){
     place(sign*.096,.862,sign*swing);leg()
     place(sign*.222,1.363,sign===1&&umbrella<.62?-swing*(1-wet)-.2*wet:-sign*swing);arm(col)
    }
   }
  }
  for(let i=-3;i<=3;i++)for(let j=-3;j<=3;j++)for(const s of [-1,1]){
   const phase=.21*t+3.36*i+2.44*j+s*.41
   const lane=i*B,z=j*B+Math.sin(phase)*42
   // Clear the overhanging trees. When a car comes close to the kerb,
   // drift inward and climb before it passes below, then ease back.
   const fromKerb=Math.hypot(lane+s*9-p.x,z-p.z)
   const dodge=falloff(fromKerb,[2,13])*clamp((s*(p.x-lane)-5)/3)
   const x=lane+s*(8.16+.43*Math.cos(phase*2)-2.6*dodge)
   const d=Math.hypot(x-p.x,z-p.z)
   if(outside(x,z,6)||d>=151)continue
   const h=Math.cos(phase)*1.6-1.6
   const y=3.12+.32*Math.cos(t*2+s)+falloff(d,[2,22])*1.53
   o.position.set(x,y,z);o.scale.setScalar(1.127*falloff(d,[108,151]));o.rotation.set(.084,h,.06*Math.sin(t));body()
   const idle=h+Math.sin(t*2)*.62
   o.position.y+=.743*o.scale.y
   o.rotation.set(.19,idle+angle(Math.atan2(p.x-x,p.z-z)-idle)*falloff(d,[13,32]),0);scan()
  }
  for(let j=0;j<7;j++)for(let i=0;i<8;i++){
   const phase=t*.082+j*1.352, x=(j-3)*B+Math.sin(phase*3.1)*4+(i%2?1:-1)*i*.65
   const z=Math.sin(phase)*261-i*1.44
   if(outside(x,z,12)||Math.hypot(x-eyeX,z-eyeZ)>174)continue
   const h=Math.atan2(Math.cos(phase*3.1)*12,Math.cos(phase)*261)
   o.rotation.set(-.083,h,0);o.position.set(x,8+3*Math.cos(phase+i*.15)+i*.39,z);o.scale.setScalar(.944);bird()
   for(const s of [-1,1]){o.rotation.z=s*(.133+.53*Math.sin(t*4.61+i));o.scale.x=.944*s;wing()}
  }
  for(const b of bins){
   b.visible=b.count>0
   if(b.visible){b.instanceMatrix.needsUpdate=true;if(b.instanceColor)b.instanceColor.needsUpdate=true}
  }
 }
}
