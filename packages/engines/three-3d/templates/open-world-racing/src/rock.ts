import * as T from 'three'
import {mergeVertices} from 'three/addons/utils/BufferGeometryUtils.js'
import {rand,sheet,tex} from './paint'
// Separate UV charts by the dominant direction of each basalt face.
export function geology(g:T.BufferGeometry,software=false){
 const size=software?256:768
 let r=rand(7111),c=sheet(size),noise=Float32Array.from({length:65536},r)
 function fb(x:number,y:number){
 let i=Math.floor(x),j=Math.floor(y),u=x-i,v=y-j
 const f=(a:number,b:number)=>noise[(a&255)+256*(b&255)]
 return (f(i,j)*(1-u)+f(i+1,j)*u)*(1-v)+(f(i,j+1)*(1-u)+f(i+1,j+1)*u)*v
 }
 let img=c.createImageData(size,size)
 const step=768/size
 for(let i=0;i<size;i++)for(let j=0;j<size;j++){
 let x=i*step/3,y=j*step/3,u=x+fb(x*.0625,y*.0625)*18,v=y+fb(x*.0625,y*.0625)*12
 let a=fb(u*.25,v*.0625),b=fb(u*.0625,v*.03125),d=fb(u*.5,v*.25)
 let l=(a*.33+b*.48+fb(x,y)*.24+d*.18+r()*.16)**2*1.5
 if((u+3*d)%27<1||v%55<1)l*=.31
 let moss=Math.min(1,Math.max(0,(fb(x*.125,y*.25)+a*.54+fb(x*.03125,y*.03125)*.59+r()*.34-1.39)*5))
 let k=(i+j*size)*4
 img.data[k]=l*(123-moss*83);img.data[k+1]=l*(146+moss*54);img.data[k+2]=l*(167-moss*87);img.data[k+3]=255
 }
 c.putImageData(img,0,0)
 let map=tex(c);map.wrapS=map.wrapT=T.RepeatWrapping
 let geo=g.toNonIndexed();geo.computeVertexNormals()
 let a=geo.attributes.position,n=geo.attributes.normal,uvs=[]
 for(let i=0;i<a.count;i++){
 let x=a.getX(i),y=a.getY(i),z=a.getZ(i)
 if(y<3)a.setY(i,-.28)
 uvs.push((Math.abs(n.getX(i))>Math.abs(n.getZ(i))?z:x)*.107,(Math.abs(n.getY(i))>.8?z:y)*.082)
 }
 geo.setAttribute('uv',new T.Float32BufferAttribute(uvs,2))
 // Lighting is baked into the colours. Weld the repeated corners once,
 // keeping the normal-dependent UV seams on neighbouring rock faces.
 geo.deleteAttribute('normal')
 return {geo:mergeVertices(geo),map}
}
