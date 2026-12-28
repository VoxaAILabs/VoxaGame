// Parametric toy parts. All stations are local to their animation pivot.
const {sin,cos,PI,abs,pow,sign}=Math, tau=2*PI
const spow=(x:number,p:number)=>sign(x)*pow(abs(x),p)
const rgb=(c:number)=>[16,8,0].map(k=>pow(((c>>k)&255)/255,2.2))
export const finishes=[
 [0xff8205,0xffbd12],[0x0755cc,0x1aabff],[0xc81047,0xff365c],[0x7641d1,0xbb8aff]
].map(pair=>pair.map(rgb))
type PaintStrip={start:number,count:number,tone:number,shade:number}
type Part={name:string,pivot:number[],p:number[],n:number[],c:number[],i:number[],strips:PaintStrip[]}
export function sculpt(id=0){
 const hero=id===0, parts:Part[]=[],dirs=[-1,1]
 let part:Part
 function node(name:string,...pivot:number[]){part={name,pivot,p:[],n:[],c:[],i:[],strips:[]};parts.push(part)}
 let bodywork=hero
 function shell(color:number|((u:number,v:number)=>number),nu:number,nv:number,point:(u:number,v:number)=>number[]){
   if(!hero){nu=Math.max(6,Math.floor(nu*.57));nv=Math.max(4,Math.floor(nv*.58))}
   let {p,n,c,i}=part,base=p.length/3
   const flat=typeof color==='number'?rgb(color):null
   const tone=color===paint?0:color===light?1:-1
   for(let j=0;j<=nv;j++) for(let h=0;h<nu;h++){
     let u=tau*h/nu,v=j/nv,e=.0002
     let a=point(u,v),s=point(u+e,v),t=point(u-e,v),l=point(u,Math.min(1,v+e)),b=point(u,Math.max(0,v-e))
     let [x,y,z]=s.map((k,r)=>k-t[r]),[X,Y,Z]=l.map((k,r)=>k-b[r])
     let N=[y*Z-z*Y,z*X-x*Z,x*Y-y*X],len=Math.hypot(...N)||1
     const shade=.78+.22*Math.min(1,v*1.9)
     if(bodywork&&tone>=0&&h===0)part.strips.push({start:p.length/3,count:nu,tone,shade})
     p.push(...a);n.push(...N.map(k=>k/len)); c.push(...(flat||rgb(typeof color==="number"?color:color(u,v))).map(k=>k*shade))
     if(j){let A=base+(j-1)*nu+h,B=base+(j-1)*nu+(h+1)%nu;i.push(A,B,A+nu,B,B+nu,A+nu)}
   }
 }
 // u=0 faces +z, v=0 bottom. Rotate x then y then z.
 function oval(col:number,x:number,y:number,z:number,w:number,h:number,d:number,rz=0,rx=0,ry=0,b=1,res=16,taper=0){
   shell(col,res,Math.ceil(res*.58),(u,v)=>{
     let a=(v-.5)*(PI-.00001),k=spow(cos(a),b)*(1-taper*sin(a))
     let X=w*k*spow(sin(u),b),Y=h*spow(sin(a),b),Z=d*k*spow(cos(u),b)
     let y1=Y*cos(rx)-Z*sin(rx),z1=Y*sin(rx)+Z*cos(rx)
     let x1=X*cos(ry)+z1*sin(ry)
     return [x+x1*cos(rz)-y1*sin(rz),y+x1*sin(rz)+y1*cos(rz),z+z1*cos(ry)-X*sin(ry)]
   })
 }
 function rim(col:number,x:number,y:number,z:number,w:number,h:number,r:number,rx=0,ry=0,axis=false,seg=28){
   shell(col,seg,10,(u,v)=>{
     let A=(w+r*cos(v*tau))*cos(u),B=(h+r*cos(v*tau))*sin(u),C=r*sin(v*tau)
     let X=axis?C:A,Z=axis?-A:C
     let Y=B*cos(rx)-Z*sin(rx),D=B*sin(rx)+Z*cos(rx)
     return [x+X*cos(ry)+D*sin(ry),y+Y,z+D*cos(ry)-X*sin(ry)]
   })
 }
 const paint=[0xff8205,0x00aeee,0xfa406b,0x73ca21][id],light=[0xffbd12,0x46edff,0xff91b5,0xd0ef21][id]
 const dark=0x26243a,coal=0x19192c, metal=0x8895b2,gold=0xffaf16,white=0xfff8da,red=0xf32329
 const fur=[0x9e7162,0xf8ecd9,0xff8835,0xf3b54a][id],mask=0x412c37,cream=0xffe6b4
 node('chassis',0,0,0)
 oval(dark,0,.31,0,1,.18,1.22,0,0,0,.42)
 oval(paint,0,.52,.03,.86,.25,1.1,0,0,0,.52)
 oval(dark,0,.65,.13,.61,.25,.66)
 oval(0x603033,0,.9,.5,.53,.45,.18,0,-.18,0,.72)
 for(let s of dirs){
   oval(paint,.85*s,.48,0,.39,.26,.55,0,.1,0,.45)
   oval(light,.87*s,.65,0,.34,.13,.49,0,.1,0,.52)
   oval(white,1.228*s,.49,0,.012,.052,.39,0,.1,0,.42)
   oval(dark,s*.76,.35,-1,.16,.13,.33,0,0,0,.65)
 }
 oval(coal,0,.32,-1.18,.98,.16,.32,0,0,0,.53,24)
 oval(paint,0,.44,-1.19,.96,.149,.32,0,0,0,.55,24)
 oval(light,0,.54,-1.16,.91,.077,.29,0,0,0,.57,24)
 oval(paint,0,.683,-.945,.649,.329,.614,0,-.33,0,.74,36)
 for(let s of dirs){
   oval(white,.27*s,.688,-.94,.051,.342,.577,0,-.33,0,.56,24)
   oval(dark,.697*s,.603,-1.22,.16,.132,.128)
   oval(0xfff884,.71*s,.62,-1.265,.128,.106,.109)
   oval(0xfffef4,.713*s,.63,-1.30,.1,.085,.091)
 }
 // Round racing medallion & raised numeral
 function badge(z:number,y:number,a:number,r:number){
   let front=z<0?-1:1
   const disc=(c:number,f:number,d:number)=>oval(c,0,y-d*sin(a)*front,z+d*cos(a)*front,r*f,r*f,.03,0,a,0,1,28)
   disc(dark,1,0);disc(white,.9,.013)
   function line(X:number,Y:number,w:number,h:number,ang:number){
     let Z=.045*front
     oval(dark,X*r*front,y+r*Y*cos(a)-Z*sin(a),z+r*Y*sin(a)+Z*cos(a),w*r,h*r,.012,0,a,0,.34,14)
   }
   if(hero){
     line(0,.39,.43,.13,0)
     shell(dark,14,10,(u,v)=>{
       const b=(v-.5)*(PI-.00001),H=spow(sin(b),.42),K=spow(cos(b),.42)
       const Y=r*(-.08+.47*H),Z=front*(.046+.014*K*spow(cos(u),.5))
       return [front*r*(.03+H*.211+.146*K*spow(sin(u),.5)),y+Y*cos(a)-Z*sin(a),z+Y*sin(a)+Z*cos(a)]
     })
   }else if(id===1)line(0,0,.151,.56,0)
   else{
     for(let h of [-1,0,1])line(0,h*.46,.401,.135,0)
     line(.29,.249,.125,.24,0);line(id===2?-.29:.29,-.22,.125,.24,0)
   }
 }
 badge(-1.486,.797,.724,.217)
 oval(coal,0,.385,1.12,1,.165,.24,0,0,0,.46)
 oval(paint,0,.54,1.08,.97,.177,.246,0,0,0,.46)
 oval(paint,0,.78,.918,.685,.32,.322,0,0,0,.61)
 oval(light,0,.952,.908,.69,.171,.31,0,0,0,.59)
 for(let s of dirs){
   oval(white,s*.3,.797,.929,.047,.331,.328,0,0,0,.47)
   oval(dark,s*.73,.59,1.252,.216,.124,.072,0,0,0,.6)
   oval(red,s*.73,.603,1.287,.183,.09,.067,0,0,0,.6)
   oval(0xff9e73,s*.73,.645,1.338,.139,.02,.014)
   oval(metal,s*.526,.432,1.334,.168,.168,.235,0,-.11,0,.8)
   rim(dark,s*.526,.465,1.511,.147,.147,.049,-.11)
   oval(coal,s*.526,.465,1.527,.14,.14,.021,0,-.11)
 }
 badge(1.26,.8,.19,.258)
 bodywork=false
 // Steering and driver
 oval(dark,0,.962,-.614,.067,.316,.073,0,.58)
 rim(coal,0,1.105,-.55,.373,.297,.058,-.55)
 oval(dark,0,1.105,-.55,.355,.062,.056)
 oval(paint,0,1.105,-.55,.118,.117,.08)
 oval([0xffa310,0x285cff,0xfb3092,0x2eba67][id],0,1.074,.066,.484,.56,.38)
 for(let s of dirs){
   oval(light,.427*s,1.135,-.12,.174,.162,.368,0,.099,-s*.16)
   oval(white,.38*s,1.17,-.383,.163,.159,.083,0,.16,-s*.15)
   oval(mask,.36*s,1.17,-.564,.143,.159,.179)
   oval(0x624244,.282*s,1.218,-.502,.084,.087,.106)
 }
 let silk=[red,0xffea43,0x4b37b1,0x13c5e1][id]
 oval(0x981e2e,0,1.406,.062,.542,.201,.474)
 oval(silk,0,1.438,.052,.609,.179,.573,.065)
 oval(silk,.367,1.445,.389,.164,.151,.165)
 node('bandanna',.367,1.445,.389)
 for(let j of [0,1]){
   let len=j?1.12:1.59
   shell((u,v)=>v>.78&&v<.84?white:silk,12,24,(u,v)=>{
     let a=.13+v*(j?.28:.48)
     return [a*v-.043*sin(u), (j?-.075:.074)*v+.066*sin(8*v)+.137*cos(u)*(.65+.35*v),len*v+.061*v*Math.cos(u*2)]
   })
 }
 if(hero){
   node('tail',-.242,1,.466)
   shell((u,v)=>Math.floor(v*6.8)%2===0?0x573c43:0xd6a078,20,42,(u,v)=>{
      let r=(.18+v*.12)*Math.sqrt(1-pow(v*.99999,6))
      return [-1.05*v+.27*v*v-r*sin(u),.10*v+.51*v*v+r*cos(u),.99*v-.25*v*v-r*sin(u)*.6-r*cos(u)*.93*v]
   })
 }
 if(id===1)oval(white,0,1.142,.756,.284,.257,.251)
 node('head',0,1.516,.04)
 oval(fur,0,.584,0,.87,.709,.716,0,0,0,.91,44,.097)
 for(let s of dirs){
   let ear=id===1?.62:id===2?.448:.352
   let x=s*(id===1?.416:.61),a=s*(id===1?-.155:-.491)
   oval(id===2?mask:id?fur:mask,x,1.065,0,.242,ear,.168,a,0,0,.78,24,.26)
   oval(id===2?fur:cream,x,1.064,-.057,.215,ear*.923,.143,a,0,0,.78,24,.26)
   oval(0xf38f7d,x,1.061,-.102,.15,ear*.69,.109,a,0,0,.78,20,.24)
   oval(cream,.458*s,.355,-.327,.40,.227,.336,.16*s,0,-s*.39,.94,24)
   if(hero){
     oval(cream,.751*s,.333,-.183,.193,.097,.21,s*.32,0,0,.85)
     oval(cream,.412*s,.674,-.461,.35,.18,.225,-s*.36,0,-s*.46,.84,24)
     oval(mask,.407*s,.493,-.494,.407,.253,.232,-s*.29,0,-s*.46,.8,32)
   }
   let ex=s*.317
   oval(0x231722,ex,.495,-.716,.124,.157,.065,0,0,-s*.26,1,24)
   oval(0x77402b,ex,.438,-.730,.099,.083,.036)
   oval(0x1e1320,ex,.523,-.744,.094,.119,.057)
   oval(0xffffff,ex-.037,.574,-.797,.04,.043,.014)
   oval(0xffefcd,ex+.038,.465,-.791,.018,.019,.012)
   oval(0xff9277,.564*s,.307,-.652,.092,.044,.028,.064*s,0,-s*.436)
 }
 if(id===3)oval(0xc57233,.38,.55,.54,.304,.274,.122)
 oval(cream,0,.321,-.609,.432,.262,.17,0,0,0,1,28)
 oval(0x592635,0,.245,-.769,.119,.098,.02)
 oval(0xfd6d70,0,.205,-.782,.078,.049,.014)
 for(let s of dirs)oval(0xffefd1,.111*s,.324,-.721,.179,.112,.104)
 oval(0x352430,0,.403,-.818,.108,.074,.067,0,0,0,.86,24,-.29)
 oval(0x977771,-.027,.437,-.875,.032,.013,.009)
 if(hero){
   oval(0x552d26,0,.847,.036,.875,.132,.68,0,.08,0,.43,48)
   oval(0x8f5034,0,.847,.036,.881,.091,.687,0,.08,0,.39,48)
   oval(gold,0,.906,.718,.167,.125,.037,0,0,0,.36)
   oval(0x61342b,0,.906,.743,.117,.076,.029,0,0,0,.28)
   oval(gold,0,.906,.768,.021,.108,.016)
   oval(gold,0,1.02,-.72,.17,.063,.046)
   for(let s of dirs){
     let x=s*.343,a=.448,b=-s*.295
     oval(gold,s*.725,.854,-.417,.106,.143,.108)
     oval(white,s*.782,.857,-.49,.041,.04,.04)
     rim(0x4e2b2c,x,.974,-.603,.298,.255,.087,a,b)
     rim(gold,x,1.006,-.649,.281,.238,.067,a,b)
     oval(0x123150,x,1.018,-.664,.282,.244,.109,0,a,b,1,32)
     oval(0x008fc6,x,1.029,-.68,.247,.216,.114,0,a,b,1,28)
     oval(0x47e7ff,x+s*.045,1.158,-.737,.181,.074,.039,.11,0,b)
     oval(0xfffdf5,x-.046+s*.044,1.171,-.776,.064,.029,.026,.45,0,b)
   }
 }
 bodywork=hero
 for(let s of dirs)for(let f of dirs){
   let R=f<0?.348:.421
   node('wheel_'+(f<0?'f':'r')+(s<0?'l':'r'),s*.972,R,f*.844)
   shell(0x2e2b3d,40,20,(u,v)=>{let a=(v-.5)*(PI-.0001),r=R*spow(cos(a),.40);return [.248*spow(sin(a),.40),-r*sin(u),r*cos(u)]})
   if(hero){
     for(let k of [-1,0,1])rim(0x161629,k*.098,0,0,R-.007,R-.007,.011,0,0,true,40)
   }
   rim(0x0e1322,s*.223,0,0,R*.67,R*.67,.045,0,0,true)
   rim(light,s*.26,0,0,R*.59,R*.59,.031,0,0,true)
   oval(dark,s*.242,0,0,.031,R*.547,R*.547)
   for(let k=0;k<5;k++){
     let u=k*tau/5
     oval(paint,s*.274,cos(u)*R*.273,sin(u)*R*.273,.029,R*.293,.04,0,u,0,.68,10)
   }
   oval(metal,s*.297,0,0,.046,.096,.096)
   oval(dark,s*.341,0,0,.014,.051,.051)
 }
 return parts
}
