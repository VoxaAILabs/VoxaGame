import * as T from 'three'
import { MeshBasicNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { cameraPosition, positionWorld, screenCoordinate, smoothstep, vec2, float } from 'three/tsl'

// All distances are in street metres. The road mirror has the same XZ eye
// as the chase camera, so it sees the same tier of detail as the driver.
export type Band = readonly [number, number]
export type Point = [number,number,number]
export const skyline:Band = [0,Infinity]
export const trees:Band = [163,234]
export const trim:Band = [106,164]
export const lampRange:Band = [117,182]

export function falloff(distance:number,[near,far]:Band){
 const t=Math.max(0,Math.min(1,(distance-near)/(far-near)))
 return 1-t*t*(3-2*t)
}

// Mask only the outgoing fine geometry. Its base geometry stays fully
// depth-writing. Interleaved gradient noise is fixed on screen across frames.
function nodeFade(mat:MeshBasicNodeMaterial|MeshStandardNodeMaterial,[near,far]:Band){
  const offset=positionWorld.sub(cameraPosition)
  const d=offset.xz
  const fade=smoothstep(near*near,far*far,d.dot(d))
  const noise=screenCoordinate.xy.floor().dot(vec2(.06711056,.00583715)).fract().mul(52.982).fract()
  // The boom rises at a kerb and can enter a low tree. Clear a pocket
  // overhead without thinning the trunk at road level or in the mirror.
  const overhang=mat.userData.overhang
   ? smoothstep(2.4,3.7,cameraPosition.y).mul(smoothstep(1.85,2.65,positionWorld.y)).mul(smoothstep(18,34,offset.dot(offset)).oneMinus())
   : float(0)
  if(mat.transparent){
   mat.opacityNode=float(mat.opacity).mul(fade.oneMinus())
   mat.forceSinglePass=true
  }else if(mat.alphaTest>0){
   // The existing leaf coverage is a better threshold than a second,
   // unrelated screen pattern, especially against the sky and in mirrors.
   const clearLens=smoothstep(.64,9,offset.dot(offset))
   // Do not cross the entire canopy's alpha threshold at once.
   mat.opacityNode=fade.mul(-.47).add(1).mul(clearLens)
   mat.maskNode=noise.greaterThanEqual(fade.mul(fade).max(overhang))
  }else{
   mat.maskNode=noise.greaterThanEqual(fade.max(overhang))
  }
  return mat
}

// Equivalent fade for the WebGL fallback. Apply it after instancing.
// Pass near/far squared via uniform so all distance bands share compiled GLSL programs.
function glFade(mat:T.Material,[near,far]:Band){
 mat.forceSinglePass=true
 const overhang=!!mat.userData.overhang
 const bandUniform={value:new T.Vector2(near*near,far*far)}
 mat.customProgramCacheKey=()=>[mat.transparent,mat.alphaTest>0,overhang].join('/')
 mat.onBeforeCompile=shader=>{
  shader.uniforms.uFadeBand=bandUniform
  shader.vertexShader='varying vec3 eyeDelta;\n'+shader.vertexShader.replace('#include <project_vertex>',`
   #include <project_vertex>
   vec4 wp=vec4(transformed,1.);
   #ifdef USE_INSTANCING
     wp=instanceMatrix*wp;
   #endif
   eyeDelta=(modelMatrix*wp).xyz-cameraPosition;`)
  shader.fragmentShader='uniform vec2 uFadeBand;\nvarying vec3 eyeDelta;\n'+shader.fragmentShader.replace('#include <alphatest_fragment>',`
   #include <alphatest_fragment>
   ${overhang?`
   float pocket=smoothstep(2.4,3.7,cameraPosition.y)*smoothstep(1.85,2.65,cameraPosition.y+eyeDelta.y)
                *(1.-smoothstep(18.,34.,dot(eyeDelta,eyeDelta)));
   if(fract(52.982*fract(dot(floor(gl_FragCoord.xy),vec2(.06711056,.00583715))))<pocket)discard;`:''}
   float fogBand=smoothstep(uFadeBand.x,uFadeBand.y,dot(eyeDelta.xz,eyeDelta.xz));
   ${mat.transparent?'diffuseColor.a*=1.-fogBand;':mat.alphaTest>0?'if(diffuseColor.a*(1.-fogBand*.47)*smoothstep(.64,9.,dot(eyeDelta,eyeDelta))<alphaTest||fract(52.982*fract(dot(floor(gl_FragCoord.xy),vec2(.06711056,.00583715))))<fogBand*fogBand)discard;':'if(fract(52.982*fract(dot(floor(gl_FragCoord.xy),vec2(.06711056,.00583715))))<fogBand)discard;'}`)
 }
 return mat
}

export function layer(gpu:boolean,options:T.MeshBasicMaterialParameters,band:Band){
 if(!isFinite(band[1]))return new T.MeshBasicMaterial(options)
 if(!gpu)return glFade(new T.MeshBasicMaterial(options),band)
 const mat=new MeshBasicNodeMaterial()
 mat.setValues(options)
 return nodeFade(mat,band)
}

export function shadedLayer(gpu:boolean,source:T.MeshStandardMaterial,band:Band){
 if(!gpu)return glFade(source,band)
 const mat=new MeshStandardNodeMaterial()
 T.MeshStandardMaterial.prototype.copy.call(mat,source)
 return nodeFade(mat,band)
}

// Conservative bounds for the driver and the mirrored camera. Never decide
// visibility from just the centre of a block, or from the vehicle heading.
export class Sight {
 private frustum=new T.Frustum()
 private projection=new T.Matrix4()
 private nextProjection=new T.Matrix4()
 private mirror=new T.Box3()
 changed=true
 x=0; z=0
 update(camera:T.PerspectiveCamera){
  camera.updateMatrixWorld()
  this.x=camera.position.x;this.z=camera.position.z
  this.nextProjection.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse)
  this.changed=!this.nextProjection.equals(this.projection)
  if(!this.changed)return
  this.projection.copy(this.nextProjection)
  this.frustum.setFromProjectionMatrix(this.projection,camera.coordinateSystem)
 }
 includes(box:T.Box3,range:number){
  const dx=Math.max(box.min.x-this.x,0,this.x-box.max.x)
  const dz=Math.max(box.min.z-this.z,0,this.z-box.max.z)
  if(dx*dx+dz*dz>range*range)return false
  if(this.frustum.intersectsBox(box))return true
  this.mirror.copy(box)
  this.mirror.min.y=-box.max.y;this.mirror.max.y=-box.min.y
  return this.frustum.intersectsBox(this.mirror)
 }
}

// Partition an existing model once, keeping its exact silhouette and colour.
// Near parts fill in on top of the same trunk / structural frame.
export function partition(geometry:T.BufferGeometry,detail:(x:number,y:number,z:number,area:number)=>boolean){
 const p=geometry.attributes.position,ix=geometry.index!
 const a=new T.Vector3(),b=new T.Vector3(),c=new T.Vector3(),mid=new T.Vector3()
 const groups:number[][]=[[],[]]
 for(let j=0;j<ix.count;j+=3){
  const i0=ix.getX(j),i1=ix.getX(j+1),i2=ix.getX(j+2)
  a.fromBufferAttribute(p,i0);b.fromBufferAttribute(p,i1);c.fromBufferAttribute(p,i2)
  mid.copy(a).add(b).add(c).multiplyScalar(1/3)
  const area=b.sub(a).cross(c.sub(a)).length()*.5
  groups[+detail(mid.x,mid.y,mid.z,area)].push(i0,i1,i2)
 }
 return groups.map(indices=>{
  const g=new T.BufferGeometry()
  for(const key in geometry.attributes)g.setAttribute(key,geometry.attributes[key])
  g.setIndex(indices)
  return g
 })
}

type Cell={box:T.Box3,matrices:Float32Array,colors:Float32Array,count:number,start:number}

// Transform and pack once. The instance buffer only changes as a whole cell
// enters/leaves the padded frustum. The GPU handles the distance blend.
export function scenery(scene:T.Scene,gpu:boolean,software=false){
 const pose=new T.Object3D(),tint=new T.Color(),bounds=new T.Box3()
 const streams:((sight:Sight)=>void)[]=[]
 function bank(geo:T.BufferGeometry,options:T.MeshBasicMaterialParameters,band:Band){
  const effectiveBand:Band=software&&isFinite(band[1])?[band[0]*.65,band[1]*.65]:band
  geo.computeBoundingBox()
  const cells=new Map<number,Cell>()
  let total=0
  function place(p:Point,w=1,h=w,d=w,yaw=0,pitch=0,col:T.ColorRepresentation=0xffffff,roll=0,anchor?:Point){
   const ref=anchor||p,key=Math.floor(ref[0]/20)+100*Math.floor(ref[2]/20)
   let cell=cells.get(key)
   if(!cell){
    cell={box:new T.Box3(),matrices:new Float32Array(16*8),colors:new Float32Array(3*8),count:0,start:-1}
    cells.set(key,cell)
   }
   pose.position.set(...p);pose.scale.set(w,h,d);pose.rotation.set(pitch,yaw,roll,'YXZ');pose.updateMatrix()
   cell.box.union(bounds.copy(geo.boundingBox!).applyMatrix4(pose.matrix))
   if(cell.count*16===cell.matrices.length){
    const m=new Float32Array(cell.count*32),c=new Float32Array(cell.count*6)
    m.set(cell.matrices);c.set(cell.colors);cell.matrices=m;cell.colors=c
   }
   pose.matrix.toArray(cell.matrices,cell.count*16)
   tint.set(col).toArray(cell.colors,cell.count*3)
   cell.count++;total++
  }
  let mesh:T.InstancedMesh
  let packed:Cell[]
  streams.push((sight:Sight)=>{
   if(mesh&&!sight.changed)return
   if(!mesh){
    // Capacity derives from the finite city, never from insertion order.
    packed=Array.from(cells.values())
    for(const cell of packed){
     cell.box.expandByScalar(1.5)
     cell.matrices=cell.matrices.slice(0,cell.count*16)
     cell.colors=cell.colors.slice(0,cell.count*3)
    }
    mesh=new T.InstancedMesh(geo,layer(gpu,options,effectiveBand),total)
    mesh.instanceColor=new T.InstancedBufferAttribute(new Float32Array(3*total),3)
    mesh.frustumCulled=false;scene.add(mesh)
   }
   const matrices=mesh.instanceMatrix,colors=mesh.instanceColor!
   let offset=0,from=total,to=0
   for(const cell of packed){
    if(!sight.includes(cell.box,effectiveBand[1])){cell.start=-1;continue}
    if(cell.start!==offset){
     matrices.array.set(cell.matrices,offset*16)
     colors.array.set(cell.colors,offset*3)
     from=Math.min(from,offset);to=offset+cell.count
     cell.start=offset
    }
    offset+=cell.count
   }
   if(from<to){
    for(const attr of [matrices,colors]){
     attr.clearUpdateRanges()
     attr.addUpdateRange(from*attr.itemSize,(to-from)*attr.itemSize)
     attr.needsUpdate=true
    }
   }
   mesh.count=offset;mesh.visible=offset>0
  })
  return place
 }
 return {bank,draw:(sight:Sight)=>{for(const stream of streams)stream(sight)}}
}
