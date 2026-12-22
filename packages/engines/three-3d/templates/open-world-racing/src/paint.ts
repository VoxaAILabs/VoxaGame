import {clouds} from './atmosphere'
import * as T from 'three'
export function rand(seed=94){return ()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)}
export function sheet(w=512,h=w){
 const canvas=document.createElement('canvas');canvas.width=w;canvas.height=h
 return canvas.getContext('2d')!
}
export function tex(ctx:CanvasRenderingContext2D){
 let t=new T.CanvasTexture(ctx.canvas);t.colorSpace=T.SRGBColorSpace;t.anisotropy=4;return t
}
export const JP='Hiragino Sans, Yu Gothic, Noto Sans CJK JP, sans-serif'
const titles=['炭火焼肉','電気館','らーめん','東京酒場','薬の太陽','珈琲店','桜すし','ゲーム','大和銀行','カラオケ','新町横丁','居酒屋','北辰書店','中華料理','光商事','青空市場','串かつ','映画館','運動用品','日本旅行','ホテル','天ぷら','不動産','立ち食い','焼きとり','山田写真','飲み放題','大衆食堂','音楽堂','カメラ','ネット','一番街']
const small=['YAKINIKU','DENKI • 24H','TOKYO RAMEN','SAKE BAR','DRUG STORE','COFFEE ROASTERS','SAKURA','ARCADE','YAMATO','KARAOKE','SHINMACHI','DINING & BAR','BOOKS','CHINESE DINING','HIKARI','MARKET']
const signs=[
 ['#e21125','#fff6b4'],['#0878cd','#c2ffff'],['#ffce3e','#3c1209'],['#ffebbd','#e41923'],['#e51848','#fcfaff'],['#0b1926','#59faff'],['#e8faff','#0947ce'],['#c22174','#ffe8fe'],['#0437ac','#fafffe'],['#ed5418','#fffbd8'],['#254456','#fffdc6'],['#b51112','#ffdd8a'],['#ecf8fa','#14263b'],['#fb6e16','#35151e'],['#046a78','#d3fffb'],['#05bbc7','#efffff']]
export function atlas(software=false){
 const scale=software?.5:1
 const r=rand(90), c=sheet(4096*scale), fill=(color:string,x:number,y:number,w:number,h:number)=>{c.fillStyle=color;c.fillRect(x,y,w,h)}
 if(software)c.scale(scale,scale)
 function type(txt:string,sz:number,x:number,y:number,color:string,max=999,weight=900){
 c.font=weight+' '+sz+'px '+JP;c.fillStyle=color;c.textAlign='center';c.textBaseline='middle';c.fillText(txt,x,y,max)}
 function panel(x:number,y:number,fn:()=>void){c.save();c.translate(x,y);fn();c.restore()}
 // eight distinct office and apartment facades 
 for(let i=0;i<8;i++)panel((i%4)*512,(i>>2)*1024,()=>{
 let wall=['#1f2d40','#4a5361','#19263b','#394757','#192330','#384150','#24384b','#464156'][i]
 fill(wall,0,0,512,1024)
 let cols=[6,4,8,4,10,3,5,6][i],rows=12
 for(let j=0;j<rows;j++)panel(0,j*1024/rows,()=>{
 const h=1024/rows,w=512/cols
 fill('#090d19cc',0,0,512,5);fill('#7d8ea862',0,h-3,512,3)
 let light=r(), rowCold=r()>.45
 for(let k=0;k<cols;k++)panel(k*w,0,()=>{
 let a=(i%2)?7:2,b=[11,20,4,14,6,19,3,23][i],ww=w-2*a,hh=h-2*b
 fill('#02091b',a-2,b-2,ww+4,hh+4)
 let lit=r()+light>.99
 let hue=lit?(rowCold?['#87b6ce','#aae3ff','#5283a3','#627491']:['#ebcca1','#fff4ce','#b59071','#ffc794']):['#0c1628','#1f354e','#112036','#2a425c']
 let col=hue[Math.floor(r()*4)]
 let g=c.createLinearGradient(0,b,0,b+hh);g.addColorStop(0,col);g.addColorStop(1,lit?'#252635':'#080e1d')
 c.fillStyle=g;c.fillRect(a,b,ww,hh)
 if(lit){
 fill(rowCold?'#e4feff':'#fffde3',a+ww*.22,b+hh*.17,ww*.55,2+r()*2)
 for(let s=0;s<4;s++)fill('#0a132166',a+r()*ww*.8,b+hh*(.64+r()*.25),ww*r()*.21,hh*.19)
 if(r()<.3)for(let k=1;k<10;k++)fill('#18162b90',a,b+k*hh*.083,ww,2)
 }
 if(r()<.4)fill('#060d1988',a,b,ww,r()*hh)
 fill('#111a25',w/2,b,2.5,hh)
 fill('#111925',a,b+hh*.28,ww,2)
 fill('#b5cee955',a,b+hh+2,ww,2)
 if(i==3||i==5){fill('#161e32d6',0,h-30,w,22);fill('#8d93a2',0,h-31,w,1.8);fill('#121728',w-5,0,5,h)}
 })
 })
 })
 // illuminated vertical blade signs
 for(let i=0;i<32;i++)panel(2048+i%8*160,(i>>3)*512,()=>{
 let [bg,fg]=signs[i%16]
 if(i%3!==1||i===19){bg='#070c20';fg=['#0ffffc','#ff4371','#ffad46','#ff1852','#a776ff','#66ffff'][i%6]}
 fill('#172032',0,0,160,512);fill(bg,4,3,152,505)
 c.strokeStyle=fg;c.lineWidth=2;c.strokeRect(10,9,140,493)
 const title=({16:'電脳街',17:'天照',18:'極楽湯',19:'新東京',20:'龍神',21:'超特急',22:'桜茶屋',23:'未来',24:'新宿駅',25:'光速',26:'雷電',27:'神楽坂',28:'電脳都市',29:'夜行',30:'天空',31:'稲妻'} as any)[i]||titles[i]
 let sz=Math.min(123,387/title.length)
 fill(fg,12,11,136,64);type(i%4===0?'24H':i%3===0?'営業中':(i%7+1)+'F',38,80,47,bg,125)
 c.shadowBlur=software?0:8;c.shadowColor=fg
 for(let j=0;j<title.length;j++) type(title[j],sz,80,282+(j-(title.length-1)/2)*(sz+3),fg,129)
 })
 // advertising walls, logos and typographic neon
 for(let i=0;i<4;i++)panel(3328,i*512,()=>{
 let [bg,fg]=[['#111528','#fb2450'],['#061a30','#55fff9'],['#1d153e','#f278ff'],['#e31b31','#fffbf2']][i]
 fill(bg,0,0,768,512)
 c.shadowColor=fg;c.shadowBlur=software?0:25
 c.strokeStyle=fg;c.lineWidth=12
 if(i==0||i==2){for(let j=0;j<3;j++){c.beginPath();c.arc(384,177,60+j*24,0,Math.PI*2);c.stroke()}}
 else {c.beginPath();c.moveTo(200,242);c.lineTo(351,90);c.lineTo(500,242);c.moveTo(325,242);c.lineTo(462,102);c.lineTo(594,242);c.stroke()}
 type(['日ノ出','あおば','ネオン','東京電気'][i],98,384,348,fg)
 type(['H I N O D E','A O B A   C I T Y','N E O N   F M','T O K Y O   D E N K I'][i],37,384,441,'#fff')
 })
 // shop interiors, windows, inventory, illuminated fascia
 for(let i=0;i<16;i++)panel(i%4*1024,2048+(i>>2)*512,()=>{
 let [bg,fg]=signs[i], cold=[1,4,6,8,12,15].includes(i)
 fill('#091323',0,0,1024,512)
 fill(bg,6,11,1012,143)
 c.shadowBlur=software?0:11;c.shadowColor=fg
 type(titles[i],110,473,88,fg,646)
 type(small[i],27,842,103,fg,223);type('◆',46,842,57,fg)
 type('◉',83,95,87,fg)
 c.shadowBlur=0
 for(let j=0;j<8;j++)panel(12+j*125,175,()=>{
 let g=c.createLinearGradient(0,0,0,303)
 g.addColorStop(0,cold?'#accbcc':'#ab5822');g.addColorStop(.24,cold?'#eeffff':'#fff3aa');g.addColorStop(1,cold?'#273e50':'#662011')
 c.fillStyle=g;c.fillRect(0,0,117,303)
 fill('#10142688',0,0,117,37)
 fill(cold?'#eaffff':'#ffffd8',6,26,106,8)
 if(j===3||j===4){fill('#17162477',0,0,117,303);fill('#212736',0,147,117,8);fill('#eadba7',j===3?98:15,97,6,100)}
 else if(cold||j%3==0){
 for(let k=0;k<4;k++){
 for(let m=0;m<11;m++){let hh=9+r()*24;fill(['#202f4288','#ca4127aa','#ffe898bb','#27678a66'][Math.floor(r()*4)],3+m*10,126+k*46-hh,8,hh)}
 fill('#27182cc9',0,126+k*46,117,9)
 }
 } else {
 fill('#210f0aab',0,188,117,115)
 for(let k=0;k<5;k++){fill('#52170faa',k*23,0,5,303);fill('#ffefab',k*23+7,76,14,61)}
 }
 if(r()<.32){fill(bg,9,134,96,92);type(titles[i].slice(0,2),33,55,165,fg);type('¥'+(2+j)+'80',27,55,203,fg)}
 fill('#23466e37',0,0,117,303)
 fill('#131822',0,284,117,19)
 })
 fill('#badaee44',0,485,1024,10);fill('#0b0d16',0,154,1024,12)
 })
 // directional road signs and street notices
 for(let i=0;i<4;i++) panel(i*1024,0,()=>{})
 fill('white',4090,4090,6,6)
 return tex(c)
}
export function soft(sharp=0){
 let c=sheet(128),g=c.createRadialGradient(64,64,0,64,64,64)
 g.addColorStop(0,'#fff');g.addColorStop(sharp||.16,sharp?'#fff':'#ffffff77');g.addColorStop(sharp?.84:.5,sharp?'#ffffff8a':'#ffffff18');g.addColorStop(1,'#ffffff00')
 c.fillStyle=g;c.fillRect(0,0,128,128);return tex(c)
}
export function skyMap(software=false){
 const W=software?512:1536,H=software?192:512
 const c=sheet(W,H),r=rand()
 // volume-density field integrated over sloping layers, lit along the horizon
 let table=Float32Array.from({length:65536},()=>r()),img=c.createImageData(W,H)
 function n(x:number,y:number){let a=Math.floor(x),b=Math.floor(y);x-=a;y-=b;x*=x*(3-2*x);y*=y*(3-2*y)
 let i=a+b*256;return (1-y)*(table[i&65535]*(1-x)+table[(i+1)&65535]*x)+y*(table[(i+256)&65535]*(1-x)+table[(i+257)&65535]*x)}
 const sx=W/1536,sy=H/512
 for(let y=0,j=0;y<H;y++)for(let x=0;x<W;x++,j+=4){
 let t=y/H,den=0,ox=x/sx,oy=y/sy
 for(let k=0;k<6;k++)den+=n(ox/155*(1<<k),oy/90*(1<<k))*Math.pow(.55,k)
 let v=Math.min(1,Math.max(0,den-.54)),a=Math.pow(t,3)*(.8+v*.41),glow=Math.pow(t,12)
 img.data.set([13+v*40+a*72+glow*107,23+v*56+a*115+glow*31,49+v*68+a*133+glow*17,255],j)
 }
 c.putImageData(img,0,0)
 let t=tex(c);t.wrapS=T.RepeatWrapping;return t
}
export function cityLight(software=false){
 const c=sheet(software?256:1024,software?128:512),r=rand(719)
 if(software)c.scale(.25,.25)
 let g=c.createLinearGradient(0,0,0,512)
 ;['#2d405a','#9ccee8','#13182e','#4b5267','#090b10'].forEach((v,i)=>g.addColorStop(i/4,v));c.fillStyle=g;c.fillRect(0,0,1024,512)
 for(let x=0;x<1024;x+=40){
 const y=50+r()*130
 c.fillStyle=r()<.5?'#0e1827':'#364055';c.fillRect(x,y,41,255-y)
 for(let j=y;j<237;j+=12)for(let k=0;k<4;k++){
 c.fillStyle=r()>.5?'#e4faff':'#0c121d';c.fillRect(x+k*10,j,8,r()*8)
 }
 let col=['#ff391c','#4acaff','#fff','#fec070','#ff1459'][Math.floor(r()*5)]
 c.fillStyle=col;c.fillRect(x,167+r()*50,12,61);c.fillRect(x,281,8,97);c.fillRect(x+13,225,26,10)
 }
 for(let i=0;i<72;i++){
 const x=r()*1024,y=47+r()*139
 c.fillStyle=['#ff054a','#00ccff','#ffdc84','#060a14','#030609'][i%5]
 c.fillRect(x,y,3+r()*6,239-y)
 c.fillRect(x,277,6,r()*137)
 }
 let t=tex(c);t.mapping=T.EquirectangularReflectionMapping;return t
}
// Distant mountain metropolis. Separate parallax layer beyond the road bounds.
export function horizon(software=false){
 let c=sheet(software?1024:4096,software?256:512),r=rand(629)
 if(software)c.scale(.25,.5)
 let g=c.createLinearGradient(0,0,0,512)
 ;['#1c2452','#574e91','#ff94aa','#faccba','#739abb'].forEach((col,i)=>g.addColorStop(i/4,col))
 c.fillStyle=g;c.fillRect(0,0,4096,512)
 if(!software)clouds(c,rand(43111))
 // Receding mountain ridges with progressively colder shadows.
 for(let b=0;b<3;b++){
 let profile=new Float32Array(4096)
 for(let span=128;span>1;span/=2){
 for(let j=0;j<4096;j+=span){
 profile[j+span/2]=(profile[j]+profile[(j+span)%4096])*.5+(r()-.5)*Math.pow(span,.79)*1.36
 }
 }
 for(let j=0;j<4096;j++){
 let angle=j/4096*Math.PI*2
 let y=286+b*42+43*Math.sin(angle*7+b*12)+41*Math.cos(angle*13+b)+13*Math.sin(angle*41-2*b)+6*Math.cos(angle*78)+profile[j]
 c.fillStyle=['#c687a7','#786da0','#405988'][b];c.fillRect(j,y,1,512-y)
 c.fillStyle='#445a8a66';c.fillRect(j,y+1+Math.max(0,profile[(j+2)%4096]-profile[j])*2,1,512-y)
 }
 }
 for(let i=0;i<532;i++){
 let x=r()*4096,w=r()*26+7,h=31+r()**3*162,y=507-h
 c.fillStyle=i%2?'#475379':'#243a62'
 c.fillRect(x,y,w,h)
 c.fillRect(x+w*.22,y-5,w*.54,6);c.fillRect(x+w*.4,y-25,1,22)
 c.fillStyle='#ff655e';c.fillRect(x+w*.4,y-26,2,2)
 if(i%7===0){c.fillStyle='#fe6191';c.fillRect(x+1,y+3,w-2,1.5);c.fillRect(x+1,y+6,w-2,1.5);c.fillRect(x+w-2,y+12,1.5,h*.5)}
 c.fillStyle=r()<.5?'#ffa093':'#afffff'
 c.fillRect(x,y,w,2)
 if(r()<.24)c.fillRect(x,y,1.2,h)
 for(let a=4;a<h;a+=4)for(let z=2;z<w;z+=4)if(r()<.41)c.fillRect(x+z,y+a,1.6,1.37)
 }
 g=c.createLinearGradient(0,0,0,512)
 g.addColorStop(0,'#16326100');g.addColorStop(.6,'#508fcb11');g.addColorStop(1,'#8dcafcdd')
 c.fillStyle=g;c.fillRect(0,0,4096,512)
 c.globalCompositeOperation='destination-in'
 g=c.createLinearGradient(0,0,0,512);g.addColorStop(0,'#0000');g.addColorStop(.356,'#000')
 c.fillStyle=g;c.fillRect(0,0,4096,512)
 let t=tex(c);t.wrapS=T.RepeatWrapping;t.repeat.x=2
 return t
}
