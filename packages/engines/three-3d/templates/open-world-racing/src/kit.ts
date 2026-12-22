import * as T from 'three'
import {soft} from './paint'
import {shadedLayer,falloff} from './scenery'

const radiance:Record<string,number[]>={Ion:[.01,2.4,2.9],Hot:[3,.18,.003],Brake:[2,0,.024],Light:[2.1,2.6,3]}
export function kit(root:T.Object3D){
 return function part(name:string,over:Record<string,any>={},shade=true){
 const node=root.getObjectByName(name)!
 const v:number[]=[],n:number[]=[],c:number[]=[],ix:number[]=[]
 node.traverse((o:any)=>{
 if(!o.isMesh)return
 const m=o.material,p=o.geometry.attributes.position,norm=o.geometry.attributes.normal,idx=o.geometry.index
 let col=new T.Color(over[m.name]??m.color),light=radiance[m.name],off=v.length/3
 if(light)col.fromArray(light)
 for(let i=0;i<p.count;i++){
 v.push(p.getX(i),p.getY(i),p.getZ(i))
 let x=norm.getX(i),y=norm.getY(i),z=norm.getZ(i)
 n.push(x,y,z)
 let l=light||!shade?1:Math.max(.19,.55+.34*y+.21*z-.18*x)
 c.push(col.r*l,col.g*l,col.b*l)
 }
 if(idx)for(let i=0;i<idx.count;i++)ix.push(off+idx.getX(i))
 else for(let i=0;i<p.count;i++)ix.push(off+i)
 })
 let g=new T.BufferGeometry()
 for(let [name,a] of [['position',v],['color',c],['normal',n]] as const)g.setAttribute(name,new T.Float32BufferAttribute(a,3))
 g.setIndex(ix)
 return g
 }
}
export function glowSpot(parent:T.Object3D,color:string,x:number,y:number,z:number,w:number,h=w,opacity=.72){
 let m=new T.SpriteMaterial({map:spot??=soft(),color,blending:T.AdditiveBlending,opacity,depthWrite:false})
 let s=new T.Sprite(m);s.position.set(x,y,z);s.scale.set(w,h,1);parent.add(s);return s
}
let spot:T.Texture
const V=T.Vector3
export function dragons(scene:T.Scene,root:T.Group,gpu:boolean,software=false){
 const range=[142,223] as const
 const part=kit(root),head=root.getObjectByName("Mask")!
 const mat=software
  ? new T.MeshLambertMaterial({vertexColors:true})
  : shadedLayer(gpu,new T.MeshStandardMaterial({vertexColors:true,metalness:.51,roughness:.29}),range)
 head.traverse((o:any)=>{
 if(!o.isMesh)return
 let m=o.material
 if(software){
  const lambert=new T.MeshLambertMaterial({color:m.color?.clone?.()??new T.Color('#fff'),map:m.map??null})
  let rgb=radiance[m.name]
  if(rgb)lambert.emissive.fromArray(rgb)
  o.material=lambert
  return
 }
 m.normalScale.setScalar(.62)
 let rgb=radiance[m.name]
 if(rgb)m.emissive.fromArray(rgb)
 o.material=shadedLayer(gpu,m,range)
 })
 const scale=part("Spine",{},false),claw=part("Talon",{},false)
 const flock=Array.from({length:4},(_,i)=>{
 let g=new T.Group(),mask=head.clone(),spine=new T.InstancedMesh(scale,mat,54)
 g.add(mask,spine);scene.add(g);spine.frustumCulled=false
 let paws=[]
 for(let s of [-1,1]){
 for(let j=0;j<2;j++){
 const anchor=new T.Group(),hand=new T.Mesh(claw,mat)
 hand.scale.x=s;anchor.add(hand);paws.push(anchor);g.add(anchor)
 }
 glowSpot(mask,'#ff4b0e',1.62*s,.47,1.024,2.87,2.46,.89)
 glowSpot(mask,'#ff5a0e',1.657*s,.47,.993,5.96,.144,.97)
 glowSpot(mask,'#01e8ff',s*2.2,-.04,-.71,3.22,3.22,.54)
 }
 glowSpot(mask,'#ff3210',0,-.734,2,1.88,1.67,.67)
 const lights:{sprite:T.Sprite,level:number}[]=[]
 mask.traverse((node:any)=>{if(node.isSprite)lights.push({sprite:node,level:node.material.opacity})})
 let aura=new T.PointLight('#20ecff',84,8)
 const rim=new T.PointLight('#ff2462',172,13)
 if(i===0)scene.add(aura,rim)
 let a=[0,Math.PI/2,-Math.PI/2,Math.PI][i];g.rotation.y=a
 g.position.set(...([[0,0,0],[0,0,-112],[0,0,224],[-224,0,0]][i] as [number,number,number]))
 const shade=new T.InstancedMesh(new T.PlaneGeometry(1,1),new T.MeshBasicMaterial({map:spot,color:0x020418,transparent:true,depthWrite:false,opacity:.19}),18)
 shade.frustumCulled=false;g.add(shade)
 let obj=new T.Object3D(),look=new V(),foot=new T.Object3D()
 return (x:number,z:number,t:number,h:number,width:number)=>{
 const time=t+i*8,base=i?Math.sin(time*.068)*256:54+Math.sin(time*.157)*13-250*(1-Math.cos(time*.061))
 let dist=Math.hypot(g.position.x+base*Math.sin(a)-x,g.position.z+base*Math.cos(a)-z)
 let depth=(g.position.x+base*Math.sin(a)-x)*Math.sin(h)-(g.position.z+base*Math.cos(a)-z)*Math.cos(h)
 const side=Math.abs((g.position.x+base*Math.sin(a)-x)*Math.cos(h)+(g.position.z+base*Math.cos(a)-z)*Math.sin(h))
 // Keep the entire arc of the body until the last tail segment has faded.
 g.visible=dist<range[1]+86&&depth>-86&&side<(depth+86)*width+86
 if(i===0&&!g.visible){aura.intensity=rim.intensity=0}
 if(!g.visible)return
 const strength=falloff(dist,[92,162])
 for(const {sprite,level} of lights)sprite.material.opacity=level*strength
 shade.material.opacity=.19*falloff(dist,[113,205])
 let height=8.64+Math.sin(time*.86)*.62+(i?6:Math.max(0,base-62)*.53)
 let c=new T.CatmullRomCurve3([
 new V(-4.79+1.61*Math.sin(time*.51),height,base),
 new V(1.4+1.5*Math.sin(time*.53),height+3.91,base-2.4),
 new V(7.43+Math.sin(time*.7),height+2.05,base-7.4),
 new V(7.03,height-1.05,base-13.2),
 new V(-1.98,height+3.23+Math.cos(time),base-17.5),
 new V(-6.7,height+9.9,base-25.6),
 new V(-.47+3*Math.sin(time*.68),height+7,base-33.7),
 new V(6.9,height+3,base-45),new V(-4,height+4,base-58),new V(3,height+13,base-78)
 ])
 mask.position.copy(c.points[0]);mask.rotation.set(.168+.085*Math.sin(time),-.765+.21*Math.sin(time*.66),-.09,'YXZ');mask.scale.setScalar(1.499)
 if(i===0){
 aura.intensity=84;rim.intensity=172
 mask.localToWorld(aura.position.set(0,2,-3))
 mask.localToWorld(rim.position.set(1,3.7,4))
 }
 let len=c.getLength(),d=1.91
 for(let j=0;j<54;j++){
 let q=1.41*(1-.877*(j/54)**1.68)
 obj.position.copy(c.getPointAt(d/len))
 obj.lookAt(c.getPointAt((d-.67)/len,look));obj.rotateZ(Math.sin(time*1.39-j*.28)*.28)
 obj.scale.setScalar(q);obj.updateMatrix();spine.setMatrixAt(j,obj.matrix)
 if(j===3||j===14)for(let k=0;k<2;k++){
 const paw=paws[k*2+(j===3?0:1)]
 paw.position.copy(obj.position);paw.quaternion.copy(obj.quaternion);paw.scale.setScalar(q)
 paw.rotateX(Math.sin(time*1.76+k*2)*.38)
 }
 if(j%3===0){
 let pt=obj.position
 foot.position.set(pt.x+2.8*Math.cos(a)-2.1*Math.sin(a),.013,pt.z+2.1*Math.cos(a)+2.8*Math.sin(a))
 foot.rotation.x=-Math.PI/2;foot.scale.setScalar(q*9.4);foot.updateMatrix()
 shade.setMatrixAt(j/3,foot.matrix)
 }
 d+=1.41*q
 }
 spine.instanceMatrix.needsUpdate=shade.instanceMatrix.needsUpdate=true
 }
 })
 return (x:number,z:number,t:number,h:number,width:number)=>flock.forEach(f=>f(x,z,t,h,width))
}
