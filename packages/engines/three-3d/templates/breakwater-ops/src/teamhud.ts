import * as T from 'three'
import {names,targetScore} from './skirmish'
import {V,pi} from './visual'
const blue='#3be6ff',red='#ff5349',white='#f7ffff',gold='#ffba4d',ink='#091222eb'
export function teamDisplay(c:CanvasRenderingContext2D,s:any,enemies:any[],camera:T.PerspectiveCamera,W:number,H:number,en:boolean,touch:boolean){
 const small=W<650,short=H<510,center=W/2,h=H/2
 const gap=short?12:small?14:Math.min(27,W*.021)
 const scale=Math.min(1.24,Math.max(.77,W/1280),Math.max(.72,H/710))
 const midScale=small?Math.min(.79,W/490):scale
 let outlined=false
 const txt=(str:string|number,x:number,y:number,n:number,col=white,align:CanvasTextAlign='center',italic=false)=>{
  c.fillStyle=col;c.textBaseline='middle';c.textAlign=align
  c.font=(italic?'italic ':'')+'900 '+n+'px Arial, sans-serif'
  if(outlined){
    c.strokeText(String(str),x,y)
  }
  c.fillText(String(str),x,y)
 }
 const poly=(color:string|CanvasGradient,...pts:number[])=>{
  c.fillStyle=color;c.beginPath()
  for(let i=0;i<pts.length;i+=2)c.lineTo(pts[i],pts[i+1])
  c.closePath();c.fill()
 }
 const rect=(x:number,y:number,w:number,h:number,col:string)=>{c.fillStyle=col;c.fillRect(x,y,w,h)}
 function grad(a:string,b:string,x:number,x2:number){
  const g=c.createLinearGradient(x,0,x2,0);g.addColorStop(0,a);g.addColorStop(1,b);return g
 }
 function scope(x:number,y:number,k:number){
  c.save();c.translate(x,y);c.scale(k,k)
 }
 function mark(i:number){
   const light=i===0?blue:i===1?'#b7ff55':gold
   const trim=i===0?'#06abc9':i===1?'#647850':'#ea5520'
   const shell=i===0?'#dce5ea':i===1?'#33394f':'#f6fdff'
   poly('#0a1122',-25,26,-25,13,-13,6,-14,-12,-6,-20,9,-20,16,-10,15,7,25,13,25,26)
   for(let k of [-1,1]){
    c.save();c.scale(k,1)
    poly(trim,3,14,16,7,25,12,25,24,15,24)
    poly(shell,11,15,22,11,25,13,25,18,16,20)
    poly('#171c2d',12,7,12,-9,18,-11,19,4)
    poly(trim,13,4,14,-7,17,-8,17,1)
    poly(shell,2,17,3,9,12,1,13,9,6,17)
    poly('#51617b',5,14,5,9,13,3,12,8)
    if(i===1)poly(light,10,-10,19,-23,17,-7,12,-5)
    if(i===2)poly('#818fa4',12,-5,12,-25,15,-26,16,-5)
    c.restore()
   }
   poly(shell,-15,-7,-10,-17,-4,-20,6,-20,12,-15,15,-7,0,-4)
   poly(trim,-7,-19,6,-19,3,-8,-2,-6)
   poly('#1f304a',-14,-6,13,-6,11,3,0,6,-12,1)
   poly(light,-12,-4,12,-4,8,0,0,3,-9,0)
   poly(white,-9,-4,6,-4,2,-2)
   poly('#080c1b',-7,11,0,2,7,11,4,17,-4,17)
   for(let y=9;y<=15;y+=3)rect(-3,y,6,1,light)
 }
 c.save();c.shadowBlur=0;c.shadowOffsetY=0;c.shadowColor='transparent'
 // Match clock and score rails
 scope(center,short?9:small?12:20,midScale)
 for(const k of [-1,1]){
   const col=k<0?blue:red,num=s.score[k<0?0:1]
   c.save();c.scale(k,1)
   poly('#09111fed',16,0,193,0,167,52,20,52)
   poly(grad(k<0?'#006397':'#ae162d',k<0?'#12c4e2':'#ff6048',50,194),37,2,189,2,169,42,48,42)
   poly(col,48,0,194,0,192,3,48,3)
   for(let i=0;i<targetScore;i++){
    const x=47+i*10;poly(num>i?col:'#8697b166',x,45,x+8,45,x+7,49,x-1,49)
   }
   for(let j=0;j<3;j++){
     const x=117+j*13
     if(k===-1)poly(white,x,12,x+10,12,x+1,32,x-9,32)
     else poly(white,x-1,11+j*2,x+8,15+j*2,x+14,33-j*3,x+5,30-j*3)
   }
   c.restore()
   txt(num,k*75,24,35,white,'center',true)
 }
 poly('#0a1628',-61,0,61,0,39,52,-39,52)
 const tm=Math.ceil(Math.max(0,180-s.round))
 txt(tm?Math.floor(tm/60)+':'+String(tm%60).padStart(2,'0'):(en?'OT':'加时'),0,18,23,tm<21?gold:white)
 txt((en?'GOAL  ':'目标  ')+targetScore,0,39,12,'#d7e2ed')
 c.restore()
 // Rotating live radar
 const unit=small?.598:short?.65:scale
 scope(gap,small?67:gap,unit)
 poly('#f2fdffa1',0,0,151,0,151,132,132,151,0,151)
 poly(ink,1,1,150,1,150,131,131,150,1,150)
 c.save();c.clip()
 const cx=75,cy=84
 c.translate(cx,cy)
 for(let i=0;i<3;i++){
   c.strokeStyle='#6bbfd644';c.beginPath();c.arc(0,0,32*(i+1),0,2*pi);c.stroke()
 }
 poly('#47def627',0,0,-78,-92,78,-92)
 c.rotate(-s.yaw)
 const m=4.65
 for(const b of s.walls){
  const x=(b.x-s.x-b.w)*m,y=(s.d-b.d-b.l)*m,w=b.w*m*2,h=b.l*m*2
  rect(x,y,w,h,'#526581');rect(x,y,w,1.6,'#adbcd0')
 }
 for(const e of enemies){
   if(!e.hp||!e.ally&&!e.seen&&e.flashT<-.4)continue
   scope(m*(e.x-s.x),m*(s.d-e.d),1);c.rotate(.785)
   rect(-3.4,-3.4,6.8,6.8,e.ally?e.id===3?blue:'#bdff62':red);c.restore()
 }
 c.restore()
 poly(white,cx,cy-9,cx+7,cy+6,cx,cy+3,cx-7,cy+6)
 rect(0,0,35,3,blue);rect(0,0,3,35,blue)
 c.restore()
 if(!small&&!short){
  scope(gap,gap+155*scale,scale)
  poly('#0b162bde',0,0,151,0,140,22,0,22)
  txt(en?'TIDAL BAY':'潮 汐 湾',71,12,12)
  c.restore()
 }
 // Projected ally tags, health and damage
 for(const e of enemies){
  if(e.hp<=0||!e.ally&&!e.seen)continue
  const p=V(e.x,1.97-e.duck*.38,-e.d).project(camera)
  if(!Number.isFinite(p.x+p.y+p.z)||p.z>1||p.z< -1||Math.abs(p.x)>.99||Math.abs(p.y)>1)continue
  const x=center*(1+p.x),y=h*(1-p.y)
  const col=e.id===3?blue:'#bcff62'
  c.globalAlpha=e.seen?1:.53
  if(e.ally){
   if(Math.abs(x-center)<44&&Math.abs(y-h)<55&&s.ads>.3)continue
   scope(x,y,small?.7:scale)
   c.lineJoin='round';c.lineWidth=3;c.strokeStyle='#0c1728'
   outlined=true;txt(names[e.id],0,-19,13,col);outlined=false
   poly(col,-7,-7,7,-7,0,0)
   c.restore()
  }else{
   scope(x,y,small?.74:scale)
   if(e.quiet<2.5&&s.active&&s.time>2.5){
    rect(-22,-14,44,6,ink);rect(-21,-13,42*e.hp/100,4,red)
    rect(-21,-16,42*e.shield/35,2,blue)
   }
   poly('#881826c9',-8,-7,0,-3,8,-7,0,2);poly('#ff4839',-7,-8,0,-5,7,-8,0,0)
   c.restore()
  }
  c.globalAlpha=1
 }
 if(s.toastTime>0&&(s.toastKey==='headshot'||s.toastKey==='kill')&&!s.respawn&&!s.end){
  const life=Math.min(1,s.toastTime*5,(.78-s.toastTime)*14)
  scope(center,h+(short?66:93)+(s.reduce?0:(1-life)*5),midScale)
  c.globalAlpha=life
  const head=s.toastKey==='headshot'
  const label=head?(en?'HEADSHOT':'爆头击杀'):(en?'ELIMINATED':'击杀')
  c.lineJoin='round';c.lineWidth=3;c.strokeStyle='#0c1728'
  c.shadowBlur=4;c.shadowColor='#0d1832';c.shadowOffsetY=1
  outlined=true
  txt(label,-19,0,14,white,'right')
  txt(names[s.foe],16,0,18,'#ff9381','center',true)
  txt('+1',71,0,18,gold,'center',true)
  outlined=false
  poly(grad('#ff943300',head?gold:red,-95,70),-100,13,84,13,80,15,-100,15)
  c.restore()
 }
 if(s.numTime>0){
  c.save();c.globalAlpha=Math.min(1,s.numTime*6);c.shadowColor='#141423';c.shadowBlur=5;c.shadowOffsetY=2
  txt(s.damageNum,center+31,h-29-(.61-s.numTime)*35,s.precise?26:22,s.precise?gold:blue,'left',true)
  if(s.crack)txt(en?'BREAK':'破盾',center+37,h-7-(.61-s.numTime)*35,12,blue,'left')
  c.restore()
 }
 if(s.immune>0)txt(en?'SPAWN PROTECTION':'重生保护',center,h-74,14,blue)
 if(s.respawn&& !s.end){
  rect(0,0,W,H,'#06182655')
  scope(center,h,midScale)
  poly(ink,-166,-37,166,-37,151,40,-181,40)
  rect(-165,-37,330*s.respawn/3,3,red)
  txt((en?'RESPAWN  ':'重返战场  ')+Math.ceil(s.respawn),0,1,26)
  c.restore()
 }
 if(small||short||W<870){
   scope(center,small?71:short?57:76,.82)
   poly('#0b1929cc',-77,-16,77,-16,65,13,-65,13)
   txt(en?'3V3   DEATHMATCH':'3V3   团队竞技',0,-1,13,white,'center',true)
   c.restore()
 }
 if(!small&&!short&&W>=870){
   scope(W-gap-104,gap,scale)
   poly('#0a1427e8',-170,0,0,0,-12,40,-182,40)
   poly(red,-170,0,-116,0,-128,40,-182,40)
   txt('3V3',-149,21,19,white,'center',true)
   txt(en?'TEAM DEATHMATCH':'团队竞技',-66,21,en?10:16)
   c.restore()
 }
 s.feed.forEach((f:any,i:number)=>{
   const age=s.time-f.time
   if(age>4.5)return
   scope(W-gap, (small?122:short?65:gap+55)+i*26*scale,small?.72:scale)
   c.globalAlpha=Math.min(1,4.5-age)
   poly('#091426bf',-150,0,0,0,0,23,-158,23)
   txt(names[f.killer],-104,12,13,f.friendly?blue:red,'right',true)
   txt(names[f.down],-49,12,13,f.friendly?red:blue,'left',true)
   rect(-92,9,31,4,white);rect(-84,13,4,5,white);rect(-73,6,6,3,white)
   c.restore()
 })
 // Squad readout. Shield and health have separate tracks.
 const bs=small?.675:short?.74:scale
 scope(gap,H-gap,bs)
 for(let i=0;i<3;i++){
  const own=i===2,t=own?s:enemies[3+i],color=i===0?blue:i===1?'#b5ff6c':gold
  const k=own?1:small||short?.53:.76
  const offset=(small||short?35:49)*(1-i)
  if(!own&&(short||small)&&touch){
    scope(i*115,-82,1)
    poly(ink,0,-19,112,-19,106,7,0,7)
    txt(t.hp>0?names[t.id]:Math.ceil(t.respawn)+'s',23,-6,13,color,'center',true)
    rect(47,-11,56,5,'#58687d');rect(47,-11,56*t.shield/35,5,blue)
    rect(47,-4,56,6,'#58687d');rect(47,-4,56*t.hp/100,6,white)
    c.restore();continue
  }
  scope(0,own?0:-72-offset,k)
  poly('#0a1528e6',0,-61,238,-61,216,0,0,0)
  poly('#667592',3,-58,66,-58,53,-3,3,-3)
  poly(grad('#13243b','#436488',0,60),4,-57,65,-57,52,-4,4,-4)
  scope(31,-30,1.05);mark(i);c.restore()
  rect(0,-61,4,61,color)
  txt(t.hp>0?names[t.id]:(en?'RESPAWN':'重生')+'  '+Math.ceil(t.respawn),72,-46,17,color,'left',true)
  txt(Math.ceil(t.hp),211,-46,16,white,'right',true)
  for(let j=0;j<4;j++){
   const x=68+j*37
   rect(x,-33,34,7,'#3b536d');rect(x,-33,34*Math.max(0,Math.min(1,t.shield/8.75-j)),7,blue)
  }
  rect(66,-22,143,13,'#35455b');rect(66,-22,143*t.hp/100,13,t.hp<35?red:white)
  c.restore()
 }
 c.restore()
 scope(W-gap,H-gap,bs)
 const width=small?191:209
 poly(ink,-width+17,-67,0,-67,0,0,-width,0)
 poly(gold,-width+17,-67,-width+23,-67,-width+6,0,-width,0)
 txt(String(s.ammo).padStart(2,'0'),-52,-35,43,s.ammo>6?white:red,'right',true)
 txt(s.reserve,-12,-29,15,'#aabcce','right')
 if(small)txt('DT-4',-136,-35,16)
 else{
   scope(-177,-40,.58)
   poly(white,0,0,17,0,17,-4,53,-4,55,-11,69,-11,73,-4,85,-4,85,0,111,0,111,12,106,12,92,6,78,6,82,15,74,15,70,6,58,6,55,18,46,17,48,6,17,6,17,3,0,3)
   c.restore()
   txt(en?'DT-4   FULL AUTO':'DT-4   突击步枪',-145,-15,10,'#d2e5ef')
 }
 for(let i=0;i<30;i++)rect(-104+i*3.07,-11,2,4,i<s.ammo?gold:'#546885')
 c.restore()
 c.restore()
}
