import type { CameraViewMode, PlayMode, ShotMode } from './types';

export type Locale = 'zh-CN' | 'en';

export function normalizeLocale(raw: unknown): Locale | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.startsWith('zh') ? 'zh-CN' : 'en';
}

export function resolveInitialLocale(): Locale {
  const fromQuery = normalizeLocale(new URLSearchParams(window.location.search).get('lang'));
  if (fromQuery) return fromQuery;
  const fromGlobal = normalizeLocale((window as Window & { __PRESSMAKE_LOCALE__?: unknown }).__PRESSMAKE_LOCALE__);
  if (fromGlobal) return fromGlobal;
  return normalizeLocale(typeof navigator !== 'undefined' ? navigator.language : '') ?? 'en';
}

export function subscribeLocaleChange(onChange: (locale: Locale) => void): () => void {
  const handler = (ev: MessageEvent): void => {
    const data = ev.data as { type?: unknown; locale?: unknown } | null | undefined;
    if (!data || data.type !== 'pressmake:set-locale' || typeof data.locale !== 'string') return;
    const next = normalizeLocale(data.locale);
    if (!next) return;
    (window as Window & { __PRESSMAKE_LOCALE__?: Locale }).__PRESSMAKE_LOCALE__ = next;
    onChange(next);
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

export interface NightlineCopy {
  readonly docTitle: string;
  readonly loadTitle: string;
  readonly gantryTitle: string;
  readonly gantrySubtitle: (laps: number) => string;
  readonly loadInit: string;
  readonly loadHdri: string;
  readonly loadCircuit: string;
  readonly loadErrorPrefix: string;
  readonly bestEmpty: string;
  readonly countdownGo: string;
  readonly wrongWay: string;
  readonly recoverBtn: string;
  readonly camTitle: string;
  readonly modeTitle: string;
  readonly muteTitle: string;
  readonly restartTitle: string;
  readonly restartBtn: string;
  readonly sfxOn: string;
  readonly sfxOff: string;
  readonly cameraViews: Record<CameraViewMode, string>;
  readonly playModes: Record<PlayMode, string>;
  readonly shotLabels: Record<ShotMode, string>;
  readonly controlsHintHtml: string;
  readonly touchLeftAria: string;
  readonly touchRightAria: string;
  readonly touchDrift: string;
  readonly touchBoost: string;
  readonly touchGas: string;
  readonly barNitro: string;
  readonly barDrift: string;
  readonly finishKicker: string;
  readonly statTotalTime: string;
  readonly statBestLap: string;
  readonly statTopSpeed: string;
  readonly statDriftDist: string;
  readonly btnRaceAgain: string;
  readonly btnFreeCruise: string;
  readonly racerNames: Record<string, string>;
  lapHtml(lap: number, total: number): string;
  bestTime(time: string): string;
  camButton(view: CameraViewMode): string;
  perfLineHtml(fps: number, view: CameraViewMode): string;
  ordinalPlace(rank: number): string;
  racingLapStatus(lap: number, total: number): string;
  localizeBanner(raw: string): string;
}

const COPY: Record<Locale, NightlineCopy> = {
  'zh-CN': {
    docTitle: '午夜赛线',
    loadTitle: '午夜赛线',
    gantryTitle: '午夜赛线',
    gantrySubtitle: (laps) => `起点  •  终点  •  ${laps} 圈`,
    loadInit: '正在加载赛道、湿润沥青与超跑车队…',
    loadHdri: '正在加载外滩夜景 2K 环境贴图…',
    loadCircuit: '正在构建霓虹闭环赛道、1024p 湿润镜面与超跑车队…',
    loadErrorPrefix: '加载失败：',
    bestEmpty: '最快 --:--.--',
    countdownGo: '出发!',
    wrongWay: '逆行警告',
    recoverBtn: '重置回道 [Backspace]',
    camTitle: '切换视角 (C)',
    modeTitle: '切换模式 (V)',
    muteTitle: '开关音效 (M)',
    restartTitle: '重新开始 (R)',
    restartBtn: '重开',
    sfxOn: '音效：开',
    sfxOff: '音效：关',
    cameraViews: { chase: '追尾', close: '近景', hood: '引擎盖' },
    playModes: { racing: '竞速', cruise: '漫游', showroom: '展厅' },
    shotLabels: { chase: '[1] 追尾', drift: '[2] 漂移', nitro: '[3] 氮气', showroom: '[4] 展厅' },
    controlsHintHtml: '<b>WASD / 方向键</b> 驾驶 &nbsp;•&nbsp; <b>Space</b> 漂移 &nbsp;•&nbsp; <b>Shift</b> 氮气 &nbsp;•&nbsp; <b>C</b> 视角 &nbsp;•&nbsp; <b>V</b> 模式 &nbsp;•&nbsp; <b>R</b> 重开',
    touchLeftAria: '左转',
    touchRightAria: '右转',
    touchDrift: '漂移',
    touchBoost: '氮气',
    touchGas: '油门',
    barNitro: '氮气',
    barDrift: '漂移',
    finishKicker: '午夜赛线 // 霓虹闭环赛道',
    statTotalTime: '总用时',
    statBestLap: '最快单圈',
    statTopSpeed: '最高时速',
    statDriftDist: '漂移距离',
    btnRaceAgain: '再来一局 [R]',
    btnFreeCruise: '自由漫游 [V]',
    racerNames: { YOU: '你', VORTEX: '涡流', PHANTOM: '魅影', SOLARIS: '烈阳' },
    lapHtml: (lap, total) => `第 <b>${lap}/${total}</b> 圈`,
    bestTime: (time) => `最快 ${time}`,
    camButton: (view) => `视角：${({ chase: '追尾', close: '近景', hood: '引擎盖' })[view]}`,
    perfLineHtml: (fps, view) =>
      `FPS <em>${fps}</em> • 视角 <em>${({ chase: '追尾', close: '近景', hood: '引擎盖' })[view]}</em> • 镜面反射 <em>1024P HDR</em>`,
    ordinalPlace: (rank) => {
      if (rank === 1) return '第 1 名 · 冠军';
      if (rank === 2) return '第 2 名 · 亚军';
      if (rank === 3) return '第 3 名 · 季军';
      return `第 ${rank} 名`;
    },
    racingLapStatus: (lap, total) => `比赛中 · 第 ${lap}/${total} 圈`,
    localizeBanner: (raw) => {
      if (raw === 'TRACK RECOVERY') return '赛道复位';
      if (raw === 'PERFECT LAUNCH // OVERDRIVE') return '完美起步 // 过载冲刺';
      if (raw === 'GO // FULL THROTTLE!') return '出发 // 全油门冲刺！';
      if (raw === 'BOOST PAD // OVERDRIVE') return '加速带 // 过载冲刺';
      if (raw === 'SECTOR 01 // APEX BAY') return '第 1 赛段 // 弯心海湾';
      if (raw === 'SECTOR 02 // NEON CHICANE') return '第 2 赛段 // 霓虹连续弯';
      if (raw === 'SECTOR 03 // HAIRPIN EXIT') return '第 3 赛段 // 发夹弯出口';
      const driftMatch = /^DRIFT BOOST \/\/ \+(\d+)% NITRO$/.exec(raw);
      if (driftMatch) return `漂移小喷 // +${driftMatch[1]}% 氮气`;
      const finalLapMatch = /^FINAL LAP \/\/ LAP (\d+)\/(\d+)$/.exec(raw);
      if (finalLapMatch) return `最后一圈 // 第 ${finalLapMatch[1]}/${finalLapMatch[2]} 圈`;
      const lapMatch = /^LAP (\d+)\/(\d+)$/.exec(raw);
      if (lapMatch) return `第 ${lapMatch[1]}/${lapMatch[2]} 圈`;
      return raw;
    },
  },
  en: {
    docTitle: 'Unbound Nightline',
    loadTitle: 'UNBOUND // NIGHTLINE',
    gantryTitle: 'UNBOUND // NIGHTLINE',
    gantrySubtitle: (laps) => `START  •  FINISH  •  ${laps} LAPS`,
    loadInit: 'Loading Circuit, Wet Asphalt & Supercar Fleet...',
    loadHdri: 'Loading Shanghai Bund 2K HDRI Environment...',
    loadCircuit: 'Building Closed Neon Circuit, 1024p Wet Mirror & Supercar Fleet...',
    loadErrorPrefix: 'Error: ',
    bestEmpty: 'BEST --:--.--',
    countdownGo: 'GO!',
    wrongWay: 'WRONG WAY',
    recoverBtn: 'RESET [BACKSPACE]',
    camTitle: 'Switch Camera (C)',
    modeTitle: 'Switch Mode (V)',
    muteTitle: 'Toggle Sound (M)',
    restartTitle: 'Restart Race (R)',
    restartBtn: 'RESTART',
    sfxOn: 'SFX: ON',
    sfxOff: 'SFX: OFF',
    cameraViews: { chase: 'CHASE', close: 'CLOSE', hood: 'HOOD' },
    playModes: { racing: 'RACE', cruise: 'CRUISE', showroom: 'SHOWROOM' },
    shotLabels: { chase: '[1] Chase', drift: '[2] Drift', nitro: '[3] Nitro', showroom: '[4] Studio' },
    controlsHintHtml: '<b>WASD / ARROWS</b> Drive &nbsp;•&nbsp; <b>SPACE</b> Drift &nbsp;•&nbsp; <b>SHIFT</b> Nitro &nbsp;•&nbsp; <b>C</b> Cam &nbsp;•&nbsp; <b>V</b> Mode &nbsp;•&nbsp; <b>R</b> Restart',
    touchLeftAria: 'Steer Left',
    touchRightAria: 'Steer Right',
    touchDrift: 'DRIFT',
    touchBoost: 'NITRO',
    touchGas: 'GAS',
    barNitro: 'NITRO',
    barDrift: 'DRIFT',
    finishKicker: 'UNBOUND // NIGHTLINE CIRCUIT',
    statTotalTime: 'TOTAL TIME',
    statBestLap: 'BEST LAP',
    statTopSpeed: 'TOP SPEED',
    statDriftDist: 'DRIFT DIST',
    btnRaceAgain: 'RACE AGAIN [R]',
    btnFreeCruise: 'FREE CRUISE [V]',
    racerNames: { YOU: 'YOU', VORTEX: 'VORTEX', PHANTOM: 'PHANTOM', SOLARIS: 'SOLARIS' },
    lapHtml: (lap, total) => `LAP <b>${lap}/${total}</b>`,
    bestTime: (time) => `BEST ${time}`,
    camButton: (view) => `CAM: ${view.toUpperCase()}`,
    perfLineHtml: (fps, view) =>
      `FPS <em>${fps}</em> • CAM <em>${view.toUpperCase()}</em> • REFLECTOR <em>1024P HDR</em>`,
    ordinalPlace: (rank) => {
      if (rank === 1) return '1ST PLACE';
      if (rank === 2) return '2ND PLACE';
      if (rank === 3) return '3RD PLACE';
      return `${rank}TH PLACE`;
    },
    racingLapStatus: (lap, total) => `RACING · LAP ${lap}/${total}`,
    localizeBanner: (raw) => raw,
  },
};

export function getNightlineCopy(locale: Locale): NightlineCopy {
  return COPY[locale];
}
