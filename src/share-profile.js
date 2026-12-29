// "Share profile" sheet: turns the bags on a shelf into one artwork to copy, share
// or download. Loaded on demand by main.js, for signed-in owners only.
import { shelfArt, guessMarks, SHAPES } from "./shelf-art.js";
import bagMarks from "./data/bag-marks.json";

const PAPER = "#F6F0E6";

// `fit` is the most room the artwork may take. The artwork and the link under it are centred
// on `middle` as one group. Story stays clear of Instagram's own buttons at the top and bottom.
const SIZES = {
  portrait: { w: 1080, h: 1350, fit: [940, 1100], middle: [540, 675], font: 42, gap: 58 },
  square: { w: 1080, h: 1080, fit: [940, 860], middle: [540, 540], font: 38, gap: 46 },
  story: { w: 1080, h: 1920, fit: [940, 1290], middle: [540, 920], font: 48, gap: 72 },
  wide: { w: 1920, h: 1080, fit: [1000, 940], middle: [600, 540], font: 52, link: [1500, 540, 700] },
};

const title = (s) => s[0].toUpperCase() + s.slice(1);
const SIZE_NAMES = Object.fromEntries(Object.keys(SIZES).map((s) => [s, title(s)]));
const chips = (names, key) => Object.entries(names).map(([id, name]) =>
  `<button type="button" data-${key}="${id}" aria-pressed="false">${name}</button>`).join("");

// The part of a canvas that isn't blank paper: [x, y, width, height].
function inkBox(canvas) {
  const step = 4;
  const small = document.createElement("canvas");
  small.width = Math.ceil(canvas.width / step);
  small.height = Math.ceil(canvas.height / step);
  const ctx = small.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, small.width, small.height);
  const { data } = ctx.getImageData(0, 0, small.width, small.height);
  let [x0, y0, x1, y1] = [small.width, small.height, 0, 0];
  for (let i = 0; i < data.length; i += 4) {
    const change = Math.abs(data[i] - data[0]) + Math.abs(data[i + 1] - data[1]) + Math.abs(data[i + 2] - data[2]);
    if (change < 14) continue;
    const x = (i / 4) % small.width;
    const y = (i / 4 / small.width) | 0;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1);
  }
  if (x1 <= x0) return [0, 0, canvas.width, canvas.height];
  return [x0 * step, y0 * step, (x1 - x0) * step, (y1 - y0) * step];
}

// Draws the artwork to fill `fit`. Solid shapes leave uneven room around themselves, so they
// are drawn again at the size that fits rather than enlarged, which would blur the photos.
function fittedArt(bags, [maxW, maxH], options) {
  const width = Math.round(maxW / 0.88); // the art keeps 6% of its width clear on each side
  const height = Math.round(maxH + width * 0.12);
  const at = (scale) => {
    const art = shelfArt(bags, { ...options, width: Math.round(width * scale), height: Math.round(height * scale) });
    return { art, box: inkBox(art) };
  };
  const first = at(1);
  if (options.shape === "spread" || options.shape === "layered") return first;
  const scale = Math.min(maxW / first.box[2], maxH / first.box[3]);
  return Math.abs(scale - 1) < 0.03 ? first : at(scale);
}

// Marks belong to one exact photo. Replacing a photo changes the ?v= in its URL, so the
// old marks stop matching and guessMarks takes over, as it does for new coffees.
const marksFor = (item) => bagMarks[(item.img || "").split("/coffee-bags/")[1]];

// Only shelves with hand-marked bags get the button for now.
export const canShareProfile = (items) => items.some(marksFor);

// getImage(item) resolves to the bag's photo, or null if it can't be loaded.
export function createShareProfile({ getImage }) {
  const dialog = document.createElement("dialog");
  dialog.className = "profileShare";
  dialog.setAttribute("aria-label", "Share profile");
  dialog.innerHTML = `
    <button type="button" class="closeBtn profileShareClose" aria-label="Close">×</button>
    <div class="profileShareBody">
      <div class="profileSharePreview"><img alt="" /></div>
      <div class="profileShareOptions">
        <div class="profileShareGroup">
          <h3 id="psMix">Mix</h3>
          <div class="profileShareMix" role="group" aria-labelledby="psMix">
            <button type="button" data-act="surprise">Surprise me</button>
            <button type="button" data-act="shuffle">Shuffle</button>
          </div>
        </div>
        <div class="profileShareGroup">
          <h3 id="psSize">Size</h3>
          <div class="profileShareRow" role="group" aria-labelledby="psSize">${chips(SIZE_NAMES, "size")}</div>
        </div>
        <div class="profileShareGroup">
          <h3 id="psShape">Shape</h3>
          <div class="profileShareRow" role="group" aria-labelledby="psShape">${chips(SHAPES, "shape")}</div>
        </div>
        <div class="profileShareDetail">
          <label for="psDetail">Detail <output for="psDetail"></output></label>
          <input id="psDetail" type="range" min="8" max="50" value="34" />
        </div>
        <div class="profileShareActions">
          <button type="button" data-act="copy">Copy link</button>
          <button type="button" data-act="instagram">Instagram</button>
          <button type="button" data-act="download" class="profileShareMain">Download</button>
        </div>
        <p class="profileShareStatus" role="status"></p>
      </div>
    </div>`;
  document.body.appendChild(dialog);

  const $ = (s) => dialog.querySelector(s);
  const preview = $(".profileSharePreview img");
  const slider = $("#psDetail");
  const status = $(".profileShareStatus");
  const rows = [...dialog.querySelectorAll(".profileShareRow")];
  const fileButtons = ["instagram", "download"].map((a) => $(`[data-act=${a}]`));

  let bags = [];
  let username = "";
  let shape = "orbit";
  let size = "portrait";
  let seed = 1 + Math.floor(Math.random() * 9999);
  let file = null;
  let drawId = 0;
  let sliderTimer;
  let statusTimer;

  function say(text) {
    clearTimeout(statusTimer);
    status.textContent = text;
    if (text) statusTimer = setTimeout(() => { status.textContent = ""; }, 6000);
  }

  function setFile(next) {
    file = next;
    fileButtons.forEach((b) => { b.disabled = !next; });
  }

  setFile(null);

  // On phones the size and shape rows swipe sideways; keep the chosen button in view.
  function revealChosen() {
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const row of rows) {
      const chosen = row.querySelector("[aria-pressed=true]");
      if (!chosen || row.scrollWidth <= row.clientWidth) continue;
      const a = chosen.getBoundingClientRect();
      const b = row.getBoundingClientRect();
      row.scrollTo({
        left: row.scrollLeft + a.left - b.left - (b.width - a.width) / 2,
        behavior: still ? "auto" : "smooth",
      });
    }
  }

  function updateControls() {
    $("output").textContent = slider.value;
    dialog.querySelectorAll("[data-size]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.size === size));
    dialog.querySelectorAll("[data-shape]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.shape === shape));
  }

  async function draw() {
    const id = ++drawId;
    clearTimeout(sliderTimer);
    say("");
    updateControls();
    revealChosen();
    setFile(null);
    preview.classList.add("drawing");
    await document.fonts.ready;
    // Let the pressed button show before the drawing work holds up the page
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
    if (id !== drawId) return;

    const { w, h, fit, middle, font, gap, link } = SIZES[size];
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = PAPER;
    ctx.fillRect(0, 0, w, h);
    const pieces = Number(slider.value);
    const { art, box: [bx, by, bw, bh] } = fittedArt(bags, fit, { seed, shape, pieces, paper: PAPER });
    const left = Math.round(middle[0] - bw / 2);
    const top = Math.round(middle[1] - (link ? bh : bh + gap + font) / 2);
    ctx.drawImage(art, bx, by, bw, bh, left, top, bw, bh);
    ctx.fillStyle = "#000";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `400 ${font}px 'Public Sans', sans-serif`;
    const [linkX, linkY, linkWidth] = link || [w / 2, top + bh + gap + font / 2, w - 100];
    ctx.fillText(`Brewist.co/${username}`, linkX, linkY + 2, linkWidth);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (id !== drawId || !blob) return;
    if (preview.src) URL.revokeObjectURL(preview.src);
    preview.width = w;
    preview.height = h;
    preview.style.setProperty("--ratio", w / h);
    preview.alt = `${SHAPES[shape]} artwork cut from coffee bags`;
    preview.src = URL.createObjectURL(blob);
    preview.classList.remove("drawing");
    // Ready before the tap, because iOS only opens its share menu straight from one.
    setFile(new File([blob], `brewist-${username}-${size}.png`, { type: "image/png" }));
  }

  function download() {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  const actions = {
    surprise() {
      const others = Object.keys(SHAPES).filter((s) => s !== shape);
      shape = others[Math.floor(Math.random() * others.length)];
      // A step of 6n + 1 always moves on bags with two or three cutouts
      seed += 1 + 6 * Math.floor(Math.random() * 999);
      draw();
    },
    shuffle() {
      seed++;
      draw();
    },
    async copy() {
      const url = `${window.location.origin}/${username}`;
      try {
        await navigator.clipboard.writeText(url);
        say("Link copied.");
      } catch {
        say(`Couldn't copy. Your link is ${url}`);
      }
    },
    instagram() {
      if (navigator.canShare?.({ files: [file] })) {
        navigator.share({ files: [file] }).catch(() => { /* cancelled */ });
      } else {
        download();
        say("Image saved. Upload it to Instagram.");
      }
    },
    download,
  };

  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) return dialog.close(); // backdrop
    const button = e.target.closest("button");
    if (!button) return;
    const { act, size: newSize, shape: newShape } = button.dataset;
    if (act) actions[act]();
    if (newSize) { size = newSize; draw(); }
    if (newShape) { shape = newShape; draw(); }
  });
  $(".profileShareClose").addEventListener("click", () => dialog.close());
  // Keep the page's own shortcuts ("/" and Escape) out of the sheet.
  dialog.addEventListener("keydown", (e) => e.stopPropagation());
  dialog.addEventListener("close", () => {
    drawId++;
    clearTimeout(sliderTimer);
    say("");
  });
  slider.addEventListener("input", () => {
    updateControls();
    setFile(null);
    clearTimeout(sliderTimer);
    sliderTimer = setTimeout(draw, 120);
  });
  rows.forEach((row) => row.addEventListener("scroll", () => {
    row.classList.toggle("scrolled", row.scrollLeft > 4);
  }));

  // Resolves to false if none of the photos could be loaded.
  return async function open(items, name) {
    const withPhoto = items.filter((item) => item.img);
    const loaded = await Promise.all(withPhoto.map(async (item, turn) => {
      const img = await getImage(item).catch(() => null);
      const marks = img && (marksFor(item) || guessMarks(img));
      return marks && { img, marks, turn };
    }));
    bags = loaded.filter(Boolean);
    if (!bags.length) return false;
    username = name;
    dialog.showModal();
    draw();
    return true;
  };
}
