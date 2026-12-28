import * as T from 'three'
import {pos,heading,bend,length,gate} from './race'
const {PI,cos,sin,abs}=Math,D=[-1,1],tau=PI*2
export function canvasTexture(w:number,h:number,fn:(c:CanvasRenderingContext2D)=>void){
 const el=document.createElement('canvas');el.width=w;el.height=h
 fn(el.getContext('2d')!)
 let tex=new T.CanvasTexture(el);tex.colorSpace=T.SRGBColorSpace;tex.anisotropy=4;return tex
}
export function meshData(p:number[],n:number[],c:number[],i:number[]){
 const g=new T.BufferGeometry()
 for(let [k,a] of [['position',p],['normal',n],['color',c]] as const)g.setAttribute(k,new T.Float32BufferAttribute(a,3))
 g.setIndex(i)
 return g
}
export function coast(scene:T.Scene,title:string){
 const gateSet=new T.Group();scene.add(gateSet)
 let seed=2323
 function rand(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296}
 const white=0xfff6dd,red=0xf63830,teal=0x018e91,blue=0x2764aa,dark=0x293653,gold=0xffaf05,wood=0xb04f27
 // One stationary mesh for each neighborhood. Bake local shape transforms and ground shading.
 const geo=new Map<string,T.BufferGeometry>()
 const mat=new T.MeshLambertMaterial({vertexColors:true})
 let p:number[]=[],n:number[]=[],c:number[]=[],i:number[]=[],origin=new T.Matrix4()
 const mills:T.Group[]=[]
 const frame=(x=0,y=0,z=0,a=0)=>origin.makeRotationY(a).setPosition(x,y,z)
 function place(s:number,x=0,y=0,a=0){
   let v=pos(s,x,y);frame(v.x,v.y,v.z,heading(s)+a)
 }
 function add(g:T.BufferGeometry,col:number,x:number,y:number,z:number,w:number,h:number,d:number,rz=0,rx=0,ry=0){
   const M=new T.Matrix4().makeRotationFromEuler(new T.Euler(rx,ry,rz,'YXZ')).scale(new T.Vector3(w,h,d)).setPosition(x,y,z).premultiply(origin)
   let N=new T.Matrix3().getNormalMatrix(M),v=new T.Vector3(),color=new T.Color(col)
   const start=p.length/3,P=g.getAttribute('position'),norm=g.getAttribute('normal')
   for(let j=0;j<P.count;j++){
     v.fromBufferAttribute(P,j).applyMatrix4(M);p.push(v.x,v.y,v.z)
     v.fromBufferAttribute(norm,j).applyNormalMatrix(N);n.push(v.x,v.y,v.z)
     let ao=.88+.12*Math.max(-1,Math.min(1,P.getY(j)*2))
     c.push(color.r*ao,color.g*ao,color.b*ao)
   }
   if(g.index)for(let j=0;j<g.index.count;j++)i.push(start+g.index.getX(j))
   else for(let j=0;j<P.count;j++)i.push(start+j)
 }
 const cube=new T.BoxGeometry(),globe=new T.SphereGeometry(1,9,6),smooth=new T.SphereGeometry(1,20,12)
 function box(col:number,x:number,y:number,z:number,w:number,h:number,d:number,rz=0,rx=0,ry=0){add(cube,col,x,y,z,w,h,d,rz,rx,ry)}
 function ball(col:number,x:number,y:number,z:number,w:number,h=w,d=w,rz=0,hi=false){add(hi?smooth:globe,col,x,y,z,w,h,d,rz)}
 function cyl(col:number,x:number,y:number,z:number,r:number,h:number,t=1,rz=0,rx=0,sides=12){
   let k=t+':'+sides
   if(!geo.has(k))geo.set(k,new T.CylinderGeometry(t,1,1,sides))
   add(geo.get(k)!,col,x,y,z,r,h,r,rz,rx)
 }
 function flush(parent:T.Object3D=scene,shadows=true){
   if(!p.length)return
   let m=new T.Mesh(meshData(p,n,c,i),mat)
   m.castShadow=shadows;m.receiveShadow=shadows;parent.add(m);p=[];n=[];c=[];i=[]
 }
 scene.fog=new T.Fog(0xa4e2fc,34,192)
 const sky=new T.SphereGeometry(390,48,48),sc=[]
 for(let j=0;j<sky.attributes.position.count;j++){
   let y=sky.attributes.position.getY(j)/390
   sc.push(...new T.Color(0xfff9ce).lerp(new T.Color(0x45d0ff),Math.min(1,Math.max(0,y*5+.22))).lerp(new T.Color(0x0062dc),Math.max(0,Math.min(1,(y-.05)*1.9))).toArray())
 }
 sky.setAttribute('color',new T.Float32BufferAttribute(sc,3))
 const skybox=new T.Mesh(sky,new T.MeshBasicMaterial({side:T.BackSide,vertexColors:true,fog:false}));scene.add(skybox)
 const seaMap=canvasTexture(512,512,g=>{
   g.fillStyle='#16c6d7';g.fillRect(0,0,512,512)
   for(let j=0;j<460;j++){
     g.fillStyle=['#ecffffab','#b0fff990','#0794ce84','#ffffff39'][j%4]
     g.beginPath();g.ellipse(rand()*512,rand()*512,2+rand()*22,rand()*1.9,0,0,tau);g.fill()
   }
 })
 seaMap.wrapS=seaMap.wrapT=T.RepeatWrapping;seaMap.repeat.set(22,22)
 const sea=new T.Mesh(new T.PlaneGeometry(650,650),new T.MeshBasicMaterial({map:seaMap}))
 sea.rotation.x=-PI/2;sea.position.set(76,-1.45,0);scene.add(sea)
 // White clouds around the bay
 for(let j=0;j<34;j++){
   let a=j*tau/34
   frame(135*sin(a),16+rand()*41,135*cos(a),a)
   for(let u=-2;u<=2;u++)ball(0xdaf8ff,u*6,rand()*3,0,7+rand()*4,3+(2-abs(u))*rand()*4,6)
 }
 flush(scene,false)
 const clouds=scene.children.at(-1) as T.Mesh
 clouds.material=new T.MeshLambertMaterial({color:0xf5fbff,fog:false,emissive:0xabbdda})
 for(let j=0;j<39;j++){
   let a=j*tau/39
   frame(75+206*sin(a),-4,176*cos(a),a)
   ball(0x36b7b9,0,-6,0,17+rand()*20,13+rand()*18,21)
   ball(0x64cc94,2,-3,-6,12,12,11)
 }
 flush(scene,false)
 // Gravel flecks, edge stripes, dashed grid markings and curbs follow the arc length.
 let asphalt=canvasTexture(512,512,g=>{
   g.fillStyle='#8885a0';g.fillRect(0,0,512,512)
   for(let j=0;j<29000;j++){
     g.fillStyle=j%2?'#ffe6e417':'#3d3c620f'
     g.fillRect(rand()*512,rand()*512,rand()*3,rand()*2)
   }
   for(let j of [0,434]){
     g.fillStyle='#34305527';g.fillRect(j,0,78,512)
   }
 })
 asphalt.wrapS=asphalt.wrapT=T.RepeatWrapping
 function ribbon(a:number,b:number,y:number,col:number,col2?:number,tex?:T.Texture,dy=0,dashed=false){
   let uv:number[]=[],L= Math.ceil(length/4)*4
   for(let j=0;j<L;j++){
     if(dashed&&j%8>2)continue
     let base=p.length/3
     let color=new T.Color(col2&&j%4>1?col2:col)
     for(let t of [j,j+1])for(let x of [a,b]){
       let point=pos(t*length/L,x,y+(x===b?dy:0))
       p.push(point.x,point.y,point.z);n.push(0,1,0);c.push(...color.toArray());uv.push(x===a?0:1,t/13)
     }
     i.push(base,base+1,base+2,base+2,base+1,base+3)
   }
   let g=meshData(p,n,c,i);g.setAttribute('uv',new T.Float32BufferAttribute(uv,2))
   let m=new T.Mesh(g,new T.MeshLambertMaterial({map:tex||null,vertexColors:true,side:T.DoubleSide}));m.receiveShadow=true;scene.add(m)
   p=[];n=[];i=[];c=[]
 }
 ribbon(-6.2,6.2,0,0xffffff,undefined,asphalt)
 ribbon(-7.75,-6.2,-.06,0xfbc67a)
 ribbon(6.2,13.8,-.06,0x84d334)
 ribbon(-9.1,-7.74,-6,0xe8935f,undefined,undefined,5.94)
 ribbon(13.8,18,-.06,0x7ea728,undefined,undefined,-5)
 for(let s of D){
   ribbon(s*6.1,s*6.94,.033,red,white)
   ribbon(s*5.87,s*6,.014,white)
   ribbon(s*2.57,s*2.68,.014,0xfff6d4,undefined,undefined,0,true)
 }
 for(let j=0;j<length;j+=3.15){
   for(let s of D){
     place(j,s*7.35)
     box(0xeee1c9,0,.29,0,.29,.21,3.88)
     if(s===-1)box(0xfff8e6,0,.71,0,.24,.13,3.91)
     cyl(s===-1?teal:white,0,.41,0,.19,.94)
     cyl(s===-1?white:gold,0,.87,0,.201,.16)
     if(signBend(j,s)&&Math.round(j/3.15)%3===0){
       box(dark,0,1.39,0,.15,1.55,.15)
       box(red,0,1.8,0,1.71,.96,.16,0,0,-s*.44)
       for(let t of D)for(let k of D)box(white,k*.354,1.8+t*.18,k*.166+.133,.57,.19,.089,t*s*.68,0,-s*.44)
     }
   }
   if(Math.round(j/3.15)%13===0)flush()
 }
 flush()
 function signBend(j:number,s:number){return bend(j)*s<-.025}
 // Inland rolling hills
 frame()
 for(let j=0;j<23;j++){
   const x=28+rand()*53,z=rand()*43-25,h=7+rand()*8
   let clear=true;for(let u=0;u<length;u+=2){let v=pos(u);if(Math.hypot(x-v.x,z-v.z)<31)clear=false}
   if(clear)ball(j%2?0x7ecf42:0x48b86d,x,-3,z,11,h,14)
 }
 ball(0x92ca44,78,-7,0,81,7,48);ball(0x6bc849,134,-6,-30,24,6,19)
 flush()
 function boat(x:number,z:number,r:number,a:number){
   frame(x,-1.4,z,a)
   ball(red,0,.38,0,2.3*r,.6*r,r)
   box(white,0,.7*r,0,4*r,.42*r,1.5*r)
   cyl(wood,0,3*r,0,.062*r,5*r)
   for(let s of D){
     let sail=new T.BufferGeometry()
     let pts=[.13*s*r,1.1*r,0,2.1*r*s,1.1*r,0,.13*s*r,(s>0?5.3:4.1)*r,0]
     sail.setAttribute('position',new T.Float32BufferAttribute(pts.concat(pts.slice(0).reverse().map((_,i)=>pts[3*(2-Math.floor(i/3))+i%3])),3));sail.computeVertexNormals()
     add(sail,s===1?white:gold,0,0,0,1,1,1)
   }
 }
 boat(-24,-18,1.24,.6);boat(-18,-55,1.8,.31);boat(12,-80,1.35,.6)
 for(let j=0;j<10;j++){let m=pos(j*length/10,-32);boat(m.x,m.z,.85+rand(),j*.9)}
 flush()
 function lighthouse(x:number,z:number){
   frame(x,-.4,z,.38)
   ball(0xeea969,0,-1,0,9,2.2,8);ball(0x7bc932,0,.16,0,8.6,1.65,7.6)
   for(let j=0;j<5;j++){
     const y=1.57+j*2.53,r=3.01-j*.25
     cyl(j%2?red:white,0,y+1.26,0,r,2.56,(r-.25)/r,0,0,32)
     if(j%2===0)ovalWindow(0,y+1.42,r-.1,.45,.76)
   }
   cyl(dark,0,14.25,0,2.4,.42)
   cyl(red,0,14.65,0,1.78,.58)
   cyl(0xffe451,0,15.84,0,1.46,1.86)
   for(let j=0;j<12;j++){
     let a=j*tau/12
     cyl(dark,2.27*sin(a),14.91,2.27*cos(a),.055,1.03)
     if(j%2===0)cyl(dark,1.46*sin(a),15.86,1.46*cos(a),.091,1.97)
   }
   add(new T.TorusGeometry(2.27,.085,6,24),dark,0,15.39,0,1,1,1,0,PI/2)
   cyl(dark,0,16.83,0,1.89,.21)
   cyl(red,0,17.72,0,2.2,1.69,.24,0,0,28)
   cyl(dark,0,18.99,0,.081,1.4);ball(gold,0,19.77,0,.22)
   box(red,.95,19.16,0,1.91,.7,.074)
   for(let s of D){ball(0x51b957,4*s,1.91,1,1.79,1.44,1.74);ball(0x91d541,5.6*s,1.53,2,1.37)}
   flush()
 }
 function ovalWindow(x:number,y:number,z:number,w:number,h:number){
   box(white,x,y,z,w*2.37,h*2.28,.21);box(0x225779,x,y,z+.12,w*2,h*2,.12)
   box(white,x,y,z+.24,.072,h*2,.099)
 }
 lighthouse(-2,-68);lighthouse(206,-50)
 function mill(s:number,lat:number){
   place(s,lat,0,-.4)
   cyl(white,0,4.67,0,3.74,10,.59,0,0,20)
   cyl(blue,0,10.64,0,2.95,3.13,.11,0,0,20)
   cyl(wood,0,8,0,2.75,.35)
   ovalWindow(0,3,3.35,.6,1)
   flush()
   let rotor=new T.Group();rotor.position.set(0,8.63,3.06).applyMatrix4(origin);rotor.quaternion.setFromRotationMatrix(origin)
   frame()
   for(let j=0;j<4;j++){
     let a=j*PI/2
     box(wood,3*sin(a),3*cos(a),0,.27,6,.22,-a)
     box(0xffe7b2,4.31*sin(a),4.31*cos(a),.07,1.14,4.31,.125,-a)
     for(let k=3;k<7;k++)box(k===6?red:wood,k*sin(a),k*cos(a),.155,1.15,k===6?.43:.073,.11,-a)
   }
   ball(red,0,0,0,.72);ball(gold,0,0,.51,.36)
   flush(rotor);mills.push(rotor);scene.add(rotor)
 }
 mill(58,18);mill(length*.64,15)
 for(let s of [122,296]){
   place(s,-22);ball(0xebac7a,0,-2.3,0,10,3.75,9);ball(0x7acd47,0,-1.1,0,9.6,3,8.8);flush();mill(s,-22)
 }
 const fruit=0xff8900
 function tree(scale:number){
   cyl(wood,0,1.51*scale,0,.21,3.04*scale,.7)
   for(let j=0;j<3;j++){
     let x=(j-1)*1.08*scale,y=(j===1?4.4:3.59)*scale
     ball([0x44b649,0x75cd36,0x30ad63][j],x,y,0,1.39*scale,1.52*scale,1.58*scale)
     for(let k=0;k<4;k++)ball(fruit,x+sin(k*2)*scale,y+cos(k*2)*scale,1.19*scale,.246*scale)
   }
 }
 function house(s:number,lat:number,j:number){
   place(s,lat,0,-PI/2+.21)
   const wall=[0xffdb8c,0xfffbde,0xffa689,0x99efd7][j%4],roof=[0xf7542f,0xe73924,0x149995][j%3],h=5+rand()*4
   box(wall,0,h/2-.6,0,6.7,h+1,5.9)
   box(white,0,.46,0,6.92,.99,6)
   for(let k of D){
     box(roof,0,h+.76,1.67*k,7.35,.41,4.1,0,.51*k)
     box(white,0,h-.28,3.13*k,7.18,.24,.35)
     for(let y of [1.75,h-1.57]){
       ovalWindow(k*1.97,y,3.037,.56,.84)
       for(let t of D)box(teal,k*1.97+.901*t,y,3.092,.405,1.827,.129)
       box(white,k*1.97,y-.91,3.11,2.32,.14,.42)
     }
   }
   box(white,1.6,h+1.57,-.11,.85,2.55,.89)
   box(roof,1.6,h+2.93,-.11,1.11,.34,1.1)
   box(roof,0,1.41,3,.99,2.82,.18)
   for(let k=-5;k<=5;k++){
     let col=k%2?white:roof
     box(col,k*.62,3.58,3.55,.623,.139,1.35,0,.41)
     box(col,k*.62,3.2,4.14,.623,.41,.152)
   }
 }
 function stand(s:number,x:number){
   place(s,x,0,-.89*Math.sign(x))
   box(wood,0,.72,0,5.81,1.39,2.6)
   box(gold,0,1.36,0,6,.23,2.78)
   for(let j of D)box(wood,j*2.62,2,0,.18,4,.18)
   for(let j=-5;j<=5;j++){
     let color=j%2?0xff7123:white
     box(color,j*.57,3.98,0,.575,.22,3.72,0,.159)
     box(color,j*.57,3.51,1.8,.578,.51,.18)
     ball(color,j*.57,3.29,1.8,.293,.238,.095)
     for(let u=-1;u<=1;u++)ball(u%2?fruit:gold,j*.484,1.68+(u===0?.33:0),u*.57,.296)
   }
   for(let u=-1;u<=1;u++)box(0xffc264,u*1.82,.87,1.32,1.68,.94,.15)
   ball(fruit,0,4.54,0,.974,.89,.84,0,true)
   ball(0x48ad45,.471,5.45,0,.628,.212,.32,.52)
   flush()
 }
 stand(14,10.56);stand(81,10.8);stand(length*.55,10.51);stand(length-33,10.4)
 for(let j=0;j<length/10;j++){
   let s=j*10
   if(j<4||s>length-15||j%8===0||j%8===1||j%8===4)house(s,15.34,j)
   if(abs(s-10)>2&&abs(s-80)>3&&abs(s-length*.55)>5&&abs(s-length+33)>5){
     place(s+2,10.27,0,-1.14)
     if(j%4!==0)tree(.77+rand()*.38)
     else {cyl(wood,0,1,0,.24,2);ball(0x159571,0,3.76,0,1.06,3.8,1.16)}
   }
   place(s,8.79)
   for(let u=0;u<4;u++)ball(u%2?0x99d42b:0x52bd3f,0,.35,u*1.8,1,.66+rand()*.49,1.14)
   for(let u=0;u<10;u++)ball([white,red,gold][u%3],-.93,.54+rand()*.4,u*.71,.156)
   flush()
 }
 // Festival bunting
 for(let s of [8,93,167,length*.51,length*.79,length-21]){
   place(s)
   for(let t of D){
     cyl(dark,t*7.6,4,0,.078,8)
     ball(gold,t*7.6,8,0,.212)
   }
   for(let j=-10;j<=10;j++){
     let x=j*.731,y=6.49+x*x*.025
     box(wood,x,y,0,.859,.048,.053,x*.049)
     cyl([gold,teal,red,white,0x229dff][(j+10)%5],x,y-.389,.023,.006,.79,55,x*.049,0,4)
   }
   flush()
 }
 place(gate)
 for(let j=-8;j<8;j++)for(let k=0;k<3;k++)box((k+j)%2===0?white:dark,.76*(j+.5),.026,.76*(k-1),.761,.027,.76)
 for(let t of D){
   box(teal,t*7.31,3,0,.94,6.02,1)
   for(let j=0;j<4;j++)box(j%2?white:red,t*7.31,j+.52,0,.97,.99,1.02)
   ball(fruit,t*7.31,7.15,0,.78)
   ball(0x43c141,t*7.31+.34,7.93,0,.5,.19,.29,.45)
 }
 box(teal,0,6.09,0,15.53,2,1.03)
 box(gold,0,5.14,0,15.69,.23,1.11)
 box(gold,0,7.09,0,15.69,.23,1.11)
 flush(gateSet)
 const banner=canvasTexture(1024,128,()=>{})
 function setBanner(text:string){
   const g=(banner.image as HTMLCanvasElement).getContext('2d')!
   g.clearRect(0,0,1024,128)
   g.fillStyle='white';g.textAlign='center';g.font='italic 1000 105px sans-serif';g.fillText(text,512,102,570)
   for(let t of [12,820])for(let j=0;j<6;j++)for(let k=0;k<4;k++){
     g.fillStyle=(j+k)%2?'white':'#12365d';g.fillRect(t+j*32,k*32,32,32)
   }
   banner.needsUpdate=true
 }
 setBanner(title)
 let logo=new T.Mesh(new T.PlaneGeometry(14,1.71),new T.MeshBasicMaterial({map:banner,transparent:true}))
 logo.position.copy(pos(gate,0,6.11));logo.rotation.y=heading(gate);logo.position.addScaledVector(new T.Vector3(0,0,1).applyQuaternion(logo.quaternion),.54);gateSet.add(logo)
 function updateCoast(time:number,focus:T.Vector3,front:boolean){
   gateSet.visible=!front
   for(let m of mills)m.rotation.z=time*.74+.48
   seaMap.offset.x=time*.01;skybox.position.copy(focus)
 }
 return {updateCoast,setBanner}
}
