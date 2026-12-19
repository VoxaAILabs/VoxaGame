export interface ScenicVistaDef {
  readonly id: string;
  readonly nameEn: string;
  readonly nameZh: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  cooldown: number;
}

export interface CourseEvents {
  vistaReached: boolean;
  reachedVista?: {
    id: string;
    nameEn: string;
    nameZh: string;
    x: number;
    y: number;
    z: number;
  };
}

/**
 * Pure Uncluttered Miyazaki Sky Sightseeing & Relay Vista Manager:
 * ZERO floating sky rings, ZERO metal hoops, ZERO thermals, ZERO pier beacons!
 * Guides Leg-3 Relay Express gracefully via the HUD compass toward iconic open-sky
 * skyline vistas (95m Gothic Cathedral Spire & 80m Golden Astrolabe Observatory)
 * and celebrates arrival with sunlit daylight fireworks!
 */
export class SkyportCourse {
  public readonly skyRingCount = 0;
  public readonly thermalCount = 0;
  public readonly vistas: ScenicVistaDef[];
  private activeVistaIndex = 0;

  constructor() {
    this.vistas = [
      {
        id: "vista-cathedral",
        nameEn: "Cathedral Spire Overlook",
        nameZh: "哥特大教堂云顶观景",
        x: -2.0,
        y: 66.0,
        z: -56.0,
        radius: 24.0,
        cooldown: 0,
      },
      {
        id: "vista-astrolabe",
        nameEn: "Golden Astrolabe Overlook",
        nameZh: "星盘观象台高空观景",
        x: -44.0,
        y: 56.0,
        z: -36.0,
        radius: 24.0,
        cooldown: 0,
      },
    ];
  }

  public getActiveVista(): ScenicVistaDef {
    return this.vistas[this.activeVistaIndex % this.vistas.length]!;
  }

  public reset(): void {
    this.activeVistaIndex = 0;
    for (const v of this.vistas) {
      v.cooldown = 0;
    }
  }

  public update(dt: number, skiffX: number, skiffY: number, skiffZ: number, activePlay: boolean): CourseEvents {
    let vistaReached = false;
    let reachedVista: CourseEvents["reachedVista"];

    for (const v of this.vistas) {
      if (v.cooldown > 0) v.cooldown = Math.max(0, v.cooldown - dt);
    }

    if (activePlay) {
      const target = this.getActiveVista();
      if (target.cooldown <= 0) {
        const dist = Math.hypot(skiffX - target.x, (skiffY - target.y) * 0.72, skiffZ - target.z);
        if (dist <= target.radius) {
          target.cooldown = 18.0;
          vistaReached = true;
          reachedVista = {
            id: target.id,
            nameEn: target.nameEn,
            nameZh: target.nameZh,
            x: target.x,
            y: target.y,
            z: target.z,
          };
          this.activeVistaIndex = (this.activeVistaIndex + 1) % this.vistas.length;
        }
      }
    }

    return { vistaReached, reachedVista };
  }
}
