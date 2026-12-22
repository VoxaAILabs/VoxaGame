import * as T from 'three'
import {grain,radial,rng,paint,sprite,plate,pi,V,surfaces} from './visual'
export function port(scene:T.Scene){
 const noise=grain(),halo=radial(),r=rng(322)
 let ao:any
 const aoMap=paint(768,1280,c=>{ao=c;c.fillStyle='white';c.fillRect(0,0,768,1280)},true)
 const {solid,u,mirror}=surfaces(scene,noise,aoMap)
 const walls:any[]=[],pos:number[]=[],norm:number[]=[],color:number[]=[],idx:number[]=[]
 const cube=new T.BoxGeometry(),round=new T.CylinderGeometry(1,1,1,12),pipe=new T.CylinderGeometry(1,1,1,6)
 const O=new T.Object3D(),v=V(),nm=new T.Matrix3()
 const steel=0x424f57,iron=0x242f36,yellow=0xeb9a29,white=0xb5bbb3,rust=0xa43b20,blue=0x255578,red=0xba3920,cyan=0xb9ecff,light=0xfff6eb
 function put(g:any,c:any,x:number,y:number,d:any,w:number,h:number,l:number,rot:any=null){
   O.position.set(x,y,-d);O.scale.set(w,h,l);O.quaternion.identity()
   if(rot)O.quaternion.copy(rot)
   O.updateMatrix();nm.getNormalMatrix(O.matrix)
   const b=pos.length/3,arr=g.index.array
   const C=c===light?[2.5,2.13,1.45]:c===cyan?[1.78,2.32,2.72]:c===0xff1100?[3,.22,.04]:[(c>>16)/255,(c>>8&255)/255,(c&255)/255]
   for(let i=0;i<g.attributes.position.count;i++){
    v.fromBufferAttribute(g.attributes.position,i).applyMatrix4(O.matrix);pos.push(v.x,v.y,v.z)
    v.fromBufferAttribute(g.attributes.normal,i).applyNormalMatrix(nm);norm.push(v.x,v.y,v.z);color.push(...C)
   }
   for(let i=0;i<arr.length;i++)idx.push(arr[i]+b)
 }
 function box(c:any,x:number,y:number,d:any,w:number,h:number,l:number,rot:any=null){put(cube,c,x,y,d,w,h,l,rot)}
 function rod(c:any,a:any,b:any,w:number,wide=0){
   const dir=V(b[0]-a[0],b[1]-a[1],a[2]-b[2])
   put(wide?cube:w>.1?round:pipe,c,(a[0]+b[0])/2,(a[1]+b[1])/2,(a[2]+b[2])/2,w,dir.length(),wide||w,new T.Quaternion().setFromUnitVectors(V(0,1,0),dir.normalize()))
 }
 function contact(x:number,d:any,w:number,l:number){
   for(let k=0;k<3;k++){
    const p=[2,7,20][k]
    ao.fillStyle='rgba(0,0,0,'+[.28,.18,.14][k]+')';ao.shadowBlur=p;ao.shadowColor='black'
    ao.fillRect((24+x-w/2)*16-p/3,(9+d-l/2)*16-p/3,w*16+p*.66,l*16+p*.66)
   }
 }
 function block(c:any,x:number,d:any,w:number,h:number,l:number){
   if(c)box(c,x,h/2,d,w,h,l)
   contact(x,d,w,l)
   walls.push({x,d,w:w*.5,l:l*.5,h})
 }
 function glow(x:number,y:number,d:any,c:any,size:any,a=.9){
   return sprite(scene,halo,c,x,y,-d,size,size,a)
 }
 function sign(x:number,y:number,d:number,w:number,h:number,txt:any,ink='#f1e9d5',angle=0,bg=''){
  const map=paint(512,Math.min(512,Math.round(512*h/w)),(c,W,H)=>{
   if(bg){c.fillStyle=bg;c.fillRect(0,0,W,H)}
   c.font='900 '+Math.floor(H*.79)+'px Arial, sans-serif';c.textAlign='center';c.textBaseline='middle';c.fillStyle=ink;c.fillText(txt,W/2,H*.54,W*.94)
   for(let i=0;i<1800;i++)c.clearRect(r()*W,r()*H,1+r()*4,r()*3)
  })
  return plate(scene,map,x,y,-d,w,h,angle)
 }
 function lamp(x:number,y:number,d:any,hot=true,size=1){
  box(iron,x,y+.02,d,.83*size,.28*size,.27)
  
  for(let j=-2;j<=2;j++)box(hot?light:cyan,x+j*size*.146,y,d-.15,.137*size,.17*size,.08)
  for(let j of [-1,1]){
    box(steel,x+j*size*.407,y,d,.048,.31*size,.35)
    box(steel,x,y+j*.132*size,d-.125,.83*size,.029,.27)
  }
  box(iron,x,y+.19*size,d-.103,.95*size,.052,.44)
  glow(x,y-.17,d-.46,hot?0xff9c37:0x6dccff,size*6,.58)
  glow(x,y,d-.3,hot?0xffac52:0x86dfff,size*7,1.05)
  sprite(scene,halo,hot?0xffc278:0xb0ebff,x,y,.33-d,6*size,.28*size,.77)
 }
 function rail(x:number,d:any,len:any,y=0,along=false){
  const X=(t:any)=>x+(along?0:t),D=(t:any)=>d+(along?t:0)
  for(let i=0;i<=len;i+=2)box(steel,X(i),y+.54,D(i),.076,1.08,.076)
  for(const dy of [.55,1.07])rod(dy>1?yellow:steel,[x,y+dy,d],[X(len),y+dy,D(len)],.041)
 }
 function cargo(x:number,d:number,c:any,h=0,across=false,word='NORD  ///'){
  const w=across?6.5:2.74,l=across?2.74:6.5
  if(!h)block(null,x,d,w,2.84,l)
  box(c,x,h+1.4,d,w-.1,2.7,l-.1)
  for(const s of [-1,1]){
   for(const y of [.1,2.72]){
    box(c,x,h+y,d+s*(l/2-.04),w,.16,.14)
    box(c,x+s*(w/2-.04),h+y,d,.14,.16,l)
   }
   for(const t of [-1,1]){
    box(c,x+s*(w/2-.063),h+1.4,d+t*(l/2-.063),.17,2.78,.17)
    for(const y of [.12,2.72])box(iron,x+s*(w/2-.07),h+y,d+t*(l/2-.019),.067,.055,.17)
   }
   for(let k=-2.96;k<3;k+=.27)
    box(c,across?x+k:x+s*(w/2-.05),h+1.41,across?d+s*(l/2-.05):d+k,across?.151:.106,2.5,across?.106:.151)
   for(const y of [.29,2.51])for(let t of [-1,1])box(yellow,x+s*w*.5,h+y,d+t*(l*.5-.34),.042,.098,.41)
   if(!across){
    box(iron,x+s*.6,h+1.42,d-l/2,1.182,2.53,.035)
    box(c,x+s*.6,h+1.42,d-l/2-.029,1.146,2.46,.04)
    for(const a of [.183,.979]){
     rod(white,[x+s*a,h+.22,d-l/2-.092],[x+s*a,h+2.6,d-l/2-.092],.028)
     for(const y of [.31,.86,1.91,2.51])box(steel,x+s*a,h+y,d-l/2-.088,.107,.079,.095)
     box(white,x+s*(a+.118),h+.83,d-l/2-.136,.31,.045,.042)
    }
    sign(x+s*w*.505,h+1.63,d,3.85,1.11,word,'#a5b6b6',s*pi/2)
   }
  }
  if(across)sign(x,h+1.54,d-l/2-.02,4.28,1.17,word,'#b1bbb4')
  else{
   sign(x+.57,h+2.16,d-l/2-.063,.683,.159,'TRLU 082564 9')
   sign(x-.59,h+1.26,d-l/2-.064,.44,.27,'⚠','#161b1d',0,'#e9a735')
   sign(x+.58,h+1.63,d-l/2-.065,.54,.123,'MAX GR    30 480 KG')
  }
 }
 // Painted supply stencils and retroreflective safety tape.
 const stencil=paint(512,192,c=>{
    c.fillStyle='#243336';c.fillRect(0,0,512,192)
    c.fillStyle='#d5b350';c.fillRect(0,0,512,22)
    c.fillStyle='#e3d6a9';c.font='900 64px Arial';c.fillText('SUPPLY',24,102)
    c.font='bold 28px monospace';c.fillText('DT-4    /   5.56',30,157)
    for(let k=0;k<3;k++){
     const x=345+49*k
     c.fillStyle='#dfc684';c.fillRect(x,93,27,47);c.fillRect(x,146,27,9)
     c.beginPath();c.moveTo(x+4,85);c.lineTo(x+14,44);c.lineTo(x+23,85);c.fill()
    }
    const f=rng(110)
    for(let i=0;i<2000;i++)c.clearRect(f()*512,f()*192,f()*6,1+f())
 })
 const label=new T.MeshBasicMaterial({map:stencil,color:0xb6bcbd,alphaTest:.33,side:T.DoubleSide})
 const supplies:{x:number,d:number}[]=[]
 function cases(x:number,d:any,count=2,height=2){
  supplies.push({x,d});block(null,x,d,1.19*count,height*.61,.95)
  for(let j=0;j<height;j++)for(let i=0;i<count;i++){
   const X=x+(i+.5-count/2)*1.19,Y=.61*j+.303
   box(0x525c50,X,Y,d,1.16,.557,.9)
   box(0x333932,X,Y+.173,d,1.19,.061,.95)
   for(const s of [-1,1]){
    box(0x333c39,X+s*.421,Y,d,.067,.611,.934)
    box(steel,X+s*.421,Y+.119,d-.476,.112,.112,.038)
    box(iron,X,Y+.021,d+s*.455,.275,.092,.03)
    box(0xb18b47,X+s*.531,Y,d,.037,.582,.907)
   }
   
   for(const side of [-1,1]){
    for(let j=-1;j<=1;j++){
      const xx=X+side*(.173+.088*j)
      box(0x394035,xx,Y-.057,d-.452,.049,.286,.015)
      box(0x394035,xx,Y-.057,d+.452,.049,.286,.015)
    }
    for(const dx of [-1,1]){
      box(steel,X+dx*.521,Y+.24,d+side*.407,.114,.085,.114)
      box(steel,X+dx*.521,Y-.231,d+side*.407,.114,.11,.121)
    }
    box(0x9b997c,X+side*.421,Y+.119,d-.5,.075,.037,.018)
   }
   if(j===height-1){
     const badge=new T.Mesh(new T.PlaneGeometry(.398,.143),label)
     badge.position.set(X,Y-.079,.487-d);scene.add(badge)
   }
   for(const k of [-1,1]){
    box(0xc88c3d,X+k*.424,Y+.215,d,.084,.043,.957)
    box(0x87a6a2,X+k*.42,Y+.132,d-.504,.035,.089,.037)
    box(iron,X+k*.42,Y-.021,d-.485,.107,.134,.024)
    for(let a=0;a<4;a++)box(0xb5b5a6,X+k*.42,Y-.064+.025*a,d-.505,.069,.008,.017)
    box(steel,X+k*.59,Y+.033,d,.028,.216,.41)
    box(iron,X+k*.613,Y+.042,d,.018,.156,.319)
    rod(0x949481,[X+k*.631,Y+.075,d-.117],[X+k*.631,Y+.075,d+.117],.021)
    for(let a=0;a<3;a++)box(0xd39c49,X+k*.59,Y-.172,d+.108*a-.109,.037,.064,.056)
   }
   for(let a=-3;a<4;a++)box(0x354449,X+a*.102,Y+.279,d,.059,.025,.67)
   if(!j)sign(X-.26,Y-.079,d-.463,.208,.129,'E - 09','#111820',0,'#a69d84')
  }
 }
 function crane(x:number,d:any,s=1){
  function at(a:any,b:any,t=0){return [x+s*a,s*b,d+s*t]}
  function beam(a:any,b:any,w=.51,k=rust){rod(k,at(a[0],a[1],a[2]),at(b[0],b[1],b[2]),w*s,w*s)}
  for(const a of [-1,1])for(const b of [-1,1]){
    beam([6*a,0,4*b],[3*a,13,2*b],.86)
    beam([6*a,1.1,4*b],[-3*a,11,2*b],.24)
    beam([6*a,.7,4*b],[6*a,.7,-4*b],1.5,iron)
    beam([3*a,13,2*b],[1.3*a,20,1*b],.435)
    for(const t of [-15,22])beam([1.3*a,20,b],[t,13,1.37*b],.065,steel)
  }
  beam([-16,12,0],[22,12,0],1.35)
  for(let i=-16;i<22;i+=2){
   beam([i,13.88,-.61],[i+2,13.88,-.61],.17,white)
   beam([i,12,-.61],[i+1,13.88,-.61],.176,white)
   beam([i+1,13.88,-.61],[i+2,12,-.61],.176)
  }
  beam([-2,20,0],[2,20,0],.53)
  for(const a of [-15,0,22]){
   let y=a===0?20.5:14.31
   box(0xff1100,x+a*s,y*s,d,.175*s,.28*s,.18*s);glow(x+a*s,y*s,d-.26,0xff3611,4*s)
  }
  box(white,x-11*s,13.35*s,d,6*s,2.46*s,3.4*s)
  box(steel,x-11*s,13.54*s,d-1.73*s,5*s,.73*s,.1)
  for(let i=-2;i<3;i++)box(light,x+(i-11)*s,13.53*s,d-1.8*s,.67*s,.55*s,.087)
  lamp(x-4*s,11.3*s,d-1,false,1.6)
 }
 // Tidal berth and skyline
 box(steel,0,-.57,31,27,1.1,74)
 for(const i of [-1,1]){
  rail(13.22*i,-5,72,0,true)
  for(let j=0;j<8;j++){
   const d=j*10-3
   box(iron,12.55*i,.2,d,.73,.39,1)
   for(const f of [-1,1]){put(round,steel,12.55*i,.542,d+.247*f,.162,.482,.162);put(round,yellow,12.55*i,.77,d+.247*f,.204,.072,.204)}
  }
  for(let j=0;j<28;j++){
   const d=r()*126-26,x=i*(39+31*r()),H=2+r()*14
   box(iron,x,H/2-1,d,6,H,8)
   for(let k=0;k<9;k++)box(r()>.6?light:cyan,x-3.1*i,H*r()*.9,d+r()*7-3,.13,.25,.47)
  }
  for(let j=0;j<6;j++){
   const x=r()*80-40,d=i===1?94+r()*20:-30-r()*19,h=4+r()*11
   box(iron,x,h*.5-1,d,10,h,9)
   for(let k=0;k<13;k++)box(r()>.5?light:cyan,x+r()*10-5,r()*h,d-4.56*i,.35,.19,.1)
  }
 }
 box(0x10354b,0,-1.45,27,192,.1,220)
 crane(12,19,1.06);crane(-21,31,1.55);crane(23,59,1.43);crane(-20,80,.94);crane(-16,-12,1.22)
 for(const x of [-1.8,1.8])for(const d of [-1,1])rod(iron,[x-3,12,19+d*.7],[x-3,8.1,19+d],.035)
 cargo(-3,19,0xb35227,5.33,true,'SEAWAY')
 cargo(-5.78,5.73,0x235478);cargo(-8.61,5.77,rust)
 cargo(6.05,7.76,0x973321,0,false,"K A I    72");cargo(8.89,7.79,blue);cargo(8.89,7.79,0x747c7a,2.83)
 cargo(-8.12,15.6,0x8e3324,0,true);cargo(-8.12,15.6,0x265472,2.83,true,"北  港  重  工")
 cargo(9.2,20.99,0x1d6372,0,true,"D-06")
 cargo(-7.32,23,blue,0,true,"EAST  BAY")
 cargo(-4.44,-3.13,rust,0,true);cargo(6,-3.93,blue,0,true)
 cases(-2.94,3.46,2);cases(3.81,10.55,2);cases(-2.6,13.9,2);cases(2.02,20.21,2);cases(-9.86,10.62,2,1);cases(8.3,15.52,1,2)
 for(const [x,d,y,hot] of [[-4.15,5,4,1],[4.5,10.6,3.8,0],[-4,18,5,0],[-6,48,5,0],[4.6,54,5,1],[3.6,-1,6,0],[-11,13,8,0],[11,16,8,1]]){
   block(steel,x,d,.19,y,.19)
   box(iron,x,y-.33,d,.29,.45,.28);lamp(x,y,d,!!hot,1.14)
   box(iron,x,.37,d,.32,.72,.33)
  for(let j=0;j<4;j++)box(yellow,x,.15+.154*j,d,.34,.053,.343)
  for(let j=0;j<4;j++)box(iron,x,.88+j*.83,d,.246,.097,.236)
  box(steel,x,.96,d-.185,.283,.374,.146)
  box(iron,x,.99,d-.26,.211,.187,.023)
  box(hot?light:cyan,x,1.02,d-.275,.113,.041,.018)
  for(let j of [-1,1])rod(steel,[x,y-.62,d],[x+j*.39,y-.152,d],.031)
  if(y>=6)lamp(x,y+.41,d,!!hot,1.14)
 }
 
 // Front loader legs, machinery and foundations
 for(const d of [15.76,24.24]){
  block(iron,5.64,d,1.43,1.01,1.59)
  block(rust,5.64,d,1.11,2.03,1.13)
  for(let j=0;j<3;j++)box(yellow,5.64,.24+j*.32,d-.808,1.38,.106,.034)
 }
 // Pump building
 for(const i of [-1,1]){
  block(0x55636a,i*10.53,35.5,6,8.4,16)
  for(const d of [28,43]){
   block(0x69757a,i*5,d,6,6.3,.48)
   box(0x873a23,i*5,1,d-.26,5.99,1.92,.045)
   for(let j=0;j<9;j++)box(steel,i*(2.28+j*.663),3.88,d-.265,.044,4.44,.041)
   box(steel,i*2.08,1.93,d,.3,3.86,.93)
   for(let j=0;j<6;j++)box(yellow,i*2.08,.2+j*.42,d-.49,.29,.21,.057)
  }
  for(let j=0;j<2;j++){
   let x=i*(9.5+j*2.6)
   rod(steel,[x,0,26.86],[x,10+j*3,26.86],.67)
   for(let k=0;k<7;k++)rod(k===5?white:iron,[x,k*1.71,26.86],[x,k*1.71+.18,26.86],.75)
   glow(x,10.17+j*3,26.86,0xff3311,3)
  }
  for(let j=0;j<3;j++){
   const d=31+j*4.55
   block(steel,i*6.58,d,2,1.75,2.47)
   rod(j===1?rust:0x24687a,[i*6.44,0,d],[i*6.44,5.73,d],.665)
   for(let k=0;k<6;k++)rod(iron,[i*6.44,.5+k,d],[i*6.44,.633+k,d],.719)
   rod(yellow,[i*6.44,2.21,d],[i*5.56,2.21,d],.207)
   
   box(iron,i*5.51,2.21,d,.089,.54,.54)
   for(let j=0;j<12;j++){
     const a=j*pi/6,b=a+pi/6,hub=(a:number)=>[i*5.38,2.21+.42*Math.sin(a),d+.42*Math.cos(a)]
     rod(red,hub(a),hub(b),.041)
     if(j%3===0)rod(red,hub(a),[i*5.38,2.21,d],.029)
   }
   rod(iron,[i*5.5,2.21,d],[i*5.25,2.21,d],.08)
   for(let j=0;j<8;j++)box(steel,i*5.554,.23+j*.16,d,.066,.079,1.37)
   rod(steel,[i*4.84,5.18,d],[i*4.84,5.18,d+4.55],.25)
  }
 }
 // Pump-house conduits and relief valves carry the industrial detail into
 // the sheltered space without adding collision to the approach.
 for(const side of [-1,1]){
  for(const d of [29.4,34.7,39.9]){
   const x=side*7.15
   for(let j=0;j<5;j++){
     const X=x-side*(.2+j*.24),H=5.94-j*.087
     rod(j===0?rust:steel,[X,H,d-1.6],[X,H,d+3.73],.077)
     rod(iron,[X,H,d],[X,H,d+.14],.1)
   }
   box(iron,x-side*.72,5.44,d,1.88,.084,.17)
   for(const z of [-.3,.13])rod(z<0?rust:steel,[x,0,d+z],[x,6.14,d+z],.154)
   for(let i=0;i<7;i++)box(i===2?yellow:iron,x,.6+i*.762,d,.414,.094,1.07)
   box(steel,side*7.42,2.38,d+1.9,.207,2.42,1.78)
   for(let j=0;j<14;j++)box(iron,side*7.27,1.41+j*.137,d+1.9,.124,.076,1.49)
  }
  for(let j=0;j<3;j++){
   const x=side*(2.85+j*1.84)
   box(iron,x,6.92,29.45,1.68,1.24,1.61)
   for(let k=0;k<5;k++)box(steel,x,6.56+k*.19,28.59,1.53,.067,.124)
   for(let k of [-1,1])box(white,x+k*.74,6.92,28.56,.04,1.18,.11)
  }
  for(let j=0;j<4;j++)rod(j===1?yellow:steel,[side*7,2.1+j*.118,27.58],[side*2.41,2.1+j*.118,27.58],.052)
  for(let k=0;k<6;k++)box(iron,side*(2.58+k*.84),2.278,27.52,.085,.696,.14)
 }
 for(let k=0;k<3;k++){
  const f=(t:number)=>[.7+6.2*t,5.89-1.27*Math.sin(t*pi)-k*.088,29.2+.44*t]
  for(let i=0;i<14;i++)rod(iron,f(i/14),f((i+1)/14),.024)
 }
 box(steel,0,5.06,28,4.31,2.53,.51);box(steel,0,5.06,43,4.31,2.53,.51)
 box(steel,0,6.42,35.5,16,.4,16.2);rail(-8,27.46,16,6.53)
 for(let j=0;j<8;j++)box(iron,0,5.91,28+j*2,15,.49,.16)
 box(iron,0,3.94,27.44,4.9,.25,1.77);lamp(0,4.18,27,true,1.52)
 sign(0,5.12,27.69,4.17,1.16,'泵 房   /   PUMP','#ffe4a1',0,'#202d39')
 sign(5,3.93,27.69,4.64,4.62,'07','#eabaa0')
 sign(-5,3.79,27.68,4.62,1.19,'严禁烟火','#d9cfaf',0,'#963721')
 lamp(5,5.81,27,false);lamp(-4,3.8,32);lamp(0,4,42);lamp(2,4,37,false)
 for(const d of [32,41])for(const i of [-1,1]){
   box(0xff1100,i*4,3.32,d,.49,.14,.27)
   glow(i*4,3.32,d-.19,0xff3020,4)
 }
 cases(-2.88,32.6,2);cases(3.9,40.45,2)
 block(0x242e31,2.15,36,1.39,2.21,.87)
 for(const x of [1.49,2.81])box(steel,x,1.17,35.54,.086,2.32,.13)
 for(let i=0;i<9;i++)box(iron,2.15,.15+i*.077,35.55,1.21,.031,.056)
 for(let i=0;i<4;i++)rod(iron,[1.63+i*.32,2.16,36],[1.63+i*.32,2.96+(i%2)*.51,36],.027)
 
 for(let i=0;i<7;i++){
   const x=1.71+i*.142
   box(iron,x,.935,35.508,.103,.205,.066)
   box(i===2?0xff1100:cyan,x,.99,35.467,.051,.033,.022)
   box(yellow,x,.88,35.47,.066,.047,.055)
 }
 for(let a=0;a<2;a++)for(let j=0;j<15;j++){
    const wire=(t:number)=>[1.82+a*.52+Math.sin(t*pi*2)*.12,2.12+.63*Math.sin(t*pi),36-t*.71]
    rod(a===1?red:iron,wire(j/15),wire((j+1)/15),.024)
 }
 sign(2.15,1.942,35.53,1.13,.26,'干 扰 器    J-04')
 const screen=sign(2.15,1.43,35.52,1.01,.492,'▥  ON AIR','#ffd7ac',0,'#bb270b')
 const offline=sign(2.15,1.43,35.52,1.01,.492,'■  OFFLINE','#86e8bd',0,'#0a3332')
 const radioGlow=glow(2.15,1.44,35.36,0xff3b11,2)
 const door=new T.Group();scene.add(door)
 const panel=plate(door,paint(512,512,(c,w,h)=>{
  for(let i=0;i<32;i++){c.fillStyle='#27343a';c.fillRect(0,i*16,512,16);c.fillStyle='#151e23';c.fillRect(0,i*16,512,4)}
  c.fillStyle='#ffb032';for(let i=-1;i<13;i++){c.save();c.translate(i*49,450);c.rotate(.65);c.fillRect(0,0,22,60);c.restore()}
  c.textAlign='center';c.font='bold 58px Arial';c.fillText('海 堤   ↑',256,230)
 }),0,1.98,-42.69,4.13,4)
 panel.material.side=T.DoubleSide
 block(null,0,42.87,4,4,.3)
 const gate=walls.at(-1)
 cargo(7.74,49,blue,0,true);cargo(-8,53,rust,0,true);cargo(7.78,59,0x854035,0,true)
 cases(-3.12,48.83,2);cases(2.64,54.4,2);cases(-2.71,59.86,2)
 for(const x of [-2,2]){box(steel,x,.43,65,.29,.85,.29);glow(x,.86,65,0x24ffc3,4);box(cyan,x,.86,65,.21,.12,.21)}
 // Offshore beacon and cutter
 for(let i=0;i<7;i++)put(round,i%2?white:red,-12,1.8*i,83,2.21-i*.16,1.81,2.21-i*.16)
 put(round,iron,-12,12,83,1.89,.33,1.89);put(round,light,-12,12.9,83,1,1.4,1);glow(-12,12.8,81.91,0xffeabb,12)
 box(steel,0,-.36,72,12.2,1.84,4);box(white,-1,1,72,5.2,2,3.6)
 for(let j=-3;j<=1;j++)box(iron,j,1.39,70.15,.79,.74,.1)
 box(iron,-1,2.05,72,5.58,.22,3.8);rail(-5,70,10,.54)
 rod(steel,[0,2,72],[0,6,72],.072);box(white,0,5,72,1.74,.24,.19);glow(0,6,72,0xff2605,3)
 // sagging power lines
 for(let j=0;j<4;j++)for(let k=0;k<16;k++){
   const at=(t:any)=>[-11+22*t,8+j*.18-1.74*Math.sin(pi*t),13+3*t+j*.25]
   rod(iron,at(k/16),at((k+1)/16),.021)
 }
 const geo=new T.BufferGeometry()
 for(const [key,data] of [['position',pos],['normal',norm],['tint',color]] as any)geo.setAttribute(key,new T.Float32BufferAttribute(data,3))
 geo.setIndex(idx);scene.add(new T.Mesh(geo,solid))
 const rain=new Float32Array(4800*6),speed:any[]=[]
 for(let i=0;i<rain.length;i+=6){rain[i]=r()*40-20;rain[i+1]=r()*17;rain[i+2]=r()*44-24;speed.push(12+r()*9)}
 const drops=new T.BufferGeometry(),attr=new T.BufferAttribute(rain,3)
 drops.setAttribute('position',attr)
 const rainMat=new T.LineBasicMaterial({color:0xa6dcff,transparent:true,opacity:.19,depthWrite:false,blending:T.AdditiveBlending})
 const storm=new T.LineSegments(drops,rainMat)
 storm.frustumCulled=false;scene.add(storm)
 const coneGeo=new T.CylinderGeometry(.12,3.77,1,32,1,true)
 const shaft=new T.Mesh(coneGeo,new T.ShaderMaterial({transparent:true,blending:T.AdditiveBlending,depthWrite:false,side:T.DoubleSide,
 vertexShader:`varying float a;varying vec3 v,n;void main(){a=uv.y;vec4 q=modelViewMatrix*vec4(position,1.);v=-q.xyz;n=normalMatrix*normal;gl_Position=projectionMatrix*q;}`,
 fragmentShader:`varying float a;varying vec3 v,n;void main(){gl_FragColor=vec4(.57,.8,1., (.091+.38*a*a*a)*pow(abs(dot(normalize(v),normalize(n))),.65));}`}))
 scene.add(shaft)
 const top=V(7.76,11.95,-18.5)
 glow(top.x,top.y,-top.z,0xa3e3ff,8)
 const pool=glow(0,.3,0,0x8aceff,8,.42)
 const beacon=glow(-.9,1.12,65,0x33ffac,7)
 const steam=Array.from({length:14},(_,i)=>sprite(scene,halo,0x62ffd2,-1,0,-65,3))
 return {walls,supplies,gate,noise,halo,mirror,update(t:number,dt:number,player:any,off:any,open:any,shot:any,camera:T.PerspectiveCamera,rainScale=1){
  rainMat.opacity=Math.min(.45,Math.max(.03,.19*rainScale))
  const p=u.sweep.value;p.set(-2.1+Math.sin(t*.53)*4.6,3,-10-Math.sin(t*.77)*3.9)
  const bot=V(p.x,0,p.z)
  pool.position.copy(p);pool.position.y=.37;pool.scale.y=2.47;shaft.position.lerpVectors(top,bot,.5);shaft.scale.y=bot.distanceTo(top);shaft.quaternion.setFromUnitVectors(V(0,1,0),top.clone().sub(bot).normalize())
  u.clock.value=t;u.flash.value.copy(camera.position);u.shot.value=shot
  door.position.y=open*4;gate.h=open>.49?0:4
  screen.visible=radioGlow.visible=!off;offline.visible=off
  beacon.visible=off
  steam.forEach((s,i)=>{const a=(t*.45+i/14)%1;s.visible=off;s.position.set(-.9+a*.77+Math.cos(i*2)*a*.48,.22+a*3,-65+Math.sin(i*4)*a);s.scale.setScalar(1+4*a);s.material.opacity=.48*(1-a)})
  storm.position.set(player.x,0,-player.d)
  for(let i=0;i<rain.length;i+=6){
   let x=rain[i]=(rain[i]+20+dt*2.6)%40-20,y=rain[i+1]=(rain[i+1]+17-dt*speed[i/6])%17,z=rain[i+2],d=player.d-z
   rain[i+3]=x+.039;rain[i+4]=y-(d>27.55&&d<43.44&&y<6.4?0:.23);rain[i+5]=z+.015
   if(d>27.55&&d<43.44&&y<6.4){rain[i+3]=x;rain[i+5]=z}
  }attr.needsUpdate=true
 }}
}
