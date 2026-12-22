import * as T from 'three'
import {rand,soft,sheet,tex} from './paint'
import {clamp,Machine} from './drive'
import {VESPER} from './garage'
// Thread the atmosphere with wet tire wash and falling petals.
export function effects(scene:T.Scene,player:T.Group,game:Machine,axles:{hub:T.Bone}[]){
 const random=rand(717),plane=new T.PlaneGeometry(),white=soft(),smoke=sheet(256)
 for(let i=0;i<345;i++){
 let a=random()*6.28,h=random()*87
 smoke.globalAlpha=(1-h/104)*.24
 smoke.drawImage(white.image,93+Math.sin(a)*h,93+Math.cos(a)*h,70,70)
 }
 const plume=new T.InstancedMesh(plane,new T.MeshBasicMaterial({map:tex(smoke),transparent:true,depthWrite:false,opacity:.32,side:T.DoubleSide,blending:T.AdditiveBlending}),64)
 const blossoms=new T.InstancedMesh(new T.SphereGeometry(1,6,4),new T.MeshBasicMaterial({color:'#ff8ca0',side:T.DoubleSide}),182)
 const glints=new T.InstancedMesh(plane,new T.MeshBasicMaterial({color:'#ffb45c',side:T.DoubleSide,blending:T.AdditiveBlending,transparent:true,depthWrite:false}),45)
 scene.add(plume,blossoms,glints)
 for(let m of [plume,blossoms,glints])m.frustumCulled=false
 const elements=Array.from({length:182},(_,i)=>[random(),random(),random(),random()*6.28])
 let o=new T.Object3D(),color=new T.Color(),time=-1,prevHits=0,origin=new T.Vector3()
 let samples:{x:number,z:number,t:number,h:number,spin:number,amt:number}[]=[]
 // Four small ambient contact lobes anchored under the tires
 let contact=new T.MeshBasicMaterial({map:soft(.28),transparent:true,depthWrite:false,color:'#000107',opacity:.96})
 const patches=axles.map(({hub})=>{
  const spot=new T.Mesh(plane,contact)
  spot.scale.set(.82,1.58,1);spot.rotation.order='YXZ';spot.rotation.x=-Math.PI/2
  player.add(spot)
  const {x,z}=hub.position
  return {spot,hub,original:new T.Vector3(-Math.sign(x)*.92,.031,-Math.sign(z)*1.41),custom:new T.Vector3(-x,.031,-z)}
 })
 return (heading:number,reduced:boolean)=>{
 let {p,time:t,drift,rain,hit,crashes}=game.state
 const imported=game.state.car===VESPER
 for(const {spot,hub,original,custom} of patches){
  spot.position.copy(imported?custom:original)
  spot.rotation.y=imported?hub.rotation.y:0
 }
 if(t<time||!game.state.going||p.travel===0||samples.length&&Math.hypot(p.x-samples[0].x,p.z-samples[0].z)>6){samples=[];time=-1;prevHits=0}
 if(crashes>prevHits){origin.set(p.x+Math.sin(p.h)*2,.34,p.z-Math.cos(p.h)*2);prevHits=crashes}
 if(t-time>=.0165&&Math.abs(p.s)>3&&!reduced){
 time=t
 samples.unshift({x:p.x,z:p.z,t,h:p.h,spin:p.slide,amt:clamp((Math.abs(p.s)-3)/28)*(.08+rain*.55)+(drift?.56:0)})
 if(samples.length>32)samples.pop()
 }
 let n=0
 for(let {x,z,t:birth,h,spin,amt} of samples){
 let age=t-birth
 if(age>.61)break
 let sin=Math.sin(h),cos=Math.cos(h)
 for(let s of [-1,1]){
 let a=age*(Math.abs(spin)>.9?1.6:3)
 if(a>=1)continue
 let side=s*(.97+1.39*a)-spin*age*.11
 let k=elements[n]
 o.position.set(x+side*cos-sin*1.53,.11+a*(.63+k[0]),z+side*sin+cos*1.53)
 o.rotation.set(0,-heading,k[3]+age,'YXZ');o.scale.setScalar(.39+a*(1.95+k[2]))
 color.set(s===1?'#b4daff':'#ff93b9').multiplyScalar(amt*(1-a)*.67)
 o.updateMatrix();plume.setColorAt(n,color);plume.setMatrixAt(n++,o.matrix)
 }
 }
 plume.count=n;plume.visible=n>0;plume.instanceMatrix.needsUpdate=true
 if(plume.instanceColor)plume.instanceColor.needsUpdate=true
 glints.visible=hit>0&&!reduced
 if(glints.visible){
 let u=(.39-hit)*2.56
 for(let j=0;j<45;j++){
 let [v,f,d,b]=elements[j]
 o.position.copy(origin);o.position.x+=u*6*Math.cos(b)*v;o.position.z+=u*6*Math.sin(b)*v;o.position.y+=u*(f*3.8-u*2.8)
 o.rotation.set(0,-heading,b,'YXZ');o.scale.set(.018*(1-u),.46*d*(1-u),1);o.updateMatrix();glints.setMatrixAt(j,o.matrix)
 }
 glints.instanceMatrix.needsUpdate=true
 }
 const wrap=(v:number,r:number)=>v-r*Math.round(v/r)
 blossoms.visible=!reduced
 if(!reduced){
 for(let j=0;j<elements.length;j++){
 let [x,y,z,a]=elements[j],phase=t*1.94+a*17
 o.position.set(p.x+wrap(x*39+1.5*Math.sin(phase*.58)-p.x+t*.521,39),.21+wrap(y*10-t*.94,10)+5,p.z+wrap(z*39-p.z+1.13*Math.cos(phase*.76),39))
 o.rotation.set(phase,phase*.57,phase*1.2)
 o.scale.set(.022,.049,.008);o.updateMatrix();blossoms.setMatrixAt(j,o.matrix)
 blossoms.setColorAt(j,color.set(j%3?'#ffa2ca':'#b0feac'))
 }
 blossoms.instanceMatrix.needsUpdate=true;if(blossoms.instanceColor)blossoms.instanceColor.needsUpdate=true
 }
 }
}
