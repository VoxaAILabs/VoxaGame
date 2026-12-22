import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js'
import * as T from 'three'
import {JP,sheet,tex,rand} from './paint'
export function rainDrops(software=false){
 const size=software?512:1024,count=software?5000:25000
 let c=sheet(size),r=rand(838)
 c.fillStyle='#8080ff';c.fillRect(0,0,size,size)
 for(let j=0;j<count;j++){
 let x=r()*size,y=r()*size,w=(1+r()**4*3.6)*(size/1024)
 c.fillStyle='#9c74f3';c.beginPath();c.ellipse(x,y,w,w*1.08,0,0,6.3);c.fill()
 c.fillStyle='#6395fa';c.beginPath();c.ellipse(x+w*.2,y-w*.4,w*.76,w*.58,0,0,6.3);c.fill()
 }
 let normal=tex(c);normal.colorSpace=T.NoColorSpace;normal.wrapS=normal.wrapT=T.RepeatWrapping
 return normal
}
export function enamel(obj:T.Group,i:number,normal:T.Texture){
 const paint=new T.MeshPhysicalMaterial({color:i?'#ff4a05':'#e3ecff',clearcoat:1,clearcoatRoughness:.115,clearcoatNormalMap:normal,metalness:.62,roughness:.243})
 obj.traverse((o:any)=>{
 if(!o.isMesh||!['Pearl','Glass'].includes(o.material.name))return
 let a=o.geometry.attributes.position,n=o.geometry.attributes.normal,uv=[]
 for(let i=0;i<a.count;i++){
 let x=a.getX(i),z=a.getZ(i),y=a.getY(i)
 uv.push((x+z*.397)*.53,(y+z*.849)*.53)
 }
 o.geometry.setAttribute("uv",new T.Float32BufferAttribute(uv,2))
 if(o.material.name==='Pearl'){let m=o.material;paint.map=m.map;paint.normalMap=m.normalMap;paint.normalScale.setScalar(.28);paint.roughnessMap=m.roughnessMap;paint.metalnessMap=m.metalnessMap;o.material=paint}
 else{ o.material.metalness=.68;o.material.normalMap=normal;o.material.normalScale.set(.15,.15) }
 })
 // Recessed black registration with photoluminescent inlay
 const c=sheet(448,216);c.fillStyle='#05070e';c.fillRect(0,0,448,216)
 c.strokeStyle='#96c6df';c.lineWidth=4;c.strokeRect(5,5,438,206)
 c.textAlign='center';c.fillStyle='#d4fafa';c.font='bold 46px '+JP;c.fillText('品川   330',224,59)
 for(let x of [48,400]){c.fillStyle='#a4abad';c.beginPath();c.arc(x,46,9,0,7);c.fill()}
 c.fillStyle='#ffffff';c.font='bold 138px Arial';c.fillText(i?'73-02':'86-04',226,181,376)
 let plate=new T.Mesh(new T.PlaneGeometry(.409,.207),new T.MeshBasicMaterial({map:tex(c)}))
 plate.position.set(0,.49,2.425);obj.add(plate)
 if(!i){
 let d=sheet(768,128);d.fillStyle='#bfeaff';d.textAlign='center';d.font='italic 900 100px Arial';d.fillText('S H I R O   / /   G T',384,103,735)
 let vinyl=new T.Mesh(new T.PlaneGeometry(.694,.11),new T.MeshBasicMaterial({map:tex(d),transparent:true,opacity:.86}))
 vinyl.position.set(0,1.279,.88);vinyl.rotation.x=-1.2;obj.add(vinyl)
 }
 return (wet:number)=>paint.clearcoatNormalScale.setScalar(.64*wet)
}

// The three body panels and the exterior accessories are stationary relative to
// one another. Keep steerable wheel pivots separate when batching the paint work.
export function consolidate(car:T.Group){
 batchPanels(car,['Aero','Clubsport','Coachwork','Cockpit'].map(name=>car.getObjectByName(name)!))
}

// Panels share their model's local coordinates. Independent pivots must
// be detached or excluded before grouping the fixed pieces by finish.
export function batchPanels(car:T.Group,parts:T.Object3D[]){
 let batches=new Map<T.Material,T.Mesh[]>()
 for(let part of parts){
 part.traverse((o:any)=>{
 if(!o.isMesh)return
 const m=o.material
 if(!batches.has(m))batches.set(m,[])
 batches.get(m)!.push(o)
 })
 }
 for(let [material,group] of batches){
 if(group.length<2)continue
 let g=mergeGeometries(group.map(o=>o.geometry))
 if(!g)continue
 let m=new T.Mesh(g,material)
 m.name='Body '+material.name;car.add(m)
 for(let o of group){o.removeFromParent();o.geometry.dispose()}
 }
}
