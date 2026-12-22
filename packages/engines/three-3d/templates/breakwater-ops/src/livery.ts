import * as T from 'three'
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js'
import {paint,rng,pi} from './visual'

// Shared print sheet: different aspect ratios for tall batteries and wide cargo.
export function cargoGraphics(scene:T.Group){
 const random=rng(238)
 let ctx:CanvasRenderingContext2D
 const sheet=paint(2048,2048,c=>{ctx=c})
 sheet.anisotropy=8
 const keys=new Map<string,number>(),cards:T.BufferGeometry[]=[]
 function print(id:string,w:number,h:number,dark:boolean,side:boolean,index:number){
   const c=ctx,s=1024/w
   c.save();c.translate((index%2)*1024,Math.floor(index/2)*512)
   c.beginPath();c.rect(0,0,1024,512);c.clip()
   c.scale(s,512/h)
   const white='#fff7e2',black='#0d1c2b',ink=dark?black:white
   function line(color:string,width:number,...points:number[]){
    c.strokeStyle=color;c.lineWidth=width;c.beginPath();c.moveTo(points[0],points[1])
    for(let j=2;j<points.length;j+=2)c.lineTo(points[j],points[j+1])
    c.stroke()
   }
   function bar(color:string,x:number,y:number,w:number,h:number){c.fillStyle=color;c.fillRect(x,y,w,h)}
   function text(label:string,color:string,x:number,y:number,sz:number,weight='bold'){
    c.font=weight+' '+sz+'px Arial';c.fillStyle=color;c.fillText(label,x,y)
   }
   c.save()
   c.transform(1,0,-.38,1,0,0)
   for(let j=0;j<4;j++)bar(j===1?'#f0fbff2c':'#01122528',w*.29+j*.45,0,.43,h)
   c.restore()
   const glow=c.createLinearGradient(0,0,0,h)
   glow.addColorStop(0,'#000e1ec4');glow.addColorStop(.21,'#050d2222');glow.addColorStop(.38,'#ffe8bc19')
   glow.addColorStop(.68,'#10183400');glow.addColorStop(1,'#0c162bba')
   c.fillStyle=glow;c.fillRect(0,0,w,h)
   const center=w*.5
   for(const k of [-1,1]){
    c.save();c.translate(center,0);c.scale(k,1)
    const a=w*.5-.12
    for(const dy of [0,.013]){
     const paint=dy?'#fff4ca63':'#00162abc'
     line(paint,.009,.06,h*.198+dy,a*.64,h*.198+dy,a*.83,h*.29+dy,a*.83,h*.68+dy,a*.7,h*.8+dy,.08,h*.8+dy)
     line(paint,.008,.12,h*.835+dy,a*.53,h*.835+dy,a*.65,h*.977+dy)
    }
    bar('#102139aa',a*.79,.3*h,.016,.29*h)
    bar('#f8fbef88',a*.76,.3*h,.008,.2*h)
    for(const y of [.27,.72,.86]){
     c.fillStyle='#030c1c';c.beginPath();c.arc(a*.69,y*h,.023,0,2*pi);c.fill()
     bar('#8294a8',a*.68,y*h-.005,.019,.01)
    }
    for(let j=0;j<9;j++)bar(j%4===0?ink:'#1124389c',.018+j*.036,h*.85,.017,.017)
    c.restore()
   }
   const size=Math.min(h*.54,w*.362)
   c.textAlign='center'
   if(!side){
    const baseline=h*.514+size*.345
    text(id,ink,center-.026,baseline,size,'italic 1000')
    bar(ink,center-w*.144,h*.754,w*.288,.008)
    text('T I D A L    /    B A Y',ink,center,h*.736,Math.min(.059,w*.032))
   }else{
    c.save();c.translate(center,h*.49);c.transform(1,0,-.44,1,0,0)
    for(let i=-1;i<=1;i++)bar(ink,i*.16-.06,-.153+i*.064,.122,.306)
    c.restore()
    text('BREAKER',ink,center,h*.74,.075,'italic 1000')
   }
   c.textAlign='left'
   const x=w*.168,y=h*.38
   bar(black,x,y,.23,.17);bar('#ffb817',x,y,.23,.044)
   text('CAUTION',black,x+.015,y+.037,.04,'900')
   text('HIGH VOLT',white,x+.013,y+.092,.032)
   for(let j=0;j<31;j++)bar(white,x+.015+j*.0066,y+.114,.001+random()*.004,.036)
   for(let j=0;j<6;j++)bar(ink,w*.75,h*.36+j*.026,.051+random()*.074,.009)
   c.globalCompositeOperation='destination-out'
   for(let j=0;j<3750;j++)bar('#010101b4',random()*w,random()*h,.003+random()**9*.075,random()*.009)
   c.globalCompositeOperation='source-over'
   for(let j=0;j<1100;j++){
    const x=random()*w,y=(j%2?h:0)+(j%2?-1:1)*random()**3*.23
    bar(j%3?'#14283669':'#fffac87a',x,y,.004+random()**5*.042,.003+random()*.012)
   }
   c.restore()
 }
 function stamp(x:number,y:number,d:number,w:number,h:number,angle:number,id:string,dark:boolean,side=false){
  const key=(side?'side':id)+dark
  if(!keys.has(key)){print(id,w,h,dark,side,keys.size);keys.set(key,keys.size)}
  const i=keys.get(key)!
  const g=new T.PlaneGeometry(w,h),uv=g.attributes.uv
  for(let j=0;j<uv.count;j++)uv.setXY(j,(i%2+.008+uv.getX(j)*.984)/2,(3-Math.floor(i/2)+.012+uv.getY(j)*.976)/4)
  cards.push(g.rotateY(angle).translate(x,y,-d))
 }
 function apply(){
  const m=new T.MeshBasicMaterial({map:sheet,transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-1})
  scene.add(new T.Mesh(mergeGeometries(cards),m))
 }
 return {stamp,apply}
}
