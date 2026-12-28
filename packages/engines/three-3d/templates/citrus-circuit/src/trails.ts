import * as T from 'three'
import {Race} from './race'
import {canvasTexture} from './coast'

// Project the two rear tire tracks from the moving chassis onto the road.
export function trails(scene:T.Scene,root:T.Group,r:Race){
 const wheels=[-1,1].map(side=>new T.Vector3(side*.97,.045,.84))
 const old=wheels.map(p=>p.clone())
 const marks=new T.InstancedMesh(new T.PlaneGeometry(.216,1),new T.MeshBasicMaterial({color:0x352845,depthWrite:false,transparent:true,opacity:.42}),100)
 scene.add(marks);marks.frustumCulled=false
 const pose=new T.Object3D()
 let at=0,last=-1,active=false
 const flares=canvasTexture(128,128,c=>{
   let g=c.createRadialGradient(64,64,0,64,64,64);g.addColorStop(0,'#ffffe4');g.addColorStop(.3,'#ffcc40ab');g.addColorStop(1,'#ff7a1500')
   c.fillStyle=g;c.fillRect(0,0,128,128)
   c.fillStyle='white';c.beginPath()
   for(let k=0;k<8;k++){let a=Math.PI*k/4,r=k%2?12:56;c.lineTo(64+r*Math.cos(a),64+r*Math.sin(a))}c.fill()
 })
 let stars=[-1,1].map(side=>{
   let star=new T.Sprite(new T.SpriteMaterial({map:flares,depthWrite:false}))
   star.position.set(side*1.22,.31,1.18);root.add(star);return star
 })
 const haze=canvasTexture(64,64,c=>{
   let g=c.createRadialGradient(32,32,0,32,32,32)
   g.addColorStop(0,'#fff1bc');g.addColorStop(.32,'#ff9a0d9e');g.addColorStop(1,'#ff570000')
   c.fillStyle=g;c.fillRect(0,0,64,64)
 })
 const glows=[-1,1].map(s=>{
   const m=new T.Sprite(new T.SpriteMaterial({map:haze,depthWrite:false,blending:T.AdditiveBlending,opacity:.7}))
   m.position.set(.526*s,.51,1.93);root.add(m);return m
 })
 return (time:number,jet:number,reduced:boolean)=>{
   if(last>r.clock||r.clock===0){active=false;at=0;marks.count=0}
   for(let [j,q] of wheels.entries()){
     let a=q.clone().applyQuaternion(root.quaternion).add(root.position),b=old[j],d=a.distanceTo(b)
     if(active&&r.drifting&&d>.05&&d<2){
       pose.position.lerpVectors(a,b,.5);pose.rotation.set(root.rotation.x,Math.atan2(a.x-b.x,a.z-b.z),0,'YXZ')
       pose.rotateX(-Math.PI/2);pose.scale.y=d+.038;pose.updateMatrix()
       marks.setMatrixAt(at%100,pose.matrix);marks.count=Math.min(100,++at);marks.instanceMatrix.needsUpdate=true
     }
     b.copy(a)
     stars[j].visible=r.full
     stars[j].scale.setScalar(reduced?.72:1+.18*Math.sin(time*19+j*3.14))
     glows[j].visible=jet>0;glows[j].scale.setScalar(1.25*jet)
   }
   marks.visible=!r.final&&r.clock>0
   last=r.clock;active=!!r.drifting
 }
}
