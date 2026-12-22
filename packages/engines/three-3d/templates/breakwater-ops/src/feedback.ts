import * as T from 'three'
import {V,paint,pi,rng,sprite} from './visual'

// Short-lived effects stay in world space after the target moves.
export function shieldEffects(parent:T.Group,halo:T.Texture){
 const r=rng(241)
 const splash=paint(512,512,(c)=>{
  c.translate(256,256)
  c.lineCap='round'
  const grad=c.createRadialGradient(0,0,20,0,0,225)
  grad.addColorStop(0,'#75dfff00');grad.addColorStop(.5,'#87dcff61')
  grad.addColorStop(.71,'#45d9ff89');grad.addColorStop(1,'#4edfff00')
  c.fillStyle=grad;c.fillRect(-256,-256,512,512)
  for(let j=-5;j<=5;j++)for(let i=-6;i<=6;i++){
   const x=i*43,y=j*50+(i%2)*25,d=Math.hypot(x,y)
   if(d>206||d<74||r()<.42)continue
   c.beginPath()
   for(let k=0;k<6;k++)c.lineTo(x+27*Math.cos(k*pi/3),y+27*Math.sin(k*pi/3))
   c.closePath()
   c.strokeStyle='#acffffbe';c.lineWidth=2.7;c.stroke()
   if(r()<.24){c.fillStyle='#78ecffb0';c.fill()}
  }
  for(let j=0;j<15;j++){
   const a=r()*2*pi
   c.strokeStyle=j%2?'white':'#6befff';c.lineWidth=r()*9+2
   c.beginPath();c.arc(0,0,145+r()*68,a,a+r()*.56);c.stroke()
  }
 })
 const shard=new T.OctahedronGeometry(.065)
 const chips=Array.from({length:54},(_,i)=>{
  const mat=new T.MeshBasicMaterial({color:[0x34cfff,0x9cffff,0xebffff][i%3],fog:false})
  const o=new T.Mesh(shard,mat);o.visible=false;parent.add(o)
  return {o,v:V(),t:0}
 })
 const arcs=Array.from({length:6},()=>{
   const shell=sprite(parent,splash,0xffffff,0,0,0,1,1,1,false)
   const glow=sprite(parent,halo,0x67edff,0,0,0,1)
   glow.visible=shell.visible=false
   return {shell,glow,t:0}
 })
 let index=0
 function burst(point:T.Vector3,from:T.Vector3){
   const a=arcs[index%arcs.length],p=point.clone().lerp(from,.032)
   a.t=.29;a.glow.position.copy(p);a.shell.position.copy(p)
   a.shell.material.rotation=index*2.06
   for(let i=0;i<9;i++){
    const b=chips[(index%6)*9+i],t=i*.698+index*1.38
    b.t=.31+.016*i
    b.v.set(Math.sin(t)*3.32,1+Math.cos(t)*3.1,Math.sin(t+.87)*2)
    b.o.position.copy(point).addScaledVector(b.v,.063)
   }
   index++
 }
 function tick(dt:number){
  for(const a of arcs)if(a.t>0){
   const t=(a.t-=dt)/.29
   a.glow.visible=a.shell.visible=t>0
   a.shell.material.opacity=Math.min(1,t*1.6)
   a.shell.scale.setScalar(.43+1.59*(1-t*t*t))
   a.glow.material.opacity=.82*t*t
   a.glow.scale.setScalar(2.6)
  }
  for(const b of chips)if(b.t>0){
   const t=b.t-=dt,o=b.o
   o.visible=t>0
   b.v.y-=dt*11
   o.position.addScaledVector(b.v,dt);o.rotation.set(8*t,17*t,22*t)
   o.scale.set(1.35*t,3.9*t,t*.72)
  }
 }
 function present(eye:T.Vector3){
   // Sprinting through a broken shield must not drag the billboard across the lens.
   for(const a of arcs)if(a.t>0){
     const fade=T.MathUtils.smoothstep(a.shell.position.distanceTo(eye),.78,2.1)
     const t=a.t/.29
     a.shell.material.opacity=fade*Math.min(1,t*1.6)
     a.glow.material.opacity=fade*.82*t*t
   }
   for(const b of chips)b.o.visible=b.t>0&&b.o.position.distanceToSquared(eye)>.21
 }
 return {burst,tick,present,reset(){
   index=0
   for(const a of arcs){a.t=0;a.glow.visible=a.shell.visible=false}
   for(const b of chips){b.t=0;b.o.visible=false}
 }}
}
