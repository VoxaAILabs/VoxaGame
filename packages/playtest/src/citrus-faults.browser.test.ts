import { expect, it } from "vitest";
import { assets, createCitrusFixture, driveTimeout } from "./citrus-progressive-fixture.js";

const { openGame, start, drive, dispose } = createCitrusFixture();

it.each([...assets, "stalled", "corrupt"])("drives from the real title with %s unavailable", async fault => {
  const game = await openGame();
  if (fault !== "stalled") {
    const target = fault === "corrupt" ? "paddock.glb" : fault;
    await game.reply(target, fault === "corrupt" ? "corrupt" : "404");
    await expect.poll(() => game.statuses.get(target)).toBe(fault === "corrupt" ? 200 : 404);
    await Promise.all(assets.filter(name => name !== target).map(name => game.reply(name)));
    const drivers = ["karst.webp", "pinea.webp"].includes(fault) ? 4 : 0;
    const karst = fault === "karst.webp" ? 128 : 2048;
    await expect.poll(game.scan, { timeout: 20_000 }).toMatchObject({
      drivers, terrain: karst, rock: karst, wall: karst, pine: fault === "pinea.webp" ? 128 : 1024,
    });
  }
  await start(game);
  const idle = await drive(game, "idle");
  const keyboard = await drive(game, "keyboard");
  const touch = await drive(game, "touch");
  for (const state of [idle, keyboard, touch]) {
    expect(state).toMatchObject({ phase: "playing", seed: 42, tick: idle.tick });
    expect(state.metrics.progress).toBeGreaterThan(0);
  }
  expect(keyboard.metrics.lateral).toBeLessThan(idle.metrics.lateral - 1);
  expect(touch.metrics.lateral).toBeGreaterThan(idle.metrics.lateral + 1);
  console.info(fault, idle.tick, ...[idle, keyboard, touch].map(s => s.metrics.lateral));
  const final = await dispose(game);
  if (fault === "stalled") expect(final.aborted).toBe(6);
  await game.close();
}, driveTimeout + 60_000);
