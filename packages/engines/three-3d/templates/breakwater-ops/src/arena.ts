import {cargoGraphics} from './livery'
import * as T from 'three'
import {RoundedBoxGeometry} from 'three/addons/geometries/RoundedBoxGeometry.js'
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js'
import {createStylizedCelMaterial,attachSmoothOutline} from '@pressmake/three-runtime/cel-material'
import {paint,V,pi,rng,plate,grain,radial,sprite} from './visual'

export function arena(scene:T.Group){
 const random=rng(1277),noise=grain(),halo=radial(),walls:any[]=[],supplies:any[]=[]
 const chalk=0xe3e8e9,snow=0xfff9ea,ink=0x162537,navy=0x33425a,grey=0x748aa1,carbon=0x202733
 const red=0xf33331,yellow=0xffad0a,orange=0xff641c,ocean=0x097da3,aqua=0x66faff
 const stone=new T.MeshStandardMaterial({vertexColors:true,roughness:.77,metalness:.15,envMapIntensity:.36})
 // A low-resolution occupancy volume supplies soft contact shade between
 // neighbouring pieces, including undersides that the directional map misses.
 const voxels=new Uint8Array(256*80*320)
 const field=new T.Data3DTexture(voxels,256,80,320)
 field.format=T.RedFormat;field.minFilter=T.LinearMipmapLinearFilter;field.magFilter=T.LinearFilter
 field.generateMipmaps=true;field.needsUpdate=true
 const bounds=new T.Box3()
 function occupy(g:T.BufferGeometry,m:T.Matrix4){
   if(!g.boundingBox)g.computeBoundingBox()
   bounds.copy(g.boundingBox!).applyMatrix4(m)
   const p=bounds.min.multiplyScalar(8).round(),q=bounds.max.multiplyScalar(8).round()
   const x0=Math.max(0,p.x+128),x1=Math.min(256,q.x+128)
   if(x1<=x0)return
   for(let z=Math.max(0,p.z+240);z<Math.min(320,q.z+240);z++){
    for(let y=Math.max(0,p.y);y<Math.min(80,q.y);y++){
     const j=(z*80+y)*256;voxels.fill(255,j+x0,j+x1)
    }
   }
 }
 stone.onBeforeCompile=shader=>{
  shader.uniforms.wear={value:noise};shader.uniforms.density={value:field}
  shader.vertexShader='varying vec3 panelP,wallN;\n'+shader.vertexShader.replace('#include <begin_vertex>','#include <begin_vertex>\n panelP=position;wallN=normal;')
  shader.fragmentShader='varying vec3 panelP,wallN; uniform highp sampler3D density;uniform sampler2D wear;\n'+shader.fragmentShader.replace('#include <color_fragment>',`
   #include <color_fragment>
   vec3 n=normalize(wallN);
   vec2 uvW=vec2(panelP.x+panelP.z,panelP.y+.52*panelP.z*n.y);
   vec3 baseWear=texture2D(wear,uvW*vec2(.52,.12)).rgb;
   vec3 scrapes=texture2D(wear,uvW*vec2(.31,2.8)).rgb;
   vec3 grid=vec3(256.,80.,320.);
   vec3 voxel=panelP*8.+vec3(128.,0.,240.);
   float occlusion=.83*textureLod(density,(voxel+n*1.65)/grid,1.34).r+
        .77*textureLod(density,(voxel+n*3.6)/grid,2.83).r;
   float ao=1.-clamp(occlusion,0.,.78);
   diffuseColor.rgb*=.58+.52*baseWear.g+.24*scrapes.r+.21*baseWear.b;
   float edge=clamp(length(fwidth(n)),0.,1.);
   float scuff=smoothstep(.68,.8,scrapes.r+.28*edge)*smoothstep(.38,.72,baseWear.g);
   diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.25,.253,.267),.88*scuff);
  `).replace('#include <roughnessmap_fragment>',`
   float roughnessFactor=clamp(.245+.56*baseWear.g-.15*edge,.2,.79);
  `).replace('#include <normal_fragment_maps>',`
   normal=normalize(normal+.074*vec3(scrapes.r-.5,baseWear.b-.5,0.));
  `).replace('#include <opaque_fragment>',`
   float rim=pow(1.-max(0.,dot(normalize(vViewPosition),normal)),3.);
   vec3 glint=vec3(.62,.87,1.)*(.105*rim+.15*edge)*ao;
   float sunlit=smoothstep(0.,.9,dot(n,normalize(vec3(-.77,.87,-.7))));
   outgoingLight=outgoingLight*mix(vec3(.55,.69,.83),vec3(1.27,1.16,.96),sunlit)*ao+glint;
   #include <opaque_fragment>
  `)
 }
 const glass=new T.MeshStandardMaterial({color:0x106f8e,metalness:.72,roughness:.17,envMapIntensity:1.45})
 glass.onBeforeCompile=shader=>{
  shader.vertexShader='varying vec3 glassP;\n'+shader.vertexShader.replace('#include <begin_vertex>','#include <begin_vertex>\n glassP=position;')
  shader.fragmentShader='varying vec3 glassP;\n'+shader.fragmentShader.replace('#include <opaque_fragment>',`
   float yy=glassP.y;
   float xx=glassP.x+.46*glassP.z;
   float fade=smoothstep(4.65,6.37,yy);
   float slats=step(.78,fract(yy*11.8));
   vec3 reflected=reflect(-normalize(vViewPosition),normal);
   float reflection=abs(fract(xx*.115-yy*.16+.36*reflected.x)-.37);
   outgoingLight=outgoingLight*.47+mix(vec3(.015,.049,.10),vec3(.018,.31,.48),fade);
   outgoingLight+=vec3(.12,.28,.33)*(1.-smoothstep(.005,.069,reflection))*(.14+.27*fade);
   outgoingLight+=.037*slats*vec3(.33,.68,.85);
   #include <opaque_fragment>`)
 }
 const neon=new T.MeshBasicMaterial({vertexColors:true})
 const farMat=new T.MeshLambertMaterial({vertexColors:true})
 const cel=createStylizedCelMaterial({color:0xff5314})
 type Batch={index:number[],pos:number[],norm:number[],rgb:number[]}
 const batches=new Map<T.Material,Batch>()
 const bevels=new Map<string,T.BufferGeometry>()
 const normalMatrix=new T.Matrix3(),tint=new T.Color()
 const base=new T.BoxGeometry(),pillar=new T.CylinderGeometry(1,1,1,12),dummy=new T.Object3D()
 const scratch=V()
 function put(g:T.BufferGeometry,col:number,x:number,y:number,d:number,w:number,h:number,l:number,rot?:T.Quaternion,mat:T.Material=stone){
   dummy.position.set(x,y,-d);dummy.scale.set(w,h,l);dummy.quaternion.identity()
   if(rot)dummy.quaternion.copy(rot)
   dummy.updateMatrix()
   if(mat===stone)occupy(g,dummy.matrix)
   normalMatrix.getNormalMatrix(dummy.matrix)
   tint.set(col)
   let batch=batches.get(mat)
   if(!batch){batch={index:[],pos:[],norm:[],rgb:[]};batches.set(mat,batch)}
   const {pos,norm,rgb,index}=batch,offset=pos.length/3
   for(let j=0;j<g.attributes.position.count;j++){
    scratch.fromBufferAttribute(g.attributes.position,j).applyMatrix4(dummy.matrix)
    const a=.68+.32*Math.min(1,Math.max(0,scratch.y*1.6))
    rgb.push(tint.r*a,tint.g*a,tint.b*a)
    pos.push(scratch.x,scratch.y,scratch.z)
    scratch.fromBufferAttribute(g.attributes.normal,j).applyNormalMatrix(normalMatrix)
    norm.push(scratch.x,scratch.y,scratch.z)
   }
   if(g.index)for(let i=0;i<g.index.count;i++)index.push(offset+g.index.getX(i))
   else for(let i=0;i<g.attributes.position.count;i++)index.push(offset+i)
 }
 const turn=(x=0,y=0,z=0)=>new T.Quaternion().setFromEuler(new T.Euler(x,y,z))
 function box(c:number,x:number,y:number,d:number,w:number,h:number,l:number,r=0,rot?:T.Quaternion,m:T.Material=stone){
  if(r){
   const key=[w,h,l,r].join('|')
   let shape=bevels.get(key)
   if(!shape){shape=new RoundedBoxGeometry(w,h,l,1,r);bevels.set(key,shape)}
   put(shape,c,x,y,d,1,1,1,rot,m)
  }
  else put(base,c,x,y,d,w,h,l,rot,m)
 }
 function rod(c:number,a:number[],b:number[],w:number,l=0,m:T.Material=stone){
  const v=V(b[0]-a[0],b[1]-a[1],a[2]-b[2]),h=v.length()
  put(l?base:pillar,c,(a[0]+b[0])/2,(a[1]+b[1])/2,(a[2]+b[2])/2,w,h,l||w,new T.Quaternion().setFromUnitVectors(V(0,1,0),v.normalize()),m)
 }
 function block(x:number,d:number,w:number,h:number,l:number){walls.push({x,d,w:w/2,l:l/2,h})}
 // All fixed stencils share one atlas and one draw.
 const plates:T.BufferGeometry[]=[],labels=new Map<string,number>()
 let graphics:CanvasRenderingContext2D
 const atlas=paint(2048,1024,c=>{graphics=c})
 atlas.anisotropy=4
 function sign(x:number,y:number,d:number,w:number,h:number,text:string,col='#ffffff',a=0){
  const key=text+col
  if(!labels.has(key)){
   const i=labels.size;labels.set(key,i)
   const c=graphics
   c.save();c.translate((i%4)*512,Math.floor(i/4)*256)
   c.font='italic 1000 232px Arial';c.textAlign='center';c.fillStyle=col;c.translate(247,214)
   c.scale(Math.min(1.55,453/c.measureText(text).width),1);c.fillText(text,0,0);c.restore()
  }
  const i=labels.get(key)!,g=new T.PlaneGeometry(w,h),uv=g.attributes.uv
  for(let j=0;j<uv.count;j++)uv.setXY(j,(i%4+.01+.98*uv.getX(j))/4,(3-Math.floor(i/4)+.015+.97*uv.getY(j))/4)
  plates.push(g.rotateY(a).translate(x,y,-d))
 }
 const banner=paint(512,1024,(c,W,H)=>{
   c.fillStyle='#f12e28';c.fillRect(0,0,W,H)
   c.fillStyle='#c31730';c.beginPath();c.moveTo(0,280);c.lineTo(W,70);c.lineTo(W,660);c.lineTo(0,914);c.fill()
   c.fillStyle='#ff5732';c.fillRect(0,0,18,H)
   c.fillStyle='#fff8ea';c.textAlign='center';c.font='bold italic 39px Arial';c.fillText('B R E A K E R',254,771)
   for(let i=0;i<3;i++){
    c.beginPath();c.moveTo(65+i*96,534+i*64);c.lineTo(168+i*96,323+i*64);c.lineTo(272+i*96,323+i*64);c.lineTo(141+i*96,534+i*64);c.fill()
   }
   for(let j=0;j<20;j++)c.fillRect(j*28-10,920,10,48)
   c.fillRect(65,171,382,4)
   c.save()
   c.globalCompositeOperation='destination-over'
   c.fillStyle='#ef391c';c.fillRect(0,0,W,H)
   c.restore()
   c.fillStyle='#0c1c36';c.beginPath();c.moveTo(0,982);c.lineTo(W,806);c.lineTo(W,1024);c.lineTo(0,1024);c.fill()
   c.fillStyle='#ff7642';c.beginPath();c.moveTo(0,961);c.lineTo(W,785);c.lineTo(W,797);c.lineTo(0,973);c.fill()
   for(let j=0;j<20;j++){
     c.fillStyle='#f4e5ad';c.fillRect(136+j*17,982-j*5.85,9,19)
     for(let i=0;i<15;i++){
      c.fillStyle='#5e122561';c.beginPath();c.arc(i*22,44+j*18,Math.max(.5,6-j*.28-i*.26),0,pi*2);c.fill()
     }
   }
   c.fillStyle='#fff1e6';c.font='900 33px Arial';c.fillText('T I D A L    /    07',273,215)
   const sheen=c.createLinearGradient(0,0,512,0)
   for(let j=0;j<=8;j++)sheen.addColorStop(j/8,j%2?'#ffdda324':'#2307224d')
   c.fillStyle=sheen;c.fillRect(0,0,W,H)
   for(let i=0;i<920;i++)c.clearRect(random()*W,random()*H,random()*4,random()*5)
 })
 function flag(x:number,y:number,d:number,w:number,h:number,angle=0){
   const p=plate(scene,banner,x,y,-d,w,h,angle);p.material.side=T.DoubleSide;p.material.alphaTest=.5
   box(ink,x,y+h*.5,d,w+.26,.19,.18,0,turn(0,angle))
   box(grey,x,y-h*.5,d,w+.08,.085,.09,0,turn(0,angle))
 }
 // The two bases have different silhouettes but share the same cover footprint.
 for(const side of [-1,1]){
  const d=10+side*17,col=side>0?red:ocean,letter=side>0?'02':'01'
  block(0,d,28.6,4,2)
  box(ink,0,1.92,d,28.6,3.97,2,.19)
  box(chalk,0,3.42,d,29,1.36,2.35,.19)
  box(col,0,3,d-side*1.14,28,.31,.13)
  box(carbon,0,1.57,d-side*1.047,6,3.1,.2)
  for(let j=0;j<11;j++)box(navy,0,.17+j*.251,d-side*1.157,5.89,.214,.05)
  for(const k of [-1,1]){
   box(chalk,k*3.38,1.52,d-side*.97,.57,3.1,1.32,.12,turn(0,0,k*.2))
   box(aqua,k*3.37,1.62,d-side*1.638,.088,1.94,.06,0,turn(0,0,k*.2),neon)
   for(let j=0;j<9;j++)box(grey,k*(4.2+j*1.1),1.34,d-side*1,.89,2.46,.18,.08)
  }
  for(const k of [-1,1]){
   for(let j=0;j<5;j++){
    box(navy,k*(4.8+j*1.02),3.66,d-side*1.185,.98,.16,.04)
    box(aqua,k*(4.8+j*1.02),3.66,d-side*1.212,.79,.034,.034,0,undefined,neon)
   }
   box(ink,k*3.9,4.59,d,.27,.91,1.28)
   box(grey,k*3.9,4.68,d-side*.67,.18,.48,.094)
   rod(ink,[k*2.3,4.55,d-side*.98],[k*4.28,4.55,d-side*.98],.039)
  }
  box(ink,0,5.49,d+side*2,11,3.23,5,.58)
  box(ocean,0,5.72,d+side*1.7,11.2,1.78,5,.44,undefined,glass)
  box(chalk,0,7.22,d+side*1.9,12.3,1.27,6.5,.54)
  box(col,0,7.22,d-side*1.29,9.84,.49,.19)
  box(navy,0,6.57,d-side*.87,12,.25,1.38,.074)
  box(ink,0,4.72,d-side*.88,11.72,.26,.68,.08)
  box(ink,0,7.8,d+side*1.9,11.76,.28,6.19,.09)
  box(chalk,0,8,d+side*2.4,10,.21,4.88,.099)
  for(const k of [-1,1]){
   // Rim catwalk, service access and curved power conduits.
   box(navy,k*4.19,4.06,d-side*.98,4.8,.24,1.66,.084)
   box(grey,k*4.2,4.16,d-side*1.74,4.95,.092,.174)
   box(ink,k*4.41,7.194,d-side*1.41,2.36,.293,.16)
   for(let j=0;j<6;j++){
    const x=k*(2.1+.84*j)
    rod(carbon,[x,4.1,d-side*1.74],[x,4.78,d-side*1.74],.034)
    box(j===5?aqua:grey,k*(3.5+.37*j),7.196,d-side*1.512,.21,.117,.077,0,turn(0,0,-.45*k),j===5?neon:stone)
   }
   for(const y of [4.46,4.83])rod(y>4.6?yellow:ink,[k*1.82,y,d-side*1.74],[k*6.46,y,d-side*1.74],.033)
   rod(ink,[k*4.87,4.27,d-side*1.04],[k*5.81,6.59,d-side*1.04],.254,.53)
   rod(chalk,[k*4.87,4.27,d-side*1.26],[k*5.81,6.59,d-side*1.26],.223,.22)
   box(navy,k*7.06,4.19,d+side*.15,.58,5.48,1.67,.12)
   for(let j=0;j<3;j++){
    const x=k*(6.23+j*.34)
    const pipe=new T.CatmullRomCurve3([V(x,3.95,-d+side*.21),V(x,4.88,-d+side*.21),V(x,5.32,-d+side*.15),V(x+k*.61,5.84,-d-side*.38),V(x+k*1.31,5.86,-d-2*side)])
    put(new T.TubeGeometry(pipe,12,.138,8),j===0?orange:grey,0,0,0,1,1,1)
    put(pillar,ink,x,4.73,d-side*.21,.17,.164,.17)
   }
   box(ink,k*4.26,8.23,d+side*1.14,1.91,.45,2.28,.12)
   box(chalk,k*4.26,8.57,d+side*1.14,1.96,.27,2.4,.091)
   for(let i=0;i<3;i++)box(ink,k*(3.68+.506*i),8.54,d-side*.065,.33,.113,.05)
   box(aqua,k*3.93,6.531,d-side*1.577,2.53,.064,.067,0,undefined,neon)
   sprite(scene,halo,0x58ccff,k*3.93,6.46,-d+side*1.68,4.2,.48,.67)
  }
  // Central radio pedestal, tilted parabolic mesh and counterweighted boom.
  const baseZ=d+3*side
  put(pillar,navy,0,8.54,baseZ,1.13,1.03,1.13)
  put(pillar,chalk,0,8.99,baseZ,1.25,.26,1.25)
  put(pillar,col,0,8.98,baseZ,1.28,.114,1.28)
  rod(grey,[0,9.1,baseZ],[.78,10.57,baseZ],.24,.29)
  const dish=new T.LatheGeometry([0,.35,.7,1,1.32,1.69,2].map(r=>new T.Vector2(r,.18*r*r)),36)
  dish.computeVertexNormals()
  const orient=turn(0,.21,-.67)
  put(dish,chalk,.73,10.23,baseZ,1,1,1,orient)
  const rim=new T.TorusGeometry(1.99,.064,6,36)
  rim.rotateX(pi/2);rim.translate(0,.72,0)
  put(rim,navy,.73,10.23,baseZ,1,1,1,orient)
  const reverse=dish.clone()
  const ids=reverse.index!.array
  for(let n=0;n<ids.length;n+=3){const i=ids[n];ids[n]=ids[n+1];ids[n+1]=i}
  reverse.computeVertexNormals()
  put(reverse,grey,.73,10.2,baseZ,1,1,1,orient)
  rod(ink,[.73,10.23,baseZ],[1.99,11.81,baseZ],.071)
  put(pillar,orange,1.99,11.81,baseZ,.19,.56,.19,orient)
  for(let i=0;i<8;i++){
   const a=pi*.25*i,pt=V(Math.cos(a)*1.97,.72,Math.sin(a)*1.97).applyQuaternion(orient)
   rod(grey,[.73+pt.x,10.23+pt.y,baseZ-pt.z],[1.99,11.81,baseZ],.021)
  }
  for(let j=-4;j<=4;j++)box(ink,j*1.12,5.74,d-side*.87,.13,1.93,.38,0,turn(0,0,.29))
  for(let j=0;j<4;j++)box(snow,0,4.19+j*.066,d-side*1.24,7,.04,.18)
  box(ink,0,4.19,d-side*1.37,3.8,3.13,.18,.089)
  box(col,0,4.19,d-side*1.463,3.54,2.906,.15,.07)
  for(const k of [-1,1])for(const j of [-1,1])
    box(snow,k*1.52,4.19+j*1.245,d-side*1.55,.204,.04,.03)
  const sector=paint(512,416,(c,w,h)=>{
    c.fillStyle=side>0?'#d62323':'#00659b';c.fillRect(0,0,w,h)
    c.fillStyle=side>0?'#fa3922':'#069dd7'
    c.beginPath();c.moveTo(0,0);c.lineTo(468,0);c.lineTo(240,416);c.lineTo(0,416);c.fill()
    c.fillStyle='#181e2d';c.fillRect(0,0,w,54)
    c.textAlign='center';c.fillStyle='#fff8e2';c.font='900 32px Arial';c.fillText('T I D A L    B A Y',256,39)
    c.font='italic 1000 322px Arial';c.fillText(letter,242,336)
    for(let j=0;j<15;j++)c.fillRect(52+j*28,373,j%5?14:22,8)
    for(let j=0;j<70;j++){c.fillStyle='#0e142923';c.fillRect(0,j*6,w,2)}
  })
  plate(scene,sector,0,4.2,side*1.56-d,3.52,2.894,side>0?0:pi)
  // Cable runs, canopy ribs, instrument masts and stadium lighting.
  for(const k of [-1,1]){
    const z=d-side*1.819
    box(ink,k*1.877,4.21,z,.184,3.26,.295)
    box(col,k*1.894,4.11,z-side*.13,.114,2.63,.102)
    box(snow,k*1.88,4.7,z-side*.19,.057,1.23,.06,0,undefined,neon)
    for(let j=0;j<4;j++)box(navy,k*1.88,3.06+j*.183,z-side*.182,.18,.091,.139,0,turn(0,0,-.39*k))
    for(let j=0;j<6;j++){
     const x=k*(6.26+j*.35)
     box(ink,x,3.72,d-side*1.24,.211,.69,.34,0,turn(0,0,.31*k))
     box(grey,x,3.71,d-side*1.42,.077,.47,.04,0,turn(0,0,.31*k))
    }
    for(const y of [8.18,8.51])rod(y<8.4?ink:yellow,[k*.52,y,d+.51*side],[k*5.16,y,d+.51*side],.027)
    for(let i=0;i<6;i++)box(ink,k*(.89+.827*i),8.18,d+.51*side,.053,.69,.066)
    const mastX=k*6.8,base=d+side*2
    for(let j=0;j<3;j++){
     const x=mastX+(j-1)*.48
     rod(ink,[x,6.85,base],[x,10.23,base],.07,.074)
     box(snow,x,9.1,base,.113,1.17,.134)
    }
    box(ink,mastX,10.25,base,2.8,1.18,.54)
    for(let j=0;j<6;j++)for(const m of [-1,1]){
      const x=mastX+(j-2.5)*.46
      box(grey,x,10.27+m*.243,base-side*.284,.4,.41,.106)
      box(snow,x,10.27+m*.243,base-side*.35,.297,.309,.053,0,undefined,neon)
    }
    sprite(scene,halo,0xb8faff,mastX,10.25,-base+side*.78,6.8,3.66,.89)
    const cable=new T.CatmullRomCurve3([V(mastX,9.91,-base),V(k*8.6,8.89,-d),V(k*10,9.72,-d+side*.27)])
    put(new T.TubeGeometry(cable,12,.024,5),ink,0,0,0,1,1,1)
  }

  for(let j of [0,3]){
   const x=(j-1.5)*2.17,h=2.13+j*.52
   rod(ink,[x,7.6,d],[x,7.6+h,d],.046);box(grey,x,8.03,d,.58,.59,.39)
   box(red,x,7.6+h,d,.11,.16,.11,0,undefined,neon)
  }
  for(const k of [-1,1]){
   const x=k*10
   box(chalk,x,4,d+side*2.5,4.9,8,4,.45)
   box(navy,x,7.5,d+side*2.5,5.1,.68,4.2,.21)
   box(col,x,7.94,d+side*2.5,5.3,.4,4.39)
   flag(x,6.83,d-side*.04,2.29,6.11,side>0?0:pi)
  }
 }
 // Perimeter, terraced spectator galleries and angled trusses
 for(const k of [-1,1]){
  const x=k*14.45
  block(x,10,1,2.8,32.2)
  box(navy,x,1.28,10,1,2.66,32.2)
  for(let j=0;j<8;j++){
   const z=-4+j*4
   box(chalk,x-k*.24,1.64,z,.73,1.91,3.94,.12)
   box(orange,x-k*.56,2.27,z,.134,.24,3.9)
   for(let i=0;i<6;i++)box(ink,x-k*.627,1.23,z-1.3+i*.23,.04,.69,.11,0,turn(.39))
   box(ink,x,2.78,z,.97,.33,4)
   rod(ink,[x,2.57,z],[x,3.9,z],.06)
  }
  for(let h=0;h<3;h++)rod(yellow,[x,3.32+h*.24,-6],[x,3.32+h*.24,26],.04)
  for(const side of [-1,1]){
   const d=10+side*11.4
   box(ink,x+k*2,3.4,d,5.4,6.35,9,.34)
   box(chalk,x+k*2,6.7,d,6.3,1.33,10,.47)
   box(orange,x+k*2,6.45,d,6.37,.37,10.04)
   for(let m=-4;m<=4;m++){
    box(navy,x-k*.846,4.041,d+m,.33,.91,.08,0,turn(.25))
    box(chalk,x-k*.8,5.93,d+m,.08,.088,.89)
    box(ink,x-k*.863,5.45,d+m,.068,.42,.9)
    box(m%3?0xffad46:aqua,x-k*.9,5.47,d+m,.032,.12,.74,0,undefined,neon)
   }
   for(let j=-4;j<=4;j++){
    box(0x135470,x-k*.73,4.68,d+j,.18,1.98,.89,0,undefined,glass)
    rod(chalk,[x-k*.79,4,d+j],[x-k*.79,5.78,d+j+.3],.077,.065)
   }
   for(const a of [-1,1])rod(snow,[x-k*.75,2.5,d+a*3.3],[x-k*1.24,6.75,d+a*4.63],.44,.68)
  }
  const z=13
  for(let j=0;j<4;j++){
   const f=new T.CatmullRomCurve3([V(x-k*.8,7.2,-2),V(x-k*1.4,7.9-j*.25,-9),V(x-k*3.1,11.86,-13),V(x-k*1.7,8.94-j*.25,-17),V(x,7.12,-22)])
   put(new T.TubeGeometry(f,30,j===0?.049:.026,5),j<3?ink:yellow,0,0,0,1,1,1)
  }
  rod(navy,[x,0,z],[x,12,z],.47,.69)
  rod(chalk,[x,3,z],[x-k*2,12,z],.68,.88)
  rod(ink,[x+k,12,z],[x-k*5,12,z],.21,.29)
  flag(x-k*3.6,8.54,z,2.64,6.8,k*-.26)
  for(let j=0;j<6;j++)box(snow,x-k*(j*.53+2),12.35,z,.41,.39,.19,0,undefined,neon)
 }
 const graphicsSet=cargoGraphics(scene)
 function crate(x:number,d:number,w:number,l:number,h:number,col:number,id:string){
  block(x,d,w,h,l)
  box(ink,x,h/2,d,w-.16,h-.01,l-.17,.15)
  box(col,x,h*.53,d,w-.12,h*.76,l-.11,.14)
  for(const k of [-1,1]){
   for(const y of [.135,h-.135]){
    box(navy,x,y,d+k*(l/2-.1),w-.17,.18,.19,.045)
    box(navy,x+k*(w/2-.09),y,d,.17,.18,l-.14)
   }
   for(const j of [-1,1]){
    const X=x+k*(w/2-.18),D=d+j*(l/2-.18)
    box(carbon,X,h*.5,D,.36,h,.36,.065)
    box(grey,X,h*.55,D,.38,h*.53,.38,.05)
    box(yellow,X,h*.76,D,.39,.109,.39)
    box(ink,X,h*.5,D,.39,.13,.39)
   }
   const Z=d+k*(l/2-.041),X=x+k*(w/2-.06)
   for(let j of [-1,1]){
    box(ink,x+j*(w*.5-.424),h*.49,Z,.037,h*.35,.06)
    box(grey,x+j*(w*.5-.423),h*.49,Z+k*.04,.019,h*.32,.03)
    box(ink,X,h*.53,d+j*(l*.5-.49),.042,h*.45,.086)
   }
   box(ink,x,h*.751,Z,w*.57,.177,.09,.03)
   box(aqua,x,h*.75,Z+k*.05,w*.37,.052,.034,0,undefined,neon)
   for(let j=-1;j<2;j++)box(navy,X,h*.48,d+j*.18,.03,.36,.102,0,turn(.4))
   graphicsSet.stamp(x,h*.53,Z-k*.011,w-.41,h*.76,k<0?0:pi,id,col===chalk)
   graphicsSet.stamp(X+k*.007,h*.53,d,l-.39,h*.76,k*pi/2,id,col===chalk,true)
   for(const j of [-1,1]){
    const K=x+j*(w*.5-.23)
    box(ink,K,h-.062,d,.28,.162,l-.12,.034)
    box(grey,K,h+.01,d,.167,.032,l-.24)
    for(let t=0;t<4;t++)box(ink,K,h+.029,d+(t-1.5)*.25,.118,.009,.048)
    box(ink,x+j*w*.221,h*.108,Z+k*.057,.373,.176,.08,.026)
    for(let u=-2;u<=2;u++){
      box(grey,x+j*w*.221+u*.061,h*.105,Z+k*.102,.029,.094,.019,0,turn(0,0,-.38))
      box(ink,K,h*.5+u*.053,Z+k*.139,.147,.019,.026)
    }
    box(ink,X+k*.028,h*.5,d+j*(l*.5-.29),.064,h*.7,.086)
    for(let u=0;u<3;u++)box(yellow,X+k*.06,h*.47+u*.051,d+j*(l*.5-.29),.017,.014,.078)
   }
   for(let t=0;t<6;t++)box(t===0?yellow:ink,x+(t-2.5)*.088,h-.112,Z+k*.073,.045,.098,.027,0,turn(0,0,-.46))
   for(let j of [-1,1]){
    const X=x+j*(w*.5-.2)
    for(const a of [-1,1]){
     const H=h*(.5+a*.298)
     rod(ink,[X,H,Z+k*.093],[X-j*w*.103,H+h*a*.151,Z+k*.093],.126,.108)
     rod(grey,[X,H,Z+k*.155],[X-j*w*.103,H+h*a*.151,Z+k*.155],.061,.059)
     put(pillar,carbon,X,H,Z+k*.142,.071,.129,.071,turn(pi*.5),stone)
     put(pillar,grey,X,H,Z+k*.206,.041,.021,.041,turn(pi*.5),stone)
     box(grey,X-j*w*.204,H+h*a*.159,Z+k*.05,.23,.095,.125,.023)
    }
    box(ink,X,h*.51,Z+k*.072,.17,h*.268,.112,.023)
    box(yellow,X,h*.49,Z+k*.132,.098,h*.153,.025)
    box(ink,X,h*.53,Z+k*.16,.052,.046,.057)
    box(ink,x+j*w*.228,h*.754,Z+k*.068,.183,.135,.085)
   }
   sprite(scene,halo,0x2de9ff,x,h*.75,-Z-k*.107,w*.59,.299,.88)
  }
  box(grey,x,h-.035,d,w-.66,.085,l-.52,.063)
 }
 function arch(x:number,d:number,side:number){
   const w=3.8,h=3.44,l=5.3,col=side<0?yellow:orange
   block(x,d,w,h,l)
   box(ink,x,h/2,d,w-.29,h,l-.3,.41)
   box(chalk,x,1.96,d,w-.18,2.2,l-.18,.34)
   for(const k of [-1,1]){
    const X=x+k*(w*.5-.088),D=d+k*(l*.5-.05)
    box(col,x,1.32,D,w-.28,2.49,.18,.07)
    box(ink,x,1.44,D+k*.1,w*.74,1.92,.057,.02)
    for(let i=-4;i<=4;i++)box(navy,x+i*.293,1.408,D+k*.15,.233,1.71,.079,.027)
    box(col,x,1.47,D+k*.195,2.31,.38,.038)
    sign(x,1.47,D+k*.229,1.8,.36,'//  H - 0'+(side<0?'1':'2'),'#18233a',k<0?0:pi)
    box(col,X,1.08,d,.18,.4,l-.6)
    for(let a of [-1,1]){
     box(grey,X+k*.025,1.83,d+a*1.04,.04,1.09,.026)
     box(ink,X+k*.047,1.48,d+a*1.04,.04,.14,.078)
     box(navy,x+a*1.5,1.84,D+k*.153,.223,.332,.078)
     box(yellow,x+a*1.5,1.807,D+k*.201,.166,.174,.03)
     for(let i=0;i<3;i++){
      box(ink,x+a*(.73+.178*i),.556,D+k*.181,.08,.162,.04,0,turn(0,0,-.48))
      box(grey,x+a*(.78+.108*i),2.16,D+k*.18,.051,.114,.04)
     }
    }
    sign(X+k*.036,1.797,d,1.46,.74,side<0?'H1':'H2','#29354a',k*pi/2)
    for(const a of [-1,1]){
     box(ink,X,1.71,d+a*2.29,.29,3.39,.48,.11)
     box(grey,X,1.92,d+a*2.29,.32,.82,.52,.07)
     rod(chalk,[x+a*1.69,.28,D+k*.031],[x+a*1.44,3.09,D+k*.031],.23,.22)
    }
    box(ink,X,2.46,d,.16,.29,4.1)
    for(let i=-4;i<=4;i++)box(grey,X+k*.09,2.44,d+i*.38,.031,.17,.26)
    box(chalk,x,2.97,D,w-.46,.42,.24,.091)
    box(ink,x,2.97,D+k*.114,1.9,.164,.06)
    box(snow,x,2.97,D+k*.148,1.68,.087,.12,0,undefined,neon)
   }
   box(col,x,3.27,d,w,.32,l,.159)
 }
 for(const k of [-1,1]){
  arch(k*8.55,3.3,k);arch(k*8.55,16.7,-k)
  crate(k*4.82,6.65,2.9,2,1.39,k<0?orange:ocean,'07')
  crate(k*4.82,13.35,2.9,2,1.39,k<0?ocean:orange,'07')
  crate(k*10.45,10,3.6,2.35,1.92,red,'K-2')
  crate(k*3.7,10,2.15,2.25,2.45,chalk,'03')
  for(const d of [-2.71,22.71])crate(k*3.7,d,3.8,1.47,1.78,ocean,'DT')
 }
 graphicsSet.apply()
 // Surface graphics and soft contact occlusion in a single atlas.
 const deck=paint(2048,2048,(c,w,h)=>{
  c.fillStyle='#8192a1';c.fillRect(0,0,w,h)
  for(let i=0;i<16;i++)for(let j=0;j<16;j++){
   const x=i*128,y=j*128
   c.fillStyle=['#8997a3','#8998aa','#8c9fad','#94a3b0'][Math.floor(random()*4)];c.fillRect(x,y,128,128)
   if(i<6||i>9){c.fillStyle='#26385245';c.fillRect(x,y,128,128)}
   c.fillStyle='#364761';c.fillRect(x,y,128,1.7);c.fillRect(x,y,1.7,128)
   c.fillStyle='#ffffff81';c.fillRect(x+2,y+2,124,1)
   for(let a of [7,121])for(let b of [7,121]){c.fillStyle='#344153';c.fillRect(x+a,y+b,2,2)}
   for(let a=0;a<5;a++)c.fillRect(x+43+a*9,y+117,5,3)
  }
  c.translate(1024,1024)
  for(let k=0;k<2;k++){
   c.rotate(pi)
   c.fillStyle='#fbffff';c.fillRect(-185,-1024,5,2048)
   c.fillStyle='#ffb329';c.fillRect(-202,-1024,12,2048)
   c.fillStyle='#334452';c.fillRect(-255,-1024,33,2048)
   for(let j=-1024;j<1024;j+=14){c.fillStyle='#526271';c.fillRect(-252,j,27,9)}
   c.fillStyle='#f4faff';c.fillRect(787,-1024,8,2048)
   c.fillStyle='#ff9321';c.fillRect(-885,-646,632,20)
   for(let j=-1024;j<1024;j+=48){
    c.fillStyle='#ffffffbd';c.fillRect(-179,j,17,4)
    c.save();c.translate(810,j);c.transform(1,.7,0,1,0,0);c.fillStyle='#ffb011';c.fillRect(0,0,90,23);c.restore()
   }
   c.fillStyle='#fff9e9'
   for(let j=0;j<2;j++){
    c.beginPath();c.moveTo(-68,495+j*42);c.lineTo(0,455+j*42);c.lineTo(68,495+j*42);c.lineTo(68,515+j*42);c.lineTo(0,475+j*42);c.lineTo(-68,515+j*42);c.fill()
   }
   c.font='900 44px Arial';c.textAlign='center';c.fillText('D O C K   //   0'+(k+1),0,608,255)
  }
  c.strokeStyle='#ffac16';c.lineWidth=11;c.beginPath();c.arc(0,0,146,0,pi*2);c.stroke()
  c.fillStyle='#ffffff';c.font='900 italic 124px Arial';c.fillText('07',0,44)
  for(let i=0;i<53000;i++){
   c.fillStyle=i%2?'#f9f9f929':'#23304833';c.fillRect(random()*2048-1024,random()*2048-1024,.6+random()**8*16,.6+random()*2)
  }
  // Flush service plates, inset fasteners and recessed lane drains.
  for(let row=-7;row<8;row++)for(let i=-7;i<8;i++){
    c.save();c.translate(i*128,row*128)
    for(let k=0;k<4;k++){
     c.rotate(pi*.5);c.fillStyle='#142436c0';c.beginPath()
     c.moveTo(0,14);c.lineTo(14,0);c.lineTo(14,2);c.lineTo(2,14);c.fill()
     c.fillRect(5,5,5,5);c.fillStyle='#c1cede';c.fillRect(6,6,3,2)
     c.fillStyle='#1e305984';c.fillRect(12,1,40,1)
     c.fillStyle='#d9efeff0';c.fillRect(11,3,26,.94)
    }
    c.restore()
  }
  for(const k of [-1,1]){
   c.save();c.scale(k,1)
   c.fillStyle='#24303e';c.fillRect(208,-1024,42,2048)
   c.fillStyle='#91a9bb';c.fillRect(208,-1024,3,2048);c.fillRect(246,-1024,3,2048)
   for(let j=-1024;j<1024;j+=8){
    c.fillStyle='#61707b';c.fillRect(212,j,33,4);c.fillStyle='#bacac8';c.fillRect(212,j,33,1)
    c.fillStyle='#38425a';c.fillRect(227,j,4,7)
   }
   for(let j=-896;j<1024;j+=256){
    c.fillStyle='#182535';c.fillRect(156,j-28,24,56)
    c.fillStyle='#ffcf52';c.fillRect(160,j-21,6,42)
    c.fillStyle='#ebffff';c.fillRect(167,j-21,4,42)
   }
   for(let j=-970;j<1024;j+=128){
    c.fillStyle='#0b284467';c.fillRect(73,j,34,10);c.fillStyle='#adbfcb';c.fillRect(74,j+10,33,1)
    for(let i=0;i<6;i++){c.fillStyle='#15222e';c.fillRect(76+i*5,j+1,3,7)}
   }
   c.restore()
  }
  // Wind-blown scuffs and the projected shadows of fixed covers. Dynamic
  // shadows are left to the sun so soldiers stay attached to the deck.
  for(let i=0;i<2400;i++){
    c.save();c.translate(random()*1900-950,random()*1900-950);c.rotate(random()*.5-.25)
    c.fillStyle=i%3?'#0e224519':'#f5eee032'
    c.fillRect(0,0,random()*2,random()**6*110+3);c.restore()
  }
  c.save()
  for(const wall of walls){
    const x=64*wall.x,y=64*(10-wall.d),w=64*wall.w,l=64*wall.l
    const dx=wall.h*64*.826,dy=wall.h*64*.609
    c.shadowBlur=3;c.shadowColor='#0a1737bc';c.fillStyle='#081c4698'
    c.beginPath();c.moveTo(x-w,y-l);c.lineTo(x+w,y-l);c.lineTo(x+w+dx,y-l+dy)
    c.lineTo(x+w+dx,y+l+dy);c.lineTo(x-w+dx,y+l+dy);c.lineTo(x-w,y+l);c.fill()
  }
  c.restore()
  for(const b of walls){
   for(let blur of [11,42,81]){
    c.shadowBlur=blur;c.shadowColor='#0c162a';c.fillStyle='#081629b4'
    c.fillRect((b.x-b.w)*64,(10-b.d-b.l)*64,b.w*128,b.l*128)
   }
  }
 })
 deck.anisotropy=8
 const surf=new T.MeshStandardMaterial({map:deck,roughness:.54,metalness:.25,envMapIntensity:.99})
 surf.onBeforeCompile=shader=>{
  shader.uniforms.wear={value:noise}
  shader.fragmentShader='uniform sampler2D wear;\n'+shader.fragmentShader.replace('#include <roughnessmap_fragment>',`
    #include <roughnessmap_fragment>
    vec2 st=vMapUv*32.;
    vec3 stains=texture2D(wear,st*.18).rgb;
    vec3 cuts=texture2D(wear,st*vec2(.74,.51)).rgb;
    vec2 cell=abs(fract(st*.5)-.5);
    float joint=smoothstep(.491,.499,max(cell.x,cell.y));
    float finish=smoothstep(.49,.553,stains.g*.64+cuts.g*.26+cuts.r*.1);
    roughnessFactor=mix(.26,.65,finish)+cuts.b*.055;
    diffuseColor.rgb*=(.46+.49*stains.r+.36*cuts.r+.15*cuts.g)*(1.-.61*joint);
    diffuseColor.rgb*=mix(vec3(.48,.68,.83),vec3(.99,.945,.85),finish);
  `).replace('#include <normal_fragment_maps>',`
    #include <normal_fragment_maps>
    vec3 gBump=vec3(cuts.b-.5,0.,stains.r-.5);
    normal=normalize(normal+mat3(viewMatrix)*gBump*(.07+.21*finish));
  `).replace('#include <opaque_fragment>',`
    vec3 r=reflect(-normalize(vViewPosition),normal)*mat3(viewMatrix);
    float sunSpec=max(0.,dot(r,normalize(vec3(-.36,.41,-1.))));
    float sparkle=pow(sunSpec,48.)*.44+pow(sunSpec,304.)*.84;
    float wet=1.-finish;
    outgoingLight+=vec3(1.,.78,.47)*sparkle*(.2+.68*wet)*(.32+cuts.b*.91);
    outgoingLight+=vec3(.13,.37,.57)*pow(1.-max(0.,r.y),5.)*.21*wet;
    #include <opaque_fragment>
  `)
 }
 const ground=new T.Mesh(new T.PlaneGeometry(32,32),surf)
 ground.position.z=-10;ground.rotation.x=-pi/2;ground.receiveShadow=true;scene.add(ground)
 // Basalt sea stacks, ledges, windbreaks and giant tidal rotors.
 // Steep sea stacks built from fractured columns with hanging vegetation.
 const geoRand=rng(382)
 const stoneDetail=new T.MeshLambertMaterial({vertexColors:true,flatShading:true})
 stoneDetail.onBeforeCompile=s=>{
   s.uniforms.weather={value:noise}
   s.vertexShader='varying vec3 strata;\n'+s.vertexShader.replace('#include <begin_vertex>','#include <begin_vertex>\n strata=position;')
   s.fragmentShader='uniform sampler2D weather; varying vec3 strata;\n'+s.fragmentShader.replace('#include <color_fragment>',`
    #include <color_fragment>
    vec2 faceUV=vec2(strata.x+strata.z*.64,strata.y);
    vec3 cracks=texture2D(weather,faceUV*vec2(.11,.016)).rgb;
    vec3 bedding=texture2D(weather,faceUV*vec2(.025,.19)).rgb;
    float damp=smoothstep(.54,.68,cracks.g+.23*(bedding.g-.5));
    diffuseColor.rgb*=.33+.59*cracks.g+.75*bedding.r;
    diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.015,.171,.078),.65*damp);
   `).replace('#include <opaque_fragment>',`
    outgoingLight=mix(outgoingLight,vec3(.33,.72,.89),.56*(1.-smoothstep(4.,21.,strata.y+5.*bedding.g)));
    #include <opaque_fragment>`)
 }
 const canopy=new T.IcosahedronGeometry(1,0)
 function ridge(x:number,d:number,h:number,width:number){
  const c=geoRand
  for(let i=0;i<27;i++){
   const a=i*2.4,dist=Math.sqrt(i/27)
   const X=x+Math.cos(a)*width*dist,D=d+Math.sin(a)*width*.63*dist,H=h*(1-.42*dist*dist)*(.84+c()*.23)
   const w=width*(.115+c()*.25)
   const col=[0x715f64,0x887166,0xb89276,0x876358,0x5a5860][i%5]
   const g=new T.CylinderGeometry(w*.67,w*1.33,H,7,6,false)
   const p=g.attributes.position
   for(let j=0;j<p.count;j++){
    const f=p.getY(j)/H+.5
    const b=1+Math.cos(f*12.6+i)*.15+.12*Math.sin(p.getX(j)*13+p.getZ(j)*17)
    p.setXYZ(j,p.getX(j)*b+f*H*.084,p.getY(j)+.45*Math.sin(p.getX(j)*2),p.getZ(j)*b)
   }
   g.computeVertexNormals();put(g,col,X,H*.5,D,1,1,1,undefined,stoneDetail)
   for(let j=0;j<9;j++){
    const r=w*(.15+c()*.36)
    const px=X+H*.084+Math.sin(j*2.4)*w*.61,pd=D+Math.cos(j*2.4)*w*.61
    put(canopy,[0x3c8647,0x749e37,0x9bb831,0x367554][j%4],px,H+.4*c(),pd,r,r*.61,r,turn(0,j,.13),stoneDetail)
    if(j%2)put(canopy,0x396f2d,px,H-1,pd-.23,r*.57,c()*2.1,r*.5,turn(0,j,.06),stoneDetail)
   }
  }
 }
 for(const [x,d,h,w] of [[21,64,37,11],[35,63,51,9],[9,73,27,8],[-36,62,45,12],[-17,71,27,10],[-54,27,49,12],[-48,7,24,12],[-41,-25,33,14],[12,-56,38,13],[32,-36,24,8],[53,19,38,10],[44,-9,28,7],[-18,-59,29,13]])ridge(x,d,h,w)
 // The few long falls form light vertical accents through the blue haze.
 const falls=new T.MeshBasicMaterial({color:0xbffaff,transparent:true,depthWrite:false,opacity:.72})
 const clock={value:0}
 falls.onBeforeCompile=s=>{
  s.uniforms.weather={value:noise};s.uniforms.clock=clock
  s.vertexShader='varying vec3 flow;\n'+s.vertexShader.replace('#include <begin_vertex>','#include <begin_vertex>\n flow=position;')
  s.fragmentShader='uniform float clock;uniform sampler2D weather;varying vec3 flow;\n'+s.fragmentShader.replace('#include <color_fragment>',`
    #include <color_fragment>
    vec3 streak=texture2D(weather,vec2(flow.x*.18,flow.y*.021+clock*.116)).rgb;
    diffuseColor.a*=smoothstep(.15,.82,streak.g+.18*streak.r);
   `)
 }
 for(const [x,d,h] of [[22,57.2,29],[34,56.5,32],[-35,55,27]]){
   for(let j=0;j<7;j++)box(0xffffff,x+j*.29,h/2,d+Math.sin(j)*.1,.16+geoRand()*.16,h*(.99+geoRand()*.04),.17,0,undefined,falls)
   sprite(scene,halo,0xb7f2ff,x,10,-d+1,23,17,.68)
 }
 // Folded leaves with split silhouettes, sculpted in a single foliage buffer.
 const foliage:number[]=[],tints:number[]=[]
 function leaf(a:T.Vector3,b:T.Vector3,c:T.Vector3,col:T.Color,k:number){
   for(const [p,s] of [[a,.61],[b,1.24],[c,.93]] as const){
    foliage.push(p.x,p.y,p.z);tints.push(col.r*s*k,col.g*s*k,col.b*s*k)
   }
 }
 function palm(x:number,h:number,d:number){
  const a=x>0?-1:1
  const trunk=(f:number):number[]=>[x-a+a*f*f,h*f,d+.48*Math.sin(pi*f)]
  for(let j=0;j<9;j++)rod(j%2?0x593f3d:0x875645,trunk(j/9),trunk((j+1)/9),.23-j*.011,0,farMat)
  for(let j=0;j<17;j++){
    const t=j*2.4,L=2.41+random()*2.3,b=random()*1.8
    const offset=V(Math.sin(t),0,-Math.cos(t)),normal=V(Math.cos(t),0,Math.sin(t))
    const color=new T.Color([0x3b914b,0x7ba632,0x2c865f,0x82ba4c][j%4])
    const point=(f:number)=>V(x,h+(1+b)*Math.sin(f*2.88)-f*f*(j%4)*1.4,-d).addScaledVector(offset,L*f)
    for(let i=0;i<10;i++){
     const p=point(i/10),q=point((i+1)/10)
     for(let side of [-1,1]){
      const v=point((i+1.74)/10).addScaledVector(normal,side*(.13+.38*Math.sin(i*.33)))
      v.y-=.32+.15*Math.sin(i*3)
      const u=p.clone().lerp(v,.74).addScaledVector(offset,-.11)
      leaf(p,q,v,color,.67+i*.044)
      leaf(p,u,v,color,.55+i*.027)
     }
    }
  }
 }
 for(let k of [-1,1])for(let i=0;i<11;i++)palm(k*(16.4+random()*4),6+random()*5.2,-10+i*4)
 palm(14.5,10.65,18);palm(16,11.6,19.1);palm(-16,10.38,17)
 const leaves=new T.BufferGeometry()
 leaves.setAttribute('position',new T.Float32BufferAttribute(foliage,3))
 leaves.setAttribute('color',new T.Float32BufferAttribute(tints,3))
 leaves.computeVertexNormals()
 scene.add(new T.Mesh(leaves,new T.MeshLambertMaterial({vertexColors:true,side:T.DoubleSide})))
 
 const fans:T.Group[]=[]
 for(const [x,d,r] of [[-18,44,11],[26,-31,9],[39,32,7]]){
  const y=9.25+r*.75
  const support=new T.Mesh(new T.TorusGeometry(r,1.14,8,64),cel)
  support.position.set(x,y,-d);scene.add(support)
  attachSmoothOutline(support,{color:0x382f40})
  for(const k of [-1,1]){
   put(new T.TorusGeometry(r-.43,.35,8,64),snow,x,y,d+k,1,1,1,undefined,farMat)
   rod(chalk,[x+k*r,0,d],[x+k*.45*r,y*.72,d],1.8,1.98,farMat)
   rod(orange,[x+k*r,0,d],[x+k*.45*r,y*.72,d],.77,2.04,farMat)
  }
  const fan=new T.Group();fan.position.copy(support.position);scene.add(fan);fans.push(fan)
  const vanes:T.BufferGeometry[]=[]
  for(let i=0;i<5;i++){
   const a=i*pi*.4
   const stages=[[.115,-.079,.091],[.23,-.093,.106],[.54,-.035,.111],[.722,.049,.149],[.752,.065,.157],[.841,.099,.177],[.866,.126,.169]]
   for(let j=0;j<stages.length-1;j++){
    const [lo,l,r0]=stages[j], [hi,u,r1]=stages[j+1]
    const s=new T.Shape()
    s.moveTo(l*r,lo*r);s.lineTo(r0*r,lo*r);s.lineTo(r1*r,hi*r);s.lineTo(u*r,hi*r);s.closePath()
    const g=new T.ExtrudeGeometry(s,{depth:.19,bevelEnabled:false})
    const c=new T.Color(j===4?orange:j===3?ink:j===0?grey:snow)
    g.rotateZ(a)
    const tint=[]
    for(let j=0;j<g.attributes.position.count;j++)tint.push(c.r,c.g,c.b)
    g.setAttribute('color',new T.Float32BufferAttribute(tint,3));vanes.push(g)
   }
  }
  fan.add(new T.Mesh(mergeGeometries(vanes),new T.MeshStandardMaterial({vertexColors:true,roughness:.34,metalness:.19})))
  vanes.forEach(g=>g.dispose())
  put(new T.TorusGeometry(r+.77,.14,6,72),carbon,x,y,d-1,1,1,1,undefined,farMat)
  put(new T.TorusGeometry(r-.74,.088,6,72),aqua,x,y,d-1.37,1,1,1,undefined,neon)
  put(pillar,navy,x,y,d,2,3,2,turn(pi/2),farMat)
  put(pillar,aqua,x,y,d,1.29,3.1,1.29,turn(pi/2),neon)
  put(pillar,ink,x,y,d,.86,3.21,.86,turn(pi/2),farMat)
  put(pillar,snow,x,y,d,.55,3.32,.55,turn(pi/2),neon)
  sprite(scene,halo,0x75ffff,x,y,2.2-d,13,13,.89)
  sprite(scene,halo,0xb6ffff,x,y,2.2-d,19,.84,.92)
  for(let k=0;k<24;k++){
   const t=k*pi/12
   box(k%3?grey:ink,x+r*Math.cos(t),y+r*Math.sin(t),d,k%3?.78:2.44,k%3?.092:.5,2.6,0,turn(0,0,t),farMat)
   if(k%3===0)box(snow,x+r*Math.cos(t),y+r*Math.sin(t),d-1.36,1.17,.139,.116,0,turn(0,0,t),neon)
  }
 }
 // Elevated rail follows a banked route over the harbour behind the dish.
 function track(x:number){return [x,18.9+.115*x+.003*x*x,48.4-.14*x-.0017*x*x]}
 for(let i=-21;i<21;i++){
   const x=i*2,u=track(x),v=track(x+2)
   for(const [dy,w,h,col] of [[-.94,.83,1,ink],[-.71,1.72,.63,grey],[-.23,2.14,.46,chalk],[.05,1.74,.17,ink]]){
     rod(col,[x,u[1]+dy,u[2]],[x+2,v[1]+dy,v[2]],w,h,farMat)
   }
   rod(chalk,[x,u[1]-.88,u[2]-.83],[x+1,v[1]-.23,v[2]-.83],.12,.094,farMat)
   box(i%5?ink:orange,x,u[1]-.22,u[2]-.95,1.76,.15,.38,0,undefined,farMat)
   if(i%8===2||i%8===-6){
    const y=u[1],d=u[2]
    box(chalk,x,y/2-1,d,1.34,y-1,2,0,undefined,farMat)
    box(ink,x-.39,y/2-1,d-1,.23,y-1,.18,0,undefined,farMat)
    for(let k of [-1,1])rod(chalk,[x,y-5,d],[x+k*2.6,y-1,d],.59,.88,farMat)
    box(orange,x,y-4,d,1.7,.42,2.38,0,undefined,farMat)
    box(ink,x,y-1.5,d,2.1,.62,2.7,0,undefined,farMat)
   }
 }
 // The train runs inside the maintenance sheds at the ends of the viaduct.
 // Keep each car under the roof until its full length clears the visible span.
 for(const k of [-1,1]){
  for(let i=0;i<7;i++){
    const x=k*(33+2*i),p=track(x),q=track(x+k*2)
    const railPoint=(v:number[],y:number,d:number)=>[v[0],v[1]+y,v[2]+d]
    for(const f of [-1,1]){
      rod(ink,railPoint(p,1.66,2*f),railPoint(q,1.66,2*f),4.05,.52,farMat)
      rod(chalk,railPoint(p,2.28,2.35*f),railPoint(q,2.28,2.35*f),1.88,.38,farMat)
      rod(orange,railPoint(p,.75,2.36*f),railPoint(q,.75,2.36*f),.37,.28,farMat)
    }
    rod(chalk,railPoint(p,3.71,0),railPoint(q,3.71,0),.84,5.69,farMat)
    if(i%2===0){
      const y=p[1],d=p[2]
      box(navy,x,y+1.73,d-2.66,.42,4.91,.48,0,undefined,farMat)
      box(orange,x,y+3.72,d,.51,1.04,5.9,0,undefined,farMat)
      box(aqua,x,y+2.23,d-2.95,.13,1.15,.12,0,undefined,neon)
    }
  }
 }
 const shuttle:T.Mesh[]=[]
 function carriage(nose:boolean){
  const gs:T.BufferGeometry[]=[]
  const chassis=[[-4.85,.59,.78],[-4.68,.27,1.03],[4.64,.27,1.03],[4.8,.44,.91]]
  function slice(layer:number,height:number,col:number,size:number){
   const pos:number[]=[],rgb:number[]=[],tint=new T.Color(col)
   const front=nose?[...chassis.slice(0,2),[2.42,.27,1.03],[3.78,.32,.9],[4.8,.62,.56]]:chassis
   for(let i=0;i<front.length-1;i++){
    const cross=(idx:number,side:number,dy:number)=>{
     const [x,y,w]=front[idx],u=(dy+layer)/2.19
     return [x,Math.min(y,.33)+dy+layer-(nose&&x>2.42?(x-2.42)*u*.62:0),side*(size*w-.105*u)]
    }
    for(let k=0;k<4;k++){
     const quad=(idx:number)=>[cross(idx,-1,0),cross(idx,1,0),cross(idx,1,height),cross(idx,-1,height)]
     const a=quad(i),b=quad(i+1),m=(k+1)%4
     if(k===0){
       const cap=(v:number[][])=>{for(const j of [0,1,2,0,2,3]){pos.push(...v[j]);rgb.push(tint.r*.4,tint.g*.4,tint.b*.4)}}
       if(i===0)cap(a)
       if(i===front.length-2)cap(b)
     }
     for(const pt of [a[k],a[m],b[m],a[k],b[m],b[k]]){
       pos.push(...pt);rgb.push(tint.r,tint.g,tint.b)
     }
    }
   }
   const g=new T.BufferGeometry()
   g.setAttribute('position',new T.Float32BufferAttribute(pos,3));g.setAttribute('color',new T.Float32BufferAttribute(rgb,3));g.computeVertexNormals();gs.push(g)
  }
  slice(-.18,.18,carbon,.82);slice(0,.41,snow,.94);slice(.41,.16,orange,1)
  slice(.57,.23,snow,1);slice(.8,.81,0x184166,1.02);slice(1.61,.13,ink,1.03);slice(1.74,.4,snow,.99)
  for(let i=-4;i<(nose?3:5);i++){
   const g=new T.BoxGeometry(i===-4?.4:.086,1,2.04).toNonIndexed()
   g.deleteAttribute("uv");g.translate(i,1.49,0);const a=new Float32Array(g.attributes.position.count*3);a.fill(.81);g.setAttribute('color',new T.BufferAttribute(a,3));gs.push(g)
  }
  return mergeGeometries(gs)
 }
 const carBody=carriage(false),leadCar=carriage(true)
 const bodyMat=new T.MeshBasicMaterial({vertexColors:true,side:T.DoubleSide})
 for(let j=0;j<4;j++){const obj=new T.Mesh(j?carBody:leadCar,bodyMat);scene.add(obj);shuttle.push(obj)}
 function runRail(t:number){
  clock.value=t
  shuttle.forEach((m,j)=>{
    const x=(t*5.3+67)%133-51-j*9.95,[,y,d]=track(x)
    m.visible=Math.abs(x)<40
    m.position.set(x,y,-d);m.rotation.set(0,-Math.atan(.14+.0034*x),Math.atan(.115+.006*x))
  })
 }
 scene.add(new T.Mesh(mergeGeometries(plates),new T.MeshBasicMaterial({map:atlas,transparent:true,depthWrite:false,alphaTest:.045,polygonOffset:true,polygonOffsetFactor:-1})))
 for(const [mat,batch] of batches){
  const geo=new T.BufferGeometry()
  geo.setAttribute('position',new T.Float32BufferAttribute(batch.pos,3))
  geo.setAttribute('normal',new T.Float32BufferAttribute(batch.norm,3))
  geo.setAttribute('color',new T.Float32BufferAttribute(batch.rgb,3))
  geo.setIndex(batch.index)
  const mesh=new T.Mesh(geo,mat)
  mesh.receiveShadow=mesh.castShadow=mat===stone;scene.add(mesh)
 }
 batches.clear();bevels.clear();plates.length=0
 const sky=new T.Mesh(new T.SphereGeometry(180,32,20),new T.ShaderMaterial({side:T.BackSide,depthWrite:false,
  uniforms:{grain:{value:noise},t:{value:0}},
  vertexShader:'varying vec3 p;void main(){p=position;gl_Position=projectionMatrix*viewMatrix*vec4(position+cameraPosition,1.);}',
  fragmentShader:`
  varying vec3 p; uniform sampler2D grain;uniform float t;
  float fb(vec2 v){return texture2D(grain,v).g*.69+texture2D(grain,v*2.34).g*.23+texture2D(grain,v*6.4).g*.08;}
  void main(){
   vec3 d=normalize(p);float h=max(0.,d.y);
   vec2 uv=d.xz/(h+.13)*.136+vec2(t*.0009,0.);
   float cloud=fb(uv)+.15*(fb(uv*4.)-.5);
   float a=smoothstep(.487,.556,cloud+.035-h*.056);
   float light=smoothstep(.49,.598,cloud+.025-fb(uv+vec2(.007,.02))*.053);
   vec3 col=mix(vec3(.63,.959,1.),vec3(.004,.29,.69),smoothstep(.01,.78,h));
   col=mix(col,mix(vec3(.66,.836,.995),vec3(1.22,1.16,1.04),light),a);
   float sun=max(dot(d,normalize(vec3(-.78,.91,.45))),0.);
   col+=vec3(1.,.9,.62)*(.48*pow(sun,13.)+2.*pow(sun,436.));
   float rim=max(dot(d,normalize(vec3(-.33,.42,-1.))),0.);
   col+=vec3(1.,.76,.32)*(.23*pow(rim,14.)+.31*pow(rim,96.)+.87*pow(rim,1310.));
   gl_FragColor=vec4(pow(col,vec3(2.2)),1.);
   #include <colorspace_fragment>
  }`}))
 sky.frustumCulled=false;sky.renderOrder=-10;scene.add(sky)
 
 const sunset=sprite(scene,halo,0xffb250,-13.8,20,-42,46,38,.41)
 sunset.material.fog=false
 const sun=new T.DirectionalLight(0xffeac9,2.83)
 sun.position.set(-19,23,-24);sun.target.position.set(0,0,-10)
 sun.castShadow=true;sun.shadow.mapSize.set(1536,1536)
 Object.assign(sun.shadow.camera,{left:-23,right:23,top:23,bottom:-23,near:1,far:69})
 sun.shadow.camera.updateProjectionMatrix();sun.shadow.normalBias=.021;sun.shadow.bias=-.00022
 scene.add(sun,sun.target,new T.HemisphereLight(0x96ceff,0xad99b7,.76))
 return {arena:true,walls,supplies,halo,gate:{h:0},update(t:number){
  // The arena stays still behind the cover. Reuse its shadow until play starts.
  if(t===0&&sun.shadow.autoUpdate)sun.shadow.needsUpdate=true
  sun.shadow.autoUpdate=t>0
  sky.material.uniforms.t.value=t;runRail(t)
  for(const f of fans)f.rotation.z=t*.21
 }}
}
