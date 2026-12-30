// Layer pressure, crack, mechanical return and reflections on one audio clock.
export function fieldAudio(){
 let ctx:AudioContext|undefined,noise:AudioBuffer,master:GainNode,air:BiquadFilterNode,bed:AudioBufferSourceNode

 const recordingEvents=new EventTarget()
 const invalidateRecording=()=>recordingEvents.dispatchEvent(new Event('invalidate'))
 let disposed=false
 let hostMuted=false
 let meter:AnalyserNode|undefined,cues=0,peak=0,delta=0,muted=false
 const samples=new Float32Array(4096)
 function sample(){
   if(!meter)return
   meter.getFloatTimeDomainData(samples)
   let high=0
   for(const a of samples)high=Math.max(high,Math.abs(a))
   delta=Math.max(delta,Math.abs(high-peak))
   peak=high
 }
 function telemetry(){
   sample()
   return {audioMuted:hostMuted||muted,audioUnlocked:ctx?.state==='running',audioContextState:ctx?.state??'suspended',audioCueCount:cues,audioPeakDelta:delta,audioOutputPeak:peak}
 }
 function init(){
  if(disposed||hostMuted)return
  if(ctx){if(ctx.state==='suspended')ctx.resume();return}
  if(!window.AudioContext)return
  ctx=new AudioContext()
  noise=ctx.createBuffer(1,ctx.sampleRate*3,ctx.sampleRate)
  const data=noise.getChannelData(0)
  for(let j=0;j<data.length;j++)data[j]=Math.random()*2-1
  master=ctx.createGain();master.gain.value=.57
  const limit=ctx.createDynamicsCompressor();master.connect(limit);meter=ctx.createAnalyser();meter.fftSize=samples.length;limit.connect(meter);meter.connect(ctx.destination)
  bed=ctx.createBufferSource();bed.buffer=noise;bed.loop=true
  air=ctx.createBiquadFilter();air.type='lowpass';air.frequency.value=4500
  const g=ctx.createGain();g.gain.value=.083;bed.connect(air);air.connect(g);g.connect(master);bed.start()
 }
 function part(delay:number,duration:number,hz:number,level:number,pan=0,end=0,q=.65){
   if(!ctx)return;let t=ctx.currentTime+delay,n
   if(end){
     n=ctx.createOscillator();n.frequency.setValueAtTime(hz,t);n.frequency.exponentialRampToValueAtTime(end,t+duration)
   }else{n=ctx.createBufferSource();n.buffer=noise}
   const g=ctx.createGain(),s=ctx.createStereoPanner()
   s.pan.value=pan;g.gain.setValueAtTime(.00001,t);g.gain.linearRampToValueAtTime(level,t+.003);g.gain.exponentialRampToValueAtTime(.0001,t+duration)
   if(end)n.connect(g)
   else{
     const f=ctx.createBiquadFilter();f.type='bandpass';f.Q.value=q;f.frequency.value=hz;n.connect(f);f.connect(g)
   }
   g.connect(s);s.connect(master);if(end)n.start(t);else n.start(t,Math.random());n.stop(t+duration+.01)
 }
 function play(id:any,pan=0,dist=0,inside=false){
  if(!ctx)return; cues++
  const a=1/(1+.064*dist)
  if(id==='gun'){
    part(0,.24,165,1.12*a,pan,42);part(0,.18,290,3.3*a,pan)
    part(0,.086,3100,2.4*a,pan);part(.016,.33,980,1.33*a,pan)
    for(let i=1;i<5;i++)part(i*(inside?.029:.083),inside?.27:.52,1480/i,.63*a/i,i%2?-.6:.64)
  }else if(id==='break'){part(0,.16,4700,.92*a,pan);part(.02,.24,2300,.24*a,pan,530);part(.05,.27,320,.42*a,pan,97)}
  else if(id==='bolt'){part(0,.082,4100,.64,.4);part(.017,.066,1355,.39,.25)}
  else if(id==='hit'||id==='kill'){
    part(.008,.11,1250,.9,pan);part(.018,.09,749,.18,0,410)
    if(id==='kill'){part(.068,.25,1421,.19,0,870);part(.04,.135,190,.4,0,131)}
  }else if(id==='brass'){part(0,.21,5060,.29,.69,0,12);part(.074,.17,3845,.17,.56,0,8)}
  else if(id==='radio'){
    part(0,.19,3220,.33,-.14,0,2);part(.03,.119,830,.11,-.15,840)
    part(.138,.19,1110,.081,-.15,1120);part(.09,.49,2050,.14,-.1,0,1.2)
  }
  else if(id==='fabric'){part(0,.23,770,.156,pan);part(.068,.16,2170,.08,pan)}
  else if(id==='sling'){part(0,.23,1010,.18,.1);part(.09,.11,2740,.12,-.24)}
  else if(id==='hurt'){part(0,.56,111,1.4,0,37);part(0,.41,365,2)}
  else if(id==='click'){part(0,.1,3170,.8,.18);part(.033,.13,1080,.83,.2);part(0,.04,411,.15,.2,186)}
  else if(id==='step'){part(0,.21,157,1.1,pan);part(.01,.14,1330,.33,pan);part(.05,.14,5460,.114,pan)}
  else if(id==='switch'){part(0,1.8,560,.45,0,31);part(.17,1.57,211,1);part(.023,.42,3641,.67)}
  else if(id==='win'||id==='next'){[555,831,1110].forEach((h,i)=>part(.09*i,id==='win'?1.9:.27,h,.108,0,h))}
  else if(id==='impact')part(0,.18,2500,1.2*a,pan,0,2)
 }
 const isMuted=()=>hostMuted||muted
 function reset(){
   cues=delta=peak=0
   muted=false
   const old=ctx
   ctx=undefined
   invalidateRecording()
   if(old){bed.stop();master.disconnect();meter?.disconnect();void old.close()}
   meter=undefined
 }
 return {init,play,sample,telemetry,context:()=>ctx,
 recordingAudio:{
   isMuted,
   getRecordingTapNode:()=>!disposed&&!isMuted()&&ctx?.state==='running'?meter??null:null,
   onRecordingTapInvalidated(listener:()=>void){
     recordingEvents.addEventListener('invalidate',listener,{once:true})
     return ()=>recordingEvents.removeEventListener('invalidate',listener)
   }
 },
 setMuted(value:boolean){
   hostMuted=value
   if(value)invalidateRecording()
   if(!ctx)return
   master.gain.cancelScheduledValues(ctx.currentTime)
   master.gain.setValueAtTime(hostMuted||muted?0:.57,ctx.currentTime)
   if(hostMuted)void ctx.suspend()
 },
 reset,
 room(inside:any,mute:boolean){
   muted=mute
   if(mute)invalidateRecording()
   if(ctx){master.gain.setTargetAtTime(hostMuted||mute?0:.57,ctx.currentTime,.04);air.frequency.setTargetAtTime(inside?360:4700,ctx.currentTime,.22)}
 },
 dispose(){disposed=true;reset()}}
}
