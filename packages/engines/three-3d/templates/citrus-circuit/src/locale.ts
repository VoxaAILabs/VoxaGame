export type Locale = 'zh-CN' | 'en'

export function normalizeLocale(value: unknown): Locale | null {
  if (typeof value !== 'string' || !value.trim()) return null
  return value.trim().toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}

export function resolveInitialLocale(): Locale {
  return normalizeLocale(new URLSearchParams(location.search).get('lang'))
    ?? normalizeLocale((window as Window & { __PRESSMAKE_LOCALE__?: unknown }).__PRESSMAKE_LOCALE__)
    ?? normalizeLocale(navigator.language) ?? 'en'
}

export function subscribeLocaleChange(onChange: (locale: Locale) => void, signal: AbortSignal) {
  window.addEventListener('message', event => {
    if (event.data?.type !== 'pressmake:set-locale') return
    const locale = normalizeLocale(event.data.locale)
    if (!locale) return
    ;(window as Window & { __PRESSMAKE_LOCALE__?: Locale }).__PRESSMAKE_LOCALE__ = locale
    onChange(locale)
  }, { signal })
}

const en = {
  docTitle: 'Citrus Circuit', logo: ['CITRUS', 'CIRCUIT'], banner: 'CITRUS CIRCUIT',
  start: 'Start Race', again: 'Race Again', mute: 'Toggle sound', restart: 'Restart race',
  drivers: ['Raccoon', 'Rabbit', 'Fox', 'Shiba'], kart: 'Raccoon kart', camera: 'Chase camera',
  keyboard: '<b>←</b><b>→</b> + <b>Space</b> Drift · Release to boost',
  touch: 'Slide Drift into the turn · Release to boost',
  steerLeft: 'Steer left', steerRight: 'Steer right', slide: 'Hold to drift and slide left or right to steer',
  left: 'Left', right: 'Right', release: 'Release', drift: 'Drift',
  now: 'Let go!', space: 'Release Space!', wide: 'Wide', recoverLeft: 'Steer left', recoverRight: 'Steer right',
  hold: 'Hold', holdDrift: 'Hold Drift', holdExit: 'Keep holding', holdCharge: 'Hold to charge',
  slideLeft: 'Slide Drift ←', slideRight: 'Slide Drift →', spaceKey: 'Space',
  boost: 'Boost', turbo: 'Super boost', mini: 'Mini boost', charged: 'Charged', assisted: 'Assist',
  slowing: 'Off line', charging: 'Charging', meter: 'Drift', hit: 'Bump!', finalLap: 'Final lap', go: 'Go!',
  lap: (n: number) => 'Lap ' + n + '/2',
  finish: 'Race over', placings: ['', 'Winner!', '2nd place', '3rd place', '4th place'],
  time: 'Two laps', you: ' (you)', unfinished: 'Racing',
  unsupported: 'This browser cannot start WebGL 2.', error: 'The 3D game could not start.',
}

export type CircuitCopy = typeof en

const zh: CircuitCopy = {
  docTitle: '橘风冲线', logo: ['橘风', '冲线'], banner: '橘 风 冲 线',
  start: '开始比赛', again: '再跑一次', mute: '声音开关', restart: '重新比赛',
  drivers: ['小浣熊', '白兔', '赤狐', '柴犬'], kart: '浣熊卡丁车', camera: '追尾镜头',
  keyboard: '<b>←</b><b>→</b> 跟弯 + <b>空格</b> 漂移　出弯松开强喷',
  touch: '按住漂移键向弯内滑　出弯松手强喷',
  steerLeft: '向左', steerRight: '向右', slide: '按住漂移，向左或右滑动转向',
  left: '左弯', right: '右弯', release: '松手', drift: '漂移',
  now: '现在松手！', space: '松开空格！', wide: '偏线', recoverLeft: '向左回线', recoverRight: '向右回线',
  hold: '按住', holdDrift: '按住漂移', holdExit: '保持到出弯', holdCharge: '按住蓄力',
  slideLeft: '按住漂移左滑', slideRight: '按住漂移右滑', spaceKey: '空格',
  boost: '强喷', turbo: '强喷加速', mini: '小喷加速', charged: '蓄力已满', assisted: '辅助漂移',
  slowing: '偏线减速', charging: '漂移蓄力', meter: '漂移蓄力', hit: '擦碰！', finalLap: '最后一圈', go: '出发！',
  lap: (n: number) => n + ' / 2 圈',
  finish: '比赛结束', placings: ['', '冠军！', '第 2 名', '第 3 名', '第 4 名'],
  time: '两圈用时', you: '　你', unfinished: '未冲线',
  unsupported: '当前浏览器无法开启 WebGL 2。', error: '3D 游戏启动失败。',
}

export function getCircuitCopy(locale: Locale): CircuitCopy {
  return locale === 'zh-CN' ? zh : en
}
