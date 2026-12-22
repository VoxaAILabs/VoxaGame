import {scenery,partition,skyline,trees,lampRange,type Sight} from './scenery'
import {geology} from "./rock"
import * as T from 'three'
import {kit} from './kit'
import {sheet,tex,rand,soft} from './paint'
import {B} from './street'
type Pt=[number,number,number]
export const river=(j:number)=>j===-1||j===2
function greenery(type:number,software=false){
 const r=rand(2451+type),c=sheet(software?256:512)
 if(software)c.scale(.5,.5)
 const colors=[
 ['#380f34','#791245','#be1a57','#fa3f74','#ff75a1','#ffc2c8','#ffeae6'],
 ['#041c23','#023d38','#086348','#18a265','#55d863','#91ed71','#d6ffab'],
 ['#061827','#062d27','#0c673e','#0ba762','#61d661','#93e755','#ddff99']
 ][type]
 function leaf(x:number,y:number,len:number,w:number,a:number,level:number){
 c.save();c.translate(x,y);c.rotate(a)
 c.fillStyle=colors[Math.min(6,Math.max(0,Math.floor(level)))]
 c.beginPath();c.moveTo(0,0);c.quadraticCurveTo(w,len*.5,0,len);c.quadraticCurveTo(-w,len*.52,0,0);c.fill();c.restore()
 }
 for(let i=0;i<(software?(type==2?48:72):(type==2?96:152));i++){
 let ang=r()*6.28,dist=Math.sqrt(r())*169,x=Math.cos(ang)*dist+256,y=Math.sin(ang)*dist+256
 if(type===2){x=r()*512;y=10}
 const l=type==2?65+r()**2*372:42+r()*27
 let level=type===2?r()*3.2:r()*2+(472-y)*.005
 c.strokeStyle=colors[Math.floor(level)];c.lineWidth=2;c.beginPath();c.moveTo(x,y);c.lineTo(x+Math.sin(ang)*24,y+l);c.stroke()
 for(let j=0;j<(software?(type==2?l/12:28):(type==2?l/6:65));j++){
 let a=r()*6.28,b=r()*l,xx=type===2?x+Math.sin(ang)*24*b/l:x+Math.cos(a)*b,yy=type==2?y+b:y+Math.sin(a)*b
 leaf(xx,yy,(type===2?15:6)+r()*15,(type===2?6:3)+r()*5,type===2?(j%2?1:-1)*(r()*.6+.46):a-1.41,level+r()*2.8-(yy-y)*.003)
 }
 }
 let t=tex(c);t.anisotropy=1;return t
}
function current(fall:boolean,software=false){
 let r=rand(),c=sheet(software?256:512,software?512:1024)
 if(software)c.scale(.5,.5)
 if(!fall){c.fillStyle='#0e3043';c.fillRect(0,0,512,1024)}
 for(let j=0;j<(software?(fall?1000:3200):(fall?4300:16800));j++){
 let x=r()*512,y=r()*1024,w=fall?r()*14:3+r()**2*11,h=fall?28+r()**2*416:r()*5.3
 let op=(fall?.155:.48)*r()*(fall?Math.sin(Math.PI*x/512):1)
 let g=c.createLinearGradient(x,y,x+(fall?0:w),y+(fall?h:0))
 g.addColorStop(0,'#03658e00');g.addColorStop(.51,r()<.59?'#dfffff':'#06cbee');g.addColorStop(1,'#11385f00')
 c.globalAlpha=op;c.fillStyle=g;c.fillRect(x,y,w,h)
 if(y+h>1024||x+w>512){c.save();c.translate(fall?0:-512,fall?-1024:0);c.fillStyle=g;c.fillRect(x,y,w,h);c.restore()}
 }
 let t=tex(c);t.anisotropy=1;t.wrapS=t.wrapT=T.RepeatWrapping
 if(!fall)t.repeat.set(4,5)
 return t
}
export function garden(scene:T.Scene,models:T.Group,structures:T.Group,gpu:boolean,software=false){
 const part=kit(models),r=rand(326),unit=new T.PlaneGeometry(),m={vertexColors:true}
 const {bank,draw:submit}=scenery(scene,gpu,software)
 const glow=soft()
 const rock=geology(part('Crag',{Coal:'#9aabbd',Moss:'#43924b'}),software)
 const architecture=kit(structures)
 const [core,windows]=partition(architecture('Citadel'),(_x,_y,_z,area)=>area<5.5)
 const keep=bank(core,m,skyline),panel=bank(windows,m,[127,220])
 const citadel=(...args:Parameters<typeof keep>)=>{keep(...args);panel(...args)}
 const gallery=bank(architecture('Gallery'),m,[177,266])
 const arc=bank(part("Arcade"),m,[78,128]),tower=bank(part('Spire'),m,skyline)
 const lamp=bank(part("Lamp"),m,lampRange),drink=bank(part("Vendor"),m,[50,84])
 const [wood,twigs]=partition(part('Bough'),(x,y,z)=>y>2.5&&x*x+z*z>.79)
 const roadside={...m,userData:{overhang:true}}
 const trunk=bank(wood,roadside,trees),branches=bank(twigs,roadside,[55,98])
 const roofTrunk=bank(wood,m,skyline)
 const cliff=bank(rock.geo,{map:rock.map,vertexColors:true},[185,277])
 const leaves=unit.clone()
 leaves.setAttribute('color',new T.Float32BufferAttribute([
  1.08,1.14,1.18, 1.22,1.23,1.32, .43,.5,.73, .51,.57,.72
 ],3))
 const leafMaterials=[0,1,2].map(i=>({
  vertexColors:true,map:greenery(i,software),side:T.DoubleSide,alphaTest:.36,color:i===2?"#82b1b3":"#fff"
 }))
 const foliage=leafMaterials.map((opt,i)=>bank(leaves,{...opt,userData:{overhang:i!==2}},i===2?[71,131]:trees))
 // Keep skyline crowns together with their stems, even in the distance.
 const roofCrown=leafMaterials.slice(0,2).map(opt=>bank(leaves,opt,skyline))
 const air=(opacity:number,near:number,far:number)=>bank(unit,{map:glow,blending:T.AdditiveBlending,depthWrite:false,transparent:true,opacity,fog:false,side:T.DoubleSide},[near,far])
 const contact=bank(unit,{map:soft(.3),color:'#020612',depthWrite:false,transparent:true,opacity:.81},[36,79])
 const radiance=air(.33,50,105),mist=air(.56,84,164)
 const water=current(false,software),spray=current(true,software),white=current(true,software)
 const channel=bank(unit,{map:water,color:"#acffff",transparent:true,opacity:.46,depthWrite:false},[181,260])
 const sheetGeo=new T.PlaneGeometry(1,1,6,12)
 const verts=sheetGeo.attributes.position
 for(let i=0;i<verts.count;i++){
 let x=verts.getX(i),y=verts.getY(i),u=.5-y
 verts.setXYZ(i,x*(1+u*.12),y+.007*Math.sin(39*x),-.17*Math.pow(1-u,9)+.028*Math.sin(16*x+5*y)+.023*Math.sin(x*39))
 }
 const stream=(t:T.Texture,op:number)=>bank(sheetGeo,{map:t,transparent:true,opacity:op,side:T.DoubleSide,depthWrite:false},[96,178])
 const curtain=stream(spray,.92),flow=stream(white,.67)
 function falls(pt:(x:number,y:number,z:number)=>Pt,angle:number,w:number,h:number){
 for(let i=0;i<6;i++){
 let x=(r()-.5)*w*.81,z=r()*.53
 curtain(pt(x,h/2,z),w*(.3+.38*r()),h,Math.min(16,h),angle,0,i%2?'#61bdff':'#97fff5')
 flow(pt(x,h/2,z+.19),w*r()*.36,h,Math.min(16,h),angle)
 mist(pt(x,1.59*r(),1+r()*1.76),w*.66,2.8+r()*3,1,angle,0,'#8fe6ff')
 }
 for(let j=-1;j<=1;j++){
 mist(pt(w*j*.264,1.12,1.14),w*.644,4.9,1,angle,0,'#b4eeff')
 mist(pt(w*j*.311,h-.61,-.4),w*.518,3.44,1,angle,0,'#90cde9')
 }
 mist(pt(0,h*.52,1.3),w*1.7,h*1.53,1,angle,0,'#0edfff')
 }
 // Shift a whole cluster's palette together, with a cool skylight on
 // exposed leaves, warm shop bounce below, and a darker canopy interior.
 function canopyTint(pink:boolean,yaw:number,a:number,h:number,variation:number){
  const exposure=(.58+.49*variation+.22*Math.sin(a+.78)+.13*(h-5))
  const hue=Math.sin(yaw)
  const tint=pink?new T.Color(1.32,.85+hue*.36,1.18-hue*.3):new T.Color(.87+hue*.37,1.09,1.38-hue*.47)
  return tint.multiplyScalar((pink?.459:.245)*exposure)
 }
 function tree(p:Pt,k:number,flower=false){
 const yaw=r()*6,high=p[1]>9
 const stem=high?roofTrunk:trunk,crown=(high?roofCrown:foliage)[flower?0:1]
 stem(p,k,k,k,yaw);branches(p,k,k,k,yaw)
 for(let j=0;j<19;j++){
 let a=j*2.399,dist=j<15?2.24:.81,y=j<15?4.47+j*.211:7.64
 let pt:Pt=[p[0]+Math.cos(a)*dist*k,p[1]+(y+r()*.75)*k,p[2]+Math.sin(a)*dist*k]
 crown(pt,(4+r()*2.1)*k,(2.51+r()*1.41)*k,1,j<15?-a+.72:a,.32-r()*.6,canopyTint(flower,yaw,a,y,r()),r()*.7-.35,p)
 }
 }
 function side(pt:(x:number,y:number,z:number)=>Pt,angle:number,i:number,j:number,k:number){
 let start=j===0&&(i===-1&&k===1||i===0&&k===3)
 for(let u of [-34,-6,22]){
 lamp(pt(u,.17,3),1,1,1,angle)
 contact(pt(u,.181,2.95),1.68,1.57,1,angle,-Math.PI/2)
 radiance(pt(u,8.64,6.17),10,7,1,angle+1,0,'#8bdfff')
 }
 for(let l=0;l<6;l++){
 let u=-37+l*14.7
 if(start&&i===-1&&l===1)u=-21
 if(start&&i===0&&l===3)u=10
 if(start&&i===-1&&l===2)u=-3.22
 let pink=(l+k+j)%4===0||start&&i===-1&&l===1
 if(!(start&&i===0&&(l===3||l===4)||start&&i===-1&&l===0)){
  tree(pt(u,.16,2.86),.59+r()*.332,pink)
  contact(pt(u,.182,2.75),7.6,2.82,1,angle,-Math.PI/2)
 }
 for(let n=0;n<5;n++){
 foliage[1](pt(u-4+n*1.5,.67,2.93),3.26,1.09+r()*.75,1,angle+.3-r()*.6,0,0x718689)
 }
 radiance(pt(u,3,2.64),8,8,1,angle+.8,0,pink?'#ff166d':'#18f593')
 }
 if(start&&i===0){
 falls((x,y,z)=>pt(x+12,y,2.47+z),angle,9.5,19)
 for(let s of [-1,1]){
 cliff(pt(12+s*5.6,0,.33),.199,.78,.272,angle)
 tree(pt(12+s*5.6,11,.48),.81)
 }
 }
 }
 function facade(pt:(x:number,y:number,z:number)=>Pt,angle:number,w:number,h:number,vendor:boolean,idx:number){
 arc(pt(0,.18,.04),w/12,1,.81,angle)
 if(vendor)drink(pt(-w*.26,.18,.61),1,1,1,angle)
 let color=['#ff1768','#15eaff','#ff6431','#8154ff'][idx%4]
 for(let s of [-1,1]){
 radiance(pt(w*.388*s,3.56,1.3),2,2,1,angle,0,'#ff6124')
 radiance(pt(w*.23*s,1.84,2.94),w*.8,6,1,angle+1,0,color)
 radiance(pt(w*.39,8.7,2),8.04,18,1,angle+s*1.27,0,color)
 }
 for(let y of [5.42,12.21,h+.12]){
 for(let a=0;a<3;a++){
 let x=w*(a-1)*.31,l=(.97+r()**2*4.78)*(y<6?.42:1)
 foliage[2](pt(x,y-l*.46,1.26),w*.337,l,1,angle)
 foliage[1](pt(x,y+.33,1.24),w*.57,1.2+r()*2.15,1,angle+.33-r()*.74,0,0x568083)
 }
 }
 if(r()>.62)tree(pt(0,h+.54,-2.6),.97+r()*.6,r()>.8)
 }
 function block(i:number,j:number){
 let x=(i+.5)*B,z=(j+.5)*B
 if(!river(j)){
 if((i+j)%2===0)tower([x,31,z],2.6,2.75,2.6)
 else citadel([x+Math.sign(i+.5)*21,0,z-21],1.48,1.13+(i+4)%3*.27,1.48,(j%3)*Math.PI/2)
 if(i!==-1&&i!==-3&&(i+2*j)%3===0){
 const h=13.91+((i+4)%2)*4
 gallery([x+B*.5,h,z],1,1,1,0)
 for(let q=-2;q<=2;q++)for(let d of [-1,1]) {
 let a=x+B*.5+q*6,b=z+d*2.06
 foliage[1]([a,h+4,b],8,3.46,1,.13*q,0,0x86aa91)
 foliage[2]([a,h+1.77,b+.3*d],6,4.35,1,0)
 }
 tree([x+B*.5-9,h+3.3,z],.75,true)
 tree([x+B*.5+9,h+3.3,z],.75,false)
 }
 return
 }
 channel([x,.094,z],B-27,B-27,1,0,-Math.PI/2)
 let s=j===-1?1:-1
 for(let n=-1;n<=1;n++){
 let a=x+n*17,b=z-12*s+r()*4
 cliff([a,0,b],.83,.76+r()*.74,1.1,0,0,'#a4cbbd')
 if(n!==0||i%2)cliff([a,0,b-8*s],.81,1+r()*.65,1.1,0,0,'#60c6d6')
 for(let k=0;k<8;k++){
 tree([a+r()*16-8,k<4?.03:12+r()*4,b+8*s],.78+r()*.68,k%4===0)
 }
 }
 for(let s of [-1,1]){
 cliff([x+21*s,0,z-8],.71,1.11,1.12)
 falls((u,y,v)=>[x+s*(32+v),y,z+u-8],s*Math.PI/2,12,21)
 for(let k=0;k<7;k++){
 let zz=z-21+k*4.2
 if(k<2||k>4){tree([x+31*s,0,zz],.91+k*.079,k%4===0);cliff([x+30*s,0,zz],.39,.083+k*.016,.36)}
 for(let h of [20,12,6]){
 if(k>1&&k<5&&h<18)continue
 foliage[2]([x+31.8*s,h,zz],5,6,1,Math.PI/2)
 foliage[1]([x+31.76*s,h+2.31,zz],7,3.73,1,Math.PI/2,0,0x82aa9a)
 }
 }

 for(let a=-3;a<=3;a++){
 cliff([x+7*a,0,z+29*s],.32,.07+r()*.13,.43);tree([x+7*a,.11,z+31*s],.96+r()*.66,a%4===0)
 }
 }
 if(i%2===0)tower([x,24,z-s*17],1.5,1.77,1.5)
 for(let n of [-1,1]){
 falls((u,y,v)=>[x+n*19+u,y,z+(v+5)*s],s===1?0:Math.PI,16,17+r()*10)
 cliff([x+n*19,0,z-8*s],.82,1.39,.73)
 }
 }
 function draw(sight:Sight,t:number){
  spray.offset.y=t*.62;white.offset.y=t*.936;water.offset.set(-t*.093,t*.058)
  submit(sight)
 }
 function sign(p:Pt,a:number,color:string,w:number,h:number){
 for(let d of [-1,1]){radiance([p[0]+Math.cos(a)*.26*d,p[1],p[2]-Math.sin(a)*.26*d],w*3,h*1.75,1,a+d*1.47,0,color)}
 }
 return {block,side,facade,draw,sign}
}
