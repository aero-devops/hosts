// Plate 5, Thermals, drawn live. A running machine is warm, and its warmth
// rises. Each band is one host: the source sits low on the left, and every
// heartbeat the hub received is a puff of warm air released there. The wind
// carries each puff to the right as it ages while it rises, spreads and
// cools, so a steady beat draws a plume that bends over and levels off. A
// late host has clear air at its source; a lost host's plume has lifted off
// and drifts away; a host that never joined is still air. Two inks: warm
// air is chalk, everything else is ink. Brightness is warmth.

export const INKS = [[8, 8, 8], [245, 245, 240]];

export const smooth = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };

/**
 * Where a puff is, `d` cells downwind of its source: how high it has risen
 * (buoyant rise that levels off), how far it has spread, and how warm it
 * still is. The same law draws the printed plate.
 */
export function puffAt(d, { rise, reach, seed = 0 }) {
  const along = Math.max(0, d);
  const lift = rise * (1 - Math.exp(-Math.pow(along / reach, 0.85)));
  const sway = Math.sin(along * 0.06 + seed) * 0.07 * Math.pow(along, 0.6);
  const spread = 0.7 + 0.045 * along;
  // A plume keeps its heat but spreads it thinner, and slowly gives it up.
  const warmth = Math.pow(0.7 / spread, 0.75) * Math.exp(-along / (reach * 20));
  return { lift: lift + sway, spread, warmth };
}

/** Adds one puff (a soft spot of warm air) into the field. */
export function splat(field, cols, rows, x, y, spread, amount) {
  const sx = spread * 1.25; const sy = spread;
  const x0 = Math.max(0, Math.floor(x - sx * 3)); const x1 = Math.min(cols - 1, Math.ceil(x + sx * 3));
  const y0 = Math.max(0, Math.floor(y - sy * 3)); const y1 = Math.min(rows - 1, Math.ceil(y + sy * 3));
  for (let gy = y0; gy <= y1; gy++) {
    const dy = (gy - y) / sy;
    for (let gx = x0; gx <= x1; gx++) {
      const dx = (gx - x) / sx;
      field[gy * cols + gx] += amount * Math.exp(-(dx * dx + dy * dy) / 2);
    }
  }
}

/**
 * Releases a puff at each distance in `releases` (cells downwind of the
 * source, ascending) and adds them into the field. A puff carries the warmth
 * of the stretch of plume it stands for, so a fast beat and a slow one draw
 * the same plume; only the gaps differ.
 */
export function plume(field, cols, rows, { x0, ground, releases, rise, reach, seed = 0, strength = 1 }) {
  let previous = null;
  for (const d of releases) {
    const stretch = Math.min(3, previous === null ? 1.5 : d - previous);
    previous = d;
    const { lift, spread, warmth } = puffAt(d, { rise, reach, seed });
    splat(field, cols, rows, x0 + d, ground - lift, spread, strength * warmth * stretch / (2.5 * spread * 1.25));
  }
}

/**
 * The field (0..1) for one band. `ages` are the heartbeats' ages in ms and
 * `historyMs` is the age that reaches the far right of the band.
 */
export function thermalField(cols, rows, ages, historyMs, seed = 0) {
  const field = new Float32Array(cols * rows);
  const x0 = 4; const ground = rows - 5;
  const run = cols * 0.95 - x0;
  const releases = ages.filter((age) => age >= 0 && age <= historyMs).map((age) => (age / historyMs) * run).sort((a, b) => a - b);
  plume(field, cols, rows, { x0, ground, releases, rise: rows * 0.42, reach: Math.max(10, cols * 0.07), seed, strength: 2.6 });
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    const i = y * cols + x;
    const v = 1 - Math.exp(-field[i] * 1.8);
    // Nothing is cut by the frame: the plume cools away before the right edge.
    field[i] = v * smooth(0, 2, x) * (1 - smooth(cols * 0.78, cols * 0.96, x)) * smooth(0, 2, y) * smooth(0, 1.5, rows - 1 - y);
  }
  return field;
}

/** Atkinson error diffusion onto two inks, into an ImageData. */
export function paint(field, cols, rows, image) {
  const e = Float32Array.from(field);
  const push = (x, y, value) => { if (x >= 0 && x < cols && y < rows) e[y * cols + x] += value; };
  for (let y = 0; y < rows; y++) {
    const dir = y % 2 ? -1 : 1;
    for (let n = 0; n < cols; n++) {
      const x = dir > 0 ? n : cols - 1 - n;
      const i = y * cols + x;
      const on = e[i] >= 0.5 ? 1 : 0;
      const [r, g, b] = INKS[on];
      image.data[i * 4] = r; image.data[i * 4 + 1] = g; image.data[i * 4 + 2] = b; image.data[i * 4 + 3] = 255;
      const err = (e[i] - on) / 8;
      push(x + dir, y, err); push(x + 2 * dir, y, err);
      push(x - dir, y + 1, err); push(x, y + 1, err); push(x + dir, y + 1, err);
      push(x, y + 2, err);
    }
  }
  return image;
}
