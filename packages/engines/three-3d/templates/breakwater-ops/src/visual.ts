import * as T from 'three'
import {Reflector} from 'three/addons/objects/Reflector.js'
export const V=(x=0,y=0,z=0)=>new T.Vector3(x,y,z),pi=Math.PI
export function rng(seed=87){return ()=> ((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296)}
export function paint(w:number,h:number,fn:(c:CanvasRenderingContext2D,w:number,h:number)=>void,linear=false){
 // Use CPU rasterization so large procedural textures bake deterministically across GPU contexts.
 const c=document.createElement('canvas');c.width=w;c.height=h;fn(c.getContext('2d',{willReadFrequently:true})!,w,h)
 const t=new T.CanvasTexture(c);if(!linear)t.colorSpace=T.SRGBColorSpace
 return t
}
export function grain(){
 const r=rng()
 const tex=paint(512,512,(c,w,h)=>{
  const b=c.createImageData(w,h)
  const f=Array.from({length:w*h},()=>r())
  function noise(x:number,y:number,k:any){
   let a=Math.floor(x/k),d=Math.floor(y/k),u=x/k-a,v=y/k-d
   const at=(i:any,j:any)=>f[((d+j)%(512/k))*512+(a+i)%(512/k)]
   return (at(0,0)*(1-u)+at(1,0)*u)*(1-v)+(at(0,1)*(1-u)+at(1,1)*u)*v
  }
  for(let i=0;i<w*h;i++){
   const x=i%512,y=i>>9,l=f[i],a=noise(x,y,4),m=noise(x,y,16),k=noise(x,y,64)
   b.data.set([255*(.32*l+.28*a+.23*m+.17*k),255*(.43*k+.25*m+.14*a+.08*l+.1*noise(x,y,128)),l*255,255],i*4)
  }
  c.putImageData(b,0,0)
 },true)
 tex.wrapS=tex.wrapT=T.RepeatWrapping
 return tex
}
export function radial(){
 return paint(256,256,c=>{
  const g=c.createRadialGradient(128,128,0,128,128,128)
  ;[1,.79,.38,.16,.068,.027,0].forEach((a,i)=>g.addColorStop([0,.026,.085,.18,.34,.62,1][i],'rgba(255,255,255,'+a+')'))
  c.fillStyle=g;c.fillRect(0,0,256,256)
 })
}
export function sprite(parent:any,map:any,col:any,x:number,y:number,z:number,w:number,h=w,a=.8,add=true){
 const m=new T.SpriteMaterial({map,color:col,opacity:a,transparent:true,depthWrite:false,blending:add?T.AdditiveBlending:T.NormalBlending,toneMapped:false,fog:false})
 const s=new T.Sprite(m);s.position.set(x,y,z);s.scale.set(w,h,1);parent.add(s);return s
}
export function plate(parent:any,map:any,x:number,y:number,z:number,w:number,h:number,angle=0){
 const o=new T.Mesh(new T.PlaneGeometry(w,h),new T.MeshBasicMaterial({map,transparent:true,depthWrite:false,toneMapped:false,polygonOffset:true,polygonOffsetFactor:-1}))
 o.position.set(x,y,z);o.rotation.y=angle;parent.add(o);return o
}
const common=`
 uniform sampler2D noiseMap,aoMap;
 uniform float clock;
 uniform vec3 sweep,flash;
 uniform float shot;
 uniform vec3 lamps[12],lumens[12];
 vec3 haze(vec3 c,vec3 p,float dist){
   float mist=1.-exp(-pow(dist*.025,1.6));
   float low=exp(-max(0.,p.y)*.122);
   return mix(c,vec3(.195,.32,.42)*(.7+.44*low)+vec3(.09,.067,.038)*low*smoothstep(24.,60.,dist),mist);
 }
 vec3 lightAt(vec3 p,vec3 n,vec3 v,vec3 base,float wet){
   float room=smoothstep(27.,29.,-p.z)*(1.-smoothstep(42.,44.,-p.z));
   float ao=texture2D(aoMap,(vec2(p.x,-p.z)+vec2(24.,9.))/vec2(48.,80.)).r;
   vec3 moon=normalize(vec3(-.45,.8,-.36));
   vec3 c=base*(vec3(.157,.25,.362)*(.85+.33*n.y)+vec3(.43,.57,.68)*max(0.,dot(n,moon)))*(1.-.62*room);
   c+=vec3(.24,.38,.51)*pow(max(0.,dot(n,normalize(moon+v))),35.)*wet*(1.-room);
   c*=mix(1.,ao,1.-smoothstep(.05,2.3,p.y));
   for(int i=0;i<14;i++){
    vec3 delta;vec3 L;
    if(i<12){delta=lamps[i]-p; L=lumens[i];}
    else if(i==12){delta=sweep-p;L=vec3(.76,.9,1.)*4.7*exp(-dot(delta.xz,delta.xz)*.094);}
    else {delta=flash-p;L=vec3(1.,.51,.14)*shot;}
    float dd=dot(delta,delta);
    vec3 l=normalize(delta);
    float facing=max(0.,dot(l,n));
    vec3 h=normalize(l+v);
    float s=max(dot(n,h),0.);
    float spec=(pow(s,76.)*.78+.25*pow(s,9.))*wet;
    c+=L*(base*(.05+facing)+spec*min(1.,facing*6.))*(7./(dd+4.));
   }
   return c;
 }
`
export function surfaces(scene:T.Scene,map:any,aoMap:any){
 const u={noiseMap:{value:map},aoMap:{value:aoMap},clock:{value:0},sweep:{value:V()},flash:{value:V()},shot:{value:0},
 lamps:{value:[V(-4,4,-5),V(5,3,-10),V(-4,5,-18),V(0,5,-26),V(6,3,-27),V(-4,3,-32),V(2,3,-37),V(0,4,-42),V(-6,5,-48),V(4,5,-54),V(-1,2,-65),V(4,5,3)]},
 lumens:{value:[V(3.34,1.32,.41),V(.96,2,2.64),V(.78,1.64,2.4),V(2.6,1.27,.46),V(2,.34,.16),V(3.1,.2,.055),V(1.15,1.51,1.61),V(3.5,.245,.09),V(.55,1.5,2.3),V(2.3,1,.32),V(.16,1.75,1.26),V(.55,.86,1.4)]}}
 const solid=new T.ShaderMaterial({uniforms:u,vertexShader:`
  attribute vec3 tint; varying vec3 p,n,c;
  void main(){p=position;n=normal;c=tint;gl_Position=projectionMatrix*viewMatrix*vec4(p,1.);}
 `,fragmentShader:common+`
 varying vec3 p,n,c;
 void main(){
  vec3 v=cameraPosition-p,N=normalize(n);
  float dist=length(v);
  vec2 uv=abs(N.y)>.64?p.xz:vec2(abs(N.x)>.63?p.z:p.x,p.y);
  vec3 a=texture2D(noiseMap,uv*.34).rgb;
  vec3 b=texture2D(noiseMap,uv*vec2(.88,.068)).rgb;
  float grime=.205+.77*a.r+.53*b.g+.21*(a.g-.4);
  vec3 base=mix(c,vec3(.22,.12,.071),.42*smoothstep(.59,.81,b.r)*step(.62,a.g));
  float streak=smoothstep(.56,.72,b.g)*max(0.,1.-abs(N.y));
  float beads=smoothstep(.72,.92,texture2D(noiseMap,uv*2.61).r);
  vec3 col=c.r>1.1?c:lightAt(p,normalize(N+.084*(a-.5)),normalize(v),base*grime*(1.-streak*.23),.36+.48*b.r+.37*streak+.26*beads);
  float fresnel=pow(1.-clamp(dot(normalize(v),N),0.,1.),3.);
  vec3 sky=vec3(.15,.33,.52);
  col+=sky*(.53*fresnel+.17*beads+.17*max(0.,N.y))*(1.-smoothstep(27.,29.,-p.z)+smoothstep(41.,44.,-p.z));
  col+=vec3(.039,.058,.065)*smoothstep(.5,1.6,p.y);
  gl_FragColor=vec4(pow(max(vec3(0.),haze(col,p,dist)),vec3(2.2)),1.);
  #include <colorspace_fragment>
 }`})
 const mirror=new Reflector(new T.PlaneGeometry(27,74),{textureWidth:576,textureHeight:324,multisample:0,clipBias:.002})
 mirror.rotation.x=-pi/2;mirror.position.set(0,0,-31)
 const m=mirror.material as T.ShaderMaterial
 Object.assign(m.uniforms,u)
 m.vertexShader=`uniform mat4 textureMatrix; varying vec4 ref; varying vec3 p;
 void main(){ref=textureMatrix*vec4(position,1.);p=(modelMatrix*vec4(position,1.)).xyz;gl_Position=projectionMatrix*viewMatrix*vec4(p,1.);}`
 m.fragmentShader=common+`
 uniform sampler2D tDiffuse;
 varying vec3 p;varying vec4 ref;
 void main(){
  vec3 eye=cameraPosition-p;
  vec3 v=normalize(eye);
  vec2 uv=p.xz;
  vec3 a=texture2D(noiseMap,uv*.236).rgb;
  vec3 b=texture2D(noiseMap,uv*vec2(.68,1.43)).rgb;
  float wet=smoothstep(.36,.62,a.g*.65+texture2D(noiseMap,uv*.11).g*.35);
  vec2 ripple=(texture2D(noiseMap,uv*.96+clock*.10).rb-.5)*.033;
  vec2 bump=((a.rb-.5)*.49+(b.rb-.5)*.36)*(1.-.79*wet)+ripple;
  vec3 normal=normalize(vec3(bump.x,1.,bump.y));
  float edge=min(1.,min(min(fract(p.x*.25),fract(-p.x*.25)),min(fract(p.z*.19),fract(-p.z*.19)))*260.);
  vec3 base=vec3(.235,.25,.267)*(.48+a.r*.84+.35*b.r)*(.59+.41*edge);
  float x=abs(p.x);
  if((abs(x-2.25)<.076||abs(x-2.48)<.022|| (abs(x-.05)<.085&&fract(p.z*.21)<.41) || (abs(x-7.)<1.45 && abs(p.z+25.)<.72 &&fract((x+p.z)*1.6)<.55))&&a.r+.31*b.r>.5)base=vec3(.88,.56,.19)*(.42+a.r);
  if(abs(x-9.7)<.26||abs(p.z+27.)<.18||abs(p.z+43.)<.18)base=vec3(.106)*(.6+.75*step(.53,fract((x+p.z)*11.)));
  vec3 col=lightAt(p,normal,v,base,.62+.6*wet);
  vec2 uv2=ref.xy/ref.w+bump*vec2(.044,.153);
  vec3 reflection=pow(max(texture2D(tDiffuse,uv2).rgb,vec3(.0)),vec3(.4545));
  
  col=mix(col,reflection,.095+.42*wet+.19*pow(1.-v.y,4.));
  for(int i=0;i<11;i++){
    vec3 toLight=lamps[i]-cameraPosition;
    float d=length(toLight.xz);
    float l=dot(-v.xz,normalize(toLight.xz));
    float ray=abs(v.x*toLight.z-v.z*toLight.x);
    float width=.17+(.054+.12*b.r)*d;
    float k=max(0.,1.-ray/width);
    float glint=pow(k,4.)*smoothstep(.64,.94,l)*smoothstep(d*.14,d*.42,length(eye.xz))*(1.-smoothstep(.83*d,1.1*d,length(eye.xz)));
    col+=lumens[i]*glint*(.05+.68*pow(a.r,3.)+.09*wet)*exp(-d*.053);
  }
  col*=.58+.42*texture2D(aoMap,(vec2(p.x,-p.z)+vec2(24.,9.))/vec2(48.,80.)).r;
  gl_FragColor=vec4(pow(haze(col,p,length(eye)),vec3(2.2)),1.);
  #include <colorspace_fragment>
 }`
 scene.add(mirror)
 const sky=new T.Mesh(new T.SphereGeometry(165,32,24),new T.ShaderMaterial({uniforms:u,side:T.BackSide,depthWrite:false,vertexShader:`
 varying vec3 dir;
 void main(){ dir=position;gl_Position=projectionMatrix*viewMatrix*vec4(position+cameraPosition,1.);}`,fragmentShader:`
 uniform sampler2D noiseMap;uniform float clock;
 varying vec3 dir;
 void main(){
 vec3 d=normalize(dir);vec2 sky=d.xz/(abs(d.y)+.12)*.11;
 float a=texture2D(noiseMap,sky+clock*.0015).g*.7+texture2D(noiseMap,sky*.36).g*.3;
 vec3 col=mix(vec3(.34,.45,.51),vec3(.013,.04,.102),smoothstep(.0,.63,d.y));
 float moon=pow(max(0.,dot(d,normalize(vec3(-.38,.43,-1.)))),15.);
 col=col*(.39+1.1*a)+vec3(.38,.53,.61)*moon*smoothstep(.24,.78,a);
 gl_FragColor=vec4(pow(col,vec3(2.2)),1.);
 #include <colorspace_fragment>
 }`}))
 sky.frustumCulled=false;sky.renderOrder=-100;scene.add(sky)
 return {solid,u,mirror}
}
