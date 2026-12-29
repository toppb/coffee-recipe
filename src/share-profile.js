// "Share profile" sheet: turns the bags on a shelf into one artwork to copy, share
// or download. Loaded on demand by main.js, for signed-in owners only.
import { shelfArt, guessMarks, shuffle, rng, SHAPES } from "./shelf-art.js";
import bagMarks from "./data/bag-marks.json";

const PAPER = "#F6F0E6";

// art = where the artwork goes [x, y, w, h]; link = centre of the profile link
const SIZES = {
  story: { w: 1080, h: 1920, art: [0, 120, 1080, 1480], link: [540, 1690], font: 48, linkWidth: 980 },
  portrait: { w: 1080, h: 1350, art: [0, 10, 1080, 1170], link: [540, 1240], font: 42, linkWidth: 980 },
  square: { w: 1080, h: 1080, art: [60, 0, 960, 930], link: [540, 985], font: 38, linkWidth: 980 },
  wide: { w: 1920, h: 1080, art: [60, 0, 1080, 1080], link: [1480, 540], font: 52, linkWidth: 700 },
};

const title = (s) => s[0].toUpperCase() + s.slice(1);
const SIZE_NAMES = Object.fromEntries(Object.keys(SIZES).map((s) => [s, title(s)]));
const chips = (names, key) => Object.entries(names).map(([id, name]) =>
  `<button type="button" data-${key}="${id}" aria-pressed="false">${name}</button>`).join("");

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
        <div class="profileShareCount">
          <label for="psCount">Number of bags <output for="psCount"></output></label>
          <input id="psCount" type="range" min="1" step="1" />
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
  const slider = $("#psCount");
  const status = $(".profileShareStatus");
  const rows = [...dialog.querySelectorAll(".profileShareRow")];
  const fileButtons = ["instagram", "download"].map((a) => $(`[data-act=${a}]`));

  let bags = [];
  let coversShelf = false; // every coffee on the shelf can be used
  let username = "";
  let shape = "orbit";
  let size = "story";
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
    const count = Number(slider.value);
    const text = coversShelf && count === bags.length ? `All ${count}` : String(count);
    $("output").textContent = text;
    slider.setAttribute("aria-valuetext", `${text} ${count === 1 ? "bag" : "bags"}`);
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

    const { w, h, art, link, linkWidth, font } = SIZES[size];
    const [ax, ay, aw, ah] = art;
    // One order per shuffle, so moving the slider adds or drops bags instead of swapping them all.
    const chosen = shuffle(rng(seed * 7 + 3), bags).slice(0, Number(slider.value));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = PAPER;
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(shelfArt(chosen, { seed, width: aw, height: ah, shape, paper: PAPER }), ax, ay);
    ctx.fillStyle = "#000";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `400 ${font}px 'Public Sans', sans-serif`;
    ctx.fillText(`Brewist.co/${username}`, link[0], link[1] + 2, linkWidth);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (id !== drawId || !blob) return;
    if (preview.src) URL.revokeObjectURL(preview.src);
    preview.width = w;
    preview.height = h;
    preview.style.setProperty("--ratio", w / h);
    preview.alt = `${SHAPES[shape]} artwork cut from ${chosen.length} coffee ${chosen.length === 1 ? "bag" : "bags"}`;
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
    coversShelf = bags.length === items.length;
    username = name;
    slider.max = bags.length;
    slider.value = bags.length;
    $(".profileShareCount").hidden = bags.length < 2;
    dialog.showModal();
    draw();
    return true;
  };
}
