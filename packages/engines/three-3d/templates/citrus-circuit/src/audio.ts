export class Motor{
 base?:OscillatorNode
 volume?:GainNode
 audio?:AudioContext
 connect(ctx:any){
   ctx.unlockAudio()
   if(this.base||!ctx.audioContext)return
   const a:AudioContext=ctx.audioContext
   this.audio=a
   const o=a.createOscillator(),g=a.createGain()
   g.gain.value=0;o.type='triangle';o.frequency.value=44
   o.connect(g);g.connect(a.destination);o.start();this.volume=g;this.base=o
 }
 frame(ctx:any,v:number,cues:string[],playing:boolean){
   let silent=ctx.isMuted()
   let a=this.audio
   if(!a||!this.base||!this.volume)return
   let now=a.currentTime
   this.base.frequency.setTargetAtTime(51+v*3.5+Math.sin(now*33)*3,now,.052)
   this.volume.gain.setTargetAtTime(!silent&&playing?.034:0,now,.044)
   if(silent)return
   for(let cue of cues){
     const jet=cue==='jet',hit=cue==='hit',skid=cue==='skid'
     ctx.triggerAudioEvent(hit?'hit':jet?'action':'action',{intensity:hit?.75:jet?.55:.27,pitchScale:hit?.53:jet?.8:1.2})
     let osc=a.createOscillator(),g=a.createGain()
     osc.connect(g);g.connect(a.destination)
     let t=jet?.5:skid?.18:hit?.26:.32
     osc.type=jet?'triangle':'sine'
     osc.frequency.setValueAtTime(jet?105:skid?580:hit?180:610,now)
     osc.frequency.exponentialRampToValueAtTime(jet?505:skid?310:hit?46:1220,now+t*.83)
     g.gain.setValueAtTime(.048,now);g.gain.exponentialRampToValueAtTime(.00001,now+t)
     osc.start();osc.stop(now+t)
   }
 }
 dispose(){this.base?.stop();this.volume?.disconnect()}
}
