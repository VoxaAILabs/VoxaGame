import {garage} from './garage'
import {rand} from './paint'
export function motor(initialHostMuted = false,paused=()=>false){
 let ctx:AudioContext|undefined,master:GainNode,tone:GainNode,wind:GainNode,skid:GainNode,filter:BiquadFilterNode,prev=0
 const recordingEvents=new EventTarget()
 const invalidateRecording=()=>recordingEvents.dispatchEvent(new Event('invalidate'))
 let disposed=false
 let userMuted=false,hostMuted=initialHostMuted
 let os:OscillatorNode[]=[]
 const isMuted=()=>hostMuted||userMuted
 function syncOutput(paused=false){
  if(!ctx)return
  const silent=isMuted()||paused
  const t=ctx.currentTime
  master.gain.cancelScheduledValues(t)
  if(silent){
   master.gain.setValueAtTime(0,t)
   if(ctx.state==='running')void ctx.suspend().catch(()=>{})
  }else{
   master.gain.setTargetAtTime(.32,t,.03)
   if(ctx.state==='suspended')void ctx.resume().catch(()=>{})
  }
 }
 function start(){
  if(disposed||isMuted())return
  if(ctx){if(ctx.state==='suspended')void ctx.resume().catch(()=>{});return}
  const AudioCtx=globalThis.AudioContext||(globalThis as unknown as {webkitAudioContext?:typeof AudioContext}).webkitAudioContext
  if(!AudioCtx)return
  const c=ctx=new AudioCtx()
  master=c.createGain();master.gain.value=.26;master.connect(c.destination)
  let node=()=>{let n=c.createGain();n.gain.value=0;n.connect(master);return n}
  tone=node();wind=node();skid=node()
  filter=c.createBiquadFilter();filter.type='lowpass';filter.frequency.value=700;filter.Q.value=1.3;filter.connect(tone)
  // layered crankshaft orders through a moving intake resonance
  for(let i=0;i<4;i++){
   let o=c.createOscillator(),v=c.createGain()
   v.gain.value=[.5,.2,.11,.095][i];o.type=i===0?'triangle':i===1?'sawtooth':'square'
   o.connect(v);v.connect(filter);o.start();os.push(o)
  }
  let noise=c.createBuffer(1,c.sampleRate*2,c.sampleRate),data=noise.getChannelData(0),random=rand()
  for(let i=0;i<data.length;i++)data[i]=2*random()-1
  let white=c.createBufferSource();white.buffer=noise;white.loop=true;white.start()
  for(let [i,target] of [wind,skid].entries()){
   let f=c.createBiquadFilter();f.type='bandpass';f.frequency.value=i?1760:690;f.Q.value=i?3.8:.52;white.connect(f);f.connect(target)
  }
 }
 function sound(freq:number,to:number,dur=.21,vol=.27){
  if(!ctx||isMuted())return
  let c=ctx,t=c.currentTime,n=c.createGain(),o=c.createOscillator()
  o.type=freq<100?'sawtooth':'sine';o.frequency.setValueAtTime(freq,t);o.frequency.exponentialRampToValueAtTime(to,t+dur)
  n.gain.setValueAtTime(vol,t);n.gain.exponentialRampToValueAtTime(.0001,t+dur)
  o.connect(n);n.connect(master);o.start();o.stop(t+dur+.01)
 }
 function setMuted(muted:boolean){
  hostMuted=muted
  if(muted)invalidateRecording()
  syncOutput(false)
 }
 function toggle(){
  userMuted=!userMuted
  if(userMuted)invalidateRecording()
  if(!isMuted())start()
  syncOutput(false)
  return isMuted()
 }
 return {
  start,sound,setMuted,toggle,isMuted,
  invalidateRecording,
  recordingAudio:{
    isMuted,
    getRecordingTapNode:()=>!disposed&&!paused()&&!isMuted()&&ctx?.state==='running'?master:null,
    onRecordingTapInvalidated(listener:()=>void){
      recordingEvents.addEventListener('invalidate',listener,{once:true})
      return ()=>recordingEvents.removeEventListener('invalidate',listener)
    }
  },
  context:()=>ctx,
  draw(a:any,rpm:number,gas:boolean){
   if(!ctx)return
   let t=ctx.currentTime,v=Math.abs(a.p.s)
   if(isMuted()||a.paused){
    master.gain.setTargetAtTime(0,t,.02)
    if(ctx.state==='running')void ctx.suspend().catch(()=>{})
    prev=a.hit
    return
   }
   master.gain.setTargetAtTime(.32,t,.03)
   os.forEach((o,i)=>o.frequency.setTargetAtTime(rpm/60*[1.51,3.016,6,4.45][i]*garage[a.car].tone,t,.053))
   tone.gain.setTargetAtTime(gas?.74:.36,t,.065);filter.frequency.setTargetAtTime(240+rpm*(gas?.186:.094),t,.065)
   wind.gain.setTargetAtTime(.072*a.rain+v*.003,t,.11)
   skid.gain.setTargetAtTime(a.drift?.55:0,t,.034)
   if(a.hit>prev)sound(86,23,.273,.54)
   prev=a.hit
  },
  dispose(){
   const c=ctx
   disposed=true
   ctx=undefined
   invalidateRecording()
   os=[]
   if(c)void c.close().catch(()=>{})
  }
 }
}
