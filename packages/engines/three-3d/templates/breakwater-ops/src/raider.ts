import * as T from 'three'
import {V,pi} from './visual'

// Local metres, Y up, soldiers face +Z. A rigid section has one packed vertex
// stream, including the response of the suit, enamel, machined edges and glass.
type XYZ=[number,number,number]
type Profile=[number,number,number?,number?,number?,number?]
type Finish=[number,number,number,number?]
type Part={name:string,parent:string,t:XYZ,pos:number[],rgb:number[],idx:number[],surface:number[]}
export function raider(team=0,style=0){
 const blue=team===1,night=team===0,scout=style===1,heavy=style===2
 const parts:Part[]=[]
 let p:Part,frame=new T.Matrix4()
 const suit:Finish=[night?0x515755:0x283449,.05,.85]
 const knit:Finish=[night?0x757969:0x43536a,.06,.83]
 const black:Finish=[0x121925,.12,.58],rubber:Finish=[0x222635,.05,.84]
 const steel:Finish=[0x627186,.66,.39],alloy:Finish=[0xb5cbd5,.7,.3],gun:Finish=[0x2e3a4b,.56,.34]
 const paint:Finish=[night?0x626a65:blue?0x009aca:0xe2222e,.27,.32]
 const bright:Finish=[night?0x989174:blue?0x00ceff:0xff4132,.29,.29]
 const white:Finish=[night?0x9e998a:0xe5eeeb,.25,.39]
 const gold:Finish=[0xff9222,.56,.3]
 const signal:Finish=[night?0xff7b26:blue?(scout?0xd0ff22:0x4bffff):0xffad18,.1,.3,night?.3:1.4]
 const visor:Finish=[blue?0x057db1:0xde4f06,.72,.13,-1]
 const armor=scout?white:paint,trim=scout?bright:white
 const v=V(),color=new T.Color()
 function bone(name:string,t:XYZ,parent=''){
  p={name,t,parent,pos:[],rgb:[],idx:[],surface:[]};parts.push(p)
 }
 function vert(m:Finish,x:number,y:number,z:number,lit=1){
  v.set(x,y,z).applyMatrix4(frame)
  p.pos.push(v.x,v.y,v.z);color.setHex(m[0])
  p.rgb.push(color.r*lit,color.g*lit,color.b*lit);p.surface.push(m[1],m[2],m[3]||0)
 }
 // Tapered cross-sections. Split end caps so flat surfaces catch a clean bevel.
 function loft(m:Finish,rows:Profile[],power=2,n=12){
  const b=p.pos.length/3
  const f=(a:number)=>Math.sign(a)*Math.abs(a)**(2/power)
  for(let i=0;i<rows.length;i++){
   const [y,w,d=w,x=0,z=0,ao=1]=rows[i]
   for(let j=0;j<n;j++){
    const t=pi*2*(j+.5)/n,a=b+i*n+j,l=b+i*n+(j+1)%n
    vert(m,x+w*f(Math.cos(t)),y,z+d*f(Math.sin(t)),ao)
    if(i)p.idx.push(a-n,a,l-n,a,l,l-n)
   }
  }
  for(const i of [0,rows.length-1]){
   const start=p.pos.length/3
   for(let j=0;j<n;j++){
    const a=b+i*n+j
    for(let k=0;k<3;k++){p.pos.push(p.pos[a*3+k]);p.rgb.push(p.rgb[a*3+k]);p.surface.push(p.surface[a*3+k])}
    if(j>1)p.idx.push(start,start+j-(i?0:1),start+j-(i?1:0))
   }
  }
 }
 function local(offset:XYZ,rotation:T.Quaternion,draw:()=>void){
  const save=frame
  frame=frame.clone().multiply(new T.Matrix4().makeRotationFromQuaternion(rotation).setPosition(...offset))
  draw();frame=save
 }
 function rotate(offset:XYZ,rx:number,ry:number,rz:number,draw:()=>void){
   local(offset,new T.Quaternion().setFromEuler(new T.Euler(rx,ry,rz,'YXZ')),draw)
 }
 function plate(m:Finish,x:number,y:number,z:number,w:number,h:number,d:number,k=5){
  const h2=h/2,b=Math.min(.009,h*.2,d*.18,w*.18)
  loft(m,[[y-h2,w*.43,d*.435,x,z,.55],[y-h2+b,w*.5,d*.5,x,z,.84],[y+h2-b,w*.5,d*.5,x,z],[y+h2,w*.439,d*.438,x,z,1.25]],k,8)
 }
 function rod(m:Finish,a:XYZ,b:XYZ,r:number,R=r,n=8){
   const axis=V(...b).sub(V(...a)),l=axis.length()
   local(a,new T.Quaternion().setFromUnitVectors(V(0,1,0),axis.normalize()),()=>loft(m,[[0,r],[l,R]],2,n))
 }
 function disc(m:Finish,x:number,y:number,z:number,r:number,depth=.009,side=1,n=12){
    rod(m,[x,y,z],[x,y,z+side*depth],r,r*.94,n)
 }
 function patch(m:Finish,x:number,y:number,z:number,w:number,h:number,d:number,angle:number){
    rotate([x,y,z],0,0,angle,()=>plate(m,0,0,0,w,h,d))
 }
 function cable(m:Finish,pts:XYZ[],r:number){
  const path=new T.CatmullRomCurve3(pts.map(x=>V(...x)))
  const steps=9,axes=path.computeFrenetFrames(steps,false),b=p.pos.length/3
  for(let i=0;i<=steps;i++){
   const pos=path.getPointAt(i/steps)
   for(let j=0;j<6;j++){
    const v=pos.clone().addScaledVector(axes.normals[i],r*Math.cos(j*pi/3)).addScaledVector(axes.binormals[i],r*Math.sin(j*pi/3))
    vert(m,v.x,v.y,v.z,.9)
    const a=b+i*6+j,l=b+i*6+(j+1)%6
    if(i)p.idx.push(a-6,l-6,a,a,l-6,l)
   }
  }
 }
 function axis(a:XYZ,b:XYZ,draw:(length:number)=>void){
  const dir=V(...b).sub(V(...a)),size=dir.length()
  local(a,new T.Quaternion().setFromUnitVectors(V(0,1,0),dir.normalize()),()=>draw(size))
 }
 function band(m:Finish,y:number,r:number,h:number,depth=r,x=0,z=0){
  loft(m,[[y-h/2,r*.94,depth*.94,x,z,.7],[y-h*.37,r,depth,x,z],[y+h*.37,r,depth,x,z],[y+h/2,r*.95,depth*.95,x,z,1.25]],2.7)
 }
 bone('Core',[0,.867,0])
 loft(suit,[[-.087,.112,.08],[0,.16,.109],[.115,.148,.109]],2.65)
 band(black,.072,.179,.079,.138)
 band(steel,.092,.181,.014,.139)
 plate(gun,0,.071,.144,.114,.071,.025)
 plate(alloy,0,.071,.161,.071,.034,.009)
 for(const i of [-1,1]){
   rotate([i*.121,.058,-.114],0,-i*.61,0,()=>{
    plate(black,0,0,0,.112,.122,.069)
    plate(knit,0,.015,-.032,.11,.067,.019)
    plate(steel,0,-.011,-.046,.033,.031,.011)
   })
   bone('Hip'+(i+1),[i*.099,0,0],'Core')
   loft(suit,[[-.419,.067,.063,0,.013],[-.348,.079,.073,0,.015],[-.286,.088,.084,0,.012],[-.221,.081,.097,0,.003],[-.151,.106,.112,0,0],[-.078,.11,.114,0,-.007],[.022,.091,.094],[.055,.072,.07,0,0,.4]],2.32)
   band(black,-.146,.107,.044,.114)
   band(gun,-.278,.088,.036,.099)
   rotate([i*.055,-.195,.049],.04,i*.65,i*.06,()=>{
    loft(black,[[-.128,.04,.022],[-.094,.072,.049],[.064,.086,.052],[.12,.066,.046]],3.6)
    loft(armor,[[-.119,.031,.024,0,.013],[-.072,.07,.04,0,.022],[.072,.081,.041,0,.021],[.101,.067,.029,0,.015]],3.14)
    patch(trim,0,.039,.063,.126,.019,.009,i*.19)
    plate(gun,0,-.06,.062,.08,.02,.009)
    plate(night?gold:signal,0,-.06,.068,.046,.008,.005)
   })
   plate(gun,i*.095,-.171,-.043,.069,.159,.108)
   plate(steel,i*.096,-.137,-.094,.063,.048,.021)
   band(black,-.362,.083,.056,.079,0,.014)
   bone('Knee'+(i+1),[0,-.404,.014],'Hip'+(i+1))
   loft(knit,[[-.415,.05,.062,0,-.015],[-.305,.057,.064,0,-.02],[-.19,.076,.092,0,-.026],[-.139,.078,.086,0,-.021],[-.069,.065,.064],[0,.076,.071],[.051,.055,.058]],2.21)
   loft(black,[[-.106,.056,.032,0,.049],[-.028,.085,.059,0,.05],[.047,.078,.052,0,.048],[.086,.048,.029,0,.029]],3.22)
   loft(paint,[[-.075,.033,.031,0,.072],[-.026,.072,.048,0,.073],[.017,.078,.051,0,.068],[.062,.058,.038,0,.053]],3.82)
   patch(white,0,.008,.117,.098,.017,.009,i*.18)
   loft(gun,[[-.342,.049,.027,0,.024],[-.164,.069,.047,0,.045],[-.092,.062,.038,0,.044]],3.2)
   plate(armor,.003,-.201,.077,.075,.154,.023)
   for(let j=0;j<3;j++)plate(black,0,-.147-j*.022,.089,.052,.011,.007)
   band(black,-.285,.068,.065,.082,0,-.012)
   band(steel,-.259,.069,.016,.084,0,-.012)
   rotate([0,-.199,-.104],-.16,0,0,()=>{
    plate(gun,0,0,0,.102,.142,.042)
    plate(paint,0,.006,-.019,.088,.073,.023)
    plate(signal,0,.017,-.033,.048,.012,.006)
    plate(trim,0,-.018,-.031,.065,.019,.009)
   })
   bone('Boot'+(i+1),[0,-.393,-.012],'Knee'+(i+1))
   loft(black,[[-.078,.068,.145,0,.052],[-.056,.076,.149,0,.053],[-.026,.072,.14,0,.051],[.012,.066,.096,0,.006],[.088,.055,.067,0,-.005]],3)
   plate(rubber,0,-.079,.051,.151,.036,.299,3.1)
   plate(steel,0,-.041,.153,.143,.049,.089,3.2)
   plate(paint,0,-.024,-.089,.122,.07,.03)
   plate(signal,0,-.02,-.107,.058,.012,.007)
   for(let j=0;j<3;j++)plate(gun,0,.014+j*.019,.097-j*.012,.119,.013,.028)
 }
 bone('Spine',[0,.075,0],'Core')
 loft(suit,[[.01,.137,.091],[.116,.142,.102],[.206,.156,.112],[.33,.209,.128],[.418,.218,.117],[.46,.174,.105],[.507,.075,.076]],2.65,16)
 for(let j=0;j<3;j++){
  const y=.072+j*.055
  loft(j===2?gun:rubber,[[y-.014,.137+j*.006,.099,0,.008,.59],[y+.021,.153+j*.009,.117,0,.005],[y+.03,.146+j*.009,.106]],3)
  for(let i of [-1,1])patch(steel,i*.063,y+.013,.121,.096,.015,.012,i*.18)
 }
 loft(black,[[.163,.097,.062,0,.047],[.23,.182,.114,0,.019],[.39,.209,.137,0,.014],[.451,.186,.114],[.487,.105,.072]],3.15)
 for(const i of [-1,1]){
  const width=heavy?1.06:1
  rotate([i*.099,.327,.109],-.11,i*.32,i*-.12,()=>{
   loft(armor,[[-.122,.035,.018,-i*.04,.011],[-.06,.082*width,.036,0,.017],[.055,.101*width,.047,0,.022],[.102,.081,.034,0,.004],[.125,.052,.024,0,-.006]],3.65)
   patch(white,0,.044,.068,.136,.024,.008,-i*.16)
   for(let j=0;j<3;j++)patch(black,i*(.042-.025*j),-.02,.064,.011,.047,.01,i*.47)
  })
  for(let j=0;j<2;j++){
   rotate([i*(.117+.039*j),.142,.085-.032*j],-.16,i*.8,0,()=>{
    plate(gun,0,0,0,.055,.161,.069)
    plate(knit,0,-.016,.019,.058,.128,.058)
    plate(black,0,.012,.045,.059,.022,.012)
    plate(steel,0,.017,.052,.026,.018,.009)
   })
  }
 }
 plate(gun,0,.34,.151,.067,.155,.043)
 plate(black,0,.369,.174,.049,.072,.014)
 plate(signal,0,.376,.184,.032,.017,.008)
 band(black,.49,.108,.077,.101)
 band(steel,.505,.114,.017,.107)
 // Flight harness. Each pack has vented nacelles, luminous thrusters and an
 // asymmetrical radio loom that follows the spine during recoil.
 loft(black,[[.071,.106,.058,0,-.127],[.156,.158,.075,0,-.156],[.376,.157,.083,0,-.149],[.47,.108,.064,0,-.122]],3.53)
 loft(armor,[[.119,.053,.03,0,-.219],[.201,.104,.04,0,-.232],[.382,.12,.046,0,-.222],[.443,.084,.033,0,-.192]],3.21)
 for(const i of [-1,1]){
   patch(trim,.053*i,.355,-.273,.118,.029,.01,-i*.55)
   patch(black,.046*i,.317,-.274,.105,.019,.009,-i*.54)
   cable(steel,[[i*.073,.171,-.231],[i*.095,.122,-.255],[i*.144,.128,-.254],[i*.165,.211,-.231]],.012)
   const top=scout?.566:heavy?.5:.53
   rotate([i*.152,.29,-.192],-.24,0,-i*(scout?.24:.14),()=>{
    const r=heavy?.073:.057
    band(gun,0,r,.357,r*1.18)
    loft(paint,[[-.096,r,.061],[-.041,r*1.15,.083],[.103,r*1.14,.074],[top-.29,r*.68,.049]],3)
    plate(black,0,.039,-.078,.079,.136,.029)
    for(let j=0;j<3;j++)patch(j===0?signal:steel,0,.075-.033*j,-.094,.053,.017,.009,i*.26)
    band(white,.127,r*1.09,.028,.073)
    band(alloy,-.106,r*1.06,.032,r*1.19)
    band(black,-.149,r*.97,.068,r*1.11)
    band(signal,-.17,r*.975,.013,r*1.115)
    band(steel,-.197,r*1.12,.037,r*1.16)
    if(scout)loft(bright,[[.141,.036,.041],[.238,.029,.03,0,-.027],[.339,.007,.018,i*.024,-.091]],3.1)
   })
 }
 if(!scout){
  rod(black,[-.172,.415,-.184],[-.214,.736,-.24],.009,.005)
  rod(signal,[-.214,.736,-.24],[-.216,.754,-.243],.006)
 }
 disc(gun,0,.236,-.267,.083,.016,-1)
 disc(steel,0,.236,-.284,.068,.012,-1)
 disc(black,0,.236,-.296,.053,.013,-1)
 disc(signal,0,.236,-.309,.039,.004,-1)
 disc(gun,0,.236,-.314,.024,.004,-1,6)
 // A common shoulder pivot keeps both grips and the stock registered.
 bone('Aim',[0,.402,.012],'Spine')
 const barrel=.094
 for(const i of [-1,1]){
  const strong=i===1
  const elbow:XYZ=strong?[.305,-.247,.139]:[-.188,-.186,.211]
  const hand:XYZ=strong?[barrel+.019,-.098,.334]:[barrel-.027,-.061,.531]
  axis([i*.189,0,0],elbow,l=>{
   loft(suit,[[0,.068],[l*.18,.09],[l*.42,.087],[l*.67,.069],[l*.84,.076],[l,.061]],2.35)
   band(black,l*.64,.079,.043)
   band(bright,l*.61,.08,.012)
  })
  rotate([i*.23,-.011,.01],.1,0,-i*.39,()=>{
   const w=heavy?.121:.101
   loft(gun,[[-.114,.082,.084],[-.046,w,.112],[.029,w,.119],[.096,.061,.079]],2.75)
   loft(armor,[[-.068,w,.117,i*.022,0,.72],[-.028,w*1.12,.127,i*.013],[.04,w,.124],[.095,.081,.101,-i*.021],[.116,.044,.059,-i*.021]],2.66,16)
   band(trim,-.053,w*1.079,.026,.126,i*.02)
   band(black,-.082,w*.998,.019,.107,i*.021)
   for(const k of [-1,1]){
    patch(gun,.006*i,.016,k*.121,.11,.088,.016,i*.18)
    patch(paint,.006*i,.016,k*.127,.095,.076,.014,i*.18)
    patch(steel,.011*i,.075,k*.107,.066,.018,.014,i*.19)
   }
   for(let k of [-1,1])for(let j=0;j<3;j++)
     patch(k===1?bright:white,i*(j-1)*.026,.016,k*.136,.015,.046,.009,i*.32)
   rotate([i*(w+.016),.008,0],0,i*pi/2,0,()=>{
    disc(gun,0,0,0,.052,.009)
    disc(steel,0,0,.009,.04,.007)
    disc(signal,0,0,.016,.023,.005,1,6)
   })
  })
  axis(elbow,hand,l=>{
   loft(knit,[[-.055,.039],[0,.074],[l*.21,.081],[l*.44,.076],[l*.69,.057],[l*.9,.052],[l,.043]],2.29)
   band(gun,.016,.077,.067,.082)
   band(armor,l*.397,.079,l*.35,.083)
   band(white,l*.56,.076,.023)
   band(black,l*.745,.063,.057)
   band(steel,l*.781,.064,.012)
   band(bright,l*.85,.058,.028)
   rotate([i*.062,l*.404,0],0,i*pi*.5,0,()=>{
    plate(gun,0,0,.008,.102,l*.456,.036,3.6)
    plate(trim,0,0,.024,.084,l*.439,.017,3.1)
    plate(black,0,0,.03,.064,l*.32,.017,3.2)
    for(let j=0;j<4;j++)patch(j<2?steel:signal,0,(j-1.5)*l*.067,.041,.044,.009,.005,i*.26)
   })
   for(let j=0;j<3;j++)band(rubber,.023+j*.014,.079,.007,.083)
  })
  plate(black,...hand,.094,.092,.104,2.52)
  for(let j=0;j<4;j++){
   if(strong)plate(knit,barrel,-.068-.017*j,.353,.063,.016,.036,2.5)
   else plate(knit,barrel+.022,-.051,.491+j*.022,.032,.046,.019,2.3)
  }
 }
 rotate([barrel,0,0],0,0,0,()=>{
   plate(rubber,0,-.036,.118,.075,.113,.221)
   plate(gun,0,-.009,.315,.079,.094,.271)
   plate(black,0,.033,.375,.073,.029,.39)
   plate(armor,0,-.008,.544,.084,.077,.248)
   plate(black,0,-.004,.541,.087,.027,.212)
   plate(signal,0,-.004,.543,.089,.008,.156)
   plate(gun,0,.061,.307,.067,.066,.096,3)
   disc(black,0,.061,.35,.03,.017)
   disc(signal,0,.061,.368,.019)
   plate(black,0,-.093,.319,.044,.117,.059)
   rotate([0,-.111,.431],-.189,0,0,()=>{
    plate(gun,0,0,0,.056,.156,.084)
    plate(armor,0,-.047,0,.059,.031,.088)
   })
   for(let j=0;j<9;j++)plate(steel,0,.04,.442+.023*j,.056,.018,.014)
   disc(gun,0,0,.656,.024,.168)
   disc(steel,0,0,.659,.035,.038)
   disc(black,0,0,.759,.035,.092)
   disc(trim,0,0,.787,.036,.014)
   disc(steel,0,0,.846,.034,.012)
   disc(black,0,0,.859,.023,.005)
 })
 bone('Head',[.018,.493,.051],'Spine')
 loft(black,[[-.01,.06,.065],[.067,.087,.11,0,.024],[.15,.113,.121,0,.022],[.214,.11,.121,0,.019],[.273,.067,.08,0,.015]],2.29,16)
 loft(armor,[[.145,.106,.118,0,.009,.4],[.179,.122,.146,0,.022],[.223,.121,.147,0,.013],[.264,.107,.134,0,.009],[.284,.083,.108],[.304,.035,.059]],2.48,20)
 // Wraparound iridium lens with a recessed seal and an undercut brow.
 function lens(m:Finish,r:number,up:number,down:number){
   const b=p.pos.length/3,n=20
   for(let i=0;i<=n;i++){
    const t=i/n*2-1,a=t*1.39
    const bottom=down+.033*t*t-.012*Math.exp(-Math.abs(t)*4)
    for(let j=0;j<5;j++){
     const f=j*.25
     const h=bottom+(up-.014*t*t-bottom)*f
     const bulge=Math.sin(f*pi)*.009
     vert(m,(r+bulge)*.81*Math.sin(a),h,.027+(r+bulge)*Math.cos(a),.61+f*.67)
     const k=b+i*5+j
     if(i&&j)p.idx.push(k-6,k-1,k,k-6,k,k-5)
    }
   }
 }
 lens(black,.149,.209,.086)
 lens(visor,.155,.198,.099)
 for(const i of [-1,1]){
  rotate([i*.054,.212,.165],.07,i*.34,-.103*i,()=>{
   plate(gun,0,0,0,.119,.021,.034)
   plate(bright,0,.015,0,.108,.02,.03)
  })
  rotate([i*.077,.085,.12],-.25,i*.62,.24*i,()=>{
   plate(trim,0,0,0,.062,.09,.049,3)
   patch(black,0,.005,.025,.041,.019,.007,i*.33)
   plate(signal,0,-.021,.024,.016,.01,.007)
  })
  rotate([i*.111,.153,.004],.13,i*pi/2,.08*i,()=>{
    disc(black,0,0,0,.069,.036)
    disc(steel,0,0,.032,.057,.014)
    disc(paint,0,0,.047,.048)
    disc(gun,0,0,.056,.032,.01,1,6)
    disc(signal,0,0,.066,.016,.007)
  })
  rotate([i*.061,.178,-.107],0,-i*.38,0,()=>{
    plate(gun,0,0,0,.108,.044,.046)
    plate(signal,0,.004,-.026,.077,.015,.008)
  })
  if(scout)loft(bright,[[.17,.021,.061,i*.114,0],[.247,.023,.045,i*.135,-.025],[.354,.009,.032,i*.153,-.135],[.391,.003,.009,i*.165,-.174]],3)
  else if(heavy)plate(gun,i*.1,.231,-.052,.053,.117,.167,3)
  else patch(white,i*.069,.259,.112,.022,.092,.025,i*.56)
 }
 loft(gun,[[.006,.031,.03,0,.097],[.044,.068,.038,0,.113],[.073,.072,.04,0,.114],[.117,.033,.028,0,.132]],3.53)
 for(let i=0;i<3;i++)plate(steel,0,.036+i*.018,.152+i*.002,.078-i*.012,.009,.007)
 plate(black,0,.093,.161,.04,.029,.013)
 plate(signal,0,.095,.168,.021,.006,.005)
 if(heavy)loft(paint,[[.256,.036,.126,0,.01],[.306,.041,.099,0,-.031],[.332,.026,.081,0,-.041]],4)
 else if(!scout)plate(gun,-.082,.259,-.059,.066,.046,.116)
 return parts
}

// Packed fabric and hard-surface parameters let a whole joint share a single
// physical shader. Detail is sampled in bind space so it moves with the armour.
export function operatorMaterial(){
 const m=new T.MeshStandardMaterial({vertexColors:true,metalness:1,roughness:1,envMapIntensity:.89})
 m.onBeforeCompile=shader=>{
  const vary='varying vec3 finishInfo; varying vec3 panelPos;\n'
  shader.vertexShader=vary+'attribute vec3 surface;\n'+shader.vertexShader.replace('#include <begin_vertex>',`
    #include <begin_vertex>
    finishInfo=surface;
    panelPos=position;
  `)
  shader.fragmentShader=vary+shader.fragmentShader
    .replace('#include <roughnessmap_fragment>',`
     #include <roughnessmap_fragment>
     vec2 panelUV=panelPos.xy+panelPos.z*vec2(.63,.27);
     float weave=sin(panelUV.x*1410.)*cos(panelUV.y*1130.);
     float closeView=1.-smoothstep(.001,.006,length(fwidth(panelUV)));
     float polish=0.5+.5*sin(65.*panelUV.y+sin(panelUV.x*72.)*1.6);
     roughnessFactor=clamp(finishInfo.y+closeView*weave*.035+(polish-.5)*.09,.11,.96);
     diffuseColor.rgb*=1.+closeView*weave*.18*step(.6,finishInfo.y);
    `)
    .replace('#include <metalnessmap_fragment>',`
     #include <metalnessmap_fragment>
     metalnessFactor=finishInfo.x;
    `)
    .replace('#include <opaque_fragment>',`
     float edge=pow(1.-clamp(dot(normal,normalize(vViewPosition)),0.,1.),3.);
     vec3 env=reflect(-normalize(vViewPosition),normal);
     float sideLight=clamp(normal.x*.5+normal.y*.35+.65,.0,1.);
     outgoingLight*=.74+.26*smoothstep(-.35,.78,normal.y);
     outgoingLight+=diffuseColor.rgb*(.12+max(0.,finishInfo.z));
     outgoingLight+=mix(vec3(.078,.18,.32),vec3(.56,.82,1.),sideLight)*edge*.56;
     if(finishInfo.z<-.5){
       float f=smoothstep(-.3,.25,env.y);
       vec3 lens=diffuseColor.rgb;
       outgoingLight=outgoingLight*.26+lens*(.28+f*1.57)+vec3(.025,.05,.13)*(1.-f);
       outgoingLight+=vec3(1.,.95,.76)*(.74*exp(-80.*abs(env.y-.29))+pow(max(0.,dot(env,normalize(vec3(-.36,.52,.75)))),58.));
     }
     #include <opaque_fragment>`)
 }
 return m
}
