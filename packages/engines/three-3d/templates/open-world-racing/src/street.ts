import * as T from 'three'
import {MeshBasicNodeMaterial} from 'three/webgpu'
import {reflector,uv,texture,smoothstep,vec2,positionView,uniform} from 'three/tsl'
import {Reflector} from 'three/addons/objects/Reflector.js'
import {rand,sheet,tex} from './paint'
export const B=112, limit=B*3
function tar(software=false){
 const size=software?1024:2048
 const c=sheet(size),r=rand(7)
 c.fillStyle='#313946';c.fillRect(0,0,size,size)
 c.translate(size/2,size/2);c.scale(size/B,size/B)
 for(let i=0;i<4;i++){
 c.rotate(Math.PI/2)
 for(let j=0;j<2;j++){
 let x=-10.6+j*10.6,g=c.createLinearGradient(x,0,x+10.6,0)
 ;['#12141e','#303744','#232633','#373948','#232836','#363e48','#292d37','#41444b','#1a202b'].forEach((v,k)=>g.addColorStop(k/8,v))
 c.fillStyle=g;c.fillRect(x,10.9,10.6,45.1)
 }
 c.fillStyle='#f3a43a';c.fillRect(-.112,16,.224,40)
 for(let s of [-1,1]){
 c.fillStyle='#d8dfe3'
 c.fillRect(s*9.85-.08,10,.16,46)
 for(let k=0;k<5;k++)c.fillRect(s*4.92-.09,16+k*9,.18,4.7)
 c.fillRect(.2,15.42,9.8,.42)
 }
 for(let k=0;k<21;k++)c.fillRect(k*.94-9.62,11.15,.44,3.45)
 for(let k of [2.5,7.35]){
 c.fillRect(k-.145,23,.29,3.7);c.beginPath();c.moveTo(k,20.8);c.lineTo(k+.69,23.77);c.lineTo(k,23.29);c.lineTo(k-.69,23.77);c.fill()
 }
 c.strokeStyle='#060c1459';c.lineWidth=.047
 for(let j=0;j<21;j++){
 let x=r()*20-10,y=15+r()*35;c.beginPath();c.moveTo(x,y)
 for(let k=0;k<9;k++) c.lineTo(x+=r()-.5,y+=r()*.8)
 c.stroke()
 }
 for(let j=0;j<8;j++){c.fillStyle='#111323';c.fillRect(-10.58,12+j*6,.47,1.03)
 for(let k=0;k<8;k++){c.fillStyle='#626775';c.fillRect(-10.58,12+j*6+k*.13,.41,.04)}}
 // Baked contact along gutters and tyre wear along the wheel paths.
 for(let s of [-1,1]){
  let shade=c.createLinearGradient(8.62*s,0,10.64*s,0)
  shade.addColorStop(0,'#030a1400');shade.addColorStop(.82,'#04071850');shade.addColorStop(1,'#03030cdd')
  c.fillStyle=shade;c.fillRect(8.62*s,10.59,s*2.02,45.41)
  for(const lane of [2.54,7.26])for(const offset of [-.94,.94]){
   const x=s*(lane+offset)
   let wear=c.createLinearGradient(x-.49,0,x+.49,0)
   wear.addColorStop(0,'#10152400');wear.addColorStop(.5,'#0b12264a');wear.addColorStop(1,'#10152400')
   c.fillStyle=wear;c.fillRect(x-.49,16,.98,40)
  }
 }
 c.save();c.translate(1.16,34);c.rotate(.41)
 for(const [radius,tint] of [[.482,'#121620'],[.425,'#49515f'],[.37,'#1e2633']] as const){
  c.beginPath();c.arc(0,0,radius,0,Math.PI*2);c.fillStyle=tint;c.fill()
 }
 c.fillStyle='#485160'
 for(let j=-2;j<=2;j++)c.fillRect(-.255,j*.12-.036,.51,.072)
 c.restore()
 }
 let t=tex(c);t.wrapS=t.wrapT=T.RepeatWrapping;t.anisotropy=8;return t
}
function rough(){
 let c=sheet(512),r=rand(19)
 for(let k=4;k<=512;k*=2){
 let d=sheet(k)
 let pixels=d.createImageData(k,k)
 for(let i=0;i<pixels.data.length;i+=4){
 pixels.data[i]=r()*255;pixels.data[i+1]=r()*255;pixels.data[i+2]=r()*255;pixels.data[i+3]=255
 }
 d.putImageData(pixels,0,0)
 c.globalAlpha=k===4?1:k===512?.42:.24;c.drawImage(d.canvas,0,0,512,512)
 }
 let t=tex(c);t.colorSpace=T.NoColorSpace;t.wrapS=t.wrapT=T.RepeatWrapping;t.anisotropy=2;return t
}
export function street(scene:T.Scene,gpu:boolean,software=false){
 let t=tar(software),n=rough(),g=new T.PlaneGeometry(B*9,B*9),wet:any=uniform(.58)
 let mesh:any
 if(gpu){
 let m=new MeshBasicNodeMaterial()
 const reflected:any=reflector({resolution:.49})
 mesh=new T.Mesh(g,m);mesh.add(reflected.target)
 const base=texture(t,uv().mul(9)),fine=texture(n,uv().mul(93)),coarse=texture(n,uv().mul(25))
 let amt=coarse.b.mul(.88).add(.11)
 // Reduce sub-pixel distortion at grazing angles so distant light
 // streaks track their source instead of shimmering over the horizon.
 const far=smoothstep(8,49,positionView.z.negate())
 const detail=far.mul(-.88).add(1)
 let shift=fine.xy.sub(.5).mul(vec2(.017,.113)).mul(amt).mul(detail)
 const mirror=reflected.sample(reflected.uvNode.add(shift))
 m.colorNode=base.rgb.mul(fine.r.mul(1.19).add(.024)).add(mirror.rgb.mul(amt.mul(wet).mul(far.mul(.12).add(1.15))))
 }else if(software){
 // Single-pass glossy wet-asphalt shader for CPU software rasterizers (avoids a full 2nd Reflector scene pass).
 const mat=new T.ShaderMaterial({
  uniforms:{road:{value:t},grit:{value:n},wet:{value:.58}},
  vertexShader:`
   varying vec2 asphaltUV;
   varying float roadDepth;
   void main(){
    vec4 mv=modelViewMatrix*vec4(position,1.);
    roadDepth=-mv.z;
    asphaltUV=uv*9.;
    gl_Position=projectionMatrix*mv;
   }`,
  fragmentShader:`
   uniform sampler2D road,grit;
   uniform float wet;
   varying vec2 asphaltUV;
   varying float roadDepth;
   void main(){
    vec3 a=texture2D(road,asphaltUV).rgb;
    vec3 f=texture2D(grit,asphaltUV*10.3333).rgb;
    float w=texture2D(grit,asphaltUV*2.77778).b*.88+.11;
    float fade=smoothstep(8.,72.,roadDepth);
    vec3 sheen=mix(vec3(.09,.17,.29),vec3(.24,.36,.52),fade)*w*wet*(.85+.35*f.g);
    gl_FragColor=vec4(a*(f.r*1.19+.024)+sheen,1.);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
   }`
 })
 mesh=new T.Mesh(g,mat)
 wet=mat.uniforms.wet
 }else{
 let u={color:{value:null},tDiffuse:{value:null},textureMatrix:{value:null},road:{value:null},grit:{value:null},wet:{value:.58}}
 mesh=new Reflector(g,{textureWidth:896,textureHeight:512,shader:{name:"Rain",uniforms:u,vertexShader:`
 uniform mat4 textureMatrix;
 varying vec4 vUv;
 varying vec2 asphaltUV;
 varying float roadDepth;
 void main(){roadDepth=-(modelViewMatrix*vec4(position,1.)).z;asphaltUV=uv*9.; vUv=textureMatrix*vec4(position,1.);gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
 fragmentShader:`
 uniform sampler2D tDiffuse,road,grit;
 uniform float wet;
 varying vec4 vUv;
 varying vec2 asphaltUV;
 varying float roadDepth;
 void main(){
 vec3 a=texture2D(road,asphaltUV).rgb;
 vec3 f=texture2D(grit,asphaltUV*10.3333).rgb;
 float w=texture2D(grit,asphaltUV*2.77778).b*.88+.11;
 float fade=smoothstep(8.,49.,roadDepth);
 vec3 h=texture2D(tDiffuse,vUv.xy/vUv.w+(f.xy-.5)*vec2(.017,.113)*w*(1.-.88*fade)).rgb;
 gl_FragColor=vec4(a*(f.r*1.19+.024)+h*w*wet*(1.15+fade*.12),1.);
 #include <tonemapping_fragment>
 #include <colorspace_fragment>
 }`}})
 mesh.material.uniforms.road.value=t;mesh.material.uniforms.grit.value=n;wet=mesh.material.uniforms.wet
 }
 mesh.rotation.x=-Math.PI/2;mesh.renderOrder=-1;scene.add(mesh)
 const update=(w:number)=>{wet.value=.3+w*.45}
 update.dispose=()=>{
  if(typeof mesh.dispose==='function')mesh.dispose()
  if(mesh.material&&typeof mesh.material.dispose==='function')mesh.material.dispose()
  g.dispose()
  t.dispose()
  n.dispose()
 }
 return update
}
