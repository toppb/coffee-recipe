// Cuts photos of coffee bags into one abstract, geometric artwork.
//
// Each bag is { img, marks }, where marks (src/data/bag-marks.json) says what is on
// the photo, in fractions of its width and height:
//   subjects  logos and illustrations, always cut out whole and kept upright
//   patterns  plain or patterned areas, used to fill the big shapes
//   sharp     below 1 when the photo is soft, so its pieces are drawn smaller
//
// Two rules hold everywhere: curves are true circles, halves and quarters, and no
// piece is ever drawn larger than the pixels it was cut from.

const { PI } = Math;
const GRID = 6; // px per cell of the coarse grid used to track what is covered

export const SHAPES = ["stack", "orbit", "fan", "arches", "tiles", "split", "bars"];

// Small seeded random generator, so the same seed always gives the same artwork.
export function rng(seed) {
  let a = (seed * 2654435761) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle(R, list) {
  return list
    .map((v) => [R(), v])
    .sort((p, q) => p[0] - q[0])
    .map((v) => v[1]);
}

function makeCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = Math.ceil(w);
  c.height = Math.ceil(h);
  return c;
}

const readable = (canvas) => canvas.getContext("2d", { willReadFrequently: true });

// ── Pieces cut from a photo ─────────────────────────────────────────────────

// Offcuts used to fill the big shapes: [width / height, draw]
const OFFCUTS = {
  card: [1.45, (p, w, h) => p.rect(0, 0, w, h)],
  tall: [0.72, (p, w, h) => p.rect(0, 0, w, h)],
  half: [2, (p, w, h) => { p.arc(w / 2, 0, h, 0, PI); p.closePath(); }],
  circle: [1, (p, w, h) => p.arc(w / 2, h / 2, w / 2, 0, 7)],
};
const OFFCUT_NAMES = Object.keys(OFFCUTS);

// Tiny copy of the photo, for reading colours. Cached per photo.
const thumbs = new WeakMap();
function thumb({ img }) {
  let t = thumbs.get(img);
  if (!t) {
    const w = 56;
    const h = Math.round((w * img.height) / img.width);
    const x = readable(makeCanvas(w, h));
    x.drawImage(img, 0, 0, w, h);
    t = { w, h, d: x.getImageData(0, 0, w, h).data };
    thumbs.set(img, t);
  }
  return t;
}

function subjectPiece({ img, marks }, subject) {
  let [x0, y0, x1, y1] = subject.b || [];
  if (subject.k === "poly") {
    const xs = subject.p.map((q) => q[0]);
    const ys = subject.p.map((q) => q[1]);
    x0 = Math.min(...xs); x1 = Math.max(...xs);
    y0 = Math.min(...ys); y1 = Math.max(...ys);
  }
  const sw = (x1 - x0) * img.width;
  const sh = (y1 - y0) * img.height;
  return {
    ratio: sw / sh,
    maxWidth: sw * (marks.sharp || 1),
    src: [x0 * img.width, y0 * img.height, sw, sh],
    path(w, h) {
      const p = new Path2D();
      if (subject.k === "poly") {
        subject.p.forEach(([px, py], i) =>
          p[i ? "lineTo" : "moveTo"](((px - x0) / (x1 - x0)) * w, ((py - y0) / (y1 - y0)) * h));
        p.closePath();
      } else if (subject.k === "ellipse") {
        p.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, 7);
      } else if (subject.k === "round") {
        p.roundRect(0, 0, w, h, Math.min(w, h) * 0.3);
      } else if (subject.k === "arch") {
        p.moveTo(0, h);
        p.lineTo(0, w / 2);
        p.arc(w / 2, w / 2, w / 2, PI, 0);
        p.lineTo(w, h);
        p.closePath();
      } else {
        p.rect(0, 0, w, h);
      }
      return p;
    },
  };
}

// Tries every pattern area, lying flat and on its side, and keeps the liveliest crop.
function patternPiece(bag, name, R) {
  const { img, marks } = bag;
  const [ratio, draw] = OFFCUTS[name];
  const { w, h, d } = thumb(bag);
  let best = null;
  for (const [x0, y0, x1, y1] of marks.patterns) {
    for (const turned of [false, true]) {
      const r = turned ? 1 / ratio : ratio;
      const areaW = (x1 - x0) * img.width;
      const areaH = (y1 - y0) * img.height;
      const sw = Math.min(areaW, areaH * r) * (0.8 + R() * 0.2);
      const sh = sw / r;
      const sx = x0 * img.width + R() * (areaW - sw);
      const sy = y0 * img.height + R() * (areaH - sh);
      let colour = 0, sum = 0, squares = 0;
      for (let j = 0; j < 6; j++) {
        for (let i = 0; i < 6; i++) {
          const ty = (((sy + (sh * (j + 0.5)) / 6) / img.height) * h) | 0;
          const tx = (((sx + (sw * (i + 0.5)) / 6) / img.width) * w) | 0;
          const t = (ty * w + tx) * 4;
          const light = (d[t] + d[t + 1] + d[t + 2]) / 3;
          colour += Math.max(d[t], d[t + 1], d[t + 2]) - Math.min(d[t], d[t + 1], d[t + 2]);
          sum += light;
          squares += light * light;
        }
      }
      const contrast = Math.sqrt(Math.max(0, squares / 36 - (sum / 36) ** 2));
      const score = Math.sqrt(sw * sh) * 0.6 + (colour / 36) * 0.5 + contrast + R() * 25;
      if (!best || score > best.score) best = { score, ratio: r, src: [sx, sy, sw, sh], turned };
    }
  }
  return {
    ratio: best.ratio,
    maxWidth: best.src[2] * (marks.sharp || 1),
    src: best.src,
    path(pw, ph) {
      const p = new Path2D();
      if (!best.turned) {
        draw(p, pw, ph);
        return p;
      }
      const q = new Path2D();
      draw(q, ph, pw);
      p.addPath(q, new DOMMatrix([0, 1, 1, 0, 0, 0]));
      return p;
    },
  };
}

// Longest side, in px, that a bag's patterns can fill without being enlarged.
function reach({ img, marks }) {
  const sides = marks.patterns.map(([x0, y0, x1, y1]) =>
    Math.sqrt((x1 - x0) * img.width * (y1 - y0) * img.height));
  return Math.max(...sides) * (marks.sharp || 1);
}

// Share of a bag's pattern area that is close to white paper.
function paleness(bag) {
  const { w, h, d } = thumb(bag);
  let n = 0, pale = 0;
  for (const [x0, y0, x1, y1] of bag.marks.patterns) {
    for (let y = (y0 * h) | 0; y < y1 * h; y++) {
      for (let x = (x0 * w) | 0; x < x1 * w; x++) {
        const k = (y * w + x) * 4;
        const hi = Math.max(d[k], d[k + 1], d[k + 2]);
        const lo = Math.min(d[k], d[k + 1], d[k + 2]);
        n++;
        if ((d[k] + d[k + 1] + d[k + 2]) / 3 > 200 && hi - lo < 34) pale++;
      }
    }
  }
  return n ? pale / n : 1;
}

function patternColour(bag) {
  const { w, h, d } = thumb(bag);
  const [x0, y0, x1, y1] = bag.marks.patterns[0];
  const k = (((((y0 + y1) / 2) * h) | 0) * w + ((((x0 + x1) / 2) * w) | 0)) * 4;
  return `rgb(${d[k]},${d[k + 1]},${d[k + 2]})`;
}

// Every bag's best subject first, then every bag's second, and so on. Drawings and
// seals come before boxed labels, and plain lettering comes last.
function subjectQueue(bags, R) {
  const rank = (s) => (s.k === "text" ? 2 : s.k === "rect" || s.k === "round" ? 1 : 0);
  const decks = bags.map((bag) => [...bag.marks.subjects].sort((p, q) => rank(p) - rank(q)));
  const order = shuffle(R, bags.map((_, i) => i));
  const queue = [];
  for (let round = 0; round < 4; round++) {
    for (const i of order) {
      if (decks[i][round]) queue.push({ bag: bags[i], subject: decks[i][round] });
    }
  }
  return queue;
}

// Grid cells a rotated piece covers, relative to its centre.
function cellsOf(path, w, h, rot, grow = 0) {
  const size = Math.ceil(Math.hypot(w, h) / GRID) + 6;
  const x = readable(makeCanvas(size, size));
  x.translate(size / 2, size / 2);
  x.rotate(rot);
  x.scale(1 / GRID, 1 / GRID);
  x.translate(-w / 2, -h / 2);
  x.fill(path);
  if (grow) {
    x.lineWidth = grow;
    x.lineJoin = "round";
    x.stroke(path);
  }
  const { data } = x.getImageData(0, 0, size, size);
  const cells = [];
  for (let i = 0; i < size * size; i++) {
    if (data[i * 4 + 3] > 90) cells.push([(i % size) - (size >> 1), ((i / size) | 0) - (size >> 1)]);
  }
  return cells;
}

function stamp(x, img, piece, path, w, h, cx, cy, rot) {
  x.save();
  x.translate(cx, cy);
  x.rotate(rot);
  x.translate(-w / 2, -h / 2);
  x.clip(path);
  x.imageSmoothingQuality = "high";
  x.drawImage(img, ...piece.src, -0.5, -0.5, w + 1, h + 1);
  x.restore();
}

// ── The seven shapes ────────────────────────────────────────────────────────
// Each returns the paths that make it up, varied by the random generator.

const either = (R) => (R() < 0.5 ? 1 : -1);

function placed(path, x, y, degrees = 0) {
  const p = new Path2D();
  p.addPath(path, new DOMMatrix().translate(x, y).rotate(degrees));
  return p;
}

const FORMS = {
  // Geometric offcuts balanced into one sculpture
  stack(W, H, R) {
    const parts = [];
    const total = Math.min(H * 0.84, W * 1.12);
    const rows = 4;
    const share = Array.from({ length: rows }, () => 0.8 + R() * 0.5);
    const sum = share.reduce((a, b) => a + b);
    let y = (H - total) / 2;
    let last = "";

    const pickNew = (names) => {
      let k;
      do k = names[(R() * names.length) | 0]; while (k === last);
      last = k;
      return k;
    };
    const piece = (k, x, y, w, h) => {
      const p = new Path2D();
      if (k === "dome") p.arc(x + w / 2, y + h, h, PI, 0);
      else if (k === "bowl") p.arc(x + w / 2, y, h, 0, PI);
      else if (k === "disc") p.arc(x + w / 2, y + h / 2, Math.min(w, h) / 2, 0, 7);
      else if (k === "slab") p.rect(x, y, w, h);
      else if (k === "bridge") {
        const r = Math.min(w * 0.24, h * 0.62);
        p.moveTo(x, y);
        p.lineTo(x + w, y);
        p.lineTo(x + w, y + h);
        p.lineTo(x + w / 2 + r, y + h);
        p.arc(x + w / 2, y + h, r, 0, PI, true);
        p.lineTo(x, y + h);
      } else if (k === "wedge") {
        p.moveTo(x, y + h);
        p.lineTo(x + w, y + h);
        p.lineTo(x + w * (R() < 0.5 ? 0.1 : 0.9), y);
      } else {
        // quarter circle, facing one of four ways
        const o = (R() * 4) | 0;
        const cx = x + (o % 3 ? h : 0);
        const cy = y + (o < 2 ? h : 0);
        p.moveTo(cx, cy);
        p.arc(cx, cy, h, [-PI / 2, PI, PI / 2, 0][o], [0, PI * 1.5, PI, PI / 2][o]);
      }
      if (k !== "disc" && k !== "slab") p.closePath();
      return p;
    };

    for (let r = 0; r < rows; r++) {
      const h = ((total * share[r]) / sum) * 1.1;
      const pair = R() < 0.5 && r > 0;
      const cx = W / 2 + (R() - 0.5) * W * 0.16;
      if (pair) {
        const w = W * (0.34 + R() * 0.06);
        const overlap = W * 0.03;
        for (const side of [-1, 1]) {
          const k = pickNew(["disc", "quarter", "slab", "quarter", "bridge"]);
          const pw = k === "disc" || k === "quarter" ? h : w;
          parts.push(piece(k, side < 0 ? cx - pw + overlap / 2 : cx - overlap / 2, y, pw, h));
        }
      } else {
        const k = pickNew(
          r === 0 ? ["dome", "disc", "wedge"]
            : r === rows - 1 ? ["bridge", "slab", "dome"]
              : ["bowl", "slab", "bridge", "dome"]);
        const w = k === "dome" || k === "bowl" ? 2 * h
          : W * (r === 0 ? 0.34 + R() * 0.14 : 0.5 + R() * 0.26);
        parts.push(piece(k, cx - w / 2, y, w, h));
      }
      y += h * 0.91;
    }
    return parts;
  },

  // Broken rings turning around a disc
  orbit(W, H, R) {
    const parts = [];
    const r = Math.min(W, H) * 0.4;
    const gap = W * 0.008;
    const rings = [1, 0.7, 0.4];
    for (let k = 0; k < 2; k++) {
      const outer = r * rings[k];
      const inner = r * rings[k + 1] + gap;
      const n = 2 + ((R() * 2) | 0);
      let a = R() * 6.283;
      const missing = k === 0 && n === 3 ? (R() * 3) | 0 : -1;
      for (let i = 0; i < n; i++) {
        const step = 6.283 / n;
        const e = gap / outer;
        if (i !== missing) {
          const push = k === 0 ? r * 0.05 * R() : 0;
          const cx = W / 2 + Math.cos(a + step / 2) * push;
          const cy = H / 2 + Math.sin(a + step / 2) * push;
          const p = new Path2D();
          p.arc(cx, cy, outer, a + e, a + step - e);
          p.arc(cx, cy, inner, a + step - e, a + e, true);
          p.closePath();
          parts.push(p);
        }
        a += step;
      }
    }
    const disc = new Path2D();
    disc.arc(W / 2, H / 2, r * rings[2] - gap, 0, 7);
    parts.push(disc);
    return parts;
  },

  // Wedges opening from two corners
  fan(W, H, R) {
    const parts = [];
    const r = Math.min(W * 0.6, H * 0.44);
    const side = either(R);
    const wedges = (cx, cy, from, to, n) => {
      const step = (to - from) / n;
      for (let i = 0; i < n; i++) {
        const p = new Path2D();
        const radius = r * (i % 2 ? 0.8 + R() * 0.08 : 1);
        p.moveTo(cx, cy);
        p.arc(cx, cy, radius, from + i * step + 0.018, from + (i + 1) * step - 0.018);
        p.closePath();
        parts.push(p);
      }
    };
    const up = side > 0 ? [-PI / 2, 0] : [PI, PI * 1.5];
    const down = side > 0 ? [PI / 2, PI] : [0, PI / 2];
    wedges(W / 2 - side * W * 0.36, H / 2 - W * 0.01, ...up, 3 + ((R() * 2) | 0));
    wedges(W / 2 + side * W * 0.36, H / 2 + W * 0.01, ...down, 3 + ((R() * 2) | 0));
    return parts;
  },

  // Nested bands facing different ways
  arches(W, H, R) {
    const parts = [];
    const unit = W * 0.42;
    const band = (cx, cy, outer, inner, degrees, leg) => {
      const q = new Path2D();
      q.arc(0, 0, outer, PI, 0);
      q.lineTo(outer, leg);
      q.lineTo(inner, leg);
      q.lineTo(inner, 0);
      q.arc(0, 0, inner, 0, PI, true);
      q.lineTo(-inner, leg);
      q.lineTo(-outer, leg);
      q.closePath();
      return placed(q, cx, cy, degrees);
    };
    const flip = either(R);
    const k = 0.31 + R() * 0.06;
    const gap = 0.03;
    const arch = (cx, cy, s, degrees, leg) => {
      parts.push(band(cx, cy, s, s * (1 - k), degrees, leg));
      parts.push(band(cx, cy, s * (1 - k - gap), s * (1 - 2 * k), degrees, leg));
      if (R() < 0.7) {
        const p = new Path2D();
        p.arc(cx, cy, s * (1 - 2 * k - gap), 0, 7);
        parts.push(p);
      }
    };
    const m = Math.min(H * 0.2, W * 0.25) * 0.58;
    const sideways = R() < 0.4;
    const big = 0.72 + R() * 0.16;
    const o = W * (0.04 + R() * 0.11) * flip;
    const leg = m * 0.92;
    if (sideways) {
      arch(W / 2 - m, H / 2 - o, unit * big, -90, leg);
      arch(W / 2 + m, H / 2 + o, unit * (1.54 - big), 90, leg);
    } else {
      arch(W / 2 - o, H / 2 - m, unit * big, 0, leg);
      arch(W / 2 + o, H / 2 + m, unit * (1.54 - big), 180, leg);
    }
    return parts;
  },

  // Quarter circles, domes and triangles on a grid with a few left out
  tiles(W, H, R) {
    const parts = [];
    const cols = 3;
    const rows = H / W > 1.5 ? 5 : H / W > 1.1 ? 4 : 3;
    const s = Math.min((W * 0.8) / cols, (H * 0.84) / rows);
    const x0 = (W - cols * s) / 2;
    const y0 = (H - rows * s) / 2;
    const skip = new Set();
    while (skip.size < (rows > 3 ? 2 : 1)) {
      const c = [0, 2][(R() * 2) | 0];
      const r = (R() * rows) | 0;
      skip.add(r * cols + c);
    }
    const kinds = ["quarter", "dome", "disc", "square", "leaf", "tri"];
    let last = "";
    for (let i = 0; i < cols * rows; i++) {
      if (skip.has(i)) continue;
      const degrees = ((R() * 4) | 0) * 90;
      const h = s / 2 - W * 0.004;
      const q = new Path2D();
      let k;
      do k = kinds[(R() * kinds.length) | 0]; while (k === last);
      last = k;
      if (k === "quarter") {
        q.moveTo(-h, -h);
        q.arc(-h, -h, 2 * h, 0, PI / 2);
      } else if (k === "dome") {
        q.moveTo(-h, h);
        q.lineTo(-h, 0);
        q.arc(0, 0, h, PI, 0);
        q.lineTo(h, h);
      } else if (k === "disc") {
        q.arc(0, 0, h, 0, 7);
      } else if (k === "square") {
        q.rect(-h, -h, 2 * h, 2 * h);
      } else if (k === "leaf") {
        q.moveTo(-h, -h);
        q.arc(-h, h, 2 * h, -PI / 2, 0);
        q.arc(h, -h, 2 * h, PI / 2, PI);
      } else {
        q.moveTo(-h, -h);
        q.lineTo(h, h);
        q.lineTo(-h, h);
      }
      q.closePath();
      parts.push(placed(q, x0 + ((i % cols) + 0.5) * s, y0 + (((i / cols) | 0) + 0.5) * s, degrees));
    }
    return parts;
  },

  // One big disc sliced into strips that slide apart
  split(W, H, R) {
    const parts = [];
    const n = 4 + ((R() * 2) | 0);
    const r = Math.min(W * 0.36, H * 0.38);
    const degrees = [0, 90, -35, 35][(R() * 4) | 0];
    const gap = W * 0.006;
    const cuts = [-1];
    for (let i = 1; i < n; i++) cuts.push(-1 + (2 * i) / n + (R() - 0.5) * 0.12);
    cuts.push(1);
    let side = either(R);
    for (let i = 0; i < n; i++) {
      const from = Math.asin(Math.max(-1, (cuts[i] * r + gap) / r));
      const to = Math.asin(Math.min(1, (cuts[i + 1] * r - gap) / r));
      const slide = side * r * (0.1 + R() * 0.17);
      side = -side;
      const q = new Path2D();
      q.arc(slide, 0, r, from, to);
      q.arc(slide, 0, r, PI - to, PI - from);
      q.closePath();
      parts.push(placed(q, W / 2, H / 2, degrees));
    }
    return parts;
  },

  // Staggered diagonal strips with a disc resting on them
  bars(W, H, R) {
    const parts = [];
    const n = 4 + ((R() * 2) | 0);
    const unit = Math.min(W, H * 0.84);
    const pitch = (unit * 0.76) / n;
    const gap = unit * 0.014;
    const tilt = -either(R) * (28 + R() * 22);
    let side = either(R);
    for (let i = 0; i < n; i++) {
      const middle = 1 - Math.abs(((i + 0.5) / n) * 2 - 1);
      const length = unit * (0.44 + middle * 0.3 + R() * 0.08);
      const x = side * unit * (0.03 + R() * 0.07) - length / 2;
      const y = (i - n / 2) * pitch + gap / 2;
      const h = pitch - gap;
      const ends = (R() * 3) | 0;
      side = -side;
      const q = new Path2D();
      if (ends === 0) q.roundRect(x, y, length, h, h / 2);
      else if (ends === 1) q.rect(x, y, length, h);
      else q.roundRect(x, y, length, h, side > 0 ? [h / 2, 0, 0, h / 2] : [0, h / 2, h / 2, 0]);
      parts.push(placed(q, W / 2, H / 2, tilt));
    }
    const disc = new Path2D();
    const r = pitch * (0.55 + R() * 0.2);
    disc.arc(side * unit * 0.2, -either(R) * pitch * (n / 2 - 0.6), r, 0, 7);
    parts.push(placed(disc, W / 2, H / 2, tilt));
    return parts;
  },
};

// ── Putting it together ─────────────────────────────────────────────────────

// Draws one artwork. `used` on the returned canvas lists the bags with a subject in it.
function drawArt(bags, seed, W, H, shape, pieces, paper) {
  const R = rng(seed * 31 + 7);
  const out = makeCanvas(W, H);
  const ox = out.getContext("2d");
  ox.fillStyle = paper;
  ox.fillRect(0, 0, W, H);

  const cols = Math.ceil(W / GRID);
  const rows = Math.ceil(H / GRID);
  const parts = FORMS[shape](W, H, R);
  const inside = new Uint8Array(cols * rows);
  let area = 0;

  // Prefer colourful patterns; fall back to a subject's own area when there are none.
  let fills = bags.filter((b) => b.marks.patterns.length);
  const vivid = fills.filter((b) => paleness(b) < 0.5);
  if (vivid.length >= 2 || (vivid.length && bags.length < 3)) fills = vivid;
  if (!fills.length) {
    fills = bags.map((b) => ({
      ...b,
      marks: { ...b.marks, patterns: [b.marks.subjects[0].b || [0.2, 0.3, 0.8, 0.7]] },
    }));
  }
  let deck = [];
  let previous = null;
  const nextFill = () => {
    if (!deck.length) deck = shuffle(R, fills);
    let bag = deck.pop();
    if (bag === previous && fills.length > 1) {
      if (!deck.length) deck = shuffle(R, fills);
      const other = deck.pop();
      deck.push(bag);
      bag = other;
    }
    previous = bag;
    return bag;
  };

  // 1. Fill each part of the shape, mostly from one bag, with a few contrasting offcuts.
  for (const part of parts) {
    const mask = readable(makeCanvas(cols, rows));
    mask.scale(1 / GRID, 1 / GRID);
    mask.fill(part);
    const { data } = mask.getImageData(0, 0, cols, rows);
    const cells = [];
    for (let i = 0; i < cols * rows; i++) {
      if (data[i * 4 + 3] <= 128) continue;
      cells.push(i);
      if (!inside[i]) {
        inside[i] = 1;
        area++;
      }
    }
    if (!cells.length) continue;

    // Pick a bag with big enough patterns for this part, or the biggest there is.
    const need = Math.sqrt(cells.length) * GRID * 0.5;
    let own = nextFill();
    for (let t = 0, biggest = own; t < fills.length; t++) {
      if (reach(own) >= need) break;
      own = nextFill();
      if (reach(own) > reach(biggest)) biggest = own;
      if (t === fills.length - 1) own = biggest;
    }

    ox.save();
    ox.clip(part);
    ox.fillStyle = patternColour(own);
    ox.fillRect(0, 0, W, H);
    const covered = new Uint8Array(cols * rows);
    const size = Math.sqrt(cells.length) * GRID * 1.05;
    let left = cells.length;
    for (let n = 0; n < 320 && left > cells.length * 0.01; n++) {
      let at = -1;
      for (let t = 0; t < 200 && at < 0; t++) {
        const i = cells[(R() * cells.length) | 0];
        if (!covered[i]) at = i;
      }
      if (at < 0) at = cells.find((i) => !covered[i]);
      const bag = n && R() < 0.22 ? fills[(R() * fills.length) | 0] : own;
      const piece = patternPiece(bag, OFFCUT_NAMES[(R() * 4) | 0], R);
      const w = Math.min(size * (1.2 + R() * 0.5) * Math.sqrt(piece.ratio), piece.maxWidth);
      const h = w / piece.ratio;
      const path = piece.path(w, h);
      const rot = (R() - 0.5) * 0.5;
      const col = at % cols;
      const row = (at / cols) | 0;
      let gain = 0;
      for (const [i, j] of cellsOf(path, w, h, rot)) {
        const u = col + i;
        const v = row + j;
        const o = v * cols + u;
        if (u < 0 || v < 0 || u >= cols || v >= rows || covered[o] || data[o * 4 + 3] <= 128) continue;
        covered[o] = 1;
        gain++;
      }
      if (!gain) continue;
      left -= gain;
      stamp(ox, bag.img, piece, path, w, h, col * GRID, row * GRID, rot);
    }
    ox.restore();
  }

  // 2. Lay whole subjects on top without overlaps. Some lean over the edge.
  const taken = new Uint8Array(cols * rows);
  const unit = Math.sqrt((area * GRID * GRID) / Math.max(5, pieces * 0.42));
  const want = Math.max(3, Math.round(pieces * 0.3));
  const used = new Set();
  let count = 0;
  for (const { bag, subject } of subjectQueue(bags, R)) {
    if (count >= want) break;
    const piece = subjectPiece(bag, subject);
    const isText = subject.k === "text";
    const rot = (R() - 0.5) * (isText ? 0.2 : 0.36);
    const lean = R() < 0.3 ? 0.78 : 0.97;
    let done = false;
    for (const zoom of [1.1, 0.9, 0.72, 0.56]) {
      if (done) break;
      const w = Math.min(unit * zoom * Math.sqrt(piece.ratio) * (isText ? 0.75 : 1), piece.maxWidth);
      const h = w / piece.ratio;
      const path = piece.path(w, h);
      const cells = cellsOf(path, w, h, rot, W * 0.02);
      for (let t = 0; t < 220 && !done; t++) {
        const u = (R() * cols) | 0;
        const v = (R() * rows) | 0;
        if (!inside[v * cols + u]) continue;
        let fits = true;
        let within = 0;
        for (const [i, j] of cells) {
          const a = u + i;
          const b = v + j;
          if (a < 6 || b < 6 || a >= cols - 6 || b >= rows - 6 || taken[b * cols + a]) {
            fits = false;
            break;
          }
          within += inside[b * cols + a];
        }
        if (!fits || within < cells.length * lean) continue;
        for (const [i, j] of cells) taken[(v + j) * cols + u + i] = 1;
        stamp(ox, bag.img, piece, path, w, h, u * GRID, v * GRID, rot);
        used.add(bag);
        count++;
        done = true;
      }
    }
  }
  out.used = used;
  return out;
}

// Retries with more, smaller pieces until every bag has a subject in the artwork.
export function shelfArt(bags, { seed, width, height, shape, paper }) {
  let best = null;
  for (let t = 0; t < 8; t++) {
    const pieces = Math.max(30, Math.min(150, Math.ceil(bags.length * 3.6 * (1 + t * 0.15))));
    const art = drawArt(bags, seed + t * 1000, width, height, shape, pieces, paper);
    if (!best || art.used.size > best.used.size) best = art;
    if (best.used.size === bags.length) break;
  }
  return best;
}
