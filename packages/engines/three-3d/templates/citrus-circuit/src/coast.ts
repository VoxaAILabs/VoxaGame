import * as T from 'three'
import { createCitrusTextures, type CoastMaps } from './textures'
import { createAtmosphere } from './atmosphere'
import { buildIslandAndSea } from './terrain'
import { buildTrackAndRoadside } from './road'
import { buildMediterraneanScenery } from './scenery'

export function canvasTexture(w: number, h: number, fn: (c: CanvasRenderingContext2D) => void) {
  const el = document.createElement('canvas')
  el.width = w
  el.height = h
  fn(el.getContext('2d')!)
  const tex = new T.CanvasTexture(el)
  tex.colorSpace = T.SRGBColorSpace
  tex.anisotropy = 4
  return tex
}

export function meshData(p: number[], n: number[], c: number[], i: number[], m?: number[]) {
  const g = new T.BufferGeometry()
  for (const [k, a] of [
    ['position', p],
    ['normal', n],
    ['color', c],
  ] as const) {
    g.setAttribute(k, new T.Float32BufferAttribute(a, 3))
  }
  if (m && m.length === p.length) {
    g.setAttribute('aMatParams', new T.Float32BufferAttribute(m, 3))
  }
  g.setIndex(i)
  return g
}

export function coast(scene: T.Scene, renderer: T.WebGLRenderer, title: string, maps: CoastMaps) {
  const maxAniso = renderer.capabilities?.getMaxAnisotropy?.() ?? 4
  const textures = createCitrusTextures(maps, maxAniso)
  const atmosphere = createAtmosphere(scene, renderer)
  const terrain = buildIslandAndSea(scene, textures)
  const road = buildTrackAndRoadside(scene, textures)
  const scenery = buildMediterraneanScenery(scene, textures, title, canvasTexture, terrain.markReef)

  return {
    updateCoast(time: number, camPos: T.Vector3, heroFocus: T.Vector3, front: boolean, reduced: boolean) {
      atmosphere.update(time, camPos, heroFocus, reduced)
      terrain.update(time, camPos)
      scenery.update(time, front, reduced)
    },
    setBanner: scenery.setBanner,
    dispose() {
      scenery.dispose()
      road.dispose()
      terrain.dispose()
      atmosphere.dispose()
      textures.dispose()
    },
  }
}
