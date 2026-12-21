import {createVoxaPlayRuntime,type PlayDeclarations,type VoxaPlayClientRuntime} from '@pressmake/game-sdk/voxa-play'
import declarations from './voxa-play.json'
import {mountOriginalThreeGame} from '@pressmake/three-runtime'
import {createStageDirectEditBridge,type StageTuningParamSpec} from '@pressmake/game-sdk'
import * as T from 'three'
import config from './config.json'
import {port} from './port'
import {rifle,sat} from './carbine'
import {fieldAudio} from './sound'
import {hud} from './interface'
import {combat} from './battle'
import {getStrings,resolveInitialLocale,subscribeLocaleChange,type Locale} from './locale'
import {V,pi} from './visual'
export const initialConfig=config
const root=document.getElementById('three-root')
if(root)void boot(root)

async function boot(root:HTMLElement){
 let locale:Locale=resolveInitialLocale()
 let copy=getStrings(locale)
 document.documentElement.lang=locale
 document.title=copy.docTitle
 root.setAttribute('aria-label',copy.canvasAria)

 const ui=hud(locale),audio=fieldAudio()
 let play:VoxaPlayClientRuntime|undefined
 const embedded=globalThis.location?.hash?.startsWith('#voxaPlay=')
 function bindCanvas(element:HTMLCanvasElement){
   canvas=element
   canvas.dataset.voxaAction='surface'
   play?.attachCanvas(canvas)
 }
 let s:any={},world:ReturnType<typeof port>,gun:ReturnType<typeof rifle>,fight:ReturnType<typeof combat>,ctx:any,light:T.PointLight,keyLight:T.DirectionalLight,canvas:HTMLCanvasElement,seed=1,checkpoint=false,attempt=0,first=true
 let keys=new Set<string>(),pointers=new Map(),buttons=0,queue=false,ads=false,autos=false
 let begin:HTMLButtonElement|null=null
 const signal=new AbortController()
 function listen(o:any,event:string,fn:(e:any)=>void){
   o.addEventListener(event,(e:Event)=>{if(!play?.paused)fn(e)},{signal:signal.signal})
 }
 const blend=(a:any,b:any,k:any,dt:any)=>a+(b-a)*(1-Math.exp(-dt*k))
 const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches
 const resetInputs=()=>{
   keys.clear();pointers.clear();buttons=0;queue=ads=autos=false
   s.jx=s.jy=0;s.aim=false
 }
 function syncShellLocale(){
   document.documentElement.lang=locale
   document.title=copy.docTitle
   root.setAttribute('aria-label',copy.canvasAria)
   if(begin)begin.textContent=copy.startBtn
   const titleEl=root.querySelector('.pm-orig-title')
   if(titleEl)titleEl.textContent=copy.docTitle
   const restartBtn=root.querySelector('#btn-hud-restart')
   if(restartBtn){
     restartBtn.setAttribute('aria-label',copy.restartAria)
     restartBtn.setAttribute('title',copy.restartAria)
   }
 }
 function applyLocale(next:Locale){
   if(next===locale)return
   locale=next
   copy=getStrings(locale)
   syncShellLocale()
   ui.setLocale(locale)
   if(!first&&ctx){
     ui.dialog(s)
     ui.draw(s,ctx.camera,fight.enemies)
   }
 }
 const unsubLocale=subscribeLocaleChange(applyLocale)
 function reset(c:any,n:any){
   if(!fight)return
   seed=n??1;resetInputs();audio.reset()
   const cp=checkpoint
   s={lastTurn:-1,peakZoom:0,cycle:0,casings:[],crouch:0,eye:1.56,x:0,d:cp?35:0,yaw:0,pitch:0,recoil:0,hp:100,ammo:30,reserve:150,reload:0,time:0,stage:cp?3:0,checkpoint:cp,door:0,end:'',paused:false,
   shots:cp?s.shots:0,hits:cp?s.hits:0,kills:cp?5:0,impacts:0,lastKill:0,active:false,walk:0,speed:0,sprint:0,ads:0,aim:false,jx:0,jy:0,vx:0,vd:0,hit:0,hurt:0,damageAngle:0,quiet:0,toast:'',toastKey:'',toastTime:0,kick:0,flash:0,cool:0,useable:false,sway:new T.Vector2(),tip:V(),travel:0,sprinted:0,magazines:0,maxKick:0,compensated:0,coverMoves:0,flankMoves:0}
   first=false;checkpoint=false;fight.reset(seed,cp)
   ui.dialog(s);world.gate.h=4
   fight.update(s,0,()=>{});frame(c,0)
 }
 function init(c:any){
   ctx=c;const {scene,camera,renderer}=c
   bindCanvas(renderer.domElement)
   scene.onAfterRender=(r:T.WebGLRenderer,_scene:T.Scene,cam:T.Camera)=>{
     if(cam===camera&&!r.getRenderTarget())play?.afterRenderFrame(r.domElement)
   }
   camera.near=.009;camera.far=240;camera.rotation.order='YXZ';scene.add(camera)
   renderer.toneMapping=T.NoToneMapping
   scene.fog=new T.FogExp2(0x486883,.026)
   world=port(scene)
   scene.add(new T.HemisphereLight(0xb4d8ff,0x967d6b,1.33))
   const moon=new T.DirectionalLight(0x99daff,2.44);moon.position.set(3,6,-6);scene.add(moon)
   keyLight=new T.DirectionalLight(0xffcc96,1.62);keyLight.position.set(-6,2,3);camera.add(keyLight,keyLight.target)
   light=new T.PointLight(0xff943f,0,4);scene.add(light)
   gun=rifle(camera,world.halo)
   gun.mount.name="DT-4";c.setFocalObject(gun.optic)
   fight=combat(scene,world,audio,(head)=>head?copy.toastHeadshot:copy.toastKill)
   reset(c,1)
 }
 function frame(c:any,dt:number){
   if(first||play?.paused)return
   const cam=c.camera,reduce=c.tuning?.reducedMotion||reduced
   const rainScale=typeof c.tuning?.rainIntensity==='number'?c.tuning.rainIntensity:1
   const narrow=cam.aspect<.85
   cam.fov=(narrow?84:68)+s.sprint*7-(narrow?26:22)*s.ads;cam.updateProjectionMatrix()
   cam.position.set(s.x,s.eye+(reduce?0:Math.sin(s.walk*2)*.023*s.speed),-s.d)
   cam.rotation.set(s.pitch+s.recoil,-s.yaw,reduce?0:-s.hurt*.022*Math.sin(s.damageAngle-s.yaw),'YXZ')
   cam.updateMatrixWorld(true)
   s.tip.copy(gun.update(s.time,s.walk,s.speed,s.ads,s.sprint,s.reload,s.kick,s.flash*(reduce?.42:1),s.sway,narrow,reduce))
   light.position.copy(s.tip);light.intensity=(reduce?.11:.29)*s.flash
   keyLight.color.set(s.d>27&&s.d<43?0xff673f:0xffcf9f)
   world.update(s.time,s.paused||s.end?0:dt,s,s.checkpoint,s.door,s.flash*1.8,cam,rainScale)
   s.playing=c.phase==="playing"
   ui.draw(s,cam,fight.enemies);audio.sample()
 }
 function toast(key:string,str:string,t=1.65){s.toastKey=key;s.toast=str;s.toastTime=t}
 function finish(end:any){
   if(s.end)return
   play?.notifyGameOver()
   s.end=end;resetInputs();if(document.pointerLockElement)document.exitPointerLock()
   if(end==='cleared')audio.play('win')
   ui.dialog(s);ctx.setPhase(end,{title:end==='cleared'?copy.outcomeClearedTitle:copy.outcomeFailedTitle,summary:copy.outcomeSummary(s.kills)})
 }
 function damage(e:any){
   if(s.quiet<.21||s.end)return
   s.quiet=0;s.hurt=1;s.damageAngle=Math.atan2(e.x-s.x,e.d-s.d)
   s.hp=Math.max(0,s.hp-13);audio.play('hurt')
   if(!s.hp)finish('failed')
 }
 function use(){
   if(s.stage===2&&s.useable){
    s.stage=3;s.useable=false;s.checkpoint=true;s.lastKill=s.time;s.quiet=4
    s.reserve=Math.max(120,s.reserve);audio.play('switch');toast('jammer',copy.toastJammerDisabled,2.3)
   }
 }
 function reload(){
   if(s.reload||s.ammo>=30||s.reserve<=0||s.end||s.paused)return
   queue=false;s.reload=.001;audio.play('click')
 }
 function step(c:any,dt:number){
   if(first||s.end||s.paused)return
   s.time+=dt;s.quiet+=dt
   if(s.cycle>0){s.cycle-=dt;if(s.cycle<=0)audio.play('bolt')}
   while(s.casings[0]<=s.time){s.casings.shift();audio.play('brass')}
   if(s.reserve<30&&world.supplies.some((b:any)=>Math.hypot(b.x-s.x,b.d-s.d)<2.06)){
     s.reserve+=90;audio.play('click');toast('resupply',copy.toastAmmoResupplied)
   }
   for(const k of ['hit','cool','toastTime'])s[k]=Math.max(0,s[k]-dt)
   s.hurt=Math.max(0,s.hurt-dt*1.35)
   s.kick*=Math.exp(-dt*15);s.flash=Math.max(0,s.flash-dt*14)
   s.recoil*=Math.exp(-dt*5.4);s.sway.multiplyScalar(Math.exp(-dt*11))
   if(s.quiet>4)s.hp=Math.min(100,s.hp+dt*18)
   const walk=+keys.has('KeyW')-+keys.has('KeyS')-s.jy,side=+keys.has('KeyD')-+keys.has('KeyA')+s.jx
   const firing=queue||autos||!!(buttons&1)||keys.has('Space')
   if((autos||ads)&&!s.reload){
     let nearest=.104,ax=0,ay=0
     for(const e of fight.enemies)if(e.seen&&e.hp>0&&e.active){
       const diff=Math.atan2(e.x-s.x,e.d-s.d)-s.yaw
       const dx=Math.atan2(Math.sin(diff),Math.cos(diff)),dy=Math.atan2(1.39-e.duck*.38-s.eye,e.dist)-s.pitch-s.recoil
       const dist=Math.hypot(dx,dy)
       if(dist<nearest){nearest=dist;ax=dx;ay=dy}
     }
     s.yaw+=ax*dt*4.4;s.pitch+=ay*dt*3.7
   }
   const aiming=s.aim
   s.aim=(ads||!!(buttons&2)||keys.has('KeyQ'))&&!s.reload
   if(s.aim!==aiming)audio.play('sling')
   const running=(keys.has('ShiftLeft')||keys.has('ShiftRight')||s.jy<-.84)&&walk>.1&&!s.aim&&!firing&&!s.reload
   s.crouch=blend(s.crouch,keys.has('KeyC')&&!running?1:0,16,dt)
   s.eye=1.56-.54*s.crouch
   const speed=(1-s.crouch*.49)*(running?6.75:s.aim?2.27:3.94)/Math.max(1,Math.hypot(walk,side))
   const oldX=s.x,oldD=s.d,sy=Math.sin(s.yaw),cy=Math.cos(s.yaw)
   s.vx=blend(s.vx,speed*(sy*walk+cy*side),16,dt);s.vd=blend(s.vd,speed*(cy*walk-sy*side),16,dt)
   fight.move(s,s.vx*dt,s.vd*dt)
   const delta=Math.hypot(s.x-oldX,s.d-oldD)
   s.travel+=delta;if(running)s.sprinted+=delta
   if(delta>.002&&s.speed<.006)audio.play("step",-.17)
   const before=s.walk
   s.walk+=delta*3.24
   if(Math.floor(s.walk/pi)!==Math.floor(before/pi))audio.play('step',Math.sin(s.walk+.5)*.44)
   s.speed=blend(s.speed,sat(delta/dt/4),15,dt)
   s.sprint=blend(s.sprint,running?1:0,10,dt);s.ads=blend(s.ads,s.aim?1:0,17,dt);s.peakZoom=Math.max(s.ads,s.peakZoom)
   if(s.reload){
    queue=false
    const b=s.reload;s.reload+=dt/1.79
    for(const f of [.29,.69,.82])if(b<f&&s.reload>=f)audio.play('click')
    if(s.reload>=1){
     const n=Math.min(30-s.ammo,s.reserve);s.ammo+=n;s.reserve-=n;s.reload=0;s.magazines++
    }
   }
   const recoilScale=typeof c.tuning?.recoilStrength==='number'?c.tuning.recoilStrength:1
   if(firing&&!s.reload&&!s.cool){
    queue=false
    if(s.ammo>0){
     s.shots++;s.ammo--;s.casings.push(s.time+.49);s.cycle=.062;s.cool=.092
     fight.shoot(s,c.camera,s.tip)
     s.kick=1;s.flash=1;s.recoil+=(s.aim?.009:.015)*recoilScale;s.maxKick=Math.max(s.maxKick,s.recoil)
     s.pitch=Math.min(1.34,s.pitch+(s.aim?.001:.0018)*recoilScale)
     audio.play('gun',0,0,s.d>28&&s.d<43)
    }else if(s.reserve>0)reload()
    else{audio.play('click');s.cool=.39;toast('empty',copy.hintResupply)}
   }
   if(s.checkpoint)s.door=Math.min(1,s.door+dt*.71)
   fight.update(s,dt,damage)
   if(s.end)return
   const clear=!fight.enemies.some(e=>e.stage===s.stage&&e.hp>0)
   if(clear&&s.stage<2||s.stage===3&&clear){
     s.stage++;audio.play('next')
     if(s.stage===1)toast('stage-1',copy.toastYardClear)
     else if(s.stage===2)toast('stage-2',copy.toastPumpClear)
     else if(s.stage===4)toast('stage-4',copy.toastCounterRepelled)
   }
   s.useable=s.stage===2&&Math.hypot(s.x-2.15,s.d-35.54)<2.42
   if(s.stage===4&&Math.hypot(s.x,s.d-65)<3.2)finish('cleared')
   audio.room(s.d>27.8&&s.d<43,false)
 }
 function state(){
   return {metrics:{actionCount:s.shots+s.magazines+s.kills+Math.floor(s.travel),stage:s.stage,health:Math.ceil(s.hp),shots:s.shots,hits:s.hits,kills:s.kills,ammo:s.ammo,reserve:s.reserve,
    crouch:s.crouch,aiming:s.aim,zoom:s.ads,peakZoom:s.peakZoom,sprinting:s.sprint,travel:s.travel,sprinted:s.sprinted,reloading:s.reload>0,reloadProgress:s.reload,magazines:s.magazines,impactCount:s.impacts,damageAngle:s.damageAngle,
    maxRecoil:s.maxKick,compensated:s.compensated,x:s.x,depth:s.d,yaw:s.yaw,pitch:s.pitch,checkpoint:s.checkpoint,gate:s.door,canUse:s.useable,
    enemies:fight?.enemies.filter(e=>e.active&&e.hp>0).length||0,combatants:fight?.enemies.filter(e=>e.active&&e.hp>0).map(e=>[e.x.toFixed(1),e.d.toFixed(1),e.seen].join(',')).join('|')||'',
    coverMoves:s.coverMoves,flankMoves:s.flankMoves,paused:s.paused,ending:s.end,attempt,elapsed:s.time}}
 }
 const game=await mountOriginalThreeGame({
  container:root,title:copy.docTitle,requestedBackend:'webgl2',selfManagedWorld:true,config,simulationHz:60,
  cleanCoverHudElements:[ui.layer],outcomePresentation:'custom',
  customOutcome:{getRootElement:()=>ui.result,getRestartButton:()=>ui.result.querySelector('button')},
  onBackendLost(){
    // Recovery can replace the canvas before its remaining DOM listeners run.
    // Route the loss through the backend once, then bind its replacement.
    play?.attachCanvas(null)
    play?.notifyContextLost(true)
  },
  onBackendRecovered(b){
    root.setAttribute('data-backend',b.activeBackend)
    if(b.canvas)bindCanvas(b.canvas)
  },
  onStart(c){
    if(play?.audio.muted)void c.audioContext?.suspend()
    play?.notifyStarted()
  },
  onAudioUnlock(context){if(play?.audio.muted)void context?.suspend()},
  audioTelemetry:audio.telemetry,onInit:init,onReset:reset,onFixedStep:step,onFrame:frame,getState:state
 })
 root.setAttribute('data-backend',game.activeBackend)
 begin=root.querySelector("#btn-start") as HTMLButtonElement|null
 if(begin){begin.dataset.voxaStart='';begin.textContent=copy.startBtn;begin.parentElement?.classList.add("launch")}
 syncShellLocale()
 const start=()=>{
    if(!play?.audio.muted)audio.init()
    if(!s.active)audio.play('radio')
    s.active=true
 }
 function restart(cp:any){
   checkpoint=cp&&s.checkpoint;attempt++;game.restart(seed,true)
 }
 function pause(){
   if(s.end)return
   resetInputs();s.paused=!s.paused;ui.dialog(s);audio.room(false,s.paused)
   if(s.paused&&document.pointerLockElement)document.exitPointerLock()
 }
 listen(ui.result,'click',e=>{
  const id=e.target.id
  if(id==='new')restart(false)
  if(id==='retry'){if(s.paused)pause();else if(s.end)restart(s.end==='failed')}
 })
 listen(window,'keydown',e=>{
   if(e.repeat||e.metaKey||e.altKey||e.ctrlKey)return
   const k=e.code
   if(ctx.phase==="menu"&&["Enter","KeyW","KeyS","KeyD","KeyA","Space"].includes(k)){e.preventDefault();begin?.click();return}
   if(ctx.phase==='menu')return
   if(k==='KeyN'){restart(false);return}
   if(k==='Enter'){if(s.end)restart(s.end==='failed');else if(s.paused)pause();return}
   if(k==='KeyP'||k==='Escape'){pause();return}
   if(s.end||s.paused)return

   if(['Space','KeyW','KeyA','KeyS','KeyD','KeyE','KeyR','KeyQ','KeyC','ShiftLeft','ShiftRight'].includes(k)){
    e.preventDefault();start();keys.add(k)
    if(k==='KeyR')reload();if(k==='KeyE')use();if(k==='Space')queue=true
   }
 })
 listen(window,'keyup',e=>keys.delete(e.code))
 function look(dx:number,dy:number,touch=false){
   if(!Number.isFinite(dx+dy)||Math.hypot(dx,dy)>500)return
   if(Math.abs(dx)+Math.abs(dy)>8&&s.time-s.lastTurn>.54&&s.active&&!s.aim){
     audio.play('fabric',Math.sign(dx)*.35);s.lastTurn=s.time
   }
   const sens=typeof ctx?.tuning?.lookSensitivity==='number'?ctx.tuning.lookSensitivity:1
   const k=(touch?.0046:.00236)*(1-.39*s.ads)*sens
   s.yaw+=dx*k;s.pitch=Math.max(-1.34,Math.min(1.34,s.pitch-dy*k))
   if(dy>0&&s.recoil>.002)s.compensated+=dy*k
   s.sway.x=Math.max(-.013,Math.min(.013,s.sway.x-dx*.00022));s.sway.y=Math.max(-.012,Math.min(.012,s.sway.y+dy*.00019))
 }
 function mouse(btn:any){
  if((btn&1)&&!(buttons&1))queue=true
  buttons=btn
 }
 listen(window,'contextmenu',e=>e.preventDefault())
 listen(window,'pointerdown',e=>{
   if(s.end||s.paused)return

   if(ctx.phase!=="playing"||e.target.closest("button"))return
   let id=e.target.closest('.btn,#stick')?.id
   if(id==='pause'){pause();return}
   
   if(e.pointerType==='mouse'&&!id){
    start();mouse(e.buttons)
    if(!embedded&&!document.pointerLockElement&&canvas.requestPointerLock){
      try{canvas.requestPointerLock()?.catch(()=>{})}catch{}
    }
   }else{
    start();ui.enable()
    id=id||(e.clientX<innerWidth*.39?'stick':'look')
    if(id==='ads')ads=!ads
    if(id==='reload'){if(s.ammo===30){audio.play('click');toast('mag-full',copy.toastMagFull,.68)}else reload()};if(id==='use')use()
    if(id==='shoot')autos=queue=true
    pointers.set(e.pointerId,{id,x:e.clientX,y:e.clientY})
    e.target.setPointerCapture?.(e.pointerId)
   }
 })
 listen(window,'pointermove',e=>{
   if(s.end||s.paused)return

   if(ctx.phase!=="playing"||e.target.closest?.("button"))return
   const pt=pointers.get(e.pointerId)
   if(pt){
    const dx=e.clientX-pt.x,dy=e.clientY-pt.y
    if(pt.id==='stick'){
      const k=Math.max(39,Math.hypot(dx,dy));s.jx=dx/k;s.jy=dy/k
    }else if(pt.id==='look'||pt.id==='shoot'){
      look(dx,dy,true);pt.x=e.clientX;pt.y=e.clientY
    }
   }else if(e.pointerType==='mouse'){
     mouse(e.buttons)
     if(document.pointerLockElement||e.buttons||s.active)look(e.movementX,e.movementY)
   }
 })
 listen(window,'pointerup',e=>{
   let pt=pointers.get(e.pointerId)
   if(pt?.id==='stick')s.jx=s.jy=0
   if(pt?.id==='shoot')autos=false
   pointers.delete(e.pointerId);if(e.pointerType==='mouse')mouse(e.buttons)
 })
 listen(window,'pointercancel',resetInputs)
 listen(window,'blur',()=>{resetInputs();if(s.active&&!s.end&&!s.paused)pause()})
 listen(document,'pointerlockchange',()=>{if(!document.pointerLockElement)resetInputs()})
 function dispose(){unsubLocale();signal.abort();world.mirror.dispose();audio.dispose();ui.layer.remove()}
  const tuningSpecs = game
    .getTuningSpecs()
    .filter(
      (spec): spec is StageTuningParamSpec =>
        spec.type === "number" || spec.type === "boolean",
    );
  const stageBridge = createStageDirectEditBridge({
    getObjects: () => game.getProjectionObjects(),
    tuningSpecs,
    getTuning: () => game.getTuning(),
    onLiveTuningPatch: (patch) => game.setTuning(patch),
    onLiveObjectPatch: (objectId, patch, meta) =>
      game.applyObjectPatch(objectId, patch, {
        ...(meta.documentRevision !== undefined ? { documentRevision: meta.documentRevision } : {}),
        ...(meta.operationId ? { operationId: meta.operationId } : {}),
        applyPolicy: meta.applyPolicy,
      }),
    onRestart: (seed, autoPlay) => {
      game.restart(seed, autoPlay ?? true);
    },
    getStateSummary: () => game.getStateSummary(),
    isReady: () => game.isReady(),
    depthOrder: "lower-first",
  });
  const disposeBridge = stageBridge.mountPreviewBridge();
  let readyFrame = 0;
  const teardown = () => {
    cancelAnimationFrame(readyFrame);
    resetInputs();
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    window.removeEventListener("pagehide", onPageHide);
    dispose();
    disposeBridge();
    game.dispose();
  };
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    if (play) play.dispose();
    else teardown();
  };
  window.addEventListener("pagehide", onPageHide);
  if (embedded) {
    play = createVoxaPlayRuntime({
      declarations: declarations as PlayDeclarations,
      canvas: () => game.renderer.domElement,
      audio: {
        hasAudio: true,
        initialMuted: true,
        getAudioContexts: () => [game.context.audioContext, audio.context()],
        onMuteChange(muted) {
          if (muted) void game.context.audioContext?.suspend();
          game.setMuted(muted);
          audio.setMuted(muted);
        },
        onUnlockInGesture() {
          audio.init();
          return audio.context()?.state === "running";
        },
      },
      hooks: {
        onStart(mode) { if (mode === "instant") game.start(); },
        onClearInputs: resetInputs,
        onPause: () => game.pause(),
        onResume: () => game.resume(),
        onContextLost: () => game.pause(),
        onReplay: () => restart(false),
        onTeardown: teardown,
      },
    });
    bindCanvas(game.renderer.domElement);
    const ready = () => {
      if (!play || play.disposed || game.getFrameError()) return;
      if (!game.isReady()) {
        readyFrame = requestAnimationFrame(ready);
        return;
      }
      play.notifyFirstFrame(canvas.clientWidth, canvas.clientHeight, canvas);
      play.notifyInputReady();
    };
    readyFrame = requestAnimationFrame(ready);
  }
}
