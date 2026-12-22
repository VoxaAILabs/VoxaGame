// Integrate a periodic bank of clouds once. The sky layer then drifts independently
// from the ridges and is shaded by the weather cycle in the scene.
export function clouds(c:CanvasRenderingContext2D,r:()=>number){
 const size=64,volume=Float32Array.from({length:size**3},r)
 function noise(x:number,y:number,z:number){
 let a=Math.floor(x),b=Math.floor(y),d=Math.floor(z)
 let u=x-a,v=y-b,k=z-d
 u=u*u*(3-2*u);v=v*v*(3-2*v);k=k*k*(3-2*k)
 let left=a&63,right=(a+1)&63,lo=(b&63)<<6,hi=((b+1)&63)<<6
 let near=(d&63)<<12,far=((d+1)&63)<<12
 return (1-k)*((1-v)*(volume[near+lo+left]*(1-u)+volume[near+lo+right]*u)+v*(volume[near+hi+left]*(1-u)+volume[near+hi+right]*u))+
 k*((1-v)*(volume[far+lo+left]*(1-u)+volume[far+lo+right]*u)+v*(volume[far+hi+left]*(1-u)+volume[far+hi+right]*u))
 }
 let canvas=document.createElement('canvas');canvas.width=640;canvas.height=136
 let cloud=canvas.getContext('2d')!,pixels=cloud.createImageData(640,136)
 for(let y=0,i=0;y<136;y++){
 let v=y/136
 for(let x=0;x<640;x++,i+=4){
 let opacity=0,brightness=0
 for(let j=0;j<10&&opacity<.982;j++){
 let a=x/10,b=v*11.66+j*.17,d=j*.22
 let f=noise(a,b,d)+.44*noise(a*2,b*2,d*2)+.23*noise(a*4,b*4,d*4)+.111*noise(a*8,b*8,d*8)
 let density=Math.max(0,f-.738-v*.18-Math.abs(.45-j/10)*.19)
 let trans=(1-opacity)*(1-Math.exp(-1.764*density))
 let lit=Math.min(1,Math.max(0,.57+(f-noise(a,b+.25,d+.24)-.43)*1.82))
 brightness+=trans*lit;opacity+=trans
 }
 let k=brightness/(opacity+.01)*v
 pixels.data[i]=15+199*k;pixels.data[i+1]=27+108*k;pixels.data[i+2]=55+108*k
 pixels.data[i+3]=opacity*223*Math.min(1,(1-v)*3)
 }
 }
 cloud.putImageData(pixels,0,0);c.drawImage(canvas,0,0,c.canvas.width,c.canvas.height*.74)
}
