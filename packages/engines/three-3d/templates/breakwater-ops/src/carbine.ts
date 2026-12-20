import * as T from 'three'
import {RoundedBoxGeometry} from 'three/addons/geometries/RoundedBoxGeometry.js'
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js'
import {createProfileGeometry} from '@pressmake/three-runtime'
import {pi,V,plate,paint,sprite,rng} from './visual'
export const sat=(x:any)=>Math.max(0,Math.min(1,x))
const ease=(x:any)=>sat(x)**2*(3-2*sat(x))
export function rifle(camera:T.PerspectiveCamera,halo:any){
 const mount=new T.Group(),gun=new T.Group(),mag=new T.Group(),palm=new T.Group(),arm=new T.Group(),bolt=new T.Group()
 camera.add(mount);mount.add(gun,arm);gun.add(mag,palm,bolt)
 mount.scale.setScalar(.24)
 const r=rng(885)
 function surface(mode=0){
  return paint(512,512,(c,w,h)=>{
   const b=c.createImageData(w,h)
   for(let i=0;i<w*h;i++){
    const x=i%512,y=i>>9
    let n=167+83*r()+(mode?19*Math.sin((x+y)*2.6)*Math.cos((x-y)*.9):0)
    b.data.set([n,n,n,255],i*4)
   }
   c.putImageData(b,0,0)
   for(let i=0;i<800;i++){
    c.fillStyle=r()>.37?'#13151621':'#ffffff93'
    c.fillRect(r()*512,r()*512,1+r()**7*41,1.4)
   }
   if(mode===2)for(let i=0;i<185;i++){
    c.fillStyle=['#504a3d91','#2c302985','#b8b4a166'][i%3];let x=r()*500,y=r()*500
    for(let j=0;j<12;j++){c.fillRect(x,y,12+r()*43,10+r()*21);x+=r()*52-26;y+=r()*26-13}
   }
  })
 }
 const metal=surface(),weave=surface(1),camo=surface(2)
 function mat(color:any,specular=0x646970,shininess=34,map=metal){return new T.MeshPhongMaterial({color,specular,shininess,map,bumpMap:map,bumpScale:.0029,fog:false})}
 const black=mat(0x222327,0x33373d),grey=mat(0x4c5052),rail=mat(0x454b52),outer=mat(0x383d43),tan=mat(0x94806a,0x736855),raw=mat(0x878a8c),gold=mat(0xb99854),cloth=mat(0xa7a38f,0x21201a,8,camo),rubber=mat(0x393934,0x1f211f,16,weave),leather=mat(0x867960,0x353532,14,weave),strap=mat(0x43463b,0x323632,12,weave)
 const lit=(c:any)=>new T.MeshBasicMaterial({color:c,toneMapped:false})
 const amber=lit(0xffb249),lime=lit(0x8ddcb9)
 let parent=gun
 function part(m:any,g:any,x:number,y:number,z:number,rx=0,ry=0,rz=0){
  const a=new T.Mesh(g,m);a.position.set(x,y,z);a.rotation.set(rx,ry,rz);parent.add(a);return a
 }
 function b(m:any,x:number,y:number,z:number,w:number,h:number,d:any,rad=.0016,rx=0,ry=0,rz=0){
  return part(m,rad?new RoundedBoxGeometry(w,h,d,1,rad):new T.BoxGeometry(w,h,d),x,y,z,rx,ry,rz)
 }
 function tube(m:any,x:number,y:number,z:number,r:number,l:number,axis='z',n=24){
  return part(m,new T.CylinderGeometry(r,r,l,n),x,y,z,axis==='z'?pi/2:0,0,axis==='x'?pi/2:0)
 }
 function screw(x:number,y:number,z:number,s=.004){
   tube(black,x,y,z,s*1.23,.002,'x');tube(raw,x-.001,y,z,s,.0018,'x',12);tube(black,x-.002,y,z,s*.49,.001,'x',6)
 }
 function label(text:any,x:number,y:number,z:number,w:number,h:number,ang=-pi/2){
   const map=paint(512,128,(c,W,H)=>{
    c.font='bold 88px monospace';c.textAlign='center';c.fillStyle='#cecfc2';c.fillText(text,W/2,94,W*.96)
   })
   return plate(parent,map,x,y,z,w,h,ang)
 }
 b(outer,0,-.004,.026,.068,.088,.271,.008)
 b(tan,0,-.033,.012,.072,.046,.222,.004)
 b(rail,0,.011,.007,.073,.054,.262,.007)
 b(black,0,.034,.011,.055,.014,.247)
 tube(rail,0,.001,.186,.027,.109);tube(black,0,.001,.152,.032,.025)
 b(outer,0,-.042,.271,.069,.141,.145,.015,.27)
 b(black,0,-.012,.253,.077,.077,.157,.019)
 for(let i=0;i<12;i++)b(rail,-.038,-.014,.197+.009*i,.004,.019,.004)
 b(black,0,-.101,.085,.045,.122,.051,.008,-.37)
 b(outer,0,-.077,.013,.021,.013,.072)
 b(black,0,-.054,.023,.009,.037,.012,.004,.16)
 for(const s of [-1,1]){
  b(outer,.035*s,.017,.059,.012,.013,.123)
  b(grey,.035*s,.029,.106,.026,.012,.042)
  b(black,.039*s,.029,.114,.022,.009,.014)
  for(let j=0;j<5;j++)b(rail,.039*s,.014,.087+j*.006,.013,.024,.003)
 }
 b(black,-.037,-.005,-.018,.008,.021,.036)
 b(grey,-.042,.001,-.018,.007,.011,.027)
 for(let i=0;i<4;i++)b(black,-.045,.003-i*.002,-.018,.002,.001,.025,0)
 for(const z of [-.085,-.042,.034,.096])screw(-.0365,-.024,z,.0048)
 tube(outer,-.039,-.022,.067,.0125,.009,'x')
 b(grey,-.044,-.023,.076,.007,.011,.039,.003,-.28)
 b(amber,-.048,-.023,.08,.001,.002,.014)
 label('AUTO   •   S',-.038,-.009,.059,.064,.009)
 label('DT-4   5.56×45',-.038,-.037,-.048,.078,.009)
 // Ventilated fore-end, gas block, muzzle brake and cable
 tube(black,0,0,-.315,.019,.46)
 b(tan,0,.003,-.237,.069,.072,.268,.013)
 for(let j=0;j<8;j++){
   for(const y of [-.013,.011])b(black,-.034,y,-.139-.029*j,.004,.012,.022,.002)
   screw(-.035,-.001,-.125-.029*j,.0027)
 }
 b(outer,0,.037,-.14,.054,.012,.519)
 for(let i=0;i<47;i++)b(i%3?rail:grey,0,.045,.122-i*.011,.062,.009,.007,.001)
 for(let i=0;i<4;i++)tube(i%2?grey:rail,0,0,-.393-.009*i,.023,.009)
 tube(black,0,0,-.507,.028,.158)
 tube(grey,0,0,-.451,.029,.012)
 for(let j=0;j<7;j++)tube(rail,0,0,-.49-.009*j,.029,.004)
 tube(outer,0,0,-.575,.029,.019)
 b(black,0,.063,-.349,.022,.03,.029)
 for(let i of [-1,1])b(rail,i*.014,.075,-.353,.006,.031,.014,.001,0,0,i*-.21)
 tube(black,-.057,.012,-.325,.019,.141)
 for(let j=0;j<7;j++)tube(j===6?grey:rail,-.057,.012,-.377+j*.004,.022,.002)
 b(tan,-.039,.01,-.291,.044,.037,.05)
 tube(grey,-.059,.011,-.253,.015,.011)
 b(rail,0,.065,-.184,.076,.033,.111,.008)
 b(black,-.027,.081,-.192,.028,.009,.071)
 tube(gold,.023,.081,-.169,.008,.009,'y')
 for(let j=0;j<6;j++)b(grey,-.027,.086,-.206+j*.007,.024,.003,.003)
 // Reflex sight with glass, armored hood and adjustment dials
 const optic=new T.Group();optic.name="DT-4 Reflex";gun.add(optic);parent=optic
 b(black,0,.056,0,.084,.021,.132,.004)
 b(grey,0,.068,-.003,.088,.012,.117)
 b(outer,0,.079,.006,.093,.023,.098,.005)
 const cy=.129
 function hood(m:any,w:number,h:number,s:any,l:number,z:number,rad:any){
   const shape=new T.Shape()
   function rim(shape:any,a:any,b:any,r:number){
    shape.moveTo(-a+r,-b);shape.lineTo(a-r,-b);shape.quadraticCurveTo(a,-b,a,-b+r);shape.lineTo(a,b-r);shape.quadraticCurveTo(a,b,a-r,b);shape.lineTo(-a+r,b);shape.quadraticCurveTo(-a,b,-a,b-r);shape.lineTo(-a,-b+r);shape.quadraticCurveTo(-a,-b,-a+r,-b)
   }
   rim(shape,w,h,rad);const hole=new T.Path();rim(hole,w-s,h-s,rad-.002);shape.holes.push(hole)
   part(m,new T.ExtrudeGeometry(shape,{depth:l,bevelThickness:.0013,bevelSize:.0013,bevelSegments:2,curveSegments:6}),0,cy,z)
 }
 hood(rail,.051,.047,.007,.056,-.032,.021)
 hood(black,.044,.041,.003,.039,-.014,.017)
 hood(grey,.0515,.0475,.002,.003,.013,.021)
 
 for(let j=0;j<2;j++){
   const x=j?.034:-.034
   tube(black,x,.099,.026,.0044,.003,'z',12)
   tube(grey,x,.099,.028,.0037,.002,'z',12)
   tube(black,x,.099,.03,.0019,.002,'z',6)
   b(raw,x,.088,.049,.016,.001,.002)
 }
 label('RFLX   /   D-4',-.0528,.122,-.003,.046,.007)
 b(black,-.052,.147,-.006,.003,.01,.041)
 b(grey,-.054,.147,-.006,.003,.007,.032)
 for(let i=0;i<6;i++)b(black,-.056,.147,-.017+i*.004,.002,.005,.002,.0006)
 const beads=paint(512,512,c=>{
   const g=c.createLinearGradient(140,0,310,512)
   g.addColorStop(0,'#43bbde3f');g.addColorStop(.47,'#328bab04');g.addColorStop(1,'#f27d4b29')
   c.fillStyle=g;c.fillRect(0,0,512,512)
   for(let j=0;j<176;j++){
    let x=r()*512,y=r()*512,R=.8+r()**4*6
    if(Math.hypot(x-256,y-256)<175)continue
    c.beginPath();c.arc(x,y,R,0,pi*2);c.fillStyle='#050e192e';c.fill()
    c.strokeStyle='#d5f9ff87';c.lineWidth=1.5;c.beginPath();c.arc(x,y,R,.6,2.55);c.stroke()
   }
 })
 const rainGlass=plate(optic,beads,0,cy,.007,.081,.076)
 rainGlass.material.fog=false
 const lens=part(new T.MeshBasicMaterial({color:0x39bbbb,transparent:true,opacity:.095,depthWrite:false,fog:false}),new T.PlaneGeometry(.084,.079),0,cy,.004)
 for(const s of [-1,1]){
   b(rail,s*.045,.067,.001,.015,.039,.099,.004)
   tube(black,s*.054,.07,-.013,.015,.011,'x')
   tube(grey,s*.061,.07,-.013,.011,.007,'x',12)
   b(black,s*.065,.07,-.013,.002,.003,.016)
   b(black,.025*s,.076,.057,.027,.018,.013)
   b(raw,.025*s,.076,.064,.008,.001,.001)
   if(s>0)b(raw,.025*s,.076,.064,.001,.009,.001)
 }
 for(let z of [-.036,.019,.038])screw(-.053,.065,z)
 label('H   /   07',0,.075,.056,.021,.007,0)
 b(lime,-.008,.065,.058,.004,.002,.002)
 const dot=plate(optic,paint(128,128,c=>{
  c.strokeStyle='#ff4127';c.lineWidth=4;c.beginPath();c.arc(64,64,43,0,pi*2);c.stroke()
  c.fillStyle='#ff8363';c.fillRect(58,58,12,12)
  for(let i=0;i<4;i++){c.translate(64,64);c.rotate(pi/2);c.translate(-64,-64);c.fillRect(62,3,4,15)}
 }),0,cy,.029,.021,.021)
 dot.material.fog=false
 parent=bolt;b(black,0,.025,.129,.085,.016,.019);b(grey,-.041,.025,.128,.026,.021,.027)
 parent=mag
 b(rail,0,-.055,0,.061,.166,.09,.008,.12)
 for(let j=0;j<4;j++)b(black,-.031,-.064,-.03+j*.019,.005,.137,.012,.002,.12)
 b(tan,0,-.108,-.006,.065,.032,.094,.002,.12)
 b(black,0,-.14,-.011,.066,.015,.096,.002,.12)
 parent=palm
 // Gloved support hand closes around the lower rail
 function oval(m:any,x:number,y:number,z:number,w:number,h:number,d:any,a=0){
   const o=part(m,new T.SphereGeometry(1,16,12),x,y,z,0,0,a);o.scale.set(w,h,d);return o
 }
 oval(rubber,-.019,-.021,0,.058,.044,.069,-.5)
 oval(leather,-.045,-.019,0,.036,.04,.063,-.4)
 oval(rubber,-.06,-.029,.037,.034,.038,.043)
 for(let i=0;i<4;i++){
  const z=-.045+i*.026
  oval(leather,.001,-.051,z,.047,.017,.016)
  oval(rubber,.039,-.025,z,.016,.035,.015,-.29)
  oval(leather,.046,-.002,z,.014,.021,.014)
  b(strap,-.071,-.029,z,.011,.033,.019,.004,0,0,.45)
 }
 oval(leather,-.055,.012,-.009,.021,.027,.062)
 oval(rubber,-.052,.021,-.055,.018,.02,.027)
 for(let i=0;i<3;i++)b(strap,-.074,.014,-.029+.008*i,.004,.022,.004)
 parent=arm
 const prof:any[]=[]
 for(let j=0;j<33;j++){
   let f=j/32,w=(.094-f*.036)*(.97+.042*Math.sin(j*1.75)+r()*.067)
   prof.push([f,w,w*.94,.005*Math.sin(f*13)])
 }
 const sleeve=part(cloth,createProfileGeometry(prof,{sides:20,power:2.42}),0,0,0)
 parent=gun
 oval(rubber,.019,-.083,.078,.06,.064,.052)
 for(let j=0;j<3;j++)oval(leather,-.012,-.084-j*.023,.061,.03,.016,.037)
 // Batch rigid parts without welding pivots
 for(const group of [gun,optic,palm,mag,bolt]){
  const sets=new Map()
  for(const o of [...group.children] as any[]){
   if(!o.isMesh||o.material.transparent)continue
   if(!sets.has(o.material))sets.set(o.material,[])
   o.updateMatrix()
   const g=o.geometry.index?o.geometry.toNonIndexed():o.geometry
   sets.get(o.material).push(g.applyMatrix4(o.matrix));group.remove(o)
  }
  for(const [m,gs] of sets)group.add(new T.Mesh(mergeGeometries(gs),m))
 }
 const cuff=new T.Group();mount.add(cuff);parent=cuff
 tube(strap,0,-.057,0,.063,.086,'y')
 tube(rubber,0,-.034,0,.064,.046,'y')
 tube(black,0,-.011,0,.059,.023,'y')
 for(let j=0;j<3;j++)tube(leather,0,-.072-j*.009,0,.065,.003,'y')
 
 b(rubber,-.052,-.047,.002,.026,.067,.071,.008)
 b(grey,-.066,-.046,.002,.007,.045,.047,.005)
 b(black,-.071,-.046,.002,.006,.037,.038,.003)
 for(let i=0;i<5;i++)b(strap,-.075,-.058+.006*i,.002,.004,.003,.029,.001)
 for(let i=0;i<23;i++){
  const a=(i/23)*2*pi
  b(strap,.062*Math.cos(a),-.039,.062*Math.sin(a),.009,.038,.008,.002)
 }
 const flare=paint(256,256,c=>{
  for(let i=0;i<44;i++){
   c.save();c.translate(128,128);c.rotate(r()*pi*2)
   const a=c.createLinearGradient(0,0,115,0);a.addColorStop(0,'white');a.addColorStop(.29,'#ffdd76cd');a.addColorStop(.75,'#ff741a3f');a.addColorStop(1,'#ff461200')
   c.fillStyle=a;c.beginPath();c.moveTo(-8,-8);c.lineTo(42+r()*86,0);c.lineTo(0,5+r()*8);c.fill();c.restore()
  }
 })
 const fire=sprite(gun,flare,0xffffff,0,0,-.644,.38)
 const burst=sprite(gun,halo,0xff9c38,0,0,-.64,.92)
 const smoke=Array.from({length:5},()=>sprite(mount,halo,0xbaccd3,0,0,0,.13))
 const tip=V(),wrist=V(),elbow=V(),dir=V()
 return {mount,optic,update(t:number,walk:number,speed:number,ads:any,sprint:number,reload:number,kick:number,flash:number,sway:any,narrow:any,reduce:any){
  let f=reload,roll=ease(f*5)-ease((f-.75)*4),release=ease((f-.26)*5.8)-ease((f-.52)*5.4),reach=ease((f-.08)*5.4)-ease((f-.7)*5)
  const bob=(reduce?.18:1)*(1-ads)*(speed*.011+.0014)
  const x=(narrow?.044:.185)
  gun.position.set((1-ads)*x+Math.sin(walk)*bob+sway.x+roll*.022,-.129-(1-ads)*(narrow?.115:.093)+Math.sin(t*1.74)*.0013+Math.sin(walk*2)*bob*.62-.064*sprint+roll*.063+sway.y,-(narrow?.448:.419)*(1-ads)-.343*ads+kick*.023-.091*roll-.02*sprint)
  gun.rotation.set((1-ads)*.085+kick*.063-.23*sprint+.22*roll,(1-ads)*(narrow?.02:.153)+sprint*.42-.31*roll,-.085*(1-ads)-.24*sprint-.78*roll+.012*Math.sin(walk)*speed)
  mag.position.set(-.074*release,-.05-.235*release,-.054+.081*release)
  mag.rotation.x=.14+release*.6
  palm.position.set(-.011+mag.position.x,-.021*(1-reach)+reach*(mag.position.y-.064),-.218*(1-reach)+reach*mag.position.z)
  palm.rotation.x=reach*(1.32+release*.6)
  bolt.position.z=.058*Math.max(kick,Math.sin(pi*sat((f-.73)*9)))
  gun.updateMatrix();palm.updateMatrix()
  wrist.set(-.061,-.045,.045).applyMatrix4(palm.matrix).applyMatrix4(gun.matrix)
  elbow.set(narrow?-.166:-.338,-.45,-.064)
  dir.subVectors(wrist,elbow);arm.position.copy(elbow);sleeve.scale.y=Math.max(.016,dir.length()-.056)
  arm.quaternion.setFromUnitVectors(V(0,1,0),dir.normalize());cuff.position.copy(wrist);cuff.quaternion.copy(arm.quaternion)
  for(let j=0;j<smoke.length;j++){
   const w=smoke[j],age=(1-kick)**(3+j*.8)
   w.visible=kick>.0006
   w.position.set(age*(j-3)*.034,.019+age*.15,-.624-.085*age).applyMatrix4(gun.matrix)
   w.scale.setScalar(.086+.27*age);w.material.opacity=(1-age)*.26
  }
  dot.position.x=-.008*(1-ads);dot.position.y=cy+.006*(1-ads)
  fire.visible=burst.visible=flash>0
  if(flash>0){fire.material.rotation=t*134;fire.material.opacity=flash;burst.material.opacity=.77*flash}
  return tip.set(0,0,-.599).applyMatrix4(gun.matrix).multiplyScalar(.24).applyQuaternion(camera.quaternion).add(camera.position)
 }}
}
