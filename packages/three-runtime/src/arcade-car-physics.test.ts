import { describe, expect, it } from "vitest";
import { ArcadeCarController, SplineRoadTrack } from "./arcade-car-physics.js";
import { ContactBus } from "./contact-bus.js";

const drive = { steer: 0, throttle: 1, brake: 0, drift: false, nitro: false };
const vortex = { x: -6, z: -120, radius: 100, acceleration: 64 };

function setup(roadHalfWidth = 100, bank = 0) {
  const bus = new ContactBus();
  const track = new SplineRoadTrack({
    closed: false, roadHalfWidth,
    points: [0, -120, -240, -360].map(z => ({ x: 0, y: 0, z, bank })),
  });
  const car = new ArcadeCarController({ track, bus, spawnS: 120 });
  return { bus, track, car };
}

describe("ArcadeCarController world forces", () => {
  it("preserves unforced acceleration and every state and contact with an inactive field", () => {
    const baseline = setup(12, 0.1);
    const inactive = setup(12, 0.1);
    inactive.car.setExternalForces({ fx: 0, fz: 0, radial: { ...vortex, x: 500 } });
    for (let i = 0; i < 160; i++) {
      const input = { ...drive, nitro: i >= 60 && i < 105, steer: i >= 105 ? 0.85 : 0, drift: i >= 105 };
      const state = baseline.car.step(input);
      if (i === 0) {
        expect(state.vz).toBe(-28.5 * (1 / 60) * Math.exp(-0.24 * (1 / 60)));
        expect(state.z).toBe(-120 + state.vz * (1 / 60));
      }
      expect(inactive.car.step(input)).toStrictEqual(state);
      expect(state.grounded).toBe(true);
    }
    expect(baseline.bus.countByKind("boost_ignite")).toBe(1);
    expect(baseline.bus.countByKind("ground_carve")).toBeGreaterThan(0);
    expect(baseline.bus.countByKind("hazard_hit")).toBeGreaterThan(0);
    expect(inactive.bus.recent(128)).toStrictEqual(baseline.bus.recent(128));
  });

  it("pushes a moving car sideways and lets progressive countersteering arrest the slide", () => {
    const straight = setup().car;
    const counter = setup().car;
    for (const car of [straight, counter]) {
      for (let i = 0; i < 60; i++) car.step(drive);
      car.setExternalForces({ fx: 30 });
      for (let i = 0; i < 20; i++) car.step(drive);
      expect(car.state.lateralOffset).toBeGreaterThan(0.9);
      expect(car.state.vx).toBeGreaterThan(3);
    }
    for (let i = 0; i < 40; i++) {
      const before = counter.state.vx;
      straight.step(drive);
      counter.step({ ...drive, steer: -0.15 });
      expect(Math.abs(counter.state.vx - before)).toBeLessThan(0.5);
    }
    expect(straight.state.x).toBeGreaterThan(3);
    expect(counter.state.x).toBeLessThan(straight.state.x * 0.6);
    expect(counter.state.vx).toBeLessThan(0);
    expect(counter.state.speed).toBeGreaterThan(35);
  });

  it("adds both wind components in world space despite yaw, braking and nitro", () => {
    const control = setup().car;
    const car = setup().car;
    control.state.heading = car.state.heading = 1.2;
    car.setExternalForces({ fx: 8, fz: -12 });
    const input = { ...drive, steer: 0.8, brake: 0.5, nitro: true };
    control.step(input, 0.05);
    car.step(input, 0.05);
    expect(car.state.vx - control.state.vx).toBeCloseTo(0.4, 12);
    expect(car.state.vz - control.state.vz).toBeCloseTo(-0.6, 12);
    expect(car.state.heading).toBe(control.state.heading);
    expect(car.state.nitro).toBe(control.state.nitro);
  });

  it("samples a moving center, including the eye and the edge, without rotating wind", () => {
    const { car } = setup();
    car.applyWorldImpulse({ dvx: 0, dvz: 0, airborneSeconds: 1 });
    for (const [dx, dz] of [[3, 4], [-4, 3], [-3, -4], [0, 0], [10, 0], [0, -12]] as const) {
      const { x, z, vx, vz } = car.state;
      const radial = { x: x + dx, z: z + dz, radius: 10, acceleration: 20 };
      car.setExternalForces({ fx: 2, fz: -1, radial });
      car.step(drive, 0.1);
      const distance = Math.hypot(dx, dz);
      const scale = distance === 5 ? 0.2 : 0;
      expect(car.state.vx - vx).toBeCloseTo(0.2 + dx * scale, 12);
      expect(car.state.vz - vz).toBeCloseTo(-0.1 + dz * scale, 12);
    }
  });

  it("escapes a live vortex while steering across the kick, then feels the pull again", () => {
    const { car } = setup();
    car.setExternalForces({ radial: { ...vortex, lift: { radius: 10, seconds: 0.6 } } });
    const initial = car.step(drive, 0.05).vx;
    expect(initial).toBeLessThan(-3);
    car.applyWorldImpulse({ dvx: 50, dvz: 0, durationSeconds: 0.1, suctionImmunitySeconds: 0.4 });
    for (let i = 1; i <= 8; i++) {
      car.step({ ...drive, steer: 1 }, 0.05);
      expect(car.state.vx).toBeCloseTo(initial + Math.min(i, 2) * 25, 12);
      expect(car.state.vz).toBe(0);
      expect(car.suctionImmunitySecondsRemaining).toBeCloseTo(0.4 - i * 0.05, 12);
    }
    expect(car.state.x - vortex.x).toBeGreaterThan(20);
    expect(Math.abs(car.state.heading)).toBeGreaterThan(0.5);
    expect(car.suctionImmunitySecondsRemaining).toBe(0);
    expect(car.step(drive, 0.05).vx).toBeLessThan(initial + 49);
  });

  it("prorates overlapping kicks and immunity on partial steps while wind stays active", () => {
    const { car } = setup();
    car.setExternalForces({ fx: 4, radial: vortex });
    car.applyWorldImpulse({ dvx: 9, dvz: 0, durationSeconds: 0.15, suctionImmunitySeconds: 0.15, airborneSeconds: 1 });
    car.applyWorldImpulse({ dvx: -2, dvz: 0, suctionImmunitySeconds: 0.05 });
    car.step(drive, 5); // safeVehicleTimeStep caps this at 0.1 s.
    expect(car.state.vx).toBeCloseTo(4.4, 12);
    expect(car.suctionImmunitySecondsRemaining).toBeCloseTo(0.05, 12);
    const pull = vortex.acceleration * (1 - (car.state.x - vortex.x) / vortex.radius);
    car.step(drive, 0.1);
    expect(car.state.vx).toBeCloseTo(4.4 + 3 + 0.4 - pull * 0.05, 12);
    expect(car.suctionImmunitySecondsRemaining).toBe(0);
    car.setExternalForces();
    const vx = car.state.vx;
    expect(car.step(drive, 0.1).vx).toBe(vx);
  });

  it("suspends tire grip, drift scoring and skid events for one lift per entry and lands on the bank", () => {
    const { car, bus, track } = setup(100, 0.2);
    for (let i = 0; i < 60; i++) car.step(drive);
    const { x, z, vz } = car.state;
    const radial = { ...vortex, x, z, acceleration: 0, lift: { radius: 30, seconds: 0.4 } };
    car.setExternalForces({ radial });
    car.applyWorldImpulse({ dvx: 5, dvz: 0 });
    const turn = { ...drive, drift: true, steer: 0.9, brake: 1 };
    for (let i = 1; i <= 8; i++) {
      const state = car.step(turn, 0.05);
      const road = track.sampleAtS(state.trackS, state.lateralOffset);
      expect(state.grounded).toBe(i === 8);
      expect(car.airborneSecondsRemaining).toBeCloseTo(0.4 - i * 0.05, 12);
      expect(state.y - road.roadHeight).toBeCloseTo(0.5 * 9.81 * i * 0.05 * (0.4 - i * 0.05), 12);
      expect(state).toMatchObject({ vx: 5, vz, drifting: false, driftChargeRate: 0, driftPoints: 0 });
    }
    expect(car.state.vy).toBe(0);
    expect(bus.recent().map(event => event.kind)).toEqual(["air_takeoff", "land"]);
    expect(car.step(turn)).toMatchObject({ grounded: true, drifting: true });
    car.setExternalForces({ radial: { ...radial, x: 50 } });
    car.step(drive);
    car.setExternalForces({ radial });
    expect(car.step(drive).grounded).toBe(false);
    expect(bus.countByKind("air_takeoff")).toBe(2);
  });

  it("starts a radial lift only for the part of a step after immunity expires", () => {
    const { car } = setup();
    car.setExternalForces({ radial: { ...vortex, lift: { radius: 10, seconds: 0.3 } } });
    car.applyWorldImpulse({ dvx: 0, dvz: 0, suctionImmunitySeconds: 0.06 });
    const state = car.step(drive, 0.1);
    expect(car.airborneSecondsRemaining).toBeCloseTo(0.26, 12);
    expect(state.y).toBeCloseTo(0.5 * 9.81 * 0.04 * 0.26, 12);
    expect(state.vx).toBeCloseTo(-64 * 0.94 * 0.04, 12);
  });

  it("blocks radial liftoff until the immunity window expires and keeps walls authoritative", () => {
    const { car, bus } = setup(8);
    car.setExternalForces({ radial: { ...vortex, lift: { radius: 12, seconds: 0.8 } } });
    car.applyWorldImpulse({ dvx: 0, dvz: 0, suctionImmunitySeconds: 0.1 });
    expect(car.step(drive, 0.1)).toMatchObject({ grounded: true, vx: 0 });
    car.applyWorldImpulse({ dvx: 100, dvz: 0 });
    expect(car.step(drive, 0.1)).toMatchObject({ grounded: false, vx: -3.5 });
    expect(car.state.lateralOffset).toBeCloseTo(8 - 1.35);
    expect(bus.countByKind("hazard_hit")).toBe(1);
  });

  it("resets continuous fields, pending and active impulses, immunity and flight to a fresh car", () => {
    const { car } = setup();
    const fresh = setup().car;
    const state = car.state;
    car.setExternalForces({ fx: -10, fz: 9, radial: vortex });
    car.applyWorldImpulse({ dvx: 24, dvz: 8, durationSeconds: 1, airborneSeconds: 1, suctionImmunitySeconds: 1 });
    expect(car.step(drive).grounded).toBe(false);
    car.applyWorldImpulse({ dvx: 100, dvz: 0 });
    car.reset();
    expect(car.state).toBe(state);
    expect(car.state).toStrictEqual(fresh.state);
    expect(car.suctionImmunitySecondsRemaining).toBe(0);
    expect(car.airborneSecondsRemaining).toBe(0);
    for (let i = 0; i < 90; i++) expect(car.step(drive)).toStrictEqual(fresh.step(drive));
    car.setExternalForces({ radial: vortex });
    expect(car.step(drive).vx).toBeLessThan(0);
  });

  it("rejects invalid values without corrupting an active field or scheduling a partial kick", () => {
    const { car } = setup();
    car.setExternalForces({ fx: 7 });
    expect(() => car.setExternalForces({ fx: NaN })).toThrow(RangeError);
    expect(() => car.setExternalForces({ radial: { ...vortex, radius: 0 } })).toThrow(RangeError);
    expect(() => car.setExternalForces({ radial: { ...vortex, lift: { radius: 110, seconds: 1 } } })).toThrow(RangeError);
    expect(() => car.applyWorldImpulse({ dvx: Infinity, dvz: 2 })).toThrow(RangeError);
    expect(() => car.applyWorldImpulse({ dvx: 5, dvz: 2, durationSeconds: -1 })).toThrow(RangeError);
    expect(() => car.applyWorldImpulse({ dvx: 5, dvz: 2, suctionImmunitySeconds: NaN })).toThrow(RangeError);
    expect(car.step(drive, 0.1).vx).toBeCloseTo(0.7, 12);
    expect(car.suctionImmunitySecondsRemaining).toBe(0);
  });
});

describe("optional arcade car combat", () => {
  it.each([15, 40, 75, 120])("boosts strictly forward when facing a vortex at %i m", distance => {
    const { car } = setup();
    const control = setup().car;
    const heading = distance * Math.PI / 90;
    const fx = -Math.sin(heading), fz = -Math.cos(heading);
    const radial = {
      x: car.state.x + fx * distance, z: car.state.z + fz * distance,
      radius: 150, acceleration: 80, lift: { radius: 20, seconds: 0.4 },
    };
    for (const shield of [0, 0.25]) {
      for (const target of [car, control]) {
        target.reset();
        target.state.heading = heading;
        target.setExternalForces({ radial });
      }
      control.applyWorldImpulse({ dvx: 0, dvz: 0, suctionImmunitySeconds: shield });
      car.applyForwardBoost({ deltaSpeed: 18, immunitySeconds: shield });
      const base = control.step(drive);
      const state = car.step(drive);
      const dx = state.vx - base.vx, dz = state.vz - base.vz;
      expect(dx * fx + dz * fz).toBeCloseTo(18, 12);
      expect(dx * fz - dz * fx).toBeCloseTo(0, 12);
      expect(state.vx * fx + state.vz * fz).toBeGreaterThan(0);
      expect(state.heading).toBe(heading);
      expect(state.grounded).toBe(shield > 0 || distance >= radial.lift.radius);
      expect(state.boosting).toBe(true);
      expect(state.nitro).toBe(base.nitro);
    }
  });

  it("uses the steered heading even when reversing under a headwind and preserves lateral slip", () => {
    const { car } = setup();
    const control = setup().car;
    for (const target of [car, control]) {
      Object.assign(target.state, { heading: 0.4, vx: 7, vz: 14, speed: Math.hypot(7, 14) });
      target.setExternalForces({ fz: 120 });
    }
    car.applyForwardBoost({ deltaSpeed: 5 });
    const input = { ...drive, steer: 1 };
    const base = control.step(input, 0.1);
    const s = car.step(input, 0.1);
    expect(s.heading).toBe(base.heading);
    expect(s.heading).toBeLessThan(0.4);
    const fx = -Math.sin(s.heading), fz = -Math.cos(s.heading);
    expect(base.vx * fx + base.vz * fz).toBeLessThan(0);
    expect(s.vx * fx + s.vz * fz).toBeCloseTo(5, 12);
    expect((s.vx - base.vx) * fz - (s.vz - base.vz) * fx).toBeCloseTo(0, 12);
  });

  it("grants temporary headroom at the nitro limit without stacking taps or overriding braking", () => {
    const { car } = setup();
    Object.assign(car.state, { vz: -66, speed: 66 });
    car.applyForwardBoost({ deltaSpeed: 12, headroomSeconds: 0.2 });
    car.applyForwardBoost({ deltaSpeed: 4, headroomSeconds: 0.1 });
    expect(car.step({ ...drive, nitro: true }, 0.1).vz).toBe(-78);
    const braking = car.step({ ...drive, brake: 0.5 }, 0.1);
    expect(-braking.vz).toBeGreaterThan(48);
    expect(-braking.vz).toBeLessThan(78);
    expect(braking.boosting).toBe(false);
    expect(car.step(drive, 0.1).vz).toBe(-48);
  });

  it("shields wind and suction independently of world kicks and a longer suction-only window", () => {
    const { car } = setup();
    const control = setup().car;
    car.setExternalForces({ fx: -40, fz: 90, radial: vortex });
    car.applyForwardBoost({ deltaSpeed: 13, immunitySeconds: 0.15 });
    car.applyWorldImpulse({ dvx: 7, dvz: 0, suctionImmunitySeconds: 0.2 });
    control.applyWorldImpulse({ dvx: 7, dvz: -13 });
    const input = { ...drive, steer: 1 };
    const first = car.step(drive, 0.1);
    control.step(drive, 0.1);
    expect(first.vx).toBe(control.state.vx);
    expect(first.vz).toBe(control.state.vz);
    expect(car.windImmunitySecondsRemaining).toBeCloseTo(0.05, 12);
    expect(car.suctionImmunitySecondsRemaining).toBeCloseTo(0.1, 12);
    const second = car.step(input, 0.1);
    control.step(input, 0.1);
    expect(second.heading).toBe(control.state.heading);
    expect(second.vx - control.state.vx).toBeCloseTo(-2, 12);
    expect(second.vz - control.state.vz).toBeCloseTo(4.5, 12);
    expect(car.windImmunitySecondsRemaining).toBe(0);
    expect(car.suctionImmunitySecondsRemaining).toBe(0);
  });

  it("separates a pair laterally, weakens grip briefly and restores full grip at expiry", () => {
    const left = setup().car, right = setup().car;
    left.applySideSlam({ side: -1, deltaSpeed: 10, looseSeconds: 0.15 });
    right.applySideSlam({ side: 1, deltaSpeed: 10, looseSeconds: 0.15 });
    for (const car of [left, right]) car.step(drive, 0.1);
    expect(right.state.x - left.state.x).toBeCloseTo(2, 12);
    expect(right.state.vz).toBe(left.state.vz);
    expect(left.state.vx).toBe(-10);
    expect(right.state.vx).toBe(10);
    expect(right.looseSecondsRemaining).toBeCloseTo(0.05, 12);
    const speed = right.step(drive, 0.1).vx;
    expect(speed).toBeCloseTo(10 * Math.exp(-7.8 * (0.05 * 0.35 + 0.05)), 12);
    expect(right.looseSecondsRemaining).toBe(0);
    expect(right.step(drive, 0.1).vx).toBeCloseTo(speed * Math.exp(-7.8 * 0.1), 12);
    expect(left.looseSecondsRemaining).toBeCloseTo(0.05, 12);
  });

  it("combines a rotated shove with boost and amplifies only exposed fractions of a hazard", () => {
    const { car } = setup();
    car.state.heading = Math.PI / 2;
    car.applyWorldImpulse({ dvx: 0, dvz: 0, airborneSeconds: 0.5 });
    car.applyForwardBoost({ deltaSpeed: 16, immunitySeconds: 0.04 });
    car.applySideSlam({ side: 1, deltaSpeed: 6, looseSeconds: 0.08, hazardMultiplier: 3 });
    car.setExternalForces({ fx: -10, radial: { x: 0, z: -125, radius: 10, acceleration: 40 } });
    // 40 ms immune, 40 ms at triple pull, then 20 ms at normal pull.
    const s = car.step(drive, 0.1);
    expect(s.vx).toBeCloseTo(-16 - 10 * 0.14, 12);
    expect(s.vz).toBeCloseTo(-6 - 20 * 0.14, 12);
    expect(car.looseSecondsRemaining).toBe(0);
    car.setExternalForces({ fx: -10, radial: { x: s.x, z: s.z - 5, radius: 10, acceleration: 40 } });
    car.step(drive, 0.1);
    expect(s.vx).toBeCloseTo(-18.4, 12);
    expect(s.vz).toBeCloseTo(-10.8, 12);
  });

  it("rejects invalid actions atomically and drops all combat state on reset", () => {
    const { car, bus } = setup();
    const fresh = setup();
    for (const deltaSpeed of [0, -1, Infinity, NaN]) {
      expect(() => car.applyForwardBoost({ deltaSpeed })).toThrow(RangeError);
      expect(() => car.applySideSlam({ side: 1, deltaSpeed })).toThrow(RangeError);
    }
    for (const value of [-1, 3, NaN]) {
      expect(() => car.applyForwardBoost({ deltaSpeed: 12, immunitySeconds: value })).toThrow(RangeError);
      expect(() => car.applyForwardBoost({ deltaSpeed: 12, headroomSeconds: value })).toThrow(RangeError);
      expect(() => car.applySideSlam({ side: 1, deltaSpeed: 5, looseSeconds: value })).toThrow(RangeError);
    }
    expect(() => car.applySideSlam({ side: 1, deltaSpeed: 5, hazardMultiplier: 0.5 })).toThrow(RangeError);
    expect(car.step(drive)).toStrictEqual(fresh.car.step(drive));
    car.applyForwardBoost({ deltaSpeed: 8, immunitySeconds: 0.5 });
    car.applySideSlam({ side: -1, deltaSpeed: 4 });
    car.reset();
    fresh.car.reset();
    expect(car.windImmunitySecondsRemaining).toBe(0);
    expect(car.looseSecondsRemaining).toBe(0);
    for (let i = 0; i < 180; i++) {
      const input = { ...drive, steer: Math.sin(i / 15), drift: i >= 100, nitro: i > 10 && i < 100 };
      expect(car.step(input)).toStrictEqual(fresh.car.step(input));
    }
    expect(bus.recent(128)).toStrictEqual(fresh.bus.recent(128));
  });
});
