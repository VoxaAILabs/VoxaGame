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
