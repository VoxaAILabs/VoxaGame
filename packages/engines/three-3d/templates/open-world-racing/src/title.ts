import manifest from './assets.manifest.json'
import type {Machine} from './drive'
import {getStrings,type Locale} from './locale'
import {mark} from './wordmark'

export function titleScreen(
 ride:Machine,
 overlay:HTMLElement,
 sound:()=>void,
 initialLocale:Locale='en',
 isHostPaused:()=>boolean=()=>false,
){
 let copy=getStrings(initialLocale)
 const plate=manifest.slots.find(s=>s.kind==='poster'&&s.slotId==='title-backdrop')!
 const portrait=manifest.slots.find(s=>s.kind==='poster'&&s.slotId==='title-portrait')!
 const square=manifest.slots.find(s=>s.kind==='poster'&&s.slotId==='title-square')!
 const layer=document.getElementById('warming')!
 layer.id='title-screen'
 layer.setAttribute('aria-label',copy.startSectionAria)
 layer.innerHTML=`
  <picture class="title-art">
   <source media="(max-aspect-ratio: 4/5)" srcset="./${portrait.adoptedPath}" width="${portrait.width}" height="${portrait.height}">
   <source media="(max-aspect-ratio: 8/5)" srcset="./${square.adoptedPath}" width="${square.width}" height="${square.height}">
   <img fetchpriority="high" width="${plate.width}" height="${plate.height}" src="./${plate.adoptedPath}" alt="">
  </picture>
  <div class="title-lockup">
   <div class="origin"><i></i><em class="origin-city">${copy.originCity}</em> <span></span> <em class="origin-country">${copy.originCountry}</em></div>
   <h1 aria-label="${copy.docTitle}">${mark}</h1>
   <div class="launch-row"><div class="ignition" role="status">${copy.loading}</div></div>
  </div>`
 const row=layer.querySelector('.launch-row')!
 const originCity=layer.querySelector('.origin-city') as HTMLElement
 const originCountry=layer.querySelector('.origin-country') as HTMLElement
 const heading=layer.querySelector('h1') as HTMLElement
 const listeners=new AbortController(),signal=listeners.signal
 let active=true,queued=false,heldKey=''
 let start:HTMLButtonElement|undefined
 function syncCopy(){
  layer.setAttribute('aria-label',copy.startSectionAria)
  originCity.textContent=copy.originCity
  originCountry.textContent=copy.originCountry
  heading.setAttribute('aria-label',copy.docTitle)
  if(start){
   const label=start.querySelector('span')
   if(label)label.textContent=copy.startEngine
   start.setAttribute('aria-label',copy.startEngine)
  }else{
   const status=row.querySelector('.ignition')
   if(status)status.textContent=copy.loading
  }
 }
 function setLocale(locale:Locale){
  copy=getStrings(locale)
  syncCopy()
 }
 function play(){
  if(!active)return
  active=false
  if(heldKey)ride.keys.add(heldKey)
  heldKey=''
  overlay.hidden=false
  start?.blur()
  layer.inert=true
  layer.classList.add('launched')
 }
 function menu(){
  if(active)return
  active=true
  overlay.hidden=true
  layer.inert=false
  layer.classList.remove('launched')
 }
 window.addEventListener('keydown',e=>{
  if(!active||isHostPaused()||e.altKey||e.ctrlKey||e.metaKey)return
  const gas=e.code==='KeyW'||e.code==='ArrowUp'
  if(!gas&&!['Space','Enter','NumpadEnter','KeyE'].includes(e.code))return
  e.preventDefault()
  e.stopImmediatePropagation()
  if(e.repeat)return
  if(gas)heldKey=e.code
  if(start)start.click()
  else {sound();queued=true}
 },{signal,capture:true})
 window.addEventListener('keyup',e=>{if(heldKey===e.code)heldKey=''},{signal})
 window.addEventListener('blur',()=>{heldKey='';queued=false},{signal})
 return {
  get active(){return active},
  ready(button:HTMLButtonElement){
   // Use the real shell control, retaining its native phase transition.
   start=button
   button.dataset.voxaStart=''
   button.classList.add('ignition')
   button.innerHTML=`<span>${copy.startEngine}</span>
    <svg class="fast" viewBox="0 0 44 22" aria-hidden="true" fill="currentColor">
     <path opacity=".3" d="M0 1H8L15 11L8 21H0L7 11Z"/><path opacity=".63" d="M12 1H20L27 11L20 21H12L19 11Z"/><path d="M24 1H32L39 11L32 21H24L31 11Z"/>
    </svg>`
   button.setAttribute('aria-label',copy.startEngine)
   button.addEventListener('click',()=>{if(!isHostPaused())sound()},{signal})
   row.replaceChildren(button)
   layer.classList.add('ready')
   if(queued)button.click()
  },
  setLocale,
  menu,play,
  dispose(){listeners.abort();layer.remove()}
 }
}
