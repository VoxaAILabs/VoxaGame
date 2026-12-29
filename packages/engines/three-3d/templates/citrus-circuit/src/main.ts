import { mountOriginalThreeGame, type MountedOriginalThreeGameHandle } from "@pressmake/three-runtime";
import { createManagedLifecycleResources, createVoxaPlayRuntime, type PlayDeclarations, type VoxaPlayClientRuntime } from "@pressmake/game-sdk/voxa-play";
import declarations from "./voxa-play.json";
import { createStageDirectEditBridge, type StageTuningParamSpec } from "@pressmake/game-sdk";
import config from "./config.json";

import { getCircuitCopy, resolveInitialLocale, subscribeLocaleChange, type Locale } from './locale'
import { Race } from './race'
import { stage } from './view'
import { hud } from './ui'
import { Motor } from './audio'

export const initialConfig = config;

const root = document.getElementById("three-root");
if (root) void boot(root);

async function boot(root: HTMLElement) {
  const locale=resolveInitialLocale()
  let copy=getCircuitCopy(locale)
  const race=new Race(), display=hud(root,race,copy), sound=new Motor()
  const keys=new Set<string>(),pointers=new Map<number,string>()
  const slides=new Map<number,{start:number,dir:number}>()
  const abort=new AbortController()
  const signal=abort.signal
  const resources = createManagedLifecycleResources()
  let game: MountedOriginalThreeGameHandle<typeof config.values, true>
  let view: ReturnType<typeof stage>
  let play: VoxaPlayClientRuntime | undefined
  let disposeBridge: (() => void) | undefined
  let stopped = false
  let lost = false
  let pendingStart = false
  let replaying = false
  const paused = () => lost || !!play?.paused
  const cancelled = () => signal.aborted || !!play?.disposed

  function teardown() {
    if (signal.aborted) return
    abort.abort()
    resources.disposeAll()
    disposeBridge?.()
    sound.dispose()
    display.ui.remove()
    root.inert = false
  }
  window.addEventListener('pagehide', event => {
    if (event.persisted) return
    play?.dispose()
    teardown()
  }, { signal })

  function pause() {
    clear()
    if (!game || stopped) return
    stopped = true
    root.inert = display.ui.inert = true
    view.setPaused(true)
    game.pause()
    game.shell.stop()
  }
  function resume() {
    if (cancelled() || paused() || !game || !stopped) return
    stopped = false
    root.inert = display.ui.inert = false
    game.resume()
    view.setPaused(false)
    game.shell.start(dt => {
      if (!cancelled() && !paused() && !game.getFrameError()) game.advanceRenderFrame(dt)
      return false // advanceRenderFrame already presented this frame.
    })
  }
  function contextLost() {
    lost = true
    pause()
  }
  function contextRestored() {
    lost = false
    resume() // Embedded playback also waits for the host's RESUME.
  }
  function localize(next:Locale){
    copy=getCircuitCopy(next)
    document.documentElement.lang=next
    document.title=copy.docTitle
    root.setAttribute('aria-label',copy.docTitle)
  }
  localize(locale)
  subscribeLocaleChange(next=>{
    localize(next)
    display.bind(copy)
    view?.setBanner(copy.banner)
  },signal)
  function clear(){
    keys.clear();pointers.clear();slides.clear();race.cancelSkid();race.steer=0
    for(let id of ['left','right','drift'])display.get('#'+id).classList.remove('on')
  }
  function controls(){
    const buttons=[...pointers.values()]
    const directions=[...slides.values()].map(s=>s.dir)
    return {left:keys.has('ArrowLeft')||keys.has('KeyA')||buttons.includes('left')||directions.includes(-1),
      right:keys.has('ArrowRight')||keys.has('KeyD')||buttons.includes('right')||directions.includes(1),
      brake:keys.has('ArrowDown')||keys.has('KeyS'),
      drift:keys.has('Space')||buttons.includes('drift')}
  }
  if (globalThis.location?.hash?.startsWith("#voxaPlay=")) {
    play = createVoxaPlayRuntime({
      declarations: declarations as PlayDeclarations,
      canvas: () => game?.renderer.domElement,
      audio: {
        hasAudio: true, initialMuted: true,
        getAudioContexts: () => [game?.context.audioContext],
        onMuteChange: muted => game?.setMuted(muted),
      },
      hooks: {
        onStart(mode) {
          resume()
          if (mode !== 'instant') return
          if (game) game.start()
          else pendingStart = true
        },
        onClearInputs() {
          clear()
          if (play?.disposed) teardown()
        },
        onPause: pause,
        onResume: resume,
        onContextLost: contextLost,
        onContextRestored: contextRestored,
        onReplay() {
          resume()
          if (!game) { pendingStart = true; return }
          replaying = true
          try { game.restart() } finally { replaying = false }
        },
        onTeardown: teardown,
      },
    })
  }
  let renderAlpha = 1;
  const mount = () => mountOriginalThreeGame({
    container: root,
    get title() { return copy.docTitle },
    get cameraLabel() { return copy.camera },
    get startButtonLabel() { return copy.start },
    get restartButtonLabel() { return copy.restart },
    get replayButtonLabel() { return copy.again },
    requestedBackend: "webgl2", starterAudio:true, simulationHz:60, cleanCoverHudElements:[display.ui],
    selfManagedWorld: true,
    // Three restores this renderer in place, preserving the post-processing
    // chain and the SDK's canvas binding through a real context loss.
    autoRecoverOnLost: false,
    config,
    onStart() { renderAlpha = 1; view?.resetStep(); if (!replaying) play?.notifyStarted(); },
    onInit(ctx) {
      signal.throwIfAborted()
      const canvas = ctx.renderer.domElement
      if (play) play.attachCanvas(canvas)
      else {
        canvas.addEventListener('webglcontextlost', contextLost, { signal })
        canvas.addEventListener('webglcontextrestored', contextRestored, { signal })
      }
      view = stage(ctx, race, copy.banner)
      resources.addCleanup(view.dispose)
      signal.throwIfAborted()
    },
    onReset(ctx,seed){clear();race.reset(seed);renderAlpha=1;view?.resetStep();display.draw(ctx.phase,ctx.isMuted(),view?.kartPaint)},
    onFixedStep(ctx,dt){
      if(ctx.phase==='playing'&&!race.final){
        view?.captureStep()
        race.step(dt,controls())
        if(race.final){clear();ctx.setPhase("cleared",{title:copy.finish,summary:copy.placings[race.place]})}
      }
    },
    onInterpolate(_ctx,alpha){
      renderAlpha=alpha
    },
    onFrame(ctx,dt){
      view.paint(ctx.phase==='menu',dt,ctx.tuning,renderAlpha)
      display.ui.classList.toggle('calm',!!ctx.tuning.reducedMotion||matchMedia('(prefers-reduced-motion: reduce)').matches)
      display.draw(ctx.phase,ctx.isMuted(),view.kartPaint)
      sound.frame(ctx,race.player.v,race.sounds.splice(0),ctx.phase==='playing')
    },
    getState(ctx){return {
      metrics:{lap:race.lap,rank:race.place,speed:race.player.v,progress:race.player.s,lateral:race.player.x,
        drifting:!!race.drifting,charge:race.charge,boosts:race.boosts,boosting:race.boost>0,shortRelease:race.short,jetReach:view?.jetReach||0,
        strongBoosts:race.strongBoosts,strongBoosting:race.strong,exitReady:race.exitReady,
        turn:race.corner?.side||0,steer:race.steer,wide:race.wide,kartPaint:view?.kartPaint??0,
        impacts:race.impact,finished:race.final,finishTime:race.player.time,
        steering:controls().left||controls().right,rivals:race.cars.length-1},
      objects:view?[{objectId:'player-kart',kind:'vehicle',label:copy.kart,tuningKeys:['jetLength','kartPaint'],object3d:view.hero}]:[]
    }},
  })
  try {
    game = await mount()
  } catch (error) {
    if (cancelled()) return
    play?.dispose()
    teardown()
    root.setAttribute("role", "alert");
    root.textContent = error instanceof Error && error.message.startsWith("No supported 3D backend")
      ? copy.unsupported
      : copy.error;
    return
  }
  // The backend may have finished mounting after pagehide or TEARDOWN.
  resources.addCleanup(game.dispose)
  if (cancelled()) return
  if (play) game.setMuted(play.audio.muted)
  if (pendingStart) game.start()
  if (paused()) pause()
  display.bind(copy)
  display.draw(game.phase,game.context.isMuted())
  const raceAgain=()=>{clear();game.restart(undefined,true)}
  display.get('#again').addEventListener('click',raceAgain,{signal})
  window.addEventListener('pointerdown',()=>{if(!paused())sound.connect(game.context)},{capture:true,signal})
  window.addEventListener('keydown',event=>{
    if(paused())return
    if(!['Space','ArrowUp','ArrowDown','ArrowRight','ArrowLeft','KeyD','KeyA','KeyS','KeyW','Enter','KeyR'].includes(event.code))return
    if(event.target instanceof Element&&event.target.closest('input,textarea,select,[contenteditable]'))return
    event.preventDefault()
    if(event.repeat)return
    sound.connect(game.context)
    if(race.final||event.code==='KeyR'){raceAgain();return}
    if(game.phase==='menu')game.start()
    keys.add(event.code)
  },{signal,capture:true})
  window.addEventListener('keyup',event=>{keys.delete(event.code);if(!controls().drift)race.release()},{signal})
  for(let id of ['left','right','drift']){
    const b=display.get('#'+id)
    b.addEventListener('pointerdown',event=>{
      if(paused())return
      event.preventDefault()
      b.setPointerCapture(event.pointerId);pointers.set(event.pointerId,id);b.classList.add('on')
      if(id==='drift')slides.set(event.pointerId,{start:event.clientX,dir:0})
    },{signal})
    b.addEventListener('pointermove',event=>{
      const slide=slides.get(event.pointerId)
      if(!slide)return
      const offset=event.clientX-slide.start
      if(Math.abs(offset)>=16)slide.dir=Math.sign(offset)
      else if(Math.abs(offset)<8)slide.dir=0
    },{signal})
    const up=(e:PointerEvent)=>{
      if(!pointers.delete(e.pointerId))return
      slides.delete(e.pointerId)
      if(![...pointers.values()].includes(id))b.classList.remove('on')
      if(id==='drift'&&!controls().drift){
        if(e.type==='pointerup')race.release();else race.cancelSkid()
      }
    }
    b.addEventListener('pointerup',up,{signal})
    b.addEventListener('pointercancel',up,{signal})
    b.addEventListener('lostpointercapture',up,{signal})
  }
  window.addEventListener('blur',clear,{signal})
  document.addEventListener('visibilitychange',()=>{if(document.hidden)clear()},{signal})
  // The mounted handle exposes the actual backend, including fallback.
  root.setAttribute("data-backend", game.activeBackend);
  const tuningSpecs = game
    .getTuningSpecs()
    .filter(
      (spec): spec is StageTuningParamSpec =>
        spec.type === "number" || spec.type === "boolean",
    );
  const onLiveTuningPatch = (patch: Parameters<typeof game.setTuning>[0]) => {
    const result=game.setTuning(patch)
    if('kartPaint' in patch)view.setPaint(Number(game.getTuning().kartPaint))
    return result
  }
  const stageBridge = createStageDirectEditBridge({
    getObjects: () => game.getProjectionObjects(),
    tuningSpecs,
    getTuning: () => game.getTuning(),
    onLiveTuningPatch,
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
  disposeBridge = stageBridge.mountPreviewBridge()
  // The shell renders synchronously at mount. Let that interactive frame
  // reach the compositor before starting any optional network requests.
  resources.requestAnimationFrame(() => {
    if (cancelled() || !game.isReady() || game.getFrameError()) return
    const canvas = game.renderer.domElement
    play?.notifyFirstFrame(canvas.clientWidth, canvas.clientHeight, canvas)
    play?.notifyInputReady()
    resources.requestAnimationFrame(() => {
      if (!cancelled()) view.loadDetails()
    })
  })
}
