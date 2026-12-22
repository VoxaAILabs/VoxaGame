import * as T from 'three'
import {RoundedBoxGeometry} from 'three/addons/geometries/RoundedBoxGeometry.js'
import {workshop} from './finish'
import {attachSmoothOutline} from '@pressmake/three-runtime/cel-material'
import {createProfileGeometry} from '@pressmake/three-runtime'
import {pi,V,plate,paint,sprite,rng} from './visual'
export const sat=(x:any)=>Math.max(0,Math.min(1,x))
const ease=(x:any)=>sat(x)**2*(3-2*sat(x))
export function rifle(camera:T.PerspectiveCamera,halo:any){
 const mount=new T.Group(),gun=new T.Group(),mag=new T.Group(),palm=new T.Group(),arm=new T.Group(),bolt=new T.Group()
 camera.add(mount);mount.add(gun,arm);gun.add(mag,palm,bolt)
 mount.scale.setScalar(.24)
 const r=rng(885)

 const {batch,finish,rain}=workshop()
 const mat=(color:number,metalness=.49,roughness=.4)=>new T.MeshStandardMaterial({color,metalness,roughness,fog:false})
 const black=mat(0x0b121f,.62,.36),grey=mat(0x51637d,.71,.33),rail=mat(0x273040,.73,.34)
 const outer=mat(0xece9d9,.19,.28),tan=mat(0xeb2916,.27,.235),raw=mat(0xbfcbd7,.87,.225),gold=mat(0xff9e16,.68,.28)
 const cloth=mat(0x243855,.04,.79),rubber=mat(0x0e1420,.12,.64),leather=mat(0x384254,.09,.55),strap=mat(0x0d1524,.08,.68)
 const lit=(c:any)=>new T.MeshBasicMaterial({color:c,toneMapped:false})
 const amber=lit(0xffb249),lime=lit(0x37fdff)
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
    c.font='italic 900 101px Arial';c.textAlign='center';c.fillStyle='#fcffff';c.fillText(text,W/2,94,W*.96)
   })
   return plate(parent,map,x,y,z,w,h,ang)
 }
 function panel(m:any,x:number,pts:number[][],depth=.004){
    const face=new T.Shape()
    pts.forEach(([z,y],i)=>{if(i)face.lineTo(z,y);else face.moveTo(z,y)})
    face.closePath()
    return part(m,new T.ExtrudeGeometry(face,{depth,bevelThickness:.001,bevelSize:.0012,bevelSegments:2}),x,0,0,0,-pi/2)
 }
 b(outer,0,-.004,.026,.068,.088,.271,.008)
 b(tan,0,-.033,.012,.072,.046,.222,.004)
 b(rail,0,.011,.007,.073,.054,.262,.007)
 b(black,0,.034,.011,.055,.014,.247)
 tube(rail,0,.001,.186,.027,.109);tube(black,0,.001,.152,.032,.025)
 b(rail,0,-.042,.271,.069,.141,.145,.015,.27)
 b(black,0,-.012,.253,.077,.077,.157,.019)
 for(let i=0;i<12;i++)b(rail,-.038,-.014,.197+.009*i,.004,.019,.004)
 // Telescoping cheek piece and spring-loaded latch.
 b(black,0,.017,.247,.075,.034,.121,.011)
 b(tan,0,.022,.251,.077,.031,.098,.009)
 b(rail,0,.032,.26,.063,.023,.125,.006)
 for(let i=0;i<6;i++)b(rubber,0,.043,.223+i*.014,.056,.006,.009,.001)
 for(const z of [.164,.176,.188]){
  tube(black,0,0,z,.031,.009,'z',24)
  tube(z===.164?tan:grey,0,0,z+.004,.031,.003,'z',24)
 }
 for(const k of [-1,1]){
  b(black,k*.023,.036,.135,.018,.013,.055,.002)
  b(outer,k*.023,.042,.137,.011,.004,.042,.001)
  b(tan,k*.023,.044,.133,.012,.003,.019,.001)
  panel(outer,k<0?-.04:.044,[[.146,.018],[.133,.034],[.103,.034],[.096,-.003],[.117,-.018],[.146,-.018]],.004)
 }
 for(let i=0;i<4;i++)b(rail,-.045,.006,.112+i*.007,.002,.023,.003,.0007,-.39)
 screw(-.045,-.008,.138)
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
 // Recessed markings etched into the ceramic outer shell and lower shroud.
 function wire(m:any,points:number[][],radius:number,segments=18){
  const line=new T.CatmullRomCurve3(points.map(p=>V(p[0],p[1],p[2])))
  return part(m,new T.TubeGeometry(line,segments,radius,8),0,0,0)
 }
 const mark=paint(1024,384,c=>{
   c.fillStyle='#e72912';c.beginPath();c.moveTo(0,0);c.lineTo(315,0);c.lineTo(104,384);c.lineTo(0,384);c.fill()
   c.fillStyle='#f6f0d9'
   c.font='italic 1000 198px Arial';c.fillText('DT-4',295,191)
   c.font='bold 52px monospace';c.fillText('B R E A K E R',277,265)
   c.fillStyle='#fdaf29';c.fillRect(241,295,534,11)
   for(let k=0;k<42;k++){
    c.fillStyle='#90b6bf';c.fillRect(251+k*12,330,1+7*r(),k%5===0?40:24)
   }
   c.fillStyle='#f6f7eb';c.translate(26,139);c.transform(1,0,-.43,1,0,0)
   for(let i=0;i<3;i++)c.fillRect(i*54,0,36,94)
 })
 mark.anisotropy=8
 panel(black,-.0385,[[-.141,.034],[-.075,.034],[-.01,-.015],[-.035,-.048],[-.056,-.061],[-.105,-.061],[-.139,-.037]],.005)
 panel(outer,-.043,[[-.139,.034],[-.088,.034],[-.021,-.017],[-.042,-.051],[-.103,-.054],[-.133,-.032]],.004)
 panel(rail,-.047,[[-.133,.024],[-.093,.024],[-.043,-.01],[-.063,-.035],[-.114,-.035],[-.133,-.023]],.003)
 plate(gun,mark,-.0515,-.007,-.094,.076,.04,-pi/2)
 for(let i=0;i<4;i++)b(rail,-.048,-.042,-.104+i*.011,.003,.009,.005,.0005,-.5)
 screw(-.048,.025,-.086)
 screw(-.047,-.018,-.034)
 panel(rail,-.038,[[.002,.028],[.053,.028],[.076,.017],[.069,-.006],[.004,-.006]],.007)
 panel(black,-.046,[[.008,.023],[.052,.023],[.065,.015],[.061,.003],[.008,.003]],.001)
 for(let i=0;i<8;i++)b(i<2?amber:lime,-.048,.014,.014+i*.0054,.002,.011,.003,.0004,-.35)
 panel(outer,-.039,[[.013,-.047],[.073,-.047],[.086,-.022],[.118,-.022],[.146,-.047],[.15,-.062],[.008,-.063]],.005)
 for(let i=0;i<3;i++)b(tan,-.045,-.054,.023+.013*i,.002,.017,.008,.0004,-.43)
 wire(black,[[-.034,.018,.069],[-.054,.03,.097],[-.044,.025,.145],[-.018,.013,.182]],.005)
 wire(gold,[[-.037,.018,.069],[-.057,.032,.097],[-.047,.028,.145],[-.018,.016,.182]],.0019)
 // Captive slider and diagonal locking ribs on the breech.
 for(let i=0;i<6;i++){
   b(black,-.038,.01,.083+i*.009,.008,.031,.006,.001,.31)
   b(i===5?tan:grey,-.042,.012,.083+i*.009,.006,.02,.005,.001,.31)
 }
 // Ventilated fore-end, gas block, muzzle brake and cable
 tube(black,0,0,-.315,.019,.46)
 b(tan,0,.003,-.237,.069,.072,.268,.013)
 for(let k of [-1,1]){
   panel(outer,k<0?-.035:.041,[[-.379,.019],[-.363,.042],[-.14,.042],[-.12,.028],[-.138,-.027],[-.27,-.027],[-.298,-.012],[-.36,-.012]],.006)
   for(let i=0;i<7;i++){
    const z=-.165-i*.029
    b(black,k*.042,.017,z,.004,.023,.017,.002,.51)
    b(i%3===0?amber:rail,k*.044,.015,z,.002,.015,.009,.001,.51)
   }
   b(black,.039*k,-.014,-.2,.011,.019,.127)
   b(lime,.045*k,-.014,-.209,.001,.004,.096)
 }
 b(outer,0,.037,-.14,.054,.012,.519)
 for(let i=0;i<40;i++)b(i%5?rail:grey,0,.045,.12-i*.013,.062,.009,.009,.001)
 for(let k of [-1,1]){
  b(tan,k*.043,.044,-.293,.017,.027,.166,.005)
  b(gold,k*.043,.057,-.323,.011,.004,.081)
 }
 tube(outer,0,.006,-.437,.041,.106,'z',8)
 for(let j=0;j<4;j++)tube(j===3?lime:black,0,.006,-.399-.01*j,.042,.006,'z',8)
 tube(tan,0,0,-.534,.033,.06,'z',8)
 tube(black,0,0,-.532,.034,.032,'z',8)
 for(let i=0;i<4;i++)tube(i%2?grey:rail,0,0,-.393-.009*i,.023,.009)
 tube(black,0,0,-.507,.028,.158)
 tube(grey,0,0,-.451,.029,.012)
 for(let j=0;j<7;j++)tube(rail,0,0,-.49-.009*j,.029,.004)
 tube(rail,0,0,-.575,.029,.019)
 b(black,0,.063,-.349,.032,.026,.046,.005)
 for(let i of [-1,1])b(rail,i*.014,.069,-.353,.006,.024,.014,.001,0,0,i*-.21)
 tube(black,-.057,.012,-.325,.019,.141)
 for(let j=0;j<7;j++)tube(j===6?grey:rail,-.057,.012,-.377+j*.004,.022,.002)
 b(tan,-.039,.01,-.291,.044,.037,.05)
 tube(grey,-.059,.011,-.253,.015,.011)
 // Cable sleeve, heat vents and the forward light's armoured end cap.
 tube(black,-.059,.011,-.245,.016,.008)
 tube(raw,-.059,.011,-.24,.012,.003)
 tube(black,-.059,.011,-.237,.009,.004)
 tube(lime,-.059,.011,-.235,.005,.003)
 const lead=new T.CatmullRomCurve3([V(-.059,.016,-.243),V(-.051,.045,-.255),V(-.035,.062,-.231),V(-.024,.061,-.197)])
 part(black,new T.TubeGeometry(lead,21,.0038,8),0,0,0)
 for(let j=0;j<5;j++)b(black,-.043,.049,-.368+j*.013,.023,.017,.007,.002,-.32)
 // Thumb-operated light switch between two scalloped protection rails.
 panel(rail,-.038,[[-.298,.049],[-.27,.072],[-.157,.069],[-.121,.043],[-.132,.035],[-.301,.034]],.008)
 panel(outer,-.046,[[-.284,.05],[-.267,.068],[-.171,.068],[-.152,.047],[-.159,.041],[-.279,.041]],.004)
 for(let j=0;j<7;j++){
  b(black,-.051,.055,-.255+j*.013,.005,.017,.008,.002,.38)
  b(j<2?gold:grey,-.054,.056,-.255+j*.013,.002,.011,.003,.0005,.38)
 }
 for(const z of [-.152,-.275,-.353])screw(-.048,.046,z)
 b(black,0,.059,-.231,.053,.031,.153,.007)
 b(tan,.023,.075,-.21,.014,.016,.128,.003)
 b(rail,-.011,.074,-.225,.036,.008,.127,.003)
 for(let i=0;i<11;i++)b(i===1?gold:black,-.009,.08,-.28+i*.01,.029,.006,.006,.0014)
 b(rail,0,.057,-.129,.065,.027,.047,.004)
 b(tan,0,.068,-.129,.064,.013,.02,.002)
 for(const k of [-1,1])tube(raw,k*.021,.075,-.13,.004,.003,'y',8)
 wire(black,[[-.063,.013,-.248],[-.083,.023,-.285],[-.065,.069,-.307],[-.025,.057,-.296]],.0041)
 wire(tan,[[-.066,.013,-.248],[-.086,.023,-.285],[-.068,.069,-.307],[-.026,.061,-.296]],.002)
 for(const z of [-.52,-.464,-.415]){
  tube(black,0,.003,z,.042,.01,'z',16)
  tube(raw,0,.003,z-.005,.041,.002,'z',16)
 }
 for(let k=0;k<6;k++){
   const a=k*pi/3
   b(rail,.039*Math.sin(a),.003+.039*Math.cos(a),-.443,.019,.009,.07,.003,0,0,-a)
 }
 // Offset dovetail clamp and two-piece prism housing.
 const optic=new T.Group();optic.name="DT-4 Reflex";gun.add(optic);parent=optic
 b(black,0,.054,0,.084,.021,.139,.004)
 b(grey,0,.064,-.003,.088,.011,.117)
 b(black,0,.074,.006,.096,.022,.116,.007)
 const cy=.129
 function hood(m:any,w:number,h:number,s:number,l:number,z:number,rad:number){
   const shape=new T.Shape()
   function rim(face:T.Path,a:number,b:number,r:number){
    face.moveTo(-a+r*.52,-b);face.lineTo(a-r*.52,-b);face.lineTo(a,-b+r*.49)
    face.lineTo(a*.99,b-r);face.lineTo(a-r*.84,b-r*.13);face.lineTo(a-r*1.14,b)
    face.lineTo(-a+r*1.14,b);face.lineTo(-a+r*.84,b-r*.13)
    face.lineTo(-a*.99,b-r);face.lineTo(-a,-b+r*.49);face.closePath()
   }
   rim(shape,w,h,rad);const hole=new T.Path();rim(hole,w-s,h-s,rad-s*.36);shape.holes.push(hole)
   part(m,new T.ExtrudeGeometry(shape,{depth:l,bevelThickness:.00067,bevelSize:.00065,bevelSegments:2}),0,cy,z)
 }
 hood(black,.053,.047,.011,.067,-.038,.019)
 hood(raw,.053,.047,.004,.003,-.04,.019)
 hood(tan,.057,.051,.0075,.019,-.034,.024)
 hood(rail,.054,.048,.009,.013,.018,.021)
 hood(outer,.056,.05,.005,.025,-.011,.022)
 hood(black,.054,.049,.01,.004,.031,.021)
 hood(grey,.049,.044,.002,.001,.035,.018)
 hood(tan,.054,.049,.003,.002,.035,.022)
 hood(black,.046,.041,.003,.003,.034,.016)
 hood(gold,.044,.039,.0015,.001,.031,.016)
 for(let k of [-1,1]){
   for(let j=0;j<4;j++)b(rail,k*.0548,.144,-.026+j*.008,.003,.011,.003,.00065,-.42)
   // Raised shoulders protect the recessed adjusters, leaving a clear centre.
   const flank=k<0?-.054:.059
   panel(rail,flank,[[-.049,.078],[-.039,.126],[.003,.136],[.041,.12],[.048,.077],[.038,.067],[-.035,.067]],.006)
   panel(outer,flank+k*.005,[[-.049,.077],[-.041,.116],[-.029,.121],[-.008,.102],[.039,.109],[.042,.076],[.014,.058],[-.031,.058]],.004)
   panel(tan,flank+k*.009,[[.012,.06],[.033,.076],[.025,.106],[.036,.111],[.046,.102],[.046,.073],[.026,.059]],.003)
   b(rail,k*.049,.115,.038,.014,.048,.012,.003)
   b(black,k*.049,.118,.044,.009,.034,.003,.0015)
   for(let i=0;i<4;i++)b(i>1?lime:grey,k*.049,.108+i*.0067,.0457,.0054,.003,.001,.0005,.1,0,-.28*k)
   b(raw,k*.049,.139,.04,.013,.003,.008,.0005)
   b(tan,k*.051,.093,.041,.02,.013,.01,.003)
   for(const [x,y,z] of [[.048,.093,.046],[.029,.168,.038],[.036,.097,.038]]){
    tube(black,k*x,y,z,.00455,.003,'z',10)
    tube(raw,k*x,y,z+.0014,.0032,.002,'z',12)
    tube(black,k*x,y,z+.0026,.00184,.0008,'z',6)
   }
   b(black,k*.039,.159,.038,.018,.0055,.005,.001,0,0,-k*.792)
   for(let i=-1;i<=1;i++)b(i===1?outer:gold,k*(.039+i*.0035),.159-i*.0035,.041,.0037,.0025,.001,.0002,0,0,-k*.792)
   b(black,k*.027,.082,.049,.031,.02,.023,.005)
   b(grey,k*.027,.089,.052,.023,.007,.021)
   for(let j=0;j<4;j++)b(black,k*.027,.092,.044+j*.004,.022,.002,.0015,.0003)
 }
 for(let j=0;j<4;j++)b(black,0,.18,-.025+j*.011,.032,.003,.004,.0006)
 b(black,0,.174,.034,.041,.013,.012,.003)
 b(rail,0,.174,.04,.034,.01,.004)
 b(lime,0,.174,.043,.017,.0016,.001,.0003)
 for(const k of [-1,1])tube(black,k*.014,.174,.042,.002,.002,'z',8)
 // Knurled windage turret, brass witness lines and steel hex sockets.
 for(const [x,radius,width,m] of [[-.055,.024,.014,black],[-.062,.023,.004,tan],[-.065,.02,.003,gold],[-.07,.02,.007,rail],[-.074,.015,.002,raw],[-.076,.014,.002,black],[-.078,.008,.003,grey],[-.08,.004,.001,black]] as const)
   tube(m,x,.133,-.001,radius,width,'x',x<-.077?6:32)
 for(let i=0;i<24;i++){
   const a=i*pi/12
   b(i%6?grey:outer,-.07,.133+.0195*Math.cos(a),-.001+.0195*Math.sin(a),.007,.003,.002,.0005,a)
 }
 const turret=paint(256,256,c=>{
   c.translate(128,128);c.lineWidth=5;c.strokeStyle='#8ba3b2';c.beginPath();c.arc(0,0,117,0,2*pi);c.stroke()
   for(let j=0;j<36;j++){c.fillStyle=j%3?'#c8d3dc':'#ffb221';c.fillRect(-2,-110,4,j%3?14:28);c.rotate(pi/18)}
 })
 plate(optic,turret,-.0775,.133,-.001,.029,.029,-pi/2)
 for(let k of [-1,1]){
   b(black,.053*k,.061,-.018,.025,.021,.078,.004)
   for(const z of [-.042,.002]){
    tube(grey,k*.067,.061,z,.009,.006,'x',8)
    tube(black,k*.071,.061,z,.006,.003,'x',16)
    tube(raw,k*.073,.061,z,.004,.003,'x',6)
   }
 }
 b(black,-.064,.086,-.005,.005,.019,.06,.003)
 label('RX-4    /    1×',-.067,.087,-.006,.051,.009)
 b(tan,-.067,.079,-.017,.002,.002,.025)
 for(let z of [-.04,.032])screw(-.068,.091,z,.0037)
 const beads=paint(512,512,c=>{
   const g=c.createLinearGradient(150,0,294,512)
   g.addColorStop(0,'#70ffec90');g.addColorStop(.21,'#4dbdff1e');g.addColorStop(.48,'#228ab200');g.addColorStop(.81,'#0894df12');g.addColorStop(1,'#8c72ff62')
   c.fillStyle=g;c.fillRect(0,0,512,512)
   c.save();c.transform(1,0,-.47,1,0,0)
   c.fillStyle='#adf2ff20';c.fillRect(144,0,44,512);c.fillRect(195,0,9,512);c.restore()
   for(let j=0;j<23;j++){
    const x=r()*512,y=r()*512,R=.8+r()**4*6
    if(Math.hypot(x-256,y-256)<186)continue
    c.beginPath();c.arc(x,y,R,0,pi*2);c.fillStyle='#050e1938';c.fill()
    c.strokeStyle='#d5f9ff87';c.lineWidth=1.5;c.beginPath();c.arc(x,y,R,.6,2.55);c.stroke()
   }
   for(const k of [-1,1]){
    c.save();c.translate(256,256);c.scale(k,1);c.fillStyle='#85ffffdf'
    c.fillRect(146,-1,67,2)
    for(let i=0;i<9;i++)c.fillRect(215,i*15-60,i%4?11:26,2)
    c.restore()
   }
 })
 const rainGlass=plate(optic,beads,0,cy,.007,.084,.076)
 rainGlass.material.fog=false
 b(black,0,.065,.07,.084,.055,.02,.007)
 b(rail,0,.063,.08,.072,.043,.007,.003)
 b(black,0,.063,.083,.069,.04,.004,.003)
 const counter=paint(512,256,()=>{})
 counter.anisotropy=8
 const screen=plate(optic,counter,0,.063,.0855,.066,.035)
 screen.material.fog=false
 let display=-1
 function setAmmo(n:number){
  if(display===n)return
  display=n
  const c=counter.image.getContext('2d')
  c.setTransform(2,0,0,2,0,0)
  c.fillStyle='#070e1b';c.fillRect(0,0,256,128)
  const screenLight=c.createLinearGradient(0,0,62,124)
  screenLight.addColorStop(0,'#6390b869');screenLight.addColorStop(.52,'#1d3d5150');screenLight.addColorStop(1,'#0b213d11')
  c.fillStyle=screenLight;c.fillRect(0,0,256,128)
  c.fillStyle='#4483a32f';for(let y=1;y<128;y+=4)c.fillRect(0,y,256,1)
  c.fillStyle=n>6?'#80ffff':'#ff652b';c.font='italic 900 94px Arial';c.textAlign='center';c.shadowColor=n>6?'#1499ff':'red';c.shadowBlur=18
  c.fillText(('0'+n).slice(-2),126,95)
  c.shadowBlur=0;c.font='bold 16px monospace';c.fillText('A U T O',126,20);for(let i=0;i<15;i++){c.fillStyle=n<=6?'#ff5f22':i<3?'#ffae29':'#30faff';c.fillRect(11+16*i,105,12,n>i*2?10:2)}
  for(let i=0;i<4;i++){
    c.fillRect(12,15+21*i,14,5);c.fillRect(230,15+21*i,14,5)
    c.fillRect(12,25+21*i,7,3);c.fillRect(237,25+21*i,7,3)
  }
  counter.needsUpdate=true
 }
 for(let k of [-1,1]){b(outer,k*.041,.061,.066,.012,.046,.032,.004);b(black,k*.041,.061,.082,.009,.026,.004)}
 b(lime,-.008,.065,.058,.004,.002,.002)
 for(const k of [-1,1]){
  for(let j=0;j<3;j++)b(j===2?gold:grey,k*.041,.053+j*.009,.084,.006,.003,.002,.0005,0,0,-.28*k)
  tube(rail,k*.041,.078,.082,.004,.006,'z',12)
  tube(black,k*.041,.078,.086,.002,.002,'z',6)
 }
 b(black,0,.087,.072,.065,.004,.017,.001)
 label('T I D A L   /   04',0,.087,.081,.047,.004,0)
 const dot=plate(optic,paint(128,128,c=>{
  c.strokeStyle='#ff3919';c.lineWidth=6;c.beginPath();c.arc(64,64,41,-pi*.33,pi*1.33);c.stroke()
  c.fillStyle='#ff3919';c.beginPath();c.arc(64,64,9,0,pi*2);c.fill();c.fillStyle='#ffe0b9';c.fillRect(59,59,10,10)
  for(let i=0;i<4;i++){c.translate(64,64);c.rotate(pi/2);c.translate(-64,-64);c.fillRect(62,3,4,15)}
 }),0,cy,.029,.016,.016)
 dot.material.fog=false
 parent=bolt;b(black,0,.025,.129,.085,.016,.019);b(grey,-.041,.025,.128,.026,.021,.027)
 parent=mag
 b(rail,0,-.055,0,.061,.166,.09,.008,.12)
 for(let j=0;j<4;j++)b(black,-.031,-.064,-.03+j*.019,.005,.137,.012,.002,.12)
 b(outer,0,-.108,-.006,.065,.032,.094,.002,.12)
 b(black,0,-.14,-.011,.066,.015,.096,.002,.12)
 b(tan,0,-.133,-.009,.067,.01,.096,.003,.12)
 b(black,0,-.15,-.012,.053,.006,.077)
 for(let i=0;i<4;i++)b(grey,-.013+i*.009,-.154,-.01,.005,.003,.052)
 for(let j=0;j<4;j++)b(raw,-.035,-.09,-.034+j*.019,.003,.017,.004,.001,.12)
 panel(black,-.034,[[-.052,-.104],[.03,-.104],[.039,-.089],[.04,-.057],[-.029,-.057]],.002)
 label('30    |    04',-.037,-.082,-.004,.058,.016)
 for(let k=0;k<3;k++)b(gold,-.037,-.095,-.026+k*.011,.003,.003,.006)
 b(black,0,.031,.009,.057,.025,.073,.004)
 for(const k of [-1,1])b(grey,k*.026,.042,.011,.007,.016,.058,.002)
 tube(gold,-.012,.045,.009,.008,.064)
 tube(gold,.012,.043,.01,.008,.063)
 parent=palm
 // Tapered glove forms. The four fingers bend at different distances around
 // the rail. The thumb, on its own pivot, opens to clear the magazine.
 function finger(m:any,points:number[][],widths:number[],aspect=1){
  const path=new T.CatmullRomCurve3(points.map(p=>V(p[0],p[1],p[2])))
  const g=new T.TubeGeometry(path,20,1,12),p=g.attributes.position
  for(let i=0;i<=20;i++){
    const a=i*(widths.length-1)/20,j=Math.floor(a)
    const rad=T.MathUtils.lerp(widths[j],widths[Math.min(widths.length-1,j+1)],a-j)
    const mid=path.getPointAt(i/20)
    for(let k=0;k<=12;k++){
     const n=i*13+k,t=k*pi/6
     const v=mid.clone().addScaledVector(g.normals[i],-Math.cos(t)*rad).addScaledVector(g.binormals[i],Math.sin(t)*rad*aspect)
     p.setXYZ(n,v.x,v.y,v.z)
    }
  }
  g.computeVertexNormals()
  return part(m,g,0,0,0)
 }
 const thumb=new T.Group()
 palm.add(thumb);thumb.position.set(-.067,-.008,.042)
 parent=thumb
 finger(leather,[[0,-.018,.015],[-.011,.012,-.008],[-.01,.032,-.037],[.001,.047,-.075],[.018,.051,-.11]],[.017,.026,.024,.02,.018,.015,.006])
 finger(rubber,[[.003,.046,-.078],[.01,.051,-.097],[.017,.051,-.11],[.024,.048,-.119]],[.018,.019,.016,.009,.001])
 b(black,-.01,.049,-.044,.033,.015,.06,.007,.41,-.19,.12)
 b(outer,-.013,.056,-.046,.029,.012,.045,.005,.41,-.19,.12)
 b(tan,-.014,.063,-.047,.031,.003,.017,.001,.41,-.19,.12)
 for(let j=0;j<4;j++)b(leather,.002-j*.003,.07,-.096+j*.007,.027,.004,.004,.001,0,-.25,.16)
 wire(gold,[[-.025,.005,.008],[-.032,.025,-.032],[-.027,.044,-.067]],.0013)
 parent=palm
 finger(rubber,[[-.05,-.042,.069],[-.06,-.026,.032],[-.059,-.02,-.014],[-.043,-.011,-.05],[-.022,-.007,-.067]],[.031,.045,.046,.041,.029,.009],.83)
 finger(leather,[[-.056,-.04,.058],[-.036,-.042,.008],[.008,-.042,-.004]],[.035,.047,.033],1.37)
 for(let i=0;i<4;i++){
   const z=-.054+i*.031,w=i===3?.013:.0155
   const fingerRoot=-.06-.011*Math.cos(i*1.4)
   finger(rubber,[[fingerRoot,-.022,z],[-.044,-.048,z],[-.003,-.042,z],[.04,-.032,z],[.053,-.008,z],[.048,.015-i*.003,z-.004]],[w,w*1.22,w,w*.89,w,.012,.011,.006,.001])
   b(leather,-.041,-.057,z,.046,.02,.027,.009,0,0,-.44)
   b(black,-.075,-.039,z,.031,.042,.029,.009,0,0,.71)
   b(i===0?tan:grey,-.084,-.045,z,.009,.027,.022,.004,0,0,.74)
   for(let j=0;j<3;j++)b(strap,-.088,-.034-j*.004,z,.006,.003,.018,.0007,0,0,.61)
 }
 panel(black,-.091,[[-.049,.006],[-.033,.02],[.021,.019],[.056,-.006],[.04,-.034],[-.037,-.028]],.008)
 panel(rail,-.098,[[-.046,.002],[-.028,.013],[.013,.013],[.046,-.007],[.036,-.028],[-.036,-.022]],.004)
 for(let i=0;i<3;i++)b(outer,-.104,-.006,-.025+i*.014,.004,.019,.008,.0008,-.5)
 screw(-.103,-.012,.029,.0038)
 wire(tan,[[-.082,-.032,.064],[-.099,-.007,.048],[-.085,.014,.025],[-.079,.016,.005]],.0032)
 for(let i=0;i<5;i++)b(leather,-.072,.014,.021+.006*i,.029,.007,.0035,.001,-.37,0,.3)
 // A fitted, folded pressure sleeve underneath the independently rotated cuff.
 parent=arm
 const prof:any[]=[]
 for(let j=0;j<=48;j++){
   const f=j/48,w=.091-f*.033+.008*Math.sin(f*4)+.005*Math.cos(j*.95)+.004*r()
   prof.push([f,w,w*.94,.006*Math.sin(f*9)])
 }
 const sleeve=part(cloth,createProfileGeometry(prof,{sides:32,power:2.15}),0,0,0)
 parent=gun
 finger(rubber,[[.11,-.16,.19],[.074,-.13,.14],[.042,-.093,.101],[.01,-.079,.065]],[.049,.062,.057,.045,.03])
 for(let i=0;i<3;i++){
  const y=-.099-i*.023,z=.062+i*.008
  finger(leather,[[.047,y-.012,z+.061],[.005,y-.007,z+.043],[-.029,y,z+.008],[-.024,y,z-.023],[.004,y,z-.025]],[.02,.017,.016,.014,.013,.012,.004])
  b(black,-.032,y,z+.014,.018,.021,.037,.007,0,.25)
  for(let k=0;k<2;k++)b(grey,-.041,y,z+.008*k,.003,.016,.003,.001,0,.25)
 }
 finger(strap,[[.052,-.067,.109],[.023,-.061,.057],[.021,-.065,.024],[-.002,-.068,.021]],[.017,.017,.014,.013,.006])
 batch(thumb)
 for(const group of [gun,optic,palm,mag,bolt])batch(group,group===gun||group===optic)
 for(const child of gun.children)if((child as T.Mesh).material===finish)attachSmoothOutline(child,{color:0x0b1829,thickness:.00046})
 const cuff=new T.Group();mount.add(cuff);parent=cuff
 function ring(m:any,y:number,radius:number,h:number,bevel=.003){
   const rings:[number,number][]=[[y-h/2,radius-bevel],[y-h/2+bevel,radius],[y+h/2-bevel,radius],[y+h/2,radius-bevel]]
   part(m,createProfileGeometry(rings,{sides:32,power:2.24}),0,0,0)
 }
 ring(rubber,-.055,.058,.121)
 for(let j=0;j<8;j++)ring(j%2?strap:leather,-.012-j*.009,.058+j*.0009,.006,.002)
 ring(strap,-.143,.069,.152)
 ring(leather,-.102,.072,.067)
 for(const y of [-.075,-.13]){
  ring(black,y,.074,.009)
  ring(gold,y,.075,.003,.001)
 }
 // Three contoured ceramic scales overlap along the outside of the bracer.
 function shell(m:any,y:number,h:number,radius:number,a:number,span:number,slope:number){
   const pos:number[]=[],uv:number[]=[],index:number[]=[]
   for(let j=0;j<=18;j++){
    const u=j/18,t=a+(u-.5)*span
    const edge=Math.max(0,Math.abs(u-.5)-.33)*.118
    const drop=.011*Math.cos(u*pi*2)+slope*(u-.5)
    const corners=[[-h/2+edge+.003,-.012],[-h/2+edge,-.004],[-h/2+edge+.003,0],[h/2-edge-.003,-.004],[h/2-edge,-.008],[h/2-edge-.003,-.016]]
    for(let i=0;i<6;i++){
     const [v,k]=corners[i],r=radius+k-.006*edge/.02
     pos.push(Math.sin(t)*r,y+v+drop,Math.cos(t)*r);uv.push(u,i/6)
     const n=j*6+i
     if(j&&i)index.push(n-7,n-1,n,n-7,n,n-6)
    }
   }
   const g=new T.BufferGeometry()
   g.setIndex(index);g.setAttribute('position',new T.Float32BufferAttribute(pos,3));g.setAttribute('uv',new T.Float32BufferAttribute(uv,2))
   g.computeVertexNormals();part(m,g,0,0,0)
 }
 for(let j=0;j<3;j++){
   const y=-.182-.063*j,rad=.079+.006*j
   shell(black,y,.093,rad,0,3.94,.035)
   shell(j===1?tan:outer,y,.078,rad+.004,0,3.9,.035)
   shell(j===1?outer:grey,y-.018,.013,rad+.005,0,2.8,.028)
   for(const k of [-1,1]){
    b(rail,k*rad*.77,y+.013,rad*.602,.021,.048,.017,.004,0,k*.9,-.18)
    
    for(const [m,r,offset] of [[black,.008,.008],[raw,.005,.01],[black,.003,.012]] as const){
      part(m,new T.CylinderGeometry(r,r,.003,8),k*(rad*.77+offset*.78),y+.014,rad*.602+offset*.62,pi/2,0,-k*.9)
    }
   }
 }
 for(const k of [-1,1]){
  wire(black,[[k*.045,-.279,.081],[k*.054,-.211,.071],[k*.051,-.153,.061],[k*.04,-.134,.055]],.007)
  wire(k>0?gold:tan,[[k*.045,-.277,.086],[k*.054,-.211,.076],[k*.051,-.153,.066],[k*.04,-.134,.061]],.0032)
 }
 b(rail,0,-.222,.081,.049,.109,.019,.007,.08)
 b(black,0,-.222,.092,.039,.094,.012,.006,.08)

 for(let j=0;j<7;j++)b(j<2?lime:grey,0,-.186-j*.011,.1+j*.001,.029,.006,.004,.001,0,0,-.19)
 const badge=paint(256,128,c=>{
   c.fillStyle='#19202e';c.font='italic 1000 80px Arial';c.fillText('JET',12,76)
   c.fillStyle='#e92710';c.fillRect(11,84,230,9)
   c.font='bold 27px monospace';c.fillStyle='#212838';c.fillText('S Q U A D  / 07',12,122)
 })
 badge.anisotropy=8
 const badgeMesh=plate(cuff,badge,0,-.32,.101,.075,.036)
 badgeMesh.rotation.z=pi*.5
 badgeMesh.rotation.x=.1
 for(let k of [-1,1]){
   for(let j=0;j<11;j++)b(rubber,k*.034,-.189-j*.007,.074+j*.0007,.009,.002,.012,.0006,0,k*.44,.31)
   b(tan,.057*k,-.304,.078,.018,.049,.008,.001,0,k*.65,.25)
 }

 // Diver's instrument with toothed bezel, recessed crystal and ceramic indices.
 b(strap,0,-.1,.06,.072,.127,.026,.007)
 for(const k of [-1,1]){
   b(rail,k*.026,-.102,.079,.017,.103,.028,.006)
   for(const j of [-1,1])tube(raw,k*.026,-.102+j*.046,.092,.0035,.005,'z',6)
   tube(gold,k*.042,-.104,.086,.006,.013,'x')
   tube(grey,k*.049,-.104,.086,.007,.006,'x',12)
 }
 for(const [z,rad,l,m] of [[.077,.046,.023,black],[.088,.044,.009,raw],[.095,.044,.007,rail],[.1,.043,.003,black],[.102,.038,.002,gold],[.104,.035,.002,black]] as const)
  tube(m,0,-.102,z,rad,l,'z',56)
 for(let i=0;i<40;i++){
  const a=i*pi/20
  b(i%5?grey:outer,.044*Math.cos(a),-.102+.044*Math.sin(a),.096,.003,.003,.008,.0006,0,0,a)
 }
 // The diver's dial is also readable when the on-screen HUD is crowded.
 const dial=paint(384,384,()=>{})
 let lastHP=-1,lastBars=-1
 function vitals(hp:number,shield:number){
   const life=Math.max(0,Math.ceil(hp)),bars=shield<0?-1:Math.ceil(shield*12/35)
   if(lastHP===life&&lastBars===bars)return
   lastHP=life;lastBars=bars
   const c=dial.image.getContext('2d')
   c.setTransform(.75,0,0,.75,192,192);c.rotate(-1.24)
   const color=life>35?'#80ffff':'#ff572d'
   c.fillStyle='#031023';c.beginPath();c.arc(0,0,254,0,2*pi);c.fill()
   c.save()
   for(let i=0;i<60;i++){
    c.fillStyle=i%5?'#87b1bf':i===0?'#ff5b15':'#f4ffff'
    c.fillRect(-4,-243,i%5?4:13,i%5?16:31)
    c.rotate(pi/30)
   }
   c.restore()
   const arc=(fill:string,a:number,b:number,width:number)=>{
    if(b<=a)return
    c.strokeStyle=fill;c.lineWidth=width;c.beginPath();c.arc(0,0,189,a,b);c.stroke()
   }
   arc('#16385b',.12,pi-.12,15);arc(color,.12,.12+(pi-.24)*life*.01,15)
   for(let i=0;i<12;i++){
    const a=pi+.08+i*(pi-.12)/12
    arc(bars<0?'#ffa526':i<bars?'#18eaff':'#183657',a,a+.202,14)
   }
   c.fillStyle='#b8fdff';c.font='bold 40px Arial';c.textAlign='center'
   c.fillText('H P',0,-88)
   c.font='italic 900 125px Arial';c.fillStyle=color;c.shadowBlur=14;c.shadowColor=color;c.fillText(life,-6,45)
   c.shadowBlur=0
   c.fillStyle='#ffae28'
   for(let i=0;i<3;i++){c.beginPath();c.moveTo(-76+i*45,114);c.lineTo(-50+i*45,73);c.lineTo(-18+i*45,73);c.lineTo(-44+i*45,114);c.fill()}
   const g=c.createLinearGradient(-70,-200,96,200)
   g.addColorStop(0,'#a9d4ff54');g.addColorStop(.43,'#8ee6fe15');g.addColorStop(.44,'#88ddff00')
   c.fillStyle=g;c.beginPath();c.arc(0,0,244,0,2*pi);c.fill()
   dial.needsUpdate=true
 }
 dial.anisotropy=8
 const watch=plate(cuff,dial,0,-.102,.106,.069,.069);watch.material.fog=false
 batch(cuff)
 const flare=paint(256,256,c=>{
  for(let i=0;i<21;i++){
   c.save();c.translate(128,128);c.rotate(r()*pi*2)
   const a=c.createLinearGradient(0,0,115,0);a.addColorStop(0,'white');a.addColorStop(.29,'#ffdd76cd');a.addColorStop(.75,'#ff741a3f');a.addColorStop(1,'#ff461200')
   c.fillStyle=a;c.beginPath();c.moveTo(-8,-8);c.lineTo(42+r()*86,0);c.lineTo(0,5+r()*8);c.fill();c.restore()
  }
 })
 const fire=sprite(gun,flare,0xffffff,0,0,-.644,.44)
 const burst=sprite(gun,halo,0xff8c2b,0,0,-.64,1.05)
 // A single draw for the tapered sheets of gas and incandescent sparks.
 const jets=new T.BufferGeometry()
 const xyz:number[]=[],colors:number[]=[],triangles:number[]=[]
 for(let i=0;i<29;i++){
   const a=i*2.399,flare=i<7,L=flare?.13+r()*.094:.14+r()*.225
   const width=(flare?.026:.0026)*(.48+r()*.66),start=flare?0:.33+r()*.41
   const first=xyz.length/3,slope=.4+r()*1.3
   for(let j=0;j<5;j++){
     const q=j*.25,along=start+(1-start)*q,x=along*L,y=width*Math.sin(pi*q),z=-slope*x
     const A=a+.084*q+.038*r()
     const shade=flare?[1.7,1.23,.49,.17,0][j]:[.12,.88,1,.67,0][j]
     for(const side of [-1,0,1]){
       xyz.push(Math.cos(A)*x-Math.sin(A)*y*side,Math.sin(A)*x+Math.cos(A)*y*side,z)
       const glow=shade*(side?0:1)
       colors.push(glow,glow*(1.-q*.93),glow*(.77-q*.75)**2)
     }
     const o=first+j*3
     if(j)triangles.push(o-3,o-2,o,o-2,o+1,o,o-2,o-1,o+1,o-1,o+2,o+1)
   }
 }
 jets.setAttribute('position',new T.Float32BufferAttribute(xyz,3));jets.setAttribute('color',new T.Float32BufferAttribute(colors,3))
 jets.setIndex(triangles)
 const tongues=new T.Mesh(jets,new T.MeshBasicMaterial({vertexColors:true,transparent:true,blending:T.AdditiveBlending,depthWrite:false,side:T.DoubleSide,toneMapped:false,fog:false}))
 tongues.material.forceSinglePass=true;tongues.position.z=-.604;gun.add(tongues)
 const smoke=Array.from({length:5},()=>sprite(mount,halo,0xbaccd3,0,0,0,.13))
 // The outgoing magazine keeps its own local transform as the off hand
 // rotates a fresh one into the well. Both share the rigid receiver geometry.
 const spent=mag.clone();gun.add(spent)
 const shells=Array.from({length:6},()=>{
  const o=new T.Group();o.scale.setScalar(.66);mount.add(o);parent=o
  tube(gold,0,0,0,.007,.033)
  tube(raw,0,0,.014,.008,.003)
  tube(black,0,0,-.017,.005,.002)
  tube(black,0,0,.017,.004,.001)
  tube(gold,0,0,.018,.003,.002)
  batch(o);o.visible=false
  return {o,start:-5,origin:V(),velocity:V()}
 })
 const tip=V(),wrist=V(),elbow=V(),dir=V()
 let id=0
 return {mount,optic,vitals,rain,clear(){id=0;for(const b of shells){b.o.visible=false;b.start=-5}},
  eject(t:number){
    const b=shells[id%6]
    b.origin.set(.038,.017,.026).applyMatrix4(gun.matrix)
    b.start=t
    b.velocity.set(1.2+.14*Math.sin(id*8),.81+.31*Math.cos(id*2.57),.24)
    id++
  },update(t:number,walk:number,speed:number,ads:any,sprint:number,reload:number,kick:number,flash:number,sway:any,compact:number,reduce:any,ammo:number){
  setAmmo(ammo)
  tongues.visible=flash>0&&!reduce
  if(tongues.visible){
   tongues.rotation.z=id*1.618
   tongues.scale.setScalar((1-ads*.47)*(.7+.49*(1-flash)))
   tongues.material.opacity=flash*(.95-ads*.4)
  }
  let f=reload,roll=ease(f*5)-ease((f-.75)*4),release=ease((f-.26)*5.8)-ease((f-.52)*5.4),reach=ease((f-.08)*5.4)-ease((f-.7)*5)
  // Fold the support elbow down in portrait and move the rifle off-axis.
  // Move the complete assembly so the sight, hands and muzzle stay in register.
  const rest=(1-ads),pose=compact*rest
  const bob=(reduce?.18:1)*rest*(speed*.011+.0014)*(1-.29*compact)
  const drift=1-.29*compact
  const x=.176-.093*compact
  gun.position.set(rest*x+Math.sin(walk)*bob+sway.x*drift+roll*(.022-.065*compact),
   -.129-rest*.075-.182*pose+Math.sin(t*1.74)*.0013+Math.sin(walk*2)*bob*.62-.064*sprint+roll*(.063+.058*compact)+sway.y*drift,
   -(.392+.156*compact)*rest-(.343+.151*compact)*ads+kick*.023-.091*roll-.02*sprint)
  const seat=ease((f-.666)*25)-ease((f-.71)*11)
  gun.position.y+=seat*(reduce?.002:.009)
  gun.rotation.set(rest*.085-.017*pose+kick*(reduce?.015:.058)*(1-.77*ads)-.23*sprint+.22*roll,
   rest*.255-.043*pose+sprint*(.42-.12*compact)-.31*roll,
   -.137*rest-.069*pose-.24*sprint-.78*roll-.047*seat+.012*Math.sin(walk)*speed)
  const dropAt=.363
  const age=(f-dropAt)*1.79
  spent.visible=age>0&&age<.47&&!reduce
  if(spent.visible){
    const separation=ease((dropAt-.26)*5.8)
    spent.position.set(-.074*separation-.34*age,-.05-.235*separation-1.03*age,-.054+.081*separation+.31*age)
    // Gravity stays vertical even when the receiver is canted.
    const fall=V(0,-4.9*age*age,0).applyQuaternion(gun.quaternion.clone().invert())
    spent.position.add(fall)
    spent.rotation.set(.14+separation*.6+3.1*age,age*3.6,-age*4.5)
  }
  const change=reduce?0:ease((f-dropAt)*10)-ease((f-.484)*7.7)
  mag.visible=reduce||age<=0||f>=.482
  mag.position.set(-.074*release+change*.176,-.05-.235*release-change*.27,-.054+.081*release+change*.036)
  mag.rotation.x=.14+release*.6
  palm.position.set(-.011+mag.position.x,-.021*(1-reach)+reach*(mag.position.y-.064),-.218*(1-reach)+reach*mag.position.z)
  palm.rotation.x=reach*(1.32+release*.6)
  thumb.rotation.y=.34*(Math.sin(reach*pi)+.65*release)
  palm.rotation.z=-.21*Math.sin(reach*pi)
  bolt.position.z=.058*Math.max(kick,Math.sin(pi*sat((f-.73)*9)))
  gun.updateMatrix();palm.updateMatrix()
  wrist.set(-.071,-.027,.041).applyMatrix4(palm.matrix).applyMatrix4(gun.matrix)
  elbow.set(-.46+.077*compact,-.368-.033*reach-.26*compact,-.126-.013*compact)
  dir.subVectors(wrist,elbow);arm.position.copy(elbow);sleeve.scale.y=Math.max(.016,dir.length()-.056)
  arm.quaternion.setFromUnitVectors(V(0,1,0),dir.normalize());cuff.position.copy(wrist).addScaledVector(dir,-.023);cuff.quaternion.copy(arm.quaternion);cuff.rotateY(-.24+.1*reach)
  for(let j=0;j<smoke.length;j++){
   const w=smoke[j],age=(1-kick)**(3+j*.8)
   w.visible=kick>.0006
   w.position.set(age*(j-3)*.034,.019+age*.15,-.624-.085*age).applyMatrix4(gun.matrix)
   w.scale.setScalar(.086+.27*age);w.material.opacity=(1-age)*.26
  }
  for(const b of shells){
    const age=t-b.start
    b.o.visible=age>=0&&age<.51
    if(!b.o.visible)continue
    b.o.position.copy(b.origin).addScaledVector(b.velocity,age)
    b.o.position.y-=3.2*age*age
    b.o.rotation.set(1.2+age*14,age*23+.7,age*22)
  }
  const inverse=gun.matrix.clone().invert()
  const ray=V(0,0,-1).transformDirection(inverse),eye=V().applyMatrix4(inverse)
  eye.addScaledVector(ray,(dot.position.z-eye.z)/ray.z)
  dot.scale.setScalar(1-.27*ads)
  dot.position.x=T.MathUtils.lerp(-.008,T.MathUtils.clamp(eye.x,-.028,.028),ease((ads-.82)*6))
  dot.position.y=T.MathUtils.lerp(cy+.006,T.MathUtils.clamp(eye.y,cy-.024,cy+.024),ease((ads-.82)*6))
  fire.visible=burst.visible=flash>0
  if(flash>0){fire.material.rotation=t*134;fire.material.opacity=flash*(1-.43*ads);burst.material.opacity=.82*flash*(1-.53*ads)}
  return tip.set(0,0,-.599).applyMatrix4(gun.matrix).multiplyScalar(.24).applyQuaternion(camera.quaternion).add(camera.position)
 }}
}
