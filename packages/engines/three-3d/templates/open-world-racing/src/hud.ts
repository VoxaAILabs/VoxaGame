import {Machine,route,timeText,angle,clamp} from './drive'
import {garage} from './garage'
import {getStrings,type Locale} from './locale'
import {motor} from './motor'
import {B} from './street'
const accent='#e3ff38'
const svg=(s:string)=>'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round">'+s+'</svg>'
const rain=svg('<path d="M6 15a4 4 0 0 1-1-8A6 6 0 0 1 17 8a3.7 3.7 0 1 1 1 7M9 13l-2 5m7-5-3 8m6-4-1 3"/>')
const sun=svg('<circle cx="12" cy="12" r="5"/><path d="M12 2v1m0 18v1M2 12h1m18 0h1M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"/>')
const audio=svg('<path d="M3 9h4l5-5v16l-5-5H3zM16 8q4 4 0 8M19 5q7 7 0 14"/>')
const mute=svg('<path d="M3 9h4l5-5v16l-5-5H3zM16 9l6 6m-6 0 6-6"/>')
const flag=svg('<path d="M3 22V3h18v13H3"/><path stroke="none" fill="currentColor" d="M3 3h4.5v4.5H3zm9 0h4.5v4.5H12zM7.5 7.5H12v4.4H7.5zm9 0H21v4.4h-4.5zM3 11.9h4.5V16H3zm9 0h4.5V16H12z"/>')
export function hud(
 game:Machine,
 restart:()=>void,
 initialLocale:Locale='en',
 initialHostMuted=false,
 isHostPaused:()=>boolean=()=>false,
){
 let copy=getStrings(initialLocale)
 const a=game.state,node=document.createElement('div'),sfx=motor(initialHostMuted,()=>a.paused||isHostPaused())
 node.id='overlay'
 node.innerHTML=`
 <div class="event"><div class="eventLogo">${flag}</div><div><small id="mode"></small><b id="name">${copy.eventName}</b></div>
 <button id="race"></button></div>
 <div class="status"><button id="weather" title="${copy.weatherTitle}"></button><span id="clock"></span><i></i><button aria-label="${copy.audioAria}" id="audio">${sfx.isMuted()?mute:audio}</button><button id="pause" aria-label="${copy.pauseAria}">${svg('<path stroke-width="4" stroke-linecap="butt" d="M8 4v16m8-16v16"/>')}</button></div>
 <div class="mapwrap"><canvas width="420" height="420" id="map"></canvas></div>
 <div class="dial"><canvas id="tach" width="460" height="420"></canvas><div class="digital"><div id="speed"></div><div class="units"><span id="gear"></span> <span id="kmh-unit">${copy.kmhUnit}</span></div></div></div>
 <div id="tips"><span><kbd>WASD</kbd> <em id="tip-drive">${copy.tipDrive}</em></span><span><kbd>Space</kbd> <em id="tip-drift">${copy.tipDrift}</em></span><span><kbd>C</kbd> <em id="tip-car">${copy.tipCar}</em></span><span><kbd>R</kbd> <em id="tip-reset">${copy.tipReset}</em></span></div>
 <div id="navigator"></div><div id="msg"></div><div id="score"></div>
 <div class="pedals"><button id="brake" aria-label="${copy.brakeAria}" data-pm-action="brake" data-voxa-action="brake" data-control="KeyS">${copy.brakeLabel}</button><button id="gas" aria-label="${copy.gasAria}" data-pm-action="gas" data-voxa-action="gas" data-control="KeyW">‹ <span><em id="gas-label">${copy.gasLabel}</em><small id="gas-hint">${copy.gasHint}</small></span> ›</button><button id="drift" data-pm-action="drift" data-voxa-action="drift" data-control="Space">${copy.driftLabel}</button></div>
 <div id="panel" hidden><div class="menu"><small id="carname"></small><h2 id="paused-heading">${copy.pausedTitle}</h2>
 <button id="resume"><span id="lbl-resume">${copy.resumeBtn}</span> <kbd>Esc</kbd></button><button id="recover"><span id="lbl-recover">${copy.recoverBtn}</span> <kbd>X</kbd></button>
 <button id="change"><span id="lbl-change">${copy.switchCarBtn}</span> <kbd>C</kbd></button><button id="restart"><span id="lbl-restart">${copy.restartBtn}</span> <kbd>R</kbd></button><button id="climate"></button>
 <button id="sound">${copy.soundBtn(sfx.isMuted())}</button><p id="pause-help">${copy.pauseHelpHtml}</p></div></div>`
 document.body.append(node)
 const $=(id:string)=>node.querySelector('#'+id) as HTMLElement
 const canvas=(id:string)=>($(id) as HTMLCanvasElement).getContext('2d')!
 const map=canvas('map'),dial=canvas('tach')
 const set=(id:string,txt:string)=>{let el=$(id);if(el.textContent!==txt)el.textContent=txt}
 const abort=new AbortController(),signal=abort.signal
 let gate=0,wet=false,last='',gear=1,dialLevel=-1,menuOpen=false
 const pointers=new Map<number,string>()
 function syncMuteUi(){
  const m=sfx.isMuted()
  $('audio').innerHTML=m?mute:audio
  set('sound',copy.soundBtn(m))
 }
 function syncStaticCopy(){
  $('weather').title=copy.weatherTitle
  $('audio').setAttribute('aria-label',copy.audioAria)
  $('pause').setAttribute('aria-label',copy.pauseAria)
  set('kmh-unit',copy.kmhUnit)
  set('tip-drive',copy.tipDrive)
  set('tip-drift',copy.tipDrift)
  set('tip-car',copy.tipCar)
  set('tip-reset',copy.tipReset)
  $('brake').setAttribute('aria-label',copy.brakeAria)
  set('brake',copy.brakeLabel)
  $('gas').setAttribute('aria-label',copy.gasAria)
  set('gas-label',copy.gasLabel)
  set('gas-hint',copy.gasHint)
  set('drift',copy.driftLabel)
  set('paused-heading',copy.pausedTitle)
  set('lbl-resume',copy.resumeBtn)
  set('lbl-recover',copy.recoverBtn)
  set('lbl-change',copy.switchCarBtn)
  set('lbl-restart',copy.restartBtn)
  $('pause-help').innerHTML=copy.pauseHelpHtml
  $('race').dataset.act=''
  syncMuteUi()
 }
 function setLocale(locale:Locale){
  copy=getStrings(locale)
  syncStaticCopy()
  draw(0)
 }
 function setMuted(muted:boolean){
  sfx.setMuted(muted)
  syncMuteUi()
 }
 function clearInputs(){
  game.look.held=false;game.axis.value=0;pointers.clear();game.keys.clear()
  node.querySelectorAll('.pressed').forEach(b=>b.classList.remove('pressed'))
 }
 function reset(){clearInputs();gear=1;gate=0}
 function run(race:boolean,car=a.car){reset();restart();game.reset(a.seed,race,car)}
 function pause(t:boolean){reset();menuOpen=t;a.paused=t;$('panel').hidden=!t
 if(t){sfx.invalidateRecording();$('resume').focus();set('carname',garage[a.car].name)}
 else (document.activeElement as HTMLElement)?.blur()}
 function command(code:string){
 if(isHostPaused())return
 sfx.start()
 if(code==='Escape'||code==='KeyP')pause(!a.paused)
 if(code==='KeyE'&&!a.paused){run(!a.racing);sfx.sound(440,880)}
 if(code==='KeyC'){let race=a.racing;pause(false)
 const next=(a.car+1)%garage.length
 if(race)run(true,next);else a.car=next
 game.announce(garage[a.car].name)}
 if(code==='KeyX'){pause(false);game.recover()}
 if(code==='KeyR'){pause(false);run(a.racing||a.finished)}
 if(code==='KeyT'){a.weather=(a.weather+1)%3;game.announce(copy.weatherAnnounce[a.weather])}
 if(code==='KeyM'){sfx.toggle();syncMuteUi()}
 }
 for(let [id,key] of Object.entries({race:'KeyE',weather:'KeyT',audio:'KeyM',pause:'Escape',resume:'Escape',recover:'KeyX',restart:'KeyR',change:'KeyC',sound:'KeyM',climate:'KeyT'})){
 $(id).onclick=()=>{command(key);$(id).blur()}
 }
 const down=(e:KeyboardEvent)=>{
 if(node.hidden||isHostPaused())return
 if(!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','KeyW','KeyS','KeyA','KeyD','Space','KeyE','KeyX','KeyR','KeyM','KeyC','KeyT','Escape','KeyP'].includes(e.code))return
 e.preventDefault();if(e.repeat)return
 command(e.code)
 if(!a.paused)game.keys.add(e.code)
 }
 window.addEventListener('keydown',down,{signal})
 window.addEventListener('keyup',e=>game.keys.delete(e.code),{signal})
 window.addEventListener('blur',clearInputs,{signal})
 let orbitPointer=-1,sx=0,sy=0
 window.addEventListener("pointerdown",e=>{
 if(a.paused||isHostPaused()||(e.target as Element)?.closest?.("#title-screen")||node.contains(e.target as Node)||e.button!==0||orbitPointer!==-1)return
 orbitPointer=e.pointerId;game.look.held=true
 sx=e.clientX+game.look.x*innerWidth/5.3;sy=e.clientY-game.look.y*innerHeight*.13
 },{signal})
 window.addEventListener("pointermove",e=>{
 if(!game.look.held||isHostPaused()||e.pointerId!==orbitPointer)return
 game.look.x=clamp((sx-e.clientX)*5.3/innerWidth,-Math.PI,Math.PI)
 game.look.y=clamp((e.clientY-sy)/innerHeight/.13,-1,4.5)
 },{signal})
 function endOrbit(e:PointerEvent){if(e.pointerId===orbitPointer){orbitPointer=-1;game.look.held=false}}
 window.addEventListener("pointerup",endOrbit,{signal});window.addEventListener("pointercancel",endOrbit,{signal})
 window.addEventListener("blur",()=>{orbitPointer=-1},{signal})
 node.querySelectorAll<HTMLElement>('[data-control]').forEach(b=>{
 let code=b.dataset.control!,x=0,moved=false
 b.onpointerdown=e=>{
 if(a.paused||isHostPaused())return
 e.preventDefault();x=e.clientX;moved=false;sfx.start();b.setPointerCapture(e.pointerId);pointers.set(e.pointerId,code);game.keys.add(code);b.classList.add('pressed')
 }
 b.onpointermove=e=>{
 if(isHostPaused()||!pointers.has(e.pointerId))return
 const dx=e.clientX-x
 if(Math.abs(dx)>6||moved){moved=true;game.axis.value=clamp((Math.abs(dx)-6)/46)*Math.sign(dx)}
 }
 b.onpointerup=b.onlostpointercapture=b.onpointercancel=e=>{
 if(pointers.delete(e.pointerId)&&moved)game.axis.value=0
 if(!Array.from(pointers.values()).includes(code)){game.keys.delete(code);b.classList.remove('pressed')}
 }
 })
 function minimap(){
 let c=map,p=a.p;c.clearRect(0,0,420,420);c.save();c.translate(210,210)
 const ring=(n:number)=>{c.beginPath();c.arc(0,0,n,0,Math.PI*2)}
 ring(188);c.fillStyle='rgba(5,12,25,.78)';c.fill();c.strokeStyle='#f7ffffa3';c.lineWidth=3;c.stroke();c.clip()
 c.save();c.rotate(-p.h)
 let zoom=a.racing?.96:1.42;c.scale(zoom,zoom);c.translate(-p.x,-p.z)
 for(let i=-3;i<=3;i++)for(let j=-3;j<=3;j++){
 let x=B*i,z=B*j
 if(x-p.x>211||z-p.z>211||x+B<p.x-211||z+B<p.z-211)continue
 c.fillStyle='#516074'
 c.fillRect(x-8,z-8,16,j<3?B+16:16)
 c.fillRect(x-8,z-8,i<3?B+16:16,16)
 if(i===3||j===3)continue
 if(j===-1||j===2){c.fillStyle='#16516a';c.fillRect(x+11,z+11,B-22,B-22);c.fillStyle='#2a8784';for(let a=0;a<5;a++){c.beginPath();c.arc(x+24+a*16,z+46+Math.sin(a*5)*6,12,0,6.29);c.fill()}continue}
 for(let k=0;k<4;k++){c.fillStyle='#aabbd01d';c.fillRect(x+12+(k%2)*46,z+12+Math.floor(k/2)*46,42,42)}
 c.strokeStyle='#cad8e554';c.lineWidth=3;c.strokeRect(x+30,z+30,51,51)
 }
 const edge=193/zoom
 for(let v of a.traffic){if(!v.rival&&Math.abs(p.x-v.x)<edge&&Math.abs(p.z-v.z)<edge){c.fillStyle='#c6e9ffb8';c.beginPath();c.arc(v.x,v.z,2.87,0,6.3);c.fill()}}
 c.lineJoin='round';c.lineCap='round'
 if(a.racing){c.beginPath();c.moveTo(p.x,p.z);for(let [x,z] of route.slice(a.gate))c.lineTo(x,z);c.strokeStyle=accent;c.lineWidth=9;c.stroke()
 for(let car of a.traffic.filter(v=>v.rival)){c.fillStyle='#ff785d';c.beginPath();c.arc(car.x,car.z,7,0,6.29);c.fill()}}
 c.restore()
 if(!a.racing){c.fillStyle=accent;c.save();c.rotate(-p.h);c.translate(0,-102);c.beginPath();c.moveTo(-8,0);c.lineTo(0,-11);c.lineTo(8,0);c.lineWidth=6;c.strokeStyle=accent;c.stroke();c.restore()}
 let x=-Math.sin(p.h)*163,y=-Math.cos(p.h)*163
 c.fillStyle='white';c.font='bold 28px Arial';c.textAlign='center';c.fillText(copy.northLabel,x,y+9)
 c.beginPath();c.moveTo(0,-27);c.lineTo(19,20);c.lineTo(0,11);c.lineTo(-19,20);c.closePath()
 c.fillStyle='#54ebff';c.strokeStyle='white';c.lineWidth=4;c.fill();c.stroke()
 c.restore()
 }
 function tach(rpm:number){
 let c=dial;c.clearRect(0,0,460,420);c.save();c.translate(230,236)
 const start=.77*Math.PI,span=1.46*Math.PI
 for(let i=0;i<80;i++){
 let ang=start+i*span/80
 let lit=rpm>i*100
 c.beginPath();c.lineWidth=16;c.strokeStyle=i>67?'#ff4954':lit?accent:'rgba(225,240,255,.35)'
 c.arc(0,0,197,ang,ang+span/80-.013);c.stroke()
 if(i%10===0){
 c.fillStyle='#fff';c.font='italic bold 22px Arial';c.textAlign='center';c.fillText(String(i/10),Math.cos(ang)*166,Math.sin(ang)*166+8)
 }
 }
 c.restore()
 }
 function draw(_dt:number){
 const p=a.p,v=Math.abs(p.s)*3.6
 gear=clamp(1+Math.floor(Math.max(0,v-15)/38),1,6)
 let rpm=clamp((v/(15+gear*38))*6300+930,930,8100)
 sfx.draw(a,rpm,game.keys.has('KeyW')||game.keys.has('ArrowUp'))
 if(a.gate>gate)sfx.sound(a.finished?560:710,1030,a.finished?.68:.21)
 gate=a.gate
 if(!a.paused)minimap()
 const level=Math.ceil(rpm/100)
 if(level!==dialLevel){dialLevel=level;tach(rpm)}
 const sp=Math.round(v).toString()
 if(sp!==last){$('speed').innerHTML='<span>'+'0'.repeat(Math.max(0,3-sp.length))+'</span>'+sp;last=sp}
 set('gear',p.s<-.1?'R':v<1?'N':String(gear))
 set('mode',a.racing?copy.raceMode(a.place,a.gate):a.finished?copy.finishMode(a.place,timeText(a.best)):copy.eventSub)
 set('name',a.racing?timeText(a.clock):copy.eventName)
 const action=a.racing?copy.raceLeave:a.finished?copy.raceAgain:copy.raceStart
 if($('race').dataset.act!==action){$('race').dataset.act=action;$('race').innerHTML='<kbd>E</kbd>'+action+'<em>›</em>'}
 if(a.rain>.24!==wet||!$('weather').innerHTML){wet=a.rain>.24;$('weather').innerHTML=wet?rain:sun}
 set('clock','19:'+String((42+Math.floor(a.time/60))%60).padStart(2,'0'))
 set('msg',a.ttl>0?a.msg:'')
 set('score',a.drift?copy.driftScore(a.points):'')
 $('tips').style.opacity=a.going?'0':'1'
 set('climate',copy.weatherBtn(a.weather))
 let nav=''
 if(a.racing){
 let [x,z]=route[a.gate],d=Math.hypot(x-p.x,z-p.z),turn=angle(Math.atan2(x-p.x,p.z-z)-p.h)
 nav=(Math.abs(turn)>2?'↶':turn>.54?'→':turn<-.54?'←':a.gate%2===1?'↱':'↑')+'  '+Math.round(d)+' m'
 }
 set('navigator',nav)
 }
 draw(0)
 return {
  node,draw,
  startAudio:sfx.start,
  recordingAudio:sfx.recordingAudio,
  setMuted,
  audioContext:sfx.context,
  setLocale,
  clearInputs,
  isMenuOpen:()=>menuOpen,
  reset(){reset();pause(false)},
  dispose(){abort.abort();sfx.dispose();node.remove()}
 }
}
