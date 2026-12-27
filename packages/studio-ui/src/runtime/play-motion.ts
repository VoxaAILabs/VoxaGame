type Point = { x: number; y: number };

// Pick the dominant axis in screen pixels. Describe travel relative to that
// axis, so a short gesture stays short when the preview changes size.
export function dragMotion(from: Point, to: Point, width: number, height: number) {
  const x = to.x - from.x, y = to.y - from.y;
  const horizontal = Math.abs(x * width) > Math.abs(y * height);
  const distance = Math.abs(horizontal ? x : y);
  if (!distance) return;
  const direction = horizontal ? x > 0 ? "right" : "left" : y > 0 ? "down" : "up";
  const extent = distance < .16 ? "short" : distance < .33 ? "medium" : "long";
  return { direction, extent } as const;
}

type Reading = boolean | number | null;
export function changedNumber(before?: Reading[], after?: Reading[]): [number, number] | undefined {
  if (!before || !after) return;
  for (const [index, a] of before.entries()) {
    const b = after[index];
    if (typeof a === "number" && typeof b === "number" && a !== b) return [a, b];
  }
}
