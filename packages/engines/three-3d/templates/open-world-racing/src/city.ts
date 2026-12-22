import {Sight,trim,layer,falloff,lampRange} from './scenery'
import {phase} from "./drive"
import {garden,river} from "./garden"
import * as T from 'three'
import {atlas,horizon,skyMap,rand,soft,tex,sheet,JP} from './paint'
import {B} from './street'
type Pt=[number,number,number]
let blank=[4093,4093,0,0]
export class Batch{
 v:number[]=[];c:number[]=[];u:number[]=[];ix:number[]=[]
 baseX=0;baseZ=0;co=1;si=0
 at(x:number,z:number,a=0){this.baseX=x;this.baseZ=z;this.co=Math.cos(a);this.si=Math.sin(a)}
 point(x:number,y:number,z:number):Pt{return [this.baseX+x*this.co+z*this.si,y,this.baseZ+z*this.co-x*this.si]}
 quad(a:Pt,b:Pt,c:Pt,d:Pt,col:any,rect=blank,dim=1){
 let i=this.v.length/3,color=new T.Color(col).multiplyScalar(dim)
 this.ix.push(i,i+1,i+2,i,i+2,i+3)
 for(let p of [a,b,c,d]){this.v.push(...this.point(...p));this.c.push(color.r,color.g,color.b)}
 const [x,y,w,h]=rect
 this.u.push(x/4096,1-(y+h)/4096,(x+w)/4096,1-(y+h)/4096,(x+w)/4096,1-y/4096,x/4096,1-y/4096)
 }
 face(x:number,y:number,z:number,w:number,h:number,color:any,rect=blank,dim=1){this.quad([x-w/2,y,z],[x+w/2,y,z],[x+w/2,y+h,z],[x-w/2,y+h,z],color,rect,dim)}
 box(x:number,y:number,z:number,w:number,h:number,d:number,col:any,rect=blank,side=blank){
 const a=x-w*.5,b=x+w*.5,e=z-d*.5,f=z+d*.5,l=y+h
 this.face(x,y,f,w,h,col,rect)
 this.quad([b,y,e],[a,y,e],[a,l,e],[b,l,e],col,rect,.8)
 this.quad([a,y,e],[a,y,f],[a,l,f],[a,l,e],col,side,.67)
 this.quad([b,y,f],[b,y,e],[b,l,e],[b,l,f],col,side,.78)
 this.quad([a,l,f],[b,l,f],[b,l,e],[a,l,e],col,blank,.8)
 }
 line(a:Pt,b:Pt,w:number,col:any){
 let dir=new T.Vector3(...a).sub(new T.Vector3(...b)).normalize()
 let u=dir.clone().cross(Math.abs(dir.y)<.99?new T.Vector3(0,1,0):new T.Vector3(1,0,0)).normalize().multiplyScalar(w*.5)
 for(let j=0;j<2;j++){
 let p=u.toArray();this.quad([a[0]-p[0],a[1]-p[1],a[2]-p[2]],[a[0]+p[0],a[1]+p[1],a[2]+p[2]],[b[0]+p[0],b[1]+p[1],b[2]+p[2]],[b[0]-p[0],b[1]-p[1],b[2]-p[2]],col)
 u.cross(dir)
 }
 }
 finish(mat:T.Material){
 let g=new T.BufferGeometry()
 for(let [k,arr,n] of [['position',this.v,3],['color',this.c,3],['uv',this.u,2]] as const)g.setAttribute(k,new T.Float32BufferAttribute(arr,n))
 g.setIndex(this.ix);return new T.Mesh(g,mat)
 }
}
export function city(scene:T.Scene,models:T.Group,structures:T.Group,gpu:boolean,software=false){
 const bio=garden(scene,models,structures,gpu,software),sight=new Sight()
 let r=rand(679),a=atlas(software),m=new T.MeshBasicMaterial({map:a,vertexColors:true,side:T.DoubleSide})
 const cladding=layer(gpu,{map:a,vertexColors:true,side:T.DoubleSide},trim)
 let tiles:any[]=[]
 const signals=new T.InstancedMesh(new T.CylinderGeometry(.2,.2,.71,12),layer(gpu,{},lampRange),256)
 signals.frustumCulled=false;scene.add(signals)
 const lampColors=[new T.Color('#ff1230'),new T.Color('#ff9223'),new T.Color('#16ffaf')]
 const lights=new T.InstancedMesh(new T.PlaneGeometry(),new T.MeshBasicMaterial({depthWrite:false,transparent:true,fog:false,side:T.DoubleSide,map:soft(),blending:T.AdditiveBlending}),256)
 const light=new T.Object3D(),shine=new T.Color()
 scene.add(lights);lights.frustumCulled=false
 function halo(p:Pt,color:string,size:number,group:T.Group,op=.6){
 let entries=group.userData.entries??=[]
 entries.push({p,col:new T.Color(color).multiplyScalar(op),size})
 }
 let sky=new T.Mesh(new T.SphereGeometry(630,software?24:40,software?16:24,0,Math.PI*2,0,Math.PI*.51),new T.MeshBasicMaterial({side:T.BackSide,map:skyMap(software),fog:false,depthWrite:false}));sky.renderOrder=-9;scene.add(sky)
 let distant=new T.Mesh(new T.CylinderGeometry(326,326,218,software?64:128,1,true),new T.MeshBasicMaterial({map:horizon(software),side:T.BackSide,transparent:true,fog:false,depthWrite:false}))
 // Keep the panorama beyond the farthest corner of the bounded city.
 // Match its angular scale and slow parallax without slicing distant buildings.
 const backdropScale=3.78
 distant.scale.setScalar(backdropScale);distant.renderOrder=-5;scene.add(distant)
 let outer=new Batch()
 function block(i:number,j:number){
 let x=(i+.5)*B,z=(j+.5)*B,near=new Batch(),main=new Batch(),g=new T.Group()
 
 bio.block(i,j);main.at(x,z);if(river(j)){for(let s of [-1,1]){main.box(0,.005,43.86*s,90.8,.162,3.01,'#162132');main.box(43.86*s,.005,0,3.01,.162,90.8,'#162132')}}else main.box(0,.005,0,B-21.2,.162,B-21.2,'#111927')
 // each street frontage has local +Z towards the road
 for(let k=0;k<4;k++){
 const angle=k*Math.PI/2,dist=B/2-14.2
 for(let b of [near,main])b.at(x+Math.sin(angle)*dist,z+Math.cos(angle)*dist,angle)
 bio.side((a,b,c)=>near.point(a,b,c),angle,i,j,k)
 const length=B-28.4
 let count=5+Math.floor(r()*3),start=-length*.5
 for(let l=0;l<count&&!river(j);l++){
 let w=l==count-1?length*.5-start:length/count*(.84+r()*.31)
 let pos=start+w/2,high=15+Math.floor(r()*11)*3.1
 if((i==-1&&k==1||i===0&&k===3)&&j===0)high=17+r()*17
 let idx=Math.floor(r()*8),rec=[idx%4*512+3,Math.floor(idx/4)*1024+2,506,1020]
 let tint=new T.Color().setScalar(.47+r()*.56)
 const dep=12+r()*7,offset=-r()*.9
 if(l>0&&l<count-1&&r()<.14)high+=24
 main.box(pos,.18,offset-dep/2,w-.14,high,dep,tint,rec,rec)
 main.box(pos,high+.18,offset-dep*.5,w*.98,.44,dep,'#222935')
 main.box(pos,high+.6,-dep/2,w*.54,2+r()*3,6,'#272938')
 let ad=Math.floor(r()*4)
 if(r()<.42){
 const aw=Math.min(w-.72,8+r()*7)
 main.box(pos,high+.65,-1.5,aw,.69*aw,.68,'#141720')
 main.face(pos,high+.75,-1.13,aw-.08,.69*aw-.2,'white',[3331,ad*512+3,762,506],1.3)
 }
 if(r()<.4){
 main.box(pos,high+1,-dep*.45,.11,9,.11,'#172032')
 main.box(pos,high+10,-dep*.45,.31,.26,.31,'#ff272a')
 }
 let shop=(idx+3*l+7*k+Math.floor(r()*16))%16
 let mark=[shop%4*1024+3,2048+(shop>>2)*512+3,1018,506]
 main.face(pos,.17,offset+.07,w-.2,5,'white',mark,.71)
 near.box(pos,5.1,offset+.32,w-.03,.19,.81,'#141a26')
 near.box(pos,3.57,offset+.55,w-.1,.19,1.05,'#242838')
 near.face(pos,3.61,offset+1.09,w-.1,.052,'#fffacc')
 near.box(pos-w/2+.11,.17,offset+.2,.2,4.9,.49,'#383d4b')
 // ledges and window framing
 for(let u=0;u<5;u++)near.box(pos-w/2+w*u/5,5.28,offset+.034,.065,high-5.1,.11,'#121929')
 for(let f=2;f<12;f+=idx%2===0?2:1){
 let y=high/12*f+.14
 if(y<5.55)continue
 near.box(pos,y,offset+.14,w-.05,.12,.43,'#121928')
 if(idx===3||idx===5){
 near.box(pos,y,offset+.55,w-.05,.18,1.12,'#4b515a')
 near.box(pos,y+.77,offset+1.03,w-.05,.66,.15,'#202a38')
 near.face(pos,y+1.42,offset+1.114,w-.04,.045,'#899198')
 }
 }
 if(r()<.34){
 let aw=w*.62
 main.face(pos,6.37,offset+.65,aw,aw*.66,'white',[3330,ad*512+2,764,508],1.45)
 near.box(pos,6.31,offset+.42,aw+.16,aw*.66+.12,.44,'#142132')
 }
 if(r()<.65){
 let sign=Math.floor(r()*32),hh=Math.min(high-5,4.5+r()*6),sw=hh*.24,sx=pos+w/2-1.18
 let blade=[2050+sign%8*160,(sign>>3)*512+2,156,508]
 near.box(sx,4.03,1.53,.34,hh+.15,sw+.12,'#181624')
 for(let s of [-1,1]){
 let a=sx+s*.181,lo=1.53+s*sw*.5,hi=1.53-s*sw*.5
 main.quad([a,4.1,lo],[a,4.1,hi],[a,4.1+hh,hi],[a,4.1+hh,lo],'white',blade,1.4)
 }
 near.box(sx,4.16,1.607+sw*.5,.19,hh-.18,.061,['#ff9d75','#ffeece','#d6ffff'][sign%3])
 if(r()<.51){
 let t=(sign+5)%32
 main.face(pos-w*.32,5.6,offset+.72,Math.min(2.1,w*.21),hh*1.09,'white',[2050+t%8*160,(t>>3)*512+2,156,508],1.38)
 }
 }
 bio.facade((a,b,c)=>near.point(a+pos,b,c+offset),angle,w,high,r()<.52,shop)
 start+=w
 }
 if(!river(j)){
 // Backlit pylons suspended over the arcade
 for(let l=0;l<3;l++){
 let spawn=j===0&&(i===-1&&k===1||i===0&&k===3)
 let u=spawn?(i<0?[-9.5,11,31]:[-25,-11,4.5])[l]:[-30,-1,26][l]+r()*7
 let sign=spawn?(i<0?[19,21,23]:[26,24,21])[l]:16+Math.floor(r()*16)
 let w=l===0||spawn?2.56:1.83,h=w*3.04
 let y=spawn?3.96:5.11+r()*1.23
 let z=3.44
 let led=['#3dffff','#ff2576','#ffaf34','#ff0848','#bf56ff','#13fbff'][sign%6]
 for(let q of [y+.51,y+h-.67])near.box(u,q,z*.5,.289,.19,z,'#111629')
 main.box(u,y,z,.327,h,w,'#0a1022')
 near.box(u,y+.139,z+w/2,.189,h-.24,.089,led)
 for(let s of [-1,1]){
 let a=u+s*.173,lo=z+s*w*.5,hi=z-s*w*.5
 main.quad([a,y,lo],[a,y,hi],[a,y+h,hi],[a,y+h,lo],'white',[2050+sign%8*160,(sign>>3)*512+2,156,508],1.55)
 near.box(u+s*.176,y+h*.04,z-w*.5,.02,h*.91,.057,led)
 }
 bio.sign(near.point(u,y+h/2,z),angle,led,w,h)
 }
 // Optic rail and drainage
 near.box(0,.325,3.17,84,.122,.163,"#0e1728")
 for(let l=-40;l<=40;l+=5){
 near.box(l,.406,3.27,3.97,.031,.037,k%2?'#53efff':'#ff4769')
 near.box(l,.167,3.61,.74,.092,.036,'#ff8f26')
 }
 }
 // curb, tactile paving, railings, light poles and power lines
 near.box(0,.12,3.53,90.6,.086,.152,'#72838c')
 near.box(0,.168,1.99,90,.01,.29,'#bd903a')
 for(let u=-42;u<=42;u+=3){
 near.box(u,.17,3.12,.061,.88,.068,'#8c9ba8')
 near.box(u,.83,3.1,.095,.12,.094,'#ffc659')
 if(u%6===0)near.box(u,.169,1.82,.034,.01,3.39,'#202637')
 }
 for(let y of [.43,.72,1])near.box(0,y,3.105,84,.046,.055,'#414e60')
 for(let u of [-34,-6,22]){
 halo(near.point(u,8.7,6.2),'#ffd8b2',5,g,.65)
 for(let q=0;q<2;q++)for(let f=0;f<6;f++){
 let p=(t:number):Pt=>[u+t*28,7.7+q*.42-Math.sin(t*Math.PI)*1.14,3.03+q*.14]
 near.line(p(f/6),p((f+1)/6),.027,'#101626')
 }
 }
 main.box(40,.18,3.21,.224,5.6,.224,'#2c3442')
 main.box(40,5.52,6.79,.16,.158,7.1,'#33435a')
 main.box(40,5.12,9.48,.495,.825,2.34,'#141924')
for(let q=0;q<3;q++)for(let s of [-1,1])main.box(40+.27*s,5.3,8.77+q*.717,.098,.415,.422,'#322632')
 let entries=g.userData.entries??=[]
 entries.push({p:near.point(40,5.51,8.77),size:2.45,azimuth:angle})
 }
 const n=near.finish(cladding),b=main.finish(m)
 for(const mesh of [b,n]){
  mesh.geometry.computeBoundingBox()
  mesh.geometry.boundingBox!.expandByScalar(1)
  mesh.frustumCulled=false
  scene.add(mesh)
 }
 tiles.push({b,n,entries:g.userData.entries})
 }
 for(let i=-4;i<4;i++)for(let j=-4;j<4;j++)block(i,j)
 // towers receding beyond the cross streets
 outer.at(0,0)
 for(let i=0;i<128;i++){
 let x=(Math.floor(r()*8)-3.5)*B+r()*38-19,z=(Math.floor(r()*8)-3.5)*B+r()*38-19
 let idx=Math.floor(r()*8),rec=[idx%4*512+3,Math.floor(idx/4)*1024+2,506,1020]
 if(!river(Math.floor(z/B)))outer.box(x,1,z,24,50+r()*80,23,'#819bbd',rec,rec)
 }
 for(let i=-3;i<=3;i++)for(let s of [1,-1]){
 for(let k=0;k<2;k++){
 outer.at(k? s*(B*3+12):i*B,k?i*B:s*(B*3+12),k?-s*Math.PI/2:s===1?Math.PI:0)
 outer.box(0,0,0,23,1.44,.8,'#202439')
 for(let j=-5;j<=5;j++){
 outer.box(2*j,1.425,0,1.54,.07,.84,'#ff2052')
 for(let q of [-1,1])outer.line([2*j,.24,.42],[2*j+q*.67,.78,.42],.138,'#ffb840')
 }
 }
 
 }
 scene.add(outer.finish(m))
 // overhead bilingual direction boards
 const ctx=sheet(1024,320)
 ctx.fillStyle='#072e45';ctx.fillRect(0,0,1024,320)
 ctx.strokeStyle='#f3fcff';ctx.lineWidth=9;ctx.strokeRect(9,9,1006,302);ctx.fillStyle='#fff';ctx.textAlign='center'
 ctx.font='bold 85px '+JP;ctx.fillText('新 宿',290,110);ctx.fillText('渋 谷',742,110);ctx.font='44px sans-serif';ctx.fillText('Shinjuku',290,169);ctx.fillText('Shibuya',742,169)
 ctx.font='bold 125px sans-serif';ctx.fillText('↑',290,281);ctx.fillText('→',742,274)
 let gm=new T.MeshBasicMaterial({map:tex(ctx)}),frame=new Batch()
 for(let i=-3;i<=3;i++)for(let j=-2;j<=2;j++)if((i+j)%2==0&&(i!==0||j!==0)){
 let x=B*i-5,z=B*j+44,sign=new T.Mesh(new T.PlaneGeometry(7.48,2.34),gm)
 sign.position.set(x,7.64,z);scene.add(sign)
 frame.box(x-5.96,.1,z-.32,.235,8.63,.235,'#353b48')
 frame.box(x-1.25,7.9,z-.31,9.38,.23,.22,'#454e62')
 frame.box(x,6.44,z-.15,7.54,2.4,.24,'#292a36')
 }
 scene.add(frame.finish(m))
 return (cx:number,cz:number,time:number,wet:number,heading:number,camera:T.PerspectiveCamera)=>{
 sight.update(camera)
 bio.draw(sight,time)
 distant.position.set(cx*(1-.067*backdropScale),97*backdropScale,cz*(1-.067*backdropScale));sky.position.set(cx,-3,cz);sky.rotation.y=time*.002
 sky.material.color.setScalar(1.21-wet*.78);distant.material.color.setRGB(1.48-wet*.94,1.35-wet*.62,1.46-wet*.35)
 let count=0,signalCount=0
 light.rotation.y=-heading
 for(let o of tiles){
 // Base architecture remains present to the horizon. Trim disappears only
 // after the farthest visible fragments have completed the blend.
 if(sight.changed){
  o.b.visible=sight.includes(o.b.geometry.boundingBox,Infinity)
  o.n.visible=sight.includes(o.n.geometry.boundingBox,trim[1])
 }
 if(o.b.visible)for(let {p,col,size,azimuth} of o.entries){
 const distance=Math.hypot(p[0]-sight.x,p[2]-sight.z)
 if(distance>=lampRange[1])continue
 light.position.set(...p as Pt)
 if(azimuth!==undefined){
 let index=phase(time,Math.abs(Math.sin(azimuth))>.5)
 light.position.x+=Math.sin(azimuth)*index*.717;light.position.z+=Math.cos(azimuth)*index*.717
 col=lampColors[index]
 light.rotation.set(0,azimuth,Math.PI/2,'YXZ');light.scale.setScalar(1);light.updateMatrix()
 signals.setMatrixAt(signalCount,light.matrix);signals.setColorAt(signalCount++,col)
 light.rotation.set(0,-heading,0)
 light.position.x-=.42*Math.sin(heading);light.position.z+=.42*Math.cos(heading)
 }
 light.scale.set(size,size,1);light.updateMatrix()
 lights.setMatrixAt(count,light.matrix);lights.setColorAt(count++,shine.copy(col).multiplyScalar(falloff(distance,[68,143])))
 }
 }
 signals.count=signalCount;signals.instanceMatrix.needsUpdate=true;if(signals.instanceColor)signals.instanceColor.needsUpdate=true
 lights.count=count;lights.instanceMatrix.needsUpdate=true;if(lights.instanceColor)lights.instanceColor.needsUpdate=true
 }
}
