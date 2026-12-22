import * as T from 'three'
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js'
import {V,paint,rng} from './visual'

// In gun space, millimetre-scale dirt follows the moving assemblies, not the camera.
function abrasion(){
 const rand=rng(48152)
 const tex=paint(768,768,(c,w,h)=>{
   const pixels=c.createImageData(w,h)
   for(let i=0;i<w*h;i++){
     const j=i*4
     pixels.data[j]=rand()*255;pixels.data[j+1]=0;pixels.data[j+2]=rand()*255;pixels.data[j+3]=255
   }
   c.putImageData(pixels,0,0)
   c.globalCompositeOperation='lighter'
   for(let i=0;i<2600;i++){
    c.save();c.translate(w*rand(),h*rand());c.rotate((rand()-.5)**3*9+.17)
    c.fillStyle='rgba(0,255,0,'+(.13+.8*rand())+')'
    let l=1+rand()**7*98
    c.beginPath();c.moveTo(0,0);c.lineTo(l,1);c.lineTo(0,.8+rand()*1.8);c.fill()
    c.restore()
   }
   for(let i=0;i<330;i++){
    const x=rand()*w,y=rand()*h
    c.fillStyle='#007200'
    for(let k=0;k<19;k++)c.fillRect(x+rand()*15,y+rand()*7,rand()*6,rand()*2.2)
   }
 },true)
 tex.wrapS=tex.wrapT=T.RepeatWrapping;tex.anisotropy=4
 return tex
}

// Bake a density field for the receiver and the sight. Sample it outside the
// surface to shade the narrow gaps between the rail, plates, screws and dial.
function housingField(){
 const nx=64,ny=96,nz=256,step=300
 const vox=new Uint8Array(nx*ny*nz)
 const start=V(32,31,187)
 function stamp(mesh:T.Mesh){
   const g=mesh.geometry
   if(g.type==='TubeGeometry'||g.type==='SphereGeometry')return
   g.computeBoundingBox()
   const bounds=g.boundingBox!.clone().applyMatrix4(mesh.matrix)
   const u=bounds.min.multiplyScalar(step).add(start).round(),v=bounds.max.multiplyScalar(step).add(start).round()
   const hood=u.y>51&&v.y>73&&u.x<21&&v.x>43
   for(let z=Math.max(0,u.z);z<Math.min(nz,v.z);z++)
    for(let y=Math.max(0,u.y);y<Math.min(ny,v.y);y++){
     const k=(z*ny+y)*nx
     for(let x=Math.max(0,u.x);x<Math.min(nx,v.x);x++){
       if(hood&&Math.abs(x-32)<12&&Math.abs(y-70)<11)continue
       vox[k+x]=255
     }
    }
 }
 const field=new T.Data3DTexture(vox,nx,ny,nz)
 field.format=T.RedFormat;field.minFilter=T.LinearMipmapLinearFilter;field.magFilter=T.LinearFilter
 field.generateMipmaps=true;field.needsUpdate=true
 return {stamp,field}
}

export function workshop(){
 const cavity=housingField()
 const wear=abrasion()
 const rain={value:0}
 const finish=new T.MeshStandardMaterial({vertexColors:true,roughness:1,metalness:1,envMapIntensity:.96,fog:false})
 finish.onBeforeCompile=s=>{
  s.uniforms.rainWet=rain;s.uniforms.abrasion={value:wear};s.uniforms.density={value:cavity.field}
  const vars='varying vec3 localP,localN; varying vec4 stock;\n'
  s.vertexShader=vars+'attribute vec4 finishSpec;\n'+s.vertexShader.replace('#include <begin_vertex>',`#include <begin_vertex>
    stock=finishSpec;localP=position;localN=normal;`)
  s.fragmentShader=vars+'uniform float rainWet; uniform sampler2D abrasion; uniform highp sampler3D density;\n'+s.fragmentShader
   .replace('#include <color_fragment>',`
     #include <color_fragment>
     vec3 p=localP;
     vec3 bn=normalize(localN);
     vec2 coords=vec2(p.z+p.x*.78,p.y+p.x*.64-p.z*.21);
     vec3 speck=texture2D(abrasion,coords*4.4).rgb;
     vec3 dirt=texture2D(abrasion,coords*1.61).rgb;
     vec2 fiber=vec2(coords.x+coords.y,coords.x-coords.y)*2800.;
     float fabric=step(.54,stock.y);
     float twill=sin(fiber.x)*cos(fiber.y)*clamp(1.3-length(fwidth(fiber))*.14,0.,1.);
     float edge=clamp(length(fwidth(bn))*.87+stock.z*.58,0.,1.)*(1.-fabric);
     float scar=clamp(speck.g*.92+dirt.g*.82+edge*(.12+1.35*dirt.b)-.08,0.,1.);
     float chip=smoothstep(.46,.92,scar)*(.67+.33*speck.r)*(1.-fabric);
     diffuseColor.rgb*=.77+.34*speck.b+.15*dirt.b+.31*twill*fabric;
     diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.32,.35,.39),chip*.89);
     diffuseColor.rgb*=1.-.32*scar*(1.-chip);
     vec3 v=(p*300.+vec3(32.,31.,187.)+bn*2.1)/vec3(64.,96.,256.);
     float occ=textureLod(density,v,1.69).r*.76+textureLod(density,v+bn*vec3(.04,.027,.01),3.1).r*.57;
     float cavity=1.-.76*stock.w*min(1.,occ);
   `)
   .replace('#include <roughnessmap_fragment>',`
    float roughnessFactor=clamp(stock.y+.14*(speck.r-.5)+.12*(dirt.b-.5)-.08*edge,.16,.94);`)
   .replace('#include <metalnessmap_fragment>',`
    float metalnessFactor=mix(stock.x,.85,chip);`)
   .replace('#include <normal_fragment_maps>',`
    normal=normalize(normal+vec3(speck.xz-.5,0.)*(.075+fabric*.1)+vec3(.05,-.23,0.)*scar);`)
   .replace('#include <opaque_fragment>',`
    vec3 view=normalize(vViewPosition);
    vec3 refl=reflect(-view,normal);
    float grazing=pow(1.-clamp(dot(normal,view),0.,1.),3.);
    float strip=smoothstep(.69,.95,refl.y)+.51*smoothstep(.75,.98,-refl.x);
    float gloss=1.-roughnessFactor;
    float rim=clamp(dot(normal,normalize(vec3(-.74,.63,.34))),0.,1.);
    float glint=pow(rim,47.)+pow(clamp(dot(normal,normalize(vec3(.59,.59,.55))),0.,1.),90.);
    vec3 shine=vec3(.62,.79,1.)*((.088+.23*metalnessFactor)*strip*gloss+.18*grazing);
    shine+=vec3(1.,.81,.56)*(glint*.69+edge*rim*.6)*gloss;
    outgoingLight=outgoingLight*vec3(.76,.79,.86)*(.69+.38*max(normal.y,0.)+.22*rim)+shine;
    outgoingLight=outgoingLight*cavity+vec3(.003,.006,.011);
    if(rainWet>.0){
      vec2 tiles=coords*159.;
      vec2 id=floor(tiles);
      vec2 jitter=texture2D(abrasion,id/768.).rb;
      vec2 drop=fract(tiles)-.25-.5*jitter;
      float wetness=smoothstep(.48,.95,jitter.x)*smoothstep(.12,.32,jitter.y);
      float water=(1.-smoothstep(.09,.21,length(drop)))*wetness;
      vec3 side=normalize(vec3(-.88,.45,.29));
      float key=pow(max(0.,dot(side,normalize(normal+vec3(drop*water*3.5,0.)))),7.);
      float rimBlue=pow(max(0.,dot(refl,normalize(vec3(.83,.45,.14)))),4.);
      vec3 lamps=vec3(.98,.48,.16)*key*.28+vec3(.19,.57,.95)*rimBlue*.26;
      vec3 beads=vec3(.33,.71,1.)*water*(.3+6.*max(-drop.y,0.));
      outgoingLight=mix(outgoingLight,outgoingLight*vec3(.41,.56,.7)+(lamps+beads)*cavity,rainWet);
    }
    #include <opaque_fragment>`)
 }
 // Preserve the independent transforms of the hands, magazine and charging handle.
 function batch(group:T.Group,receiver=false){
  const sets=new Map<T.Material,T.BufferGeometry[]>()
  for(const o of [...group.children] as T.Mesh[]){
   if(!o.isMesh)continue
   const m=o.material as T.MeshStandardMaterial
   if(m.transparent)continue
   o.updateMatrix()
   const target=m.isMeshStandardMaterial?finish:m
   if(!sets.has(target))sets.set(target,[])
   const g=o.geometry.index?o.geometry.toNonIndexed():o.geometry
   if(target===finish){
    if(receiver)cavity.stamp(o)
    const n=g.attributes.normal,count=n.count
    const color=new Float32Array(count*3),spec=new Float32Array(count*4)
    const beveled=o.geometry.type==='RoundedBoxGeometry'||o.geometry.type==='ExtrudeGeometry'
    for(let i=0;i<count;i++){
      m.color.toArray(color,i*3)
      const k=i*4
      spec[k]=m.metalness;spec[k+1]=m.roughness
      spec[k+2]=beveled?Math.min(1,(1-Math.max(Math.abs(n.getX(i)),Math.abs(n.getY(i)),Math.abs(n.getZ(i))))*3):0
      spec[k+3]=receiver?1:0
    }
    g.setAttribute('color',new T.BufferAttribute(color,3));g.setAttribute('finishSpec',new T.BufferAttribute(spec,4))
    for(const name of Object.keys(g.attributes))if(!['position','normal','color','finishSpec'].includes(name))g.deleteAttribute(name)
   }
   sets.get(target)!.push(g.applyMatrix4(o.matrix));group.remove(o)
  }
  for(const [m,gs] of sets)group.add(new T.Mesh(mergeGeometries(gs),m))
 }
 return {batch,finish,rain}
}
