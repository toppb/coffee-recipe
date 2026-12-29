import "./style.css";
import { inject } from "@vercel/analytics";
import { injectSpeedInsights } from "@vercel/speed-insights";
import { supabase, hasSupabase } from "./supabase.js";

// Opt-out of analytics via ?notrack query param (persisted in localStorage)
if (new URLSearchParams(window.location.search).has("notrack")) {
  localStorage.setItem("brewist_notrack", "true");
}
if (new URLSearchParams(window.location.search).has("track")) {
  localStorage.removeItem("brewist_notrack");
}

const isOptedOut = localStorage.getItem("brewist_notrack") === "true";

inject({
  beforeSend: (event) => (isOptedOut ? null : event),
});

if (!isOptedOut) {
  injectSpeedInsights();
}

// Simple markdown parser
function parseMarkdown(md) {
  if (!md) return "";
  
  let html = md;
  
  // Code blocks (do first to avoid processing content inside)
  html = html.replace(/```([\w]*)\n?([\s\S]*?)```/gim, '<pre><code>$2</code></pre>');
  
  // Headers (process before other formatting)
  html = html.replace(/^#### (.*$)/gim, '<h4>$1</h4>');
  html = html.replace(/^### (.*$)/gim, '<h3>$1</h3>');
  html = html.replace(/^## (.*$)/gim, '<h2>$1</h2>');
  html = html.replace(/^# (.*$)/gim, '<h1>$1</h1>');
  
  // Horizontal rules
  html = html.replace(/^---$/gim, '<hr>');
  html = html.replace(/^\*\*\*$/gim, '<hr>');
  
  // Lists - unordered (nested: 2+ spaces or tab indent)
  html = html.replace(/^ {2,}[\*\-\+] (.+)$/gim, '<li class="nested">$1</li>');
  html = html.replace(/^\t[\*\-\+] (.+)$/gim, '<li class="nested">$1</li>');
  html = html.replace(/^[\*\-\+] (.+)$/gim, '<li>$1</li>');
  
  // Lists - ordered
  html = html.replace(/^\d+\. (.+)$/gim, '<li>$1</li>');
  
  // Bold and italic
  html = html.replace(/\*\*(.*?)\*\*/gim, '<strong>$1</strong>');
  html = html.replace(/\*(.*?)\*/gim, '<em>$1</em>');
  
  // Links
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/gim, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  
  // Inline code
  html = html.replace(/`([^`]+)`/gim, '<code>$1</code>');
  
  // Line breaks
  const lines = html.split('\n');
  const processed = [];
  let inList = false;
  let inNestedList = false;
  
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    
    if (line.startsWith('<li class="nested">')) {
      if (!inNestedList) {
        if (!inList) {
          processed.push('<ul>');
          inList = true;
        }
        processed.push('<ul>');
        inNestedList = true;
      }
      processed.push(line);
    } else if (line.startsWith('<li>')) {
      if (inNestedList) {
        processed.push('</ul>');
        inNestedList = false;
      }
      if (!inList) {
        processed.push('<ul>');
        inList = true;
      }
      processed.push(line);
    } else {
      if (inNestedList) {
        processed.push('</ul>');
        inNestedList = false;
      }
      if (inList) {
        processed.push('</ul>');
        inList = false;
      }
      
      if (line === '') {
        processed.push('');
      } else if (line.startsWith('<h') || line.startsWith('<pre') || line.startsWith('<hr') || line.startsWith('<ul') || line.startsWith('</ul')) {
        processed.push(line);
      } else {
        processed.push(`<p>${line}</p>`);
      }
    }
  }
  
  if (inNestedList) processed.push('</ul>');
  if (inList) processed.push('</ul>');
  
  html = processed.join('\n');
  html = html.replace(/<p><\/p>/g, '');
  
  return html;
}

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function extractRecipeContent(markdown) {
  if (!markdown) return "";
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().startsWith("## ")) {
      return lines.slice(i).join("\n").trim();
    }
  }
  return markdown;
}

async function main() {
  const pad2 = (n) => String(n).padStart(2, "0");
  const imgFor = (n) => `/bags/coffee-bag-${pad2(n)}.png`;

  // ── Multi-user state ──────────────────────────────────────────────────
  let authSession = null;
  let currentUserProfile = null;  // logged-in user's profile
  let viewingUserId = null;       // whose canvas we're viewing
  let viewingProfile = null;      // profile of canvas owner
  let isOwner = false;            // logged-in user owns this canvas
  let loadGeneration = 0;         // race condition guard for reloads

  async function getProfileByUsername(username) {
    if (!hasSupabase) return null;
    const { data } = await supabase
      .from("profiles").select("id, username, display_name")
      .eq("username", username).single();
    return data;
  }
  async function getProfileByUserId(userId) {
    if (!hasSupabase) return null;
    const { data } = await supabase
      .from("profiles").select("id, username, display_name")
      .eq("id", userId).single();
    return data;
  }

  // Resolve auth (session + own profile) in the background so it can run in
  // parallel with the route profile lookup + coffees fetch below.
  const authPromise = (async () => {
    if (!hasSupabase) return { session: null, profile: null };
    const { data: { session } } = await supabase.auth.getSession();
    const profile = session ? await getProfileByUserId(session.user.id) : null;
    return { session, profile };
  })();

  // ── Routing ────────────────────────────────────────────────────────
  function getRouteUsername() {
    const match = window.location.pathname.match(/^\/([a-z0-9][a-z0-9_-]{1,28}[a-z0-9])(?:\/(\d+))?$/);
    return match ? match[1] : null;
  }

  function getRouteCoffeeNumber() {
    const match = window.location.pathname.match(/^\/([a-z0-9][a-z0-9_-]{1,28}[a-z0-9])\/(\d+)$/);
    return match ? parseInt(match[2], 10) : null;
  }

  // Resolve which canvas to show for the current URL. Used by back/forward
  // navigation, where auth (authSession / currentUserProfile) is already known.
  async function resolveRoute() {
    const routeUsername = getRouteUsername();
    if (routeUsername) {
      const profile = await getProfileByUsername(routeUsername);
      if (!profile) return { found: false, username: routeUsername };
      viewingProfile = profile;
      viewingUserId = profile.id;
    } else if (authSession && currentUserProfile) {
      viewingProfile = currentUserProfile;
      viewingUserId = currentUserProfile.id;
      history.pushState({}, '', `/${currentUserProfile.username}`);
    } else {
      return { found: false, landing: true };
    }
    isOwner = authSession?.user?.id === viewingUserId;
    return { found: true };
  }

  async function loadCoffeesForUser(userId) {
    let { data: rows, error } = await supabase
      .from("coffees").select("*")
      .eq("user_id", userId)
      .is("deleted_at", null)
      .order("number");
    if (error) {
      ({ data: rows, error } = await supabase
        .from("coffees").select("*")
        .eq("user_id", userId)
        .order("number"));
    }
    if (!error && rows?.length) {
      return rows.map((r) => ({
        id: r.id, number: r.number, name: r.name, rating: r.rating,
        tags: r.tags || [], img: r.img_url || "",
        img_width: r.img_width || null, img_height: r.img_height || null,
        roaster: r.roaster || "", origin: r.origin || "",
        process: r.process || "", notes: r.notes || [],
        brew: r.brew || "", brewer: r.brewer || [],
        grinder: r.grinder || [], recipe_body: r.recipe_body || "",
      }));
    }
    return [];
  }

  // ── Resolve route + auth + data, overlapping network round-trips ────
  let routeResult;
  let rawData = [];
  let fromSupabase = false;
  const routeUsername = getRouteUsername();

  if (routeUsername && hasSupabase) {
    // The route profile lookup → coffees fetch is one dependent chain; run it
    // in parallel with auth resolution so they don't serialize.
    const dataPromise = (async () => {
      const profile = await getProfileByUsername(routeUsername);
      if (!profile) return { profile: null, coffees: [] };
      return { profile, coffees: await loadCoffeesForUser(profile.id) };
    })();
    const [{ session, profile: myProfile }, { profile, coffees }] =
      await Promise.all([authPromise, dataPromise]);
    authSession = session;
    currentUserProfile = myProfile;
    if (!profile) {
      routeResult = { found: false, username: routeUsername };
    } else {
      viewingProfile = profile;
      viewingUserId = profile.id;
      isOwner = session?.user?.id === viewingUserId;
      rawData = coffees;
      fromSupabase = true;
      routeResult = { found: true };
    }
  } else if (hasSupabase) {
    // No username in the URL — resolve the canvas from the auth session.
    const { session, profile: myProfile } = await authPromise;
    authSession = session;
    currentUserProfile = myProfile;
    if (session && myProfile) {
      viewingProfile = myProfile;
      viewingUserId = myProfile.id;
      isOwner = true;
      history.pushState({}, '', `/${myProfile.username}`);
      rawData = await loadCoffeesForUser(myProfile.id);
      fromSupabase = true;
      routeResult = { found: true };
    } else {
      // Landing background: load featured user's coffees
      const featured = await getProfileByUsername("toppbrocales");
      if (featured) {
        viewingProfile = featured;
        viewingUserId = featured.id;
        rawData = await loadCoffeesForUser(featured.id);
        fromSupabase = true;
      }
      routeResult = { found: false, landing: true };
    }
  } else {
    // Static demo data for dev mode (no Supabase)
    const res = await fetch("/data/coffee.json", { cache: "default" });
    rawData = await res.json();
    routeResult = { found: false, landing: true };
  }

  // Loading indicator
  const loadingEl = document.createElement("div");
  loadingEl.className = "canvas-loading";
  loadingEl.innerHTML = '<div class="canvas-loading-spinner"></div>';
  document.body.appendChild(loadingEl);

  // Create canvas
  const canvas = document.createElement("canvas");
  canvas.id = "stage";
  document.body.appendChild(canvas);
  const ctx = canvas.getContext("2d");

  // High-DPI support
  let dpr = window.devicePixelRatio || 1;
  let canvasWidth = window.innerWidth;
  let canvasHeight = window.innerHeight;

  function resizeCanvas() {
    dpr = window.devicePixelRatio || 1;
    canvasWidth = window.innerWidth;
    canvasHeight = window.innerHeight;
    canvas.width = canvasWidth * dpr;
    canvas.height = canvasHeight * dpr;
    canvas.style.width = canvasWidth + "px";
    canvas.style.height = canvasHeight + "px";
    ctx.scale(dpr, dpr);
  }
  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);

  // ── Landing page (shown when not logged in and no username in URL) ──
  const landingPage = document.createElement("div");
  landingPage.className = "landing-page";
  landingPage.innerHTML = `
    <div class="landing-content">
      <h1 class="landing-title">Brewist</h1>
      <p class="landing-subtitle">Your personal canvas of coffee recipes</p>
      <div class="landing-card">
        <h2 class="landing-card-title" id="landingAuthTitle">Sign up</h2>
        <div class="auth-oauth-buttons">
          <button type="button" class="auth-oauth-btn landing-oauth-btn" data-provider="google">
            <svg width="18" height="18" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59a14.5 14.5 0 010-9.18l-7.98-6.19a24.08 24.08 0 000 21.56l7.98-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>
            Continue with Google
          </button>
        </div>
        <div class="auth-divider"><span>or</span></div>
        <form class="auth-form" id="landingAuthForm" novalidate>
          <input type="text" name="username" placeholder="Username" class="auth-input auth-username-input"
                 pattern="[a-z0-9][a-z0-9_\\-]{1,28}[a-z0-9]" autocomplete="username"
                 autocapitalize="none" autocorrect="off" spellcheck="false" />
          <input type="email" name="email" placeholder="Email" class="auth-input" autocomplete="username" />
          <input type="password" name="password" placeholder="Password" class="auth-input" autocomplete="new-password" />
          <button type="submit" class="auth-submit" id="landingAuthSubmitBtn">Sign up</button>
        </form>
        <p class="auth-legal">By continuing you agree to our <a href="/privacy.html" target="_blank" rel="noopener">Privacy Policy</a>.</p>
        <p class="auth-toggle">
          <span id="landingToggleText">Already have an account?</span>
          <a href="#" id="landingToggleLink">Log in</a>
        </p>
        <p class="auth-error" id="landingAuthError"></p>
      </div>
    </div>
  `;
  document.body.appendChild(landingPage);

  const isLanding = routeResult.landing === true;
  const isNotFound = !routeResult.found && !routeResult.landing;
  if (isLanding) {
    // Show grid behind landing overlay (canvas stays visible)
    landingPage.style.display = "flex";
    loadingEl.style.display = "none";
  } else if (isNotFound) {
    canvas.style.display = "none";
    landingPage.style.display = "none";
    const notFoundOverlay = document.createElement("div");
    notFoundOverlay.className = "no-match-overlay";
    notFoundOverlay.style.display = "flex";
    notFoundOverlay.innerHTML = `
      <div style="text-align:center;display:flex;flex-direction:column;align-items:center;gap:16px;">
        <p class="no-match-text">No account found for @${routeResult.username}</p>
        <button class="no-match-show-all-btn" type="button" onclick="window.location.href='/'">Go to home page</button>
      </div>
    `;
    document.body.appendChild(notFoundOverlay);
  } else {
    landingPage.style.display = "none";
  }

  // Tile dimensions - 10 columns makes bags ~25% smaller
  const TILE_WIDTH = 2400;
  let TILE_HEIGHT = 4000; // Will be calculated after layout
  const GUTTER = 60;
  const COLS = 10;

  // Camera position
  let camX = 0;
  let camY = 0;
  let targetCamX = 0;
  let targetCamY = 0;

  // Drag state
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  let movedDuringDrag = false;
  let dragStartX = 0;
  let dragStartY = 0;

  // Velocity for momentum
  let velocityX = 0;
  let velocityY = 0;
  let lastMoveTime = 0;

  // Hover state for zoom effect
  let hoveredItem = null;
  let lastHoveredItem = null; // Keep track for smooth zoom out
  let hoverScale = 1;
  const HOVER_SCALE_TARGET = 1.04;
  const HOVER_SCALE_SPEED = 0.12;

  // Search state
  let searchQuery = "";
  let isSearching = false;
  let searchTransitionAlpha = 1; // For fade transition
  let filteredBaseItems = []; // Will be set to baseItems after initialization

  // Filter state: { type: [], brewer: [], grinder: [], rating: [], tastingNotes: [] }
  let activeFilters = { type: [], brewer: [], grinder: [], rating: [], tastingNotes: [] };
  let noMatchFound = false;

  // Items setup - use actual image dimensions (no resizing)
  let baseItems = rawData.map((d) => {
    const number = Number(d.number);
    return {
      ...d,
      number,
      img: d.img || (fromSupabase ? "" : imgFor(number)),
    };
  });

  // Fetch recipe metadata (only when using static files)
  if (!fromSupabase) {
    const recipeMetadata = new Map();
    const recipeFetchPromises = baseItems.map(async (item) => {
      try {
        const res = await fetch(`/recipes/coffee-${pad2(item.number)}.md`, { cache: "default" });
        const md = await res.text();
        const meta = { brewer: [], grinder: [], notes: [] };
        const lines = md.split("\n");
        let inTastingNotes = false;
        for (const line of lines) {
          const lower = line.toLowerCase();
          if (lower.startsWith("brewer: ")) {
            meta.brewer = line.substring(line.indexOf(":") + 1).split(",").map((s) => s.trim()).filter(Boolean);
          } else if (lower.startsWith("grinder: ")) {
            meta.grinder = line.substring(line.indexOf(":") + 1).split(",").map((s) => s.trim()).filter(Boolean);
          } else if (line.trim().toLowerCase() === "### tasting notes") {
            inTastingNotes = true;
          } else if (inTastingNotes && /^[-*]\s+/.test(line)) {
            meta.notes.push(line.replace(/^[-*]\s+/, "").trim());
          } else if (inTastingNotes && line.startsWith("#")) {
            inTastingNotes = false;
          }
        }
        recipeMetadata.set(item.number, meta);
      } catch (_) {}
    });
    await Promise.all(recipeFetchPromises);
    baseItems.forEach((item) => {
      const meta = recipeMetadata.get(item.number);
      if (meta) {
        item.brewer = meta.brewer;
        item.grinder = meta.grinder;
        item.notes = item.notes?.length ? item.notes : meta.notes;
      }
    });
  }

  // Initialize filteredBaseItems with all items
  filteredBaseItems = baseItems;

  // Create duplicated items for tile (mutable for search)
  let duplicatedItems = [];
  const duplicateCount = 3;
  
  function createDuplicatedItems(items) {
    const result = [];
    // Adjust duplicate count based on result size for better coverage
    const count = items.length <= 2 ? 10 : items.length <= 5 ? 6 : duplicateCount;
    for (let i = 0; i < count; i++) {
      items.forEach((item) => {
        result.push({
          ...item,
          _duplicateId: i,
        });
      });
    }
    // Shuffle
    for (let i = result.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  }
  
  duplicatedItems = createDuplicatedItems(baseItems);
  const baseItemMap = new Map(baseItems.map(b => [b.number, b]));

  // Preload images and get their dimensions
  const imageCache = new Map();
  const imageDimensions = new Map();
  
  // Fixed size for items without an image (matches placeholder bag aspect ratio 728×1125)
  const PLACEHOLDER_W = 200;
  const PLACEHOLDER_H = Math.round(200 * 1125 / 728);

  // Placeholder bag image variants (order = color cycling by item number)
  const BAG_VARIANTS = [
    { src: "/placeholder-bags/bag-blue.webp",   text: "#115673" },
    { src: "/placeholder-bags/bag-green.webp",  text: "#376016" },
    { src: "/placeholder-bags/bag-orange.webp", text: "#714d17" },
    { src: "/placeholder-bags/bag-pink.webp",   text: "#8b2b1e" },
    { src: "/placeholder-bags/bag-red.webp",    text: "#9f5147" },
  ];

  // Preload all 5 placeholder bag images. Don't block first paint on these —
  // drawBrewistBag falls back to a solid fill until each image lands, and the
  // render loop picks them up as soon as they populate the map.
  const placeholderBagImages = new Map();
  BAG_VARIANTS.forEach((v, i) => {
    const img = new Image();
    img.onload = () => { placeholderBagImages.set(i, img); };
    img.src = v.src;
  });

  // ─── Placeholder bag drawing ──────────────────────────────────────────────

  function drawBrewistBag(ctx, bx, by, bw, bh, variantIndex, name) {
    const bagImg = placeholderBagImages.get(variantIndex);
    const col = BAG_VARIANTS[variantIndex];

    // Draw bag image scaled to fit, clipped to rounded rect
    const cr = Math.min(Math.round(bw * 0.06), 10);
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, cr);
    ctx.clip();

    if (bagImg) {
      ctx.drawImage(bagImg, bx, by, bw, bh);
    } else {
      // Fallback solid fill while image loads
      ctx.fillStyle = "#d4d0c8";
      ctx.fillRect(bx, by, bw, bh);
    }
    ctx.restore();

    // Coffee name text overlay in the white label area
    // Label occupies bh*0.449 to bh*0.937 (measured from PNG pixel data)
    if (name) {
      const labelMarginX = bw * 0.08;
      const labelTop = by + bh * 0.449;
      const labelBot = by + bh * 0.937;
      const labelW = bw - labelMarginX * 2;
      const labelH = labelBot - labelTop;
      const padX = labelW * 0.10;
      const padY = labelH * 0.12;
      const maxLineW = labelW - padX * 2;
      const fontSize = Math.max(9, Math.round(labelW * 0.10));

      ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillStyle = col.text;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      const words = name.split(" ");
      const rawLines = [];
      let line = "";
      for (const word of words) {
        const test = line ? line + " " + word : word;
        if (ctx.measureText(test).width > maxLineW && line) {
          rawLines.push(line);
          line = word;
        } else {
          line = test;
        }
      }
      if (line) rawLines.push(line);

      // Cap at 6 lines, add ellipsis if truncated
      let displayLines = rawLines.slice(0, 6);
      if (rawLines.length > 6) {
        let last = displayLines[5];
        while (last.length > 0 && ctx.measureText(last + "…").width > maxLineW) {
          last = last.slice(0, -1).trimEnd();
        }
        displayLines[5] = last + "…";
      }

      const lineH = fontSize * 1.45;
      const totalTextH = displayLines.length * lineH;
      const textAreaH = labelH - padY * 2;
      const startY = labelTop + padY + (textAreaH - totalTextH) / 2 + lineH / 2;
      displayLines.forEach((l, i) => {
        ctx.fillText(l, bx + bw / 2, startY + i * lineH);
      });
      ctx.textAlign = "start";
    }
  }

  // ─────────────────────────────────────────────────────────────────────────

  // Draw an image into a slot preserving its aspect ratio (contain-fit).
  // Safety net: with full dimension preload the slot should already match, but a
  // letterbox is far less ugly than a squish if it ever doesn't.
  function drawImageContain(img, x, y, w, h) {
    const slotAR = h / w;
    const imgAR = img.height / img.width;
    let dW = w, dH = h, dX = x, dY = y;
    if (imgAR > slotAR) {
      dW = h / imgAR;
      dX = x + (w - dW) / 2;
    } else if (imgAR < slotAR) {
      dH = w * imgAR;
      dY = y + (h - dH) / 2;
    }
    ctx.drawImage(img, dX, dY, dW, dH);
  }

  async function loadImageToCache(itemNumber, src) {
    if (!src) {
      // No image — give it placeholder dimensions so it appears in the layout
      imageDimensions.set(itemNumber, {
        width: PLACEHOLDER_W,
        height: PLACEHOLDER_H,
        aspectRatio: PLACEHOLDER_H / PLACEHOLDER_W,
      });
      return;
    }
    try {
      const resp = await fetch(src);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const bitmap = await createImageBitmap(blob);
      imageCache.set(itemNumber, bitmap);
      imageDimensions.set(itemNumber, {
        width: bitmap.width,
        height: bitmap.height,
        aspectRatio: bitmap.height / bitmap.width,
      });
    } catch {
      // Fallback to Image element if fetch/createImageBitmap fails (e.g. CORS)
      await new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          imageCache.set(itemNumber, img);
          imageDimensions.set(itemNumber, {
            width: img.naturalWidth,
            height: img.naturalHeight,
            aspectRatio: img.naturalHeight / img.naturalWidth,
          });
          resolve();
        };
        img.onerror = () => {
          // Image failed to load — use placeholder dimensions so it still appears
          imageDimensions.set(itemNumber, {
            width: PLACEHOLDER_W,
            height: PLACEHOLDER_H,
            aspectRatio: PLACEHOLDER_H / PLACEHOLDER_W,
          });
          resolve();
        };
        img.src = src;
      });
    }
  }

  const imageLoadingSet = new Set();

  // Seed dimensions for every item so layout can proceed. Prefer the dims stored on the
  // recipe record (img_width / img_height) — this lets off-screen bags get correctly-shaped
  // slots without downloading the image, which avoids squishing on initial render and
  // keeps Supabase Storage egress proportional to what's actually on screen.
  baseItems.forEach((item) => {
    const w = item.img_width && item.img_height ? item.img_width : PLACEHOLDER_W;
    const h = item.img_width && item.img_height ? item.img_height : PLACEHOLDER_H;
    imageDimensions.set(item.number, { width: w, height: h, aspectRatio: h / w });
  });

  // Create masonry layout for a tile using actual image sizes
  // Store column ending heights for seamless tiling
  let columnEndHeights = [];
  
  function createTileLayout() {
    const sidePadding = 30;
    const colWidth = (TILE_WIDTH - sidePadding * 2 - GUTTER * (COLS - 1)) / COLS;
    
    // Start columns at 0
    const colHeights = Array(COLS).fill(0);
    // Track last bag number in each column to prevent consecutive duplicates
    const lastBagInCol = Array(COLS).fill(-1);
    // Track items placed for horizontal adjacency checking
    const placedItems = [];

    const tileItems = [];

    duplicatedItems.forEach((item) => {
      // Get dimensions first to know item height
      const dims = imageDimensions.get(item.number);
      if (!dims) return;
      
      const scale = colWidth / dims.width;
      const w = colWidth;
      const h = dims.height * scale;
      
      // Find best column: shortest that doesn't have same bag as last item
      // and doesn't have same bag at similar Y in adjacent columns
      let bestCol = -1;
      let bestHeight = Infinity;
      
      for (let c = 0; c < COLS; c++) {
        // Skip if same bag was just placed in this column
        if (lastBagInCol[c] === item.number) continue;
        
        // Check adjacent columns for same bag at similar Y position
        const y = colHeights[c];
        let hasAdjacentDupe = false;
        
        // Check left neighbor
        if (c > 0) {
          const leftItems = placedItems.filter(p => p.col === c - 1);
          for (const p of leftItems) {
            // Check if Y positions overlap
            if (p.number === item.number && 
                Math.abs(p.y - y) < Math.max(p.height, h) * 1.5) {
              hasAdjacentDupe = true;
              break;
            }
          }
        }
        
        // Check right neighbor
        if (!hasAdjacentDupe && c < COLS - 1) {
          const rightItems = placedItems.filter(p => p.col === c + 1);
          for (const p of rightItems) {
            if (p.number === item.number && 
                Math.abs(p.y - y) < Math.max(p.height, h) * 1.5) {
              hasAdjacentDupe = true;
              break;
            }
          }
        }
        
        if (hasAdjacentDupe) continue;
        
        // This column is valid, check if it's the shortest
        if (colHeights[c] < bestHeight) {
          bestHeight = colHeights[c];
          bestCol = c;
        }
      }
      
      // Fallback: if no valid column found, use shortest column anyway
      if (bestCol === -1) {
        bestCol = 0;
        for (let c = 1; c < COLS; c++) {
          if (colHeights[c] < colHeights[bestCol]) {
            bestCol = c;
          }
        }
      }
      
      const x = sidePadding + bestCol * (colWidth + GUTTER);
      const y = colHeights[bestCol];

      const placedItem = {
        ...item,
        x,
        y,
        width: w,
        height: h,
        col: bestCol,
      };
      
      tileItems.push(placedItem);
      placedItems.push(placedItem);
      lastBagInCol[bestCol] = item.number;
      colHeights[bestCol] += h + GUTTER;
    });

    // Store where each column ends
    columnEndHeights = [...colHeights];
    const maxHeight = Math.max(...colHeights);
    
    // For seamless tiling: each column starts offset by (maxHeight - its end height)
    // This is the "start offset" for items in subsequent tiles
    TILE_HEIGHT = maxHeight;

    return tileItems;
  }

  let tileItems = createTileLayout();

  // Center camera on a featured bag (first bag in middle column)
  function centerOnFirstBag() {
    const middleCol = Math.floor(COLS / 2);
    const centerBag = tileItems.find(item => item.col === middleCol) || tileItems[0];
    if (centerBag) {
      camX = centerBag.x + centerBag.width / 2 - canvasWidth / 2;
      camY = centerBag.y + centerBag.height / 2 - canvasHeight / 2;
      targetCamX = camX;
      targetCamY = camY;
    }
  }
  centerOnFirstBag();

  // Load images for the initially visible viewport, then rebuild layout with real dimensions.
  // Off-screen bags use dimensions seeded from the recipe record (img_width/img_height) so
  // their slots match their true aspect ratio without an image fetch.
  {
    const viewLeft = camX - 200;
    const viewRight = camX + canvasWidth + 200;
    const viewTop = camY - 200;
    const viewBottom = camY + canvasHeight + 200;

    const initialNumbers = new Set();
    for (let col = 0; col < COLS; col++) {
      const colItems = tileItems.filter(item => item.col === col);
      if (!colItems.length) continue;
      const colHeight = columnEndHeights[col];
      const startTileY = Math.floor(viewTop / colHeight) - 1;
      const endTileY = Math.ceil(viewBottom / colHeight) + 1;
      for (let ty = startTileY; ty <= endTileY; ty++) {
        colItems.forEach(item => {
          const worldY = item.y + ty * colHeight;
          if (worldY + item.height < viewTop || worldY > viewBottom) return;
          const startTileX = Math.floor(viewLeft / TILE_WIDTH) - 1;
          const endTileX = Math.ceil(viewRight / TILE_WIDTH) + 1;
          for (let tx = startTileX; tx <= endTileX; tx++) {
            const worldX = item.x + tx * TILE_WIDTH;
            if (worldX + item.width < viewLeft || worldX > viewRight) continue;
            initialNumbers.add(item.number);
          }
        });
      }
    }

    await Promise.all([...initialNumbers].map(num => {
      const baseItem = baseItemMap.get(num);
      if (baseItem?.img) {
        imageLoadingSet.add(num);
        return loadImageToCache(num, baseItem.img).then(() => imageLoadingSet.delete(num));
      }
      return Promise.resolve();
    }));

    tileItems = createTileLayout();
    centerOnFirstBag();
  }

  loadingEl.classList.add("canvas-loading--hidden");

  // Rebuild layout for search and filter results
  function rebuildLayoutForSearch(query) {
    // Start transition
    searchTransitionAlpha = 0;

    // First apply filters to get filter-matched set
    let items = baseItems;
    const hasFilters = Object.values(activeFilters).some((arr) => arr.length > 0);
    if (hasFilters) {
      items = baseItems.filter((item) => {
        if (activeFilters.type.length && !activeFilters.type.some((t) => (item.tags || []).includes(t))) return false;
        if (activeFilters.rating.length && !activeFilters.rating.includes(String(item.rating))) return false;
        if (activeFilters.brewer.length && !activeFilters.brewer.some((b) => (item.brewer || []).includes(b))) return false;
        if (activeFilters.grinder.length && !activeFilters.grinder.some((g) => (item.grinder || []).includes(g))) return false;
        if (activeFilters.tastingNotes.length && !activeFilters.tastingNotes.some((n) => (item.notes || []).includes(n))) return false;
        return true;
      });
    }

    // Then apply search within filter results
    if (query.trim() !== "") {
      const lowerQuery = query.toLowerCase();
      items = items.filter((item) => {
        const name = (item.name || "").toLowerCase();
        const tagsMatch = Array.isArray(item.tags) ? item.tags.some((tag) => tag.toLowerCase().includes(lowerQuery)) : false;
        const numberMatch = String(item.number).includes(lowerQuery);
        const notesMatch = Array.isArray(item.notes) ? item.notes.some((n) => n.toLowerCase().includes(lowerQuery)) : false;
        return name.includes(lowerQuery) || tagsMatch || numberMatch || notesMatch;
      });
    }

    filteredBaseItems = items;
    noMatchFound = items.length === 0 && (query.trim() !== "" || hasFilters);

    const noMatchEl = document.querySelector(".no-match-overlay");
    if (noMatchEl) noMatchEl.style.display = noMatchFound ? "flex" : "none";

    duplicatedItems = createDuplicatedItems(filteredBaseItems);
    tileItems = createTileLayout();
    centerOnFirstBag();
    hoveredItem = null;
    lastHoveredItem = null;
  }

  // Render paused flag (for modal)
  let renderPaused = false;

  // Render function
  function render() {
    if (renderPaused) {
      requestAnimationFrame(render);
      return;
    }

    // Clear canvas
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(dpr, dpr);
    ctx.fillStyle = "#F6F0E6";
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);

    // Apply momentum when not dragging
    if (!dragging) {
      velocityX *= 0.95;
      velocityY *= 0.95;
      
      if (Math.abs(velocityX) > 0.1 || Math.abs(velocityY) > 0.1) {
        camX += velocityX;
        camY += velocityY;
        targetCamX = camX;
        targetCamY = camY;
      }
    }

    // Smooth camera interpolation
    const lerpFactor = 0.15;
    camX += (targetCamX - camX) * lerpFactor;
    camY += (targetCamY - camY) * lerpFactor;

    // Calculate visible tile range - render tiles in all directions
    const tileX = Math.floor(camX / TILE_WIDTH);
    const tileY = Math.floor(camY / TILE_HEIGHT);
    
    // Calculate how many tiles are needed to cover the screen
    const tilesNeededX = Math.ceil(canvasWidth / TILE_WIDTH) + 2;
    const tilesNeededY = Math.ceil(canvasHeight / TILE_HEIGHT) + 2;

    // Draw items using continuous column positioning (seamless infinite scroll)
    // Instead of tiling, we calculate each item's position in a continuous column
    
    // Calculate view bounds in world space
    const viewLeft = camX - 200;
    const viewRight = camX + canvasWidth + 200;
    const viewTop = camY - 200;
    const viewBottom = camY + canvasHeight + 200;
    
    // For each column, calculate which items are visible
    for (let col = 0; col < COLS; col++) {
      const colItems = tileItems.filter(item => item.col === col);
      if (colItems.length === 0) continue;
      
      // Column height (for one set of items)
      const colHeight = columnEndHeights[col];
      
      // Calculate which tile rows this column needs to render
      const startTileY = Math.floor(viewTop / colHeight) - 1;
      const endTileY = Math.ceil(viewBottom / colHeight) + 1;
      
      for (let ty = startTileY; ty <= endTileY; ty++) {
        colItems.forEach((item) => {
          // Calculate position using this column's height for tiling
          const worldY = item.y + ty * colHeight;
          
          // Skip if out of vertical view
          if (worldY + item.height < viewTop || worldY > viewBottom) return;
          
          // Horizontal tiling
          const startTileX = Math.floor(viewLeft / TILE_WIDTH) - 1;
          const endTileX = Math.ceil(viewRight / TILE_WIDTH) + 1;
          
          for (let tx = startTileX; tx <= endTileX; tx++) {
            const worldX = item.x + tx * TILE_WIDTH;
            
            // Skip if out of horizontal view
            if (worldX + item.width < viewLeft || worldX > viewRight) continue;
            
            const screenX = worldX - camX;
            const screenY = worldY - camY;
            
            const img = imageCache.get(item.number);

            // Lazy-load image if visible but not yet cached
            if (!img && !imageLoadingSet.has(item.number)) {
              const baseItem = baseItemMap.get(item.number);
              if (baseItem?.img) {
                imageLoadingSet.add(item.number);
                loadImageToCache(item.number, baseItem.img).then(() => {
                  imageLoadingSet.delete(item.number);
                });
              }
            }

            // Apply transition alpha for search results fade-in
            const shouldShowPlaceholder = searchTransitionAlpha < 0.3;
            
            if (shouldShowPlaceholder) {
              // Draw placeholder rectangle during transition
              ctx.globalAlpha = 1 - searchTransitionAlpha;
              ctx.fillStyle = "#E8E0D4";
              ctx.beginPath();
              ctx.roundRect(screenX, screenY, item.width, item.height, 12);
              ctx.fill();
              ctx.globalAlpha = 1;
            }
            
            if (img) {
              // Check if this is the hovered or last-hovered item (for smooth zoom out)
              const activeHover = hoveredItem || lastHoveredItem;
              const isHovered = activeHover && 
                activeHover.number === item.number && 
                Math.abs(screenX - (activeHover.screenX || 0)) < 5 &&
                Math.abs(screenY - (activeHover.screenY || 0)) < 5;
              
              // Apply search transition fade
              ctx.globalAlpha = searchTransitionAlpha;
              
              if (isHovered && hoverScale > 1.001) {
                const scale = hoverScale;
                const scaledW = item.width * scale;
                const scaledH = item.height * scale;
                const offsetX = (scaledW - item.width) / 2;
                const offsetY = (scaledH - item.height) / 2;
                drawImageContain(img, screenX - offsetX, screenY - offsetY, scaledW, scaledH);
              } else {
                drawImageContain(img, screenX, screenY, item.width, item.height);
              }
              
              ctx.globalAlpha = 1;
            } else {
              // Draw placeholder coffee bag
              const variantIndex = item.number % BAG_VARIANTS.length;
              drawBrewistBag(ctx, screenX, screenY, item.width, item.height, variantIndex, item.name);
            }
          }
        });
      }
    }
    
    // Animate hover scale
    if (hoveredItem) {
      lastHoveredItem = hoveredItem;
      hoverScale += (HOVER_SCALE_TARGET - hoverScale) * HOVER_SCALE_SPEED;
    } else {
      hoverScale += (1 - hoverScale) * HOVER_SCALE_SPEED;
      // Clear lastHoveredItem once scale is back to normal
      if (hoverScale < 1.001) {
        lastHoveredItem = null;
      }
    }
    
    // Animate search transition fade-in
    if (searchTransitionAlpha < 1) {
      searchTransitionAlpha += 0.08;
      if (searchTransitionAlpha > 1) searchTransitionAlpha = 1;
    }

    requestAnimationFrame(render);
  }

  // Start render loop
  requestAnimationFrame(render);

  // Hit testing - find item at screen position
  function hitTest(clickX, clickY) {
    const worldX = clickX + camX;
    const worldY = clickY + camY;
    
    // Check each column with its own tiling height
    for (let col = COLS - 1; col >= 0; col--) {
      const colItems = tileItems.filter(item => item.col === col);
      const colHeight = columnEndHeights[col];
      
      // Find which tile row in this column
      const tileY = Math.floor(worldY / colHeight);
      const localY = worldY - tileY * colHeight;
      
      // Find which tile col horizontally
      const tileX = Math.floor(worldX / TILE_WIDTH);
      const localX = worldX - tileX * TILE_WIDTH;
      
      // Check items in this column (reverse order for z-index)
      for (let i = colItems.length - 1; i >= 0; i--) {
        const item = colItems[i];
        
        if (
          localX >= item.x &&
          localX <= item.x + item.width &&
          localY >= item.y &&
          localY <= item.y + item.height
        ) {
          return item;
        }
      }
    }
    return null;
  }

  // Touch/Mouse handling
  let touchId = null;
  let tapStartX = 0;
  let tapStartY = 0;
  let tapStartTime = 0;

  // Touch events
  canvas.addEventListener("touchstart", (e) => {
    if (touchId !== null) return;
    
    const touch = e.touches[0];
    touchId = touch.identifier;
    dragging = true;
    movedDuringDrag = false;
    lastX = touch.clientX;
    lastY = touch.clientY;
    tapStartX = touch.clientX;
    tapStartY = touch.clientY;
    tapStartTime = Date.now();
    velocityX = 0;
    velocityY = 0;
    lastMoveTime = Date.now();
  }, { passive: true });

  canvas.addEventListener("touchmove", (e) => {
    if (touchId === null) return;

    let touch = null;
    for (let i = 0; i < e.touches.length; i++) {
      if (e.touches[i].identifier === touchId) {
        touch = e.touches[i];
        break;
      }
    }
    if (!touch) return;

    e.preventDefault();

    const dx = touch.clientX - lastX;
    const dy = touch.clientY - lastY;
    const now = Date.now();
    const dt = now - lastMoveTime;

    if (Math.abs(dx) + Math.abs(dy) > 3) {
      movedDuringDrag = true;
    }

    // Update camera
    camX -= dx;
    camY -= dy;
    targetCamX = camX;
    targetCamY = camY;

    // Calculate velocity for momentum
    if (dt > 0) {
      velocityX = -dx * (16 / dt); // Normalize to ~60fps
      velocityY = -dy * (16 / dt);
    }

    lastX = touch.clientX;
    lastY = touch.clientY;
    lastMoveTime = now;
  }, { passive: false });

  canvas.addEventListener("touchend", (e) => {
    let found = false;
    for (let i = 0; i < e.touches.length; i++) {
      if (e.touches[i].identifier === touchId) {
        found = true;
        break;
      }
    }
    if (found) return;

    // Check for tap
    const touch = e.changedTouches[0];
    const dx = Math.abs(touch.clientX - tapStartX);
    const dy = Math.abs(touch.clientY - tapStartY);
    const timeDiff = Date.now() - tapStartTime;

    if (timeDiff < 300 && dx + dy < 15 && !movedDuringDrag) {
      const item = hitTest(touch.clientX, touch.clientY);
      if (item) {
        openModal(item);
      }
    }

    touchId = null;
    dragging = false;
    movedDuringDrag = false;
  }, { passive: true });

  canvas.addEventListener("touchcancel", () => {
    touchId = null;
    dragging = false;
    velocityX = 0;
    velocityY = 0;
  }, { passive: true });

  // Mouse events (desktop)
  canvas.addEventListener("mousedown", (e) => {
    dragging = true;
    movedDuringDrag = false;
    lastX = e.clientX;
    lastY = e.clientY;
    tapStartX = e.clientX;
    tapStartY = e.clientY;
    tapStartTime = Date.now();
    velocityX = 0;
    velocityY = 0;
    lastMoveTime = Date.now();
    canvas.style.cursor = "grabbing";
  });

  canvas.addEventListener("mousemove", (e) => {
    // Update cursor and hover state
    if (!dragging) {
      const item = hitTest(e.clientX, e.clientY);
      canvas.style.cursor = item ? "pointer" : "grab";
      
      // Track hovered item for zoom effect
      if (item) {
        // Calculate screen position of hovered item
        const colHeight = columnEndHeights[item.col];
        const tileY = Math.floor((e.clientY + camY) / colHeight);
        const tileX = Math.floor((e.clientX + camX) / TILE_WIDTH);
        hoveredItem = {
          ...item,
          screenX: item.x + tileX * TILE_WIDTH - camX,
          screenY: item.y + tileY * colHeight - camY
        };
      } else {
        hoveredItem = null;
      }
      return;
    }
    
    // Clear hover when dragging
    hoveredItem = null;

    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    const now = Date.now();
    const dt = now - lastMoveTime;

    if (Math.abs(dx) + Math.abs(dy) > 3) {
      movedDuringDrag = true;
    }

    camX -= dx;
    camY -= dy;
    targetCamX = camX;
    targetCamY = camY;

    if (dt > 0) {
      velocityX = -dx * (16 / dt);
      velocityY = -dy * (16 / dt);
    }

    lastX = e.clientX;
    lastY = e.clientY;
    lastMoveTime = now;
  });

  canvas.addEventListener("mouseup", (e) => {
    if (!dragging) return;

    const dx = Math.abs(e.clientX - tapStartX);
    const dy = Math.abs(e.clientY - tapStartY);
    const timeDiff = Date.now() - tapStartTime;

    if (timeDiff < 300 && dx + dy < 10 && !movedDuringDrag) {
      const item = hitTest(e.clientX, e.clientY);
      if (item) {
        openModal(item);
      }
    }

    dragging = false;
    movedDuringDrag = false;
    canvas.style.cursor = "grab";
  });

  canvas.addEventListener("mouseleave", () => {
    hoveredItem = null;
    if (dragging) {
      dragging = false;
      canvas.style.cursor = "grab";
    }
  });

  // Mouse wheel
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const deltaX = e.deltaX !== 0 ? e.deltaX : (e.shiftKey ? e.deltaY : 0);
    const deltaY = e.deltaY !== 0 && !e.shiftKey ? e.deltaY : 0;
    targetCamX += deltaX * 1.2;
    targetCamY += deltaY * 1.2;
  }, { passive: false });

  // Search bar + filter button (same combined width as before)
  const searchBar = document.createElement("div");
  searchBar.className = "search-bar";
  searchBar.innerHTML = `
    <div class="search-row">
      <div class="search-container">
        <svg class="search-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="11" cy="11" r="8"></circle>
          <path d="M21 21l-4.35-4.35"></path>
        </svg>
        <input type="text" class="search-input" placeholder="Search recipes..." />
        <button class="search-clear" style="display: none;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M18 6L6 18M6 6l12 12"></path>
          </svg>
        </button>
      </div>
      <button class="filter-btn" type="button" aria-label="Filter recipes">
        <span class="filter-dot"></span>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <line x1="4" y1="21" x2="4" y2="14"></line>
          <line x1="4" y1="10" x2="4" y2="3"></line>
          <line x1="12" y1="21" x2="12" y2="12"></line>
          <line x1="12" y1="8" x2="12" y2="3"></line>
          <line x1="20" y1="21" x2="20" y2="16"></line>
          <line x1="20" y1="12" x2="20" y2="3"></line>
          <line x1="1" y1="14" x2="7" y2="14"></line>
          <line x1="9" y1="8" x2="15" y2="8"></line>
          <line x1="17" y1="16" x2="23" y2="16"></line>
        </svg>
      </button>
    </div>
  `;
  document.body.appendChild(searchBar);
  if (isLanding || isNotFound) searchBar.style.display = "none";

  // No match overlay with Show all button
  const noMatchOverlay = document.createElement("div");
  noMatchOverlay.className = "no-match-overlay";
  noMatchOverlay.style.display = "none";
  noMatchOverlay.innerHTML = `
    <div class="no-match-content">
      <p class="no-match-text">No match found</p>
      <button class="no-match-show-all-btn" type="button">Show all</button>
    </div>
  `;
  document.body.appendChild(noMatchOverlay);

  // Empty canvas overlay — shown when the owner has no coffees yet
  const emptyCanvasOverlay = document.createElement("div");
  emptyCanvasOverlay.className = "no-match-overlay";
  emptyCanvasOverlay.style.display = "none";
  emptyCanvasOverlay.innerHTML = `
    <div class="no-match-content">
      <p class="no-match-text">Add your first recipe</p>
      <button class="no-match-show-all-btn" type="button">Add coffee</button>
    </div>
  `;
  document.body.appendChild(emptyCanvasOverlay);
  emptyCanvasOverlay.querySelector("button").addEventListener("click", () => openEditor(null));

  // Empty canvas overlay for visitors — shown when viewing someone else's empty grid
  const emptyVisitorOverlay = document.createElement("div");
  emptyVisitorOverlay.className = "no-match-overlay";
  emptyVisitorOverlay.style.display = "none";
  const visitorName = viewingProfile?.display_name || viewingProfile?.username || "This person";
  emptyVisitorOverlay.innerHTML = `
    <div class="no-match-content">
      <p class="no-match-emoji">☕️</p>
      <p class="no-match-text">Good things are brewing</p>
      <p class="no-match-subtext">${visitorName} hasn't added any recipes yet</p>
    </div>
  `;
  document.body.appendChild(emptyVisitorOverlay);

  // Show on initial load if canvas is empty
  if (baseItems.length === 0 && !isLanding && !isNotFound) {
    if (isOwner) {
      emptyCanvasOverlay.style.display = "flex";
    } else {
      emptyVisitorOverlay.style.display = "flex";
    }
  }

  // Progress nudge bar — owner-only, shown when they have 1–2 recipes
  const PROGRESS_GOAL = 3;
  const progressNudge = document.createElement("div");
  progressNudge.className = "progress-nudge";
  progressNudge.style.display = "none";
  progressNudge.innerHTML = `
    <span class="progress-nudge-dots"></span>
    <span class="progress-nudge-text"></span>
    <button type="button" class="progress-nudge-cta">Add</button>
    <button type="button" class="progress-nudge-dismiss" aria-label="Dismiss">&times;</button>
  `;
  document.body.appendChild(progressNudge);
  progressNudge.querySelector(".progress-nudge-cta").addEventListener("click", () => openEditor(null));
  progressNudge.querySelector(".progress-nudge-dismiss").addEventListener("click", () => {
    const key = progressNudgeKey();
    if (key) try { localStorage.setItem(key, "1"); } catch {}
    progressNudge.style.display = "none";
  });

  function progressNudgeKey() {
    const uid = authSession?.user?.id;
    return uid ? `brewist:nudge-dismissed:${uid}` : null;
  }

  function updateProgressNudge() {
    let count = baseItems.length;
    const key = progressNudgeKey();
    let dismissed = false;
    if (key) try { dismissed = localStorage.getItem(key) === "1"; } catch {}
    // Re-evaluate dynamically: landing page is showing, no auth session,
    // or viewing someone else's canvas → hide.
    const landingShown = landingPage && landingPage.style.display !== "none";
    const viewingOwnCanvas =
      !!authSession && !!currentUserProfile && viewingUserId === currentUserProfile.id;
    // ?nudge=N debug override: force render the nudge with N recipes remaining.
    const remainingOverride = parseInt(new URLSearchParams(location.search).get("nudge") || "", 10);
    const debugForce = Number.isFinite(remainingOverride) && remainingOverride >= 1 && remainingOverride < PROGRESS_GOAL;
    if (debugForce) count = PROGRESS_GOAL - remainingOverride;
    const shouldShow = debugForce || (
      !landingShown && !isNotFound && viewingOwnCanvas &&
      count > 0 && count < PROGRESS_GOAL && !dismissed
    );
    if (!shouldShow) { progressNudge.style.display = "none"; return; }
    const dotsEl = progressNudge.querySelector(".progress-nudge-dots");
    const textEl = progressNudge.querySelector(".progress-nudge-text");
    let dots = "";
    for (let i = 0; i < PROGRESS_GOAL; i++) dots += i < count ? "●" : "○";
    dotsEl.textContent = dots;
    const remaining = PROGRESS_GOAL - count;
    textEl.textContent = remaining === 1
      ? "Almost there. Add 1 more recipe."
      : `Add ${remaining} more recipes to fill your canvas.`;
    progressNudge.style.display = "flex";
  }
  // Expose so other update paths (reloadCanvasData, auth flips) can re-evaluate
  window.__brewistUpdateProgressNudge = updateProgressNudge;
  updateProgressNudge();

  noMatchOverlay.querySelector(".no-match-show-all-btn").addEventListener("click", () => {
    searchQuery = "";
    searchInput.value = "";
    searchClear.style.display = "none";
    Object.keys(activeFilters).forEach((k) => (activeFilters[k] = []));
    document.querySelectorAll(".filter-pill").forEach((p) => p.classList.remove("selected"));
    noMatchOverlay.style.display = "none";
    updateFilterDot();
    if (typeof updateFilterClearButton === "function") updateFilterClearButton();
    rebuildLayoutForSearch("");
  });
  
  const searchInput = searchBar.querySelector(".search-input");
  const searchClear = searchBar.querySelector(".search-clear");
  const filterBtn = searchBar.querySelector(".filter-btn");
  const filterDot = searchBar.querySelector(".filter-dot");

  function hasActiveFilters() {
    return Object.values(activeFilters).some((arr) => arr.length > 0);
  }

  function updateFilterDot() {
    filterDot.style.display = hasActiveFilters() ? "block" : "none";
  }

  function updateFilterClearButton() {
    const clearBtn = filterOverlay.querySelector(".filter-clear-btn");
    if (clearBtn) clearBtn.style.display = hasActiveFilters() ? "block" : "none";
  }
  
  let searchTimeout = null;
  
  searchInput.addEventListener("input", (e) => {
    const query = e.target.value;
    searchClear.style.display = query.length > 0 ? "flex" : "none";
    
    // Debounce search
    if (searchTimeout) clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => {
      searchQuery = query;
      rebuildLayoutForSearch(query);
    }, 200);
  });
  
  searchClear.addEventListener("click", () => {
    searchInput.value = "";
    searchClear.style.display = "none";
    searchQuery = "";
    rebuildLayoutForSearch("");
    searchInput.focus();
  });
  
  // Prevent drag events from interfering with search and filter
  searchBar.addEventListener("mousedown", (e) => e.stopPropagation());
  searchBar.addEventListener("touchstart", (e) => e.stopPropagation());

  // ── Reload canvas for a different user ────────────────────────────────
  async function reloadCanvasData() {
    const gen = ++loadGeneration;
    loadingEl.classList.remove("canvas-loading--hidden");
    const newData = hasSupabase && viewingUserId
      ? await loadCoffeesForUser(viewingUserId)
      : [];
    if (gen !== loadGeneration) return; // stale load, discard

    baseItems = newData.map((d) => {
      const number = Number(d.number);
      return { ...d, number, img: d.img || "" };
    });

    imageCache.clear();
    imageDimensions.clear();
    await Promise.all(baseItems.map((item) => loadImageToCache(item.number, item.img)));
    loadingEl.classList.add("canvas-loading--hidden");

    searchQuery = "";
    searchInput.value = "";
    activeFilters = { type: [], brewer: [], grinder: [], rating: [], tastingNotes: [] };
    populateFilterPills();
    filteredBaseItems = baseItems;
    duplicatedItems = createDuplicatedItems(filteredBaseItems);
    tileItems = createTileLayout();

    // Reset camera
    camX = 0; camY = 0; targetCamX = 0; targetCamY = 0;
    velocityX = 0; velocityY = 0;
    hoveredItem = null; lastHoveredItem = null;

    // Show/hide canvas vs landing
    canvas.style.display = "block";
    landingPage.style.display = "none";
    searchBar.style.display = "";
    noMatchOverlay.style.display = "none";
    emptyCanvasOverlay.style.display = baseItems.length === 0 && isOwner ? "flex" : "none";
    emptyVisitorOverlay.style.display = baseItems.length === 0 && !isOwner ? "flex" : "none";
    if (typeof window.__brewistUpdateProgressNudge === "function") window.__brewistUpdateProgressNudge();
    updateShareProfileBtn();
  }

  // ── Auth UI (signup + signin) ─────────────────────────────────────────
  let authIsSignUp = false;

  const authOverlay = document.createElement("div");
  authOverlay.className = "overlay auth-overlay";
  authOverlay.style.display = "none";
  authOverlay.innerHTML = `
    <div class="modal auth-modal">
      <h2 class="auth-title" id="authTitle">Log in</h2>
      <div class="auth-oauth-buttons">
        <button type="button" class="auth-oauth-btn" data-provider="google">
          <svg width="18" height="18" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59a14.5 14.5 0 010-9.18l-7.98-6.19a24.08 24.08 0 000 21.56l7.98-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>
          Continue with Google
        </button>
      </div>
      <div class="auth-divider"><span>or</span></div>
      <form class="auth-form" id="authForm" novalidate>
        <input type="text" name="username" placeholder="Username" class="auth-input auth-username-input"
               pattern="[a-z0-9][a-z0-9_\\-]{1,28}[a-z0-9]" autocomplete="username"
               autocapitalize="none" autocorrect="off" spellcheck="false"
               style="display:none" />
        <input type="email" name="email" placeholder="Email" class="auth-input" autocomplete="username" />
        <input type="password" name="password" placeholder="Password" class="auth-input" autocomplete="current-password" />
        <button type="submit" class="auth-submit" id="authSubmitBtn">Log in</button>
      </form>
      <p class="auth-legal">By continuing you agree to our <a href="/privacy.html" target="_blank" rel="noopener">Privacy Policy</a>.</p>
      <p class="auth-toggle">
        <span id="authToggleText">Don&rsquo;t have an account?</span>
        <a href="#" id="authToggleLink">Sign up</a>
      </p>
      <p class="auth-error" id="authError"></p>
    </div>
  `;
  document.body.appendChild(authOverlay);

  // ── Username picker overlay (for first-time OAuth users) ──
  const usernamePickerOverlay = document.createElement("div");
  usernamePickerOverlay.className = "overlay auth-overlay";
  usernamePickerOverlay.style.display = "none";
  usernamePickerOverlay.innerHTML = `
    <div class="modal auth-modal">
      <h2 class="auth-title">Choose a username</h2>
      <p class="username-picker-subtitle">Pick a username for your canvas URL</p>
      <form class="auth-form" id="usernamePickerForm" novalidate>
        <input type="text" name="pickerUsername" placeholder="Username" class="auth-input"
               autocapitalize="none" autocorrect="off" spellcheck="false" />
        <button type="submit" class="auth-submit">Let's go</button>
      </form>
      <p class="auth-error" id="usernamePickerError"></p>
    </div>
  `;
  document.body.appendChild(usernamePickerOverlay);

  // Auto-lowercase username picker input
  usernamePickerOverlay.querySelector('[name="pickerUsername"]').addEventListener("input", (e) => {
    const pos = e.target.selectionStart;
    e.target.value = e.target.value.toLowerCase();
    e.target.setSelectionRange(pos, pos);
  });

  let pendingOAuthUserId = null;

  function openUsernamePicker(userId) {
    pendingOAuthUserId = userId;
    closeAuthModal();
    usernamePickerOverlay.style.display = "flex";
    usernamePickerOverlay.style.visibility = "visible";
    usernamePickerOverlay.style.opacity = "1";
    usernamePickerOverlay.style.zIndex = "2000";
  }

  function closeUsernamePicker() {
    usernamePickerOverlay.style.display = "none";
    usernamePickerOverlay.querySelector("#usernamePickerForm").reset();
    usernamePickerOverlay.querySelector("#usernamePickerError").textContent = "";
    pendingOAuthUserId = null;
  }

  // Username picker form submit
  usernamePickerOverlay.querySelector("#usernamePickerForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = usernamePickerOverlay.querySelector("#usernamePickerError");
    errEl.textContent = "";
    const username = e.target.querySelector('[name="pickerUsername"]').value?.toLowerCase().trim();
    if (!username || !/^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$/.test(username)) {
      errEl.textContent = "Username must be 3\u201330 characters: lowercase letters, numbers, hyphens, underscores.";
      return;
    }
    // Check availability
    const { data: existing } = await supabase
      .from("profiles").select("id").eq("username", username).single();
    if (existing) { errEl.textContent = "Username already taken."; return; }

    // Create profile
    const { error: profileErr } = await supabase
      .from("profiles")
      .insert({ id: pendingOAuthUserId, username, display_name: username });
    if (profileErr) { errEl.textContent = profileErr.message; return; }

    currentUserProfile = { id: pendingOAuthUserId, username, display_name: username };
    viewingProfile = currentUserProfile;
    viewingUserId = currentUserProfile.id;
    isOwner = true;
    closeUsernamePicker();
    history.pushState({}, '', `/${username}`);
    await reloadCanvasData();
    updateAuthUI();
    if (typeof updateAddBtnVisibility === "function") updateAddBtnVisibility();
  });

  // Close username picker on backdrop click
  usernamePickerOverlay.addEventListener("click", (e) => {
    if (e.target === usernamePickerOverlay) closeUsernamePicker();
  });

  const authActions = document.createElement("div");
  authActions.className = "auth-actions";

  const authBtn = document.createElement("button");
  authBtn.className = "auth-btn";
  authBtn.type = "button";
  authBtn.textContent = authSession ? "Log out" : "Log in";
  authBtn.style.display = hasSupabase && !isLanding && !isNotFound ? "block" : "none";

  // Shown by updateShareProfileBtn, to signed-in owners with bags that can be cut up
  const shareProfileBtn = document.createElement("button");
  shareProfileBtn.className = "auth-btn";
  shareProfileBtn.type = "button";
  shareProfileBtn.textContent = "Share";
  shareProfileBtn.style.display = "none";
  authActions.appendChild(shareProfileBtn);
  authActions.appendChild(authBtn);

  const signupBtn = document.createElement("button");
  signupBtn.className = "auth-btn auth-btn--signup";
  signupBtn.type = "button";
  signupBtn.textContent = "Sign up";
  // Visible only when logged out AND on a profile view (same gate as authBtn, plus !authSession)
  signupBtn.style.display =
    !authSession && hasSupabase && !isLanding && !isNotFound ? "block" : "none";
  authActions.appendChild(signupBtn);

  document.body.appendChild(authActions);

  function setAuthMode(signUp) {
    authIsSignUp = signUp;
    const title = authOverlay.querySelector("#authTitle");
    const submit = authOverlay.querySelector("#authSubmitBtn");
    const toggle = authOverlay.querySelector("#authToggleText");
    const link = authOverlay.querySelector("#authToggleLink");
    const usernameInput = authOverlay.querySelector('[name="username"]');
    title.textContent = signUp ? "Sign up" : "Log in";
    submit.textContent = signUp ? "Sign up" : "Log in";
    toggle.textContent = signUp ? "Already have an account?" : "Don\u2019t have an account?";
    link.textContent = signUp ? "Log in" : "Sign up";
    usernameInput.style.display = signUp ? "" : "none";
    usernameInput.required = signUp;
    authOverlay.querySelector('[name="password"]').autocomplete = signUp ? "new-password" : "current-password";
    authOverlay.querySelector("#authError").textContent = "";
  }

  // Auto-lowercase username as user types (iOS capitalises first letter)
  authOverlay.querySelector('[name="username"]').addEventListener("input", (e) => {
    const pos = e.target.selectionStart;
    e.target.value = e.target.value.toLowerCase();
    e.target.setSelectionRange(pos, pos);
  });

  function openAuthModal(signUp = false) {
    setAuthMode(signUp);
    authOverlay.classList.add("open");
    authOverlay.style.display = "flex";
    authOverlay.style.visibility = "visible";
    authOverlay.style.opacity = "1";
    authOverlay.style.zIndex = "2000";
  }

  function closeAuthModal() {
    authOverlay.classList.remove("open");
    authOverlay.style.display = "none";
    authOverlay.querySelector("#authForm").reset();
    authOverlay.querySelector("#authError").textContent = "";
  }

  function updateAuthUI() {
    if (!hasSupabase) return;
    authBtn.textContent = authSession ? "Log out" : "Log in";
    // Hide on landing page — it has its own sign-in/sign-up buttons
    authBtn.style.display = landingPage.style.display === "flex" ? "none" : "block";
    // Sign-up pill: only for logged-out visitors on a profile view
    signupBtn.style.display =
      !authSession && landingPage.style.display !== "flex" ? "block" : "none";
  }

  if (hasSupabase) {
    // Auth state listener
    supabase.auth.onAuthStateChange(async (_event, session) => {
      authSession = session;
      if (session) {
        // Skip if signup handler already set the profile
        if (!currentUserProfile || currentUserProfile.id !== session.user.id) {
          currentUserProfile = await getProfileByUserId(session.user.id);
        }
        closeAuthModal();
        landingPage.style.display = "none";
        // OAuth user with no profile yet — show username picker
        if (!currentUserProfile) {
          openUsernamePicker(session.user.id);
          return;
        }
        if (currentUserProfile && viewingUserId !== currentUserProfile.id) {
          const routeUsername = getRouteUsername();
          if (routeUsername && routeUsername !== currentUserProfile.username) {
            // Viewing another user's canvas — keep it, just update auth state
            isOwner = false;
          } else {
            // On landing page or no route — redirect to own canvas
            viewingProfile = currentUserProfile;
            viewingUserId = currentUserProfile.id;
            isOwner = true;
            history.pushState({}, '', `/${currentUserProfile.username}`);
            await reloadCanvasData();
          }
        }
      } else {
        currentUserProfile = null;
        // Keep viewingProfile/viewingUserId if browsing someone's canvas while logged out
        const routeUser = getRouteUsername();
        if (!routeUser) {
          viewingUserId = null;
          viewingProfile = null;
        }
        isOwner = false;
      }
      updateAuthUI();
      if (typeof updateAddBtnVisibility === "function") updateAddBtnVisibility();
      if (typeof window.__brewistUpdateProgressNudge === "function") window.__brewistUpdateProgressNudge();
    });

    // Auth button — log out or open sign-in modal
    authBtn.addEventListener("click", async () => {
      if (authSession) {
        // Show landing with background grid
        searchBar.style.display = "none";
        landingPage.style.display = "flex";
        landingPage.querySelector(".landing-subtitle").textContent =
          "Your personal canvas of coffee recipes";
        landingPage.querySelector(".landing-card").style.display = "";
        authBtn.style.display = "none";
        signupBtn.style.display = "none";
        // Owner/visitor empty overlays don't apply on the landing page.
        emptyCanvasOverlay.style.display = "none";
        emptyVisitorOverlay.style.display = "none";
        await supabase.auth.signOut();
        history.pushState({}, '', '/');
        // Reload featured user's coffees as background
        const featured = await getProfileByUsername("toppbrocales");
        if (featured) {
          viewingProfile = featured;
          viewingUserId = featured.id;
          const coffeesData = await loadCoffeesForUser(featured.id);
          baseItems = coffeesData.map((d) => {
            const number = Number(d.number);
            return { ...d, number, img: d.img || imgFor(number) };
          });
          duplicatedItems = createDuplicatedItems(baseItems);
          await Promise.all(baseItems.map((item) => loadImageToCache(item.number, item.img)));
          tileItems = createTileLayout();
        }
        if (typeof window.__brewistUpdateProgressNudge === "function") window.__brewistUpdateProgressNudge();
      } else {
        openAuthModal(false);
      }
    });

    // Sign-up button — open the modal directly in sign-up mode
    signupBtn.addEventListener("click", () => openAuthModal(true));

    // Close on backdrop click
    authOverlay.addEventListener("click", (e) => {
      if (e.target === authOverlay) closeAuthModal();
    });

    // Toggle between sign-in / sign-up
    authOverlay.querySelector("#authToggleLink").addEventListener("click", (e) => {
      e.preventDefault();
      setAuthMode(!authIsSignUp);
    });

    // OAuth buttons
    authOverlay.querySelectorAll(".auth-oauth-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        supabase.auth.signInWithOAuth({
          provider: btn.dataset.provider,
          options: { redirectTo: window.location.origin },
        });
      });
    });

    // Form submit — sign in or sign up
    authOverlay.querySelector("#authForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = authOverlay.querySelector("#authError");
      errEl.textContent = "";

      const email = e.target.querySelector('[name="email"]').value.trim();
      const password = e.target.querySelector('[name="password"]').value;

      if (!email || !password) {
        errEl.textContent = "Please enter your email and password.";
        return;
      }

      if (authIsSignUp) {
        // ── Sign up ──
        const username = e.target.querySelector('[name="username"]').value?.toLowerCase().trim();
        if (!username || !/^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$/.test(username)) {
          errEl.textContent = "Username must be 3\u201330 characters: lowercase letters, numbers, hyphens, underscores.";
          return;
        }
        // Check availability
        const { data: existing } = await supabase
          .from("profiles").select("id").eq("username", username).single();
        if (existing) { errEl.textContent = "Username already taken."; return; }

        // Create auth user
        const { data: signUpData, error: signUpErr } = await supabase.auth.signUp({ email, password });
        if (signUpErr) { errEl.textContent = signUpErr.message; return; }

        // Create profile
        const { error: profileErr } = await supabase
          .from("profiles")
          .insert({ id: signUpData.user.id, username, display_name: username });
        if (profileErr) { errEl.textContent = profileErr.message; return; }

        // Set state directly — onAuthStateChange fires before profile exists, so we handle it here
        currentUserProfile = { id: signUpData.user.id, username, display_name: username };
        viewingProfile = currentUserProfile;
        viewingUserId = currentUserProfile.id;
        isOwner = true;
        closeAuthModal();
        history.pushState({}, '', `/${username}`);
        await reloadCanvasData();
        updateAuthUI();
        if (typeof updateAddBtnVisibility === "function") updateAddBtnVisibility();
      } else {
        // ── Sign in ──
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) { errEl.textContent = error.message; return; }
        closeAuthModal();
      }
    });

    // ── Landing page form handlers ──
    let landingIsSignUp = true;

    // Auto-lowercase landing username input
    landingPage.querySelector('[name="username"]').addEventListener("input", (e) => {
      const pos = e.target.selectionStart;
      e.target.value = e.target.value.toLowerCase();
      e.target.setSelectionRange(pos, pos);
    });

    // Landing toggle
    landingPage.querySelector("#landingToggleLink").addEventListener("click", (e) => {
      e.preventDefault();
      landingIsSignUp = !landingIsSignUp;
      const title = landingPage.querySelector("#landingAuthTitle");
      const submit = landingPage.querySelector("#landingAuthSubmitBtn");
      const toggle = landingPage.querySelector("#landingToggleText");
      const link = landingPage.querySelector("#landingToggleLink");
      const usernameInput = landingPage.querySelector('[name="username"]');
      const passwordInput = landingPage.querySelector('[name="password"]');
      title.textContent = landingIsSignUp ? "Sign up" : "Log in";
      submit.textContent = landingIsSignUp ? "Sign up" : "Log in";
      toggle.textContent = landingIsSignUp ? "Already have an account?" : "Don\u2019t have an account?";
      link.textContent = landingIsSignUp ? "Log in" : "Sign up";
      usernameInput.style.display = landingIsSignUp ? "" : "none";
      usernameInput.required = landingIsSignUp;
      passwordInput.autocomplete = landingIsSignUp ? "new-password" : "current-password";
      landingPage.querySelector("#landingAuthError").textContent = "";
    });

    // Landing OAuth
    landingPage.querySelectorAll(".landing-oauth-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        supabase.auth.signInWithOAuth({
          provider: btn.dataset.provider,
          options: { redirectTo: window.location.origin },
        });
      });
    });

    // Landing form submit
    landingPage.querySelector("#landingAuthForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = landingPage.querySelector("#landingAuthError");
      errEl.textContent = "";
      const email = e.target.querySelector('[name="email"]').value.trim();
      const password = e.target.querySelector('[name="password"]').value;
      if (!email || !password) {
        errEl.textContent = "Please enter your email and password.";
        return;
      }
      if (landingIsSignUp) {
        const username = e.target.querySelector('[name="username"]').value?.toLowerCase().trim();
        if (!username || !/^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$/.test(username)) {
          errEl.textContent = "Username must be 3\u201330 characters: lowercase letters, numbers, hyphens, underscores.";
          return;
        }
        const { data: existing } = await supabase
          .from("profiles").select("id").eq("username", username).single();
        if (existing) { errEl.textContent = "Username already taken."; return; }
        const { data: signUpData, error: signUpErr } = await supabase.auth.signUp({ email, password });
        if (signUpErr) { errEl.textContent = signUpErr.message; return; }
        const { error: profileErr } = await supabase
          .from("profiles")
          .insert({ id: signUpData.user.id, username, display_name: username });
        if (profileErr) { errEl.textContent = profileErr.message; return; }
        currentUserProfile = { id: signUpData.user.id, username, display_name: username };
        viewingProfile = currentUserProfile;
        viewingUserId = currentUserProfile.id;
        isOwner = true;
        landingPage.style.display = "none";
        history.pushState({}, '', `/${username}`);
        await reloadCanvasData();
        updateAuthUI();
        if (typeof updateAddBtnVisibility === "function") updateAddBtnVisibility();
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) { errEl.textContent = error.message; return; }
        landingPage.style.display = "none";
      }
    });

    // Path change listener — navigate between user canvases (browser back/forward)
    window.addEventListener("popstate", async () => {
      // Handle recipe deep-link back/forward
      const coffeeNum = getRouteCoffeeNumber();
      if (coffeeNum != null && baseItems.length) {
        const item = baseItems.find((i) => i.number === coffeeNum);
        if (item) { openModal(item, { pushState: false }); return; }
      }
      // If we're back on the canvas (no coffee number), close any open modal
      if (overlay.classList.contains("open") && !coffeeNum) {
        overlay.classList.remove("open");
        overlay.style.display = "none";
        overlay.style.visibility = "hidden";
        renderPaused = false;
      }

      const result = await resolveRoute();
      if (result.found) {
        await reloadCanvasData();
        updateAuthUI();
        if (typeof updateAddBtnVisibility === "function") updateAddBtnVisibility();
      } else if (result.landing) {
        searchBar.style.display = "none";
        landingPage.style.display = "flex";
        landingPage.querySelector(".landing-card").style.display = "";
      } else {
        canvas.style.display = "none";
        searchBar.style.display = "none";
        const existingNf = document.querySelector(".not-found-overlay");
        if (!existingNf) {
          const nfOverlay = document.createElement("div");
          nfOverlay.className = "no-match-overlay not-found-overlay";
          nfOverlay.style.display = "flex";
          nfOverlay.innerHTML = `
            <div style="text-align:center;display:flex;flex-direction:column;align-items:center;gap:16px;">
              <p class="no-match-text">No account found for @${result.username}</p>
              <button class="no-match-show-all-btn" type="button" onclick="window.location.href='/'">Go to home page</button>
            </div>
          `;
          document.body.appendChild(nfOverlay);
        }
      }
    });
  }
  
  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    // Focus search on "/" key
    if (e.key === "/" && document.activeElement !== searchInput) {
      e.preventDefault();
      searchInput.focus();
    }
    // Clear search on Escape
    if (e.key === "Escape" && document.activeElement === searchInput) {
      searchInput.blur();
      if (searchInput.value) {
        searchInput.value = "";
        searchClear.style.display = "none";
        searchQuery = "";
        rebuildLayoutForSearch("");
      }
    }
  });

  // Filter modal
  const filterOverlay = document.createElement("div");
  filterOverlay.className = "overlay filter-overlay";
  filterOverlay.innerHTML = `
    <div class="modal filter-modal" role="dialog" aria-modal="true">
      <div class="filter-modal-header">
        <h2 class="filter-modal-title">Filter</h2>
        <div class="filter-modal-actions">
          <button class="filter-clear-btn" type="button">Clear</button>
          <button class="closeBtn filter-close-btn" type="button" aria-label="Close">×</button>
        </div>
      </div>
      <div class="filter-modal-body">
        <div class="filter-section" data-category="type">
          <h3 class="filter-section-title">Type</h3>
          <div class="filter-pill-row"></div>
        </div>
        <div class="filter-section" data-category="brewer">
          <h3 class="filter-section-title">Brewer</h3>
          <div class="filter-pill-row"></div>
        </div>
        <div class="filter-section" data-category="grinder">
          <h3 class="filter-section-title">Grinder</h3>
          <div class="filter-pill-row"></div>
        </div>
        <div class="filter-section" data-category="rating">
          <h3 class="filter-section-title">Rating</h3>
          <div class="filter-pill-row"></div>
        </div>
        <div class="filter-section" data-category="tastingNotes">
          <h3 class="filter-section-title">Tasting Notes</h3>
          <div class="filter-pill-row"></div>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(filterOverlay);

  // Populate filter pills (called on initial load and after reloadCanvasData)
  function populateFilterPills() {
    const opts = {
      type: [...new Set(baseItems.flatMap((i) => i.tags || []))].sort(),
      brewer: [...new Set(baseItems.flatMap((i) => i.brewer || []))].sort(),
      grinder: [...new Set(baseItems.flatMap((i) => i.grinder || []))].sort(),
      rating: [...new Set(baseItems.map((i) => i.rating).filter(Boolean))].sort((a, b) => a - b).map(String),
      tastingNotes: [...new Set(baseItems.flatMap((i) => i.notes || []))].sort(),
    };
    Object.entries(opts).forEach(([category, values]) => {
      const row = filterOverlay.querySelector(`.filter-section[data-category="${category}"] .filter-pill-row`);
      if (!row) return;
      row.innerHTML = "";
      const displayValues = category === "rating" ? values.map((r) => "★".repeat(parseInt(r, 10))) : values;
      values.forEach((value, idx) => {
        const pill = document.createElement("button");
        pill.className = "filter-pill";
        pill.type = "button";
        pill.dataset.category = category;
        pill.dataset.value = value;
        pill.textContent = displayValues[idx];
        row.appendChild(pill);
      });
    });
    // Re-attach click listeners to new pills
    filterOverlay.querySelectorAll(".filter-pill").forEach((pill) => {
      pill.addEventListener("click", handleFilterPillClick);
    });
  }
  populateFilterPills();

  function handleFilterPillClick(e) {
    const pill = e.currentTarget;
    const cat = pill.dataset.category;
    const val = pill.dataset.value;
    const arr = activeFilters[cat];
    const idx = arr.indexOf(val);
    if (idx >= 0) {
      arr.splice(idx, 1);
    } else {
      arr.push(val);
    }
    pill.classList.toggle("selected", arr.includes(val));
    rebuildLayoutForSearch(searchQuery);
    updateFilterDot();
    updateFilterClearButton();
  }

  filterOverlay.querySelector(".filter-clear-btn").addEventListener("click", () => {
    Object.keys(activeFilters).forEach((k) => (activeFilters[k] = []));
    filterOverlay.querySelectorAll(".filter-pill").forEach((p) => p.classList.remove("selected"));
    rebuildLayoutForSearch(searchQuery);
    updateFilterDot();
    updateFilterClearButton();
  });

  filterOverlay.querySelector(".filter-close-btn").addEventListener("click", () => {
    filterOverlay.classList.remove("open");
    filterOverlay.style.display = "none";
    filterOverlay.style.visibility = "hidden";
  });

  filterOverlay.addEventListener("click", (e) => {
    if (e.target === filterOverlay) {
      filterOverlay.classList.remove("open");
      filterOverlay.style.display = "none";
      filterOverlay.style.visibility = "hidden";
    }
  });

  filterBtn.addEventListener("click", () => {
    filterOverlay.classList.add("open");
    filterOverlay.style.display = "flex";
    filterOverlay.style.visibility = "visible";
    filterOverlay.style.opacity = "1";
    filterOverlay.style.zIndex = "2000";
    // Sync pill selected state
    filterOverlay.querySelectorAll(".filter-pill").forEach((p) => {
      p.classList.toggle("selected", activeFilters[p.dataset.category].includes(p.dataset.value));
    });
    updateFilterClearButton();
  });

  // Modal
  const overlay = document.createElement("div");
  overlay.className = "overlay";
  overlay.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true">
      <div class="modalMedia"><img id="mImg" alt="" /></div>
      <div class="modalBody">
        <div class="titleRow">
          <h1 id="mTitle"></h1>
          <div class="modalActions">
            <button class="editBtn closeBtn" id="mEdit" style="display:none" aria-label="Edit">✎</button>
            <button class="closeBtn" id="mClose">×</button>
          </div>
        </div>
        <div class="recipeContent" id="mRecipe">
          <div class="loading">Loading recipe...</div>
        </div>
        <hr class="shareRule" />
        <button class="shareBtn" id="mShare">Share Recipe</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  // ── Share overlay ─────────────────────────────────────────────────────────
  const shareOverlay = document.createElement("div");
  shareOverlay.className = "shareOverlay";
  shareOverlay.innerHTML = `
    <div class="shareSheet">
      <div class="shareSheetHeader">
        <span class="shareSheetTitle">Share Recipe</span>
        <button class="closeBtn shareClose" id="shareClose">×</button>
      </div>
      <div class="sharePreviewWrap">
        <img id="sharePreview" alt="Share image preview" />
      </div>
      <div class="shareActions">
        <button class="shareActionBtn" id="shareCopyLink">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M8 10a2.5 2.5 0 0 0 3.5.5l2.5-2a2.5 2.5 0 0 0-3.5-3.5L9 6.5"/>
            <path d="M12 10a2.5 2.5 0 0 0-3.5-.5l-2.5 2a2.5 2.5 0 0 0 3.5 3.5L11 13.5"/>
          </svg>
          <span>Copy link</span>
        </button>
        <button class="shareActionBtn" id="shareInstagram">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2.5" y="2.5" width="15" height="15" rx="4"/>
            <circle cx="10" cy="10" r="3.2"/>
            <circle cx="14.3" cy="5.7" r="0.8" fill="currentColor" stroke="none"/>
          </svg>
          <span>Instagram story</span>
        </button>
        <button class="shareActionBtn" id="shareDownload">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M10 3v9m0 0-3-3m3 3 3-3"/>
            <path d="M3.5 14.5v.5a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-.5"/>
          </svg>
          <span>Download image</span>
        </button>
      </div>
    </div>
  `;
  document.body.appendChild(shareOverlay);

  const mImg = overlay.querySelector("#mImg");
  const mTitle = overlay.querySelector("#mTitle");
  const mRecipe = overlay.querySelector("#mRecipe");
  const mClose = overlay.querySelector("#mClose");
  const mEdit = overlay.querySelector("#mEdit");

  // Convert meta fields to pills
  function convertMetaFieldsToPills(container) {
    const fields = ["Tags", "Brewer", "Grinder", "Rating"];
    
    const paragraphs = container.querySelectorAll("p");
    paragraphs.forEach((p) => {
      const text = p.textContent.trim();
      
      if (text.startsWith("Number: ")) {
        p.remove();
        return;
      }
      
      for (const field of fields) {
        const prefix = `${field}: `;
        if (text.startsWith(prefix)) {
          const valueText = text.substring(prefix.length).trim();
          const displayLabel = field === "Tags" ? "Type: " : prefix;
          
          if (field === "Rating") {
            const wrapper = document.createElement("div");
            wrapper.className = "tagsWrapper";
            
            const label = document.createElement("span");
            label.textContent = displayLabel;
            wrapper.appendChild(label);
            
            const pill = document.createElement("span");
            pill.className = "pill";
            pill.textContent = valueText;
            wrapper.appendChild(pill);
            
            p.replaceWith(wrapper);
          } else {
            const values = valueText.split(",").map(val => val.trim()).filter(val => val.length > 0);
            
            if (values.length > 0) {
              const wrapper = document.createElement("div");
              wrapper.className = "tagsWrapper";
              
              const label = document.createElement("span");
              label.textContent = displayLabel;
              wrapper.appendChild(label);
              
              const pillRow = document.createElement("span");
              pillRow.className = "pillRow";
              
              values.forEach((value) => {
                const pill = document.createElement("span");
                pill.className = "pill";
                pill.textContent = value;
                pillRow.appendChild(pill);
              });
              
              wrapper.appendChild(pillRow);
              p.replaceWith(wrapper);
            }
          }
          break;
        }
      }
    });
    
    // Convert Tasting Notes section to pills
    const headings = container.querySelectorAll("h3");
    headings.forEach((h3) => {
      if (h3.textContent.trim().toLowerCase() === "tasting notes") {
        let nextSibling = h3.nextElementSibling;
        while (nextSibling) {
          if (nextSibling.tagName === "P" && nextSibling.textContent.trim() === "") {
            nextSibling = nextSibling.nextElementSibling;
            continue;
          }
          if (nextSibling.tagName === "UL") break;
          if (["H1", "H2", "H3", "H4"].includes(nextSibling.tagName)) {
            nextSibling = null;
            break;
          }
          nextSibling = nextSibling.nextElementSibling;
        }
        
        if (nextSibling && nextSibling.tagName === "UL") {
          const listItems = nextSibling.querySelectorAll("li");
          const notes = Array.from(listItems).map(li => li.textContent.trim()).filter(text => text.length > 0);
          
          if (notes.length > 0) {
            const wrapper = document.createElement("div");
            wrapper.className = "tagsWrapper";
            
            const label = document.createElement("span");
            label.textContent = "Tasting Notes: ";
            wrapper.appendChild(label);
            
            const pillRow = document.createElement("span");
            pillRow.className = "pillRow";
            
            notes.forEach((note) => {
              const pill = document.createElement("span");
              pill.className = "pill";
              pill.textContent = note;
              pillRow.appendChild(pill);
            });
            
            wrapper.appendChild(pillRow);
            
            let toRemove = h3.nextElementSibling;
            while (toRemove && toRemove !== nextSibling) {
              if (toRemove.tagName === "P" && toRemove.textContent.trim() === "") {
                const temp = toRemove.nextElementSibling;
                toRemove.remove();
                toRemove = temp;
              } else {
                toRemove = toRemove.nextElementSibling;
              }
            }
            
            h3.replaceWith(wrapper);
            nextSibling.remove();
          }
        }
      }
    });
    
    // Move Notes section to bottom
    const allHeadings = Array.from(container.querySelectorAll("h2, h3"));
    allHeadings.forEach((heading) => {
      const text = heading.textContent.trim().toLowerCase();
      if (text === "notes" || text === "note") {
        heading.outerHTML = heading.outerHTML.replace(/^<h3/, "<h2").replace(/<\/h3>$/, "</h2>");
        
        const updatedHeading = Array.from(container.querySelectorAll("h2")).find(
          h => h.textContent.trim().toLowerCase() === text
        );
        
        if (updatedHeading) {
          const elementsToMove = [updatedHeading];
          let sibling = updatedHeading.nextElementSibling;
          while (sibling && !["H1", "H2"].includes(sibling.tagName)) {
            elementsToMove.push(sibling);
            sibling = sibling.nextElementSibling;
          }
          
          elementsToMove.forEach(element => {
            container.appendChild(element);
          });
        }
      }
    });
  }

  let currentModalItem = null;
  let isEditing = false;
  let editorInstance = null;

  // Generates an SVG data URL of a Brewist-style coffee bag placeholder
  async function generateShareImage(item) {
    const W = 1080, H = 1920;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");

    await document.fonts.ready;

    // Background
    ctx.fillStyle = "#F6F0E6";
    ctx.fillRect(0, 0, W, H);

    // ── Ghosted name text ───────────────────────────────────────────────────
    ctx.save();
    ctx.fillStyle = "rgba(0,0,0,0.10)";
    ctx.font = "800 255px 'Bricolage Grotesque', sans-serif";
    if ("letterSpacing" in ctx) ctx.letterSpacing = "-5.1px";
    ctx.textBaseline = "top";
    const name = item.name || "";
    const ghostMaxW = 1034;
    const ghostWords = name.split(" ");
    const ghostLines = [];
    let ghostLine = "";
    let ghostFromHyphen = false; // true when ghostLine is a remnant from hyphenation
    for (const word of ghostWords) {
      const testCombined = ghostLine ? ghostLine + " " + word : word;
      if (ctx.measureText(testCombined).width <= ghostMaxW) {
        // Fits on current line
        ghostLine = testCombined;
        ghostFromHyphen = false;
      } else if (ctx.measureText(word).width > ghostMaxW) {
        // Word alone too wide — must hyphenate
        // Only flush ghostLine first if it came from normal word-wrap (not a hyphen remnant)
        if (ghostLine && !ghostFromHyphen) {
          ghostLines.push(ghostLine);
          ghostLine = "";
        }
        // Continue hyphenating from current ghostLine (may be "" or a hyphen remnant like "ian")
        let part = ghostLine ? ghostLine + " " : "";
        ghostLine = "";
        for (const ch of word) {
          const withHyphen = part + ch + "-";
          if (ctx.measureText(withHyphen).width > ghostMaxW && part.trimEnd()) {
            ghostLines.push(part.trimEnd() + "-");
            part = ch;
          } else {
            part += ch;
          }
        }
        ghostLine = part;
        ghostFromHyphen = true;
      } else {
        // Word fits alone but not combined — flush and start new line
        if (ghostLine) ghostLines.push(ghostLine);
        ghostLine = word;
        ghostFromHyphen = false;
      }
    }
    if (ghostLine) ghostLines.push(ghostLine);

    // Cap at 5 lines, ellipsis on last if truncated
    const MAX_GHOST_LINES = 5;
    let displayGhostLines = ghostLines.slice(0, MAX_GHOST_LINES);
    if (ghostLines.length > MAX_GHOST_LINES) {
      let last = displayGhostLines[MAX_GHOST_LINES - 1];
      while (last.length > 0 && ctx.measureText(last + "…").width > ghostMaxW) {
        last = last.slice(0, -1).trimEnd();
      }
      displayGhostLines[MAX_GHOST_LINES - 1] = last + "…";
    }

    const ghostLineH = 255 * 0.8;
    displayGhostLines.forEach((l, i) => ctx.fillText(l, 23, 146 + i * ghostLineH));
    if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
    ctx.restore();

    // ── Coffee bag image ────────────────────────────────────────────────────
    const BAG_BOTTOM = 1274;
    const BAG_TOP_MIN = 100;   // bag must not start above this y
    const MAX_BAG_H = BAG_BOTTOM - BAG_TOP_MIN; // 1174px

    // Use cached image, or fetch directly if not yet lazy-loaded
    let bagImg = imageCache.get(item.number);
    if (!bagImg && item.img) {
      try {
        const resp = await fetch(item.img);
        const blob = await resp.blob();
        bagImg = await createImageBitmap(blob);
      } catch {
        bagImg = null;
      }
    }

    if (bagImg) {
      const srcW = bagImg.naturalWidth || bagImg.width;
      const srcH = bagImg.naturalHeight || bagImg.height;
      let drawW = 600;
      let drawH = Math.round(drawW * srcH / srcW);
      // Cap height so the bag doesn't overflow the top of the canvas
      if (drawH > MAX_BAG_H) {
        drawH = MAX_BAG_H;
        drawW = Math.round(drawH * srcW / srcH);
      }
      const drawX = Math.round((W - drawW) / 2);
      const drawY = BAG_BOTTOM - drawH;
      const cr = 24;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(drawX, drawY, drawW, drawH, cr);
      ctx.clip();
      ctx.drawImage(bagImg, drawX, drawY, drawW, drawH);
      ctx.restore();
    } else {
      const drawW = 600;
      const drawH = Math.round(drawW * PLACEHOLDER_H / PLACEHOLDER_W);
      const drawX = Math.round((W - drawW) / 2);
      const drawY = BAG_BOTTOM - drawH;
      drawBrewistBag(ctx, drawX, drawY, drawW, drawH, item.number % BAG_VARIANTS.length, item.name);
    }

    // ── Star rating ─────────────────────────────────────────────────────────
    const rating = item.rating || 0;
    const STAR_Y = 1418; // center of star row (top 1374, h 88)
    ctx.font = "800 104px 'Bricolage Grotesque', sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    // Measure a single star to manually space them for per-star colour control
    const starW = ctx.measureText("★").width;
    const starGap = 10;
    const totalStarW = 5 * starW + 4 * starGap;
    const starStartX = W / 2 - totalStarW / 2 + starW / 2;
    for (let i = 0; i < 5; i++) {
      ctx.fillStyle = i < rating ? "#000000" : "rgba(0,0,0,0.10)";
      ctx.fillText("★", starStartX + i * (starW + starGap), STAR_Y);
    }

    // ── URL pill ────────────────────────────────────────────────────────────
    const username = viewingProfile?.username || "";
    const urlText = `Brewist.co/${username}/${item.number}`;
    ctx.font = "400 48px 'Public Sans', sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const pillPadX = 40, pillPadY = 37;
    const textW = ctx.measureText(urlText).width;
    const pillW = textW + pillPadX * 2;
    const pillH = 48 + pillPadY * 2;
    const pillX = (W - pillW) / 2;
    const PILL_Y = 1562;
    const pillR = 34;
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.roundRect(pillX, PILL_Y, pillW, pillH, pillR);
    ctx.stroke();
    ctx.fillStyle = "#000000";
    ctx.fillText(urlText, W / 2, PILL_Y + pillH / 2);

    return canvas;
  }

  function makeBagSVG(name, number = 0) {
    // Render at 3× so the image stays sharp on retina displays in the modal
    const scale = 3;
    const w = PLACEHOLDER_W * scale;
    const h = PLACEHOLDER_H * scale;
    const offscreen = document.createElement("canvas");
    offscreen.width = w;
    offscreen.height = h;
    const octx = offscreen.getContext("2d");
    drawBrewistBag(octx, 0, 0, w, h, number % BAG_VARIANTS.length, name);
    return offscreen.toDataURL("image/png");
  }

  async function openModal(it, { pushState = true } = {}) {
    currentModalItem = it;

    // Update URL to /username/number for shareable links
    if (pushState && viewingProfile?.username && it?.number != null) {
      const recipeUrl = `/${viewingProfile.username}/${it.number}`;
      if (window.location.pathname !== recipeUrl) {
        history.pushState({ recipe: it.number }, '', recipeUrl);
      }
    }

    // Restore view-mode modal structure if editor was active
    const editorView = modalEl.querySelector(".editor-view");
    if (editorView) {
      editorView.remove();
      const mediaEl = modalEl.querySelector(".modalMedia");
      const bodyEl = modalEl.querySelector(".modalBody");
      if (mediaEl) mediaEl.style.display = "";
      if (bodyEl) bodyEl.style.display = "";
    }

    mImg.onerror = () => {
      mImg.onerror = null;
      mImg.src = makeBagSVG(it.name, it.number);
    };
    mImg.src = it.img || makeBagSVG(it.name, it.number);
    mImg.alt = it.name ? `${it.name} bag` : `Coffee bag ${it.number}`;
    mTitle.textContent = it.name || "";
    mEdit.style.display = hasSupabase && authSession && isOwner && it.id ? "flex" : "none";

    mRecipe.innerHTML = '<div class="loading">Loading recipe...</div>';
    overlay.classList.add("open");
    overlay.style.display = "flex";
    overlay.style.visibility = "visible";
    overlay.style.opacity = "1";
    overlay.style.zIndex = "2000";
    renderPaused = true;

    const modalBody = overlay.querySelector(".modalBody");
    if (modalBody) modalBody.scrollTop = 0;

    try {
      // Build metadata pills from item fields
      const hasItemMeta = it.tags?.length || it.rating || it.brewer?.length || it.grinder?.length || it.notes?.length;
      let metaHtml = "";
      if (hasItemMeta) {
        if (it.tags?.length) {
          metaHtml += `<div class="tagsWrapper"><span>Type: </span><span class="pillRow">${it.tags.map(t => `<span class="pill">${escapeHtml(t)}</span>`).join("")}</span></div>`;
        }
        if (it.rating) {
          metaHtml += `<div class="tagsWrapper"><span>Rating: </span><span class="pill">${"\u2605".repeat(it.rating)}${"\u2606".repeat(5 - it.rating)}</span></div>`;
        }
        if (it.brewer?.length) {
          metaHtml += `<div class="tagsWrapper"><span>Brewer: </span><span class="pillRow">${it.brewer.map(b => `<span class="pill">${escapeHtml(b)}</span>`).join("")}</span></div>`;
        }
        if (it.grinder?.length) {
          metaHtml += `<div class="tagsWrapper"><span>Grinder: </span><span class="pillRow">${it.grinder.map(g => `<span class="pill">${escapeHtml(g)}</span>`).join("")}</span></div>`;
        }
        if (it.notes?.length) {
          metaHtml += `<div class="tagsWrapper"><span>Tasting Notes: </span><span class="pillRow">${it.notes.map(n => `<span class="pill">${escapeHtml(n)}</span>`).join("")}</span></div>`;
        }
      }

      // Get recipe markdown
      let markdown = it.recipe_body;
      if (!markdown && !it.id) {
        const recipePath = `/recipes/coffee-${pad2(it.number)}.md`;
        const response = await fetch(recipePath, { cache: "default" });
        if (response.ok) markdown = await response.text();
        else {
          const altResponse = await fetch(`/src/data/recipes/coffee-${pad2(it.number)}.md`);
          if (altResponse.ok) markdown = await altResponse.text();
        }
      }

      if (hasItemMeta && markdown) {
        // Render metadata from item fields + recipe body from markdown
        const recipeBody = extractRecipeContent(markdown);
        const recipeHtml = recipeBody ? parseMarkdown(recipeBody) : "";
        mRecipe.innerHTML = metaHtml + recipeHtml;
      } else if (markdown) {
        // Fallback: parse everything from markdown (legacy/static behavior)
        const html = parseMarkdown(markdown);
        const tempDiv = document.createElement("div");
        tempDiv.innerHTML = html;
        const h1 = tempDiv.querySelector("h1");
        if (h1) {
          if (!mTitle.textContent) mTitle.textContent = h1.textContent;
          h1.remove();
        }
        convertMetaFieldsToPills(tempDiv);
        mRecipe.innerHTML = tempDiv.innerHTML;
      } else {
        mRecipe.innerHTML = metaHtml || '<div class="no-recipe">No recipe available for this coffee.</div>';
      }
    } catch (error) {
      console.error("Error loading recipe:", error);
      mRecipe.innerHTML = '<div class="no-recipe">Error loading recipe.</div>';
    }
  }

  function closeModal() {
    isEditing = false;
    editorInstance = null;
    const editorView = overlay.querySelector(".editor-view");
    if (editorView) {
      editorView.remove();
      const mediaEl = overlay.querySelector(".modalMedia");
      const bodyEl = overlay.querySelector(".modalBody");
      if (mediaEl) mediaEl.style.display = "";
      if (bodyEl) bodyEl.style.display = "";
    }
    overlay.classList.remove("open");
    overlay.style.display = "none";
    overlay.style.visibility = "hidden";
    renderPaused = false;

    // Revert URL to /username
    if (viewingProfile?.username) {
      const canvasUrl = `/${viewingProfile.username}`;
      if (window.location.pathname !== canvasUrl) {
        history.pushState({}, '', canvasUrl);
      }
    }
  }

  mClose.addEventListener("click", () => {
    if (isEditing && editorInstance?.cancel) {
      editorInstance.cancel();
      return;
    }
    closeModal();
  });
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay && !isEditing) {
      closeModal();
    }
  });

  // ── Share button & sheet ──────────────────────────────────────────────────
  const mShare = overlay.querySelector("#mShare");
  let _shareCanvas = null;
  let _shareFile = null;

  function closeShareSheet() {
    shareOverlay.style.display = "none";
    _shareCanvas = null;
    _shareFile = null;
    const preview = shareOverlay.querySelector("#sharePreview");
    if (preview) preview.src = "";
  }

  mShare.addEventListener("click", async () => {
    const btn = mShare;
    btn.textContent = "Generating…";
    btn.disabled = true;
    try {
      _shareCanvas = await generateShareImage(currentModalItem);
      const preview = shareOverlay.querySelector("#sharePreview");
      preview.src = _shareCanvas.toDataURL("image/png");
      // Pre-generate File so navigator.share() can be called synchronously on click
      _shareFile = await new Promise((res) => {
        _shareCanvas.toBlob((blob) => {
          const safeName = (currentModalItem?.name || "recipe").replace(/[^a-z0-9]/gi, "-");
          res(new File([blob], `${safeName}.png`, { type: "image/png" }));
        }, "image/png");
      });
      shareOverlay.style.display = "flex";
    } finally {
      btn.textContent = "Share Recipe";
      btn.disabled = false;
    }
  });

  shareOverlay.querySelector("#shareClose").addEventListener("click", closeShareSheet);
  shareOverlay.addEventListener("click", (e) => {
    if (e.target === shareOverlay) closeShareSheet();
  });

  // Copy link
  shareOverlay.querySelector("#shareCopyLink").addEventListener("click", async () => {
    const username = viewingProfile?.username || "";
    const url = `${window.location.origin}/${username}/${currentModalItem?.number ?? ""}`;
    try {
      await navigator.clipboard.writeText(url);
      const btn = shareOverlay.querySelector("#shareCopyLink span:last-child");
      const orig = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => { btn.textContent = orig; }, 2000);
    } catch { /* ignore */ }
  });

  // Download image
  function triggerShareDownload() {
    if (!_shareFile) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(_shareFile);
    a.download = _shareFile.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  shareOverlay.querySelector("#shareDownload").addEventListener("click", triggerShareDownload);

  // Instagram story — Web Share API on mobile (called synchronously to preserve user gesture)
  shareOverlay.querySelector("#shareInstagram").addEventListener("click", () => {
    if (!_shareFile) return;
    if (navigator.canShare?.({ files: [_shareFile] })) {
      // Synchronous call preserves the iOS user gesture requirement
      navigator.share({ files: [_shareFile] }).catch(() => { /* cancelled */ });
    } else {
      // Desktop fallback: download the image
      triggerShareDownload();
      const btn = shareOverlay.querySelector("#shareInstagram span:last-child");
      const orig = btn.textContent;
      btn.textContent = "Image saved — upload to Instagram";
      setTimeout(() => { btn.textContent = orig; }, 3500);
    }
  });

  // Editor mode
  const modalEl = overlay.querySelector(".modal");

  async function openEditor(item) {
    if (!hasSupabase || !authSession) return;
    const { createCoffeeEditor } = await import("./editor.js");
    isEditing = true;
    const isNew = !item;

    overlay.classList.add("open");
    overlay.style.display = "flex";
    overlay.style.visibility = "visible";
    overlay.style.opacity = "1";
    overlay.style.zIndex = "2000";
    renderPaused = true;

    const suggestions = {
      type: [...new Set(baseItems.flatMap((i) => i.tags || []))].sort(),
      brewer: [...new Set(baseItems.flatMap((i) => i.brewer || []))].sort(),
      grinder: [...new Set(baseItems.flatMap((i) => i.grinder || []))].sort(),
      tastingNotes: [...new Set(baseItems.flatMap((i) => i.notes || []))].sort(),
    };

    editorInstance = createCoffeeEditor(modalEl, {
      item,
      supabase,
      pad2,
      suggestions,
      userId: viewingUserId,
      placeholderSrc: makeBagSVG(item?.name, item?.number),
      onSave: async (savedItem) => {
        if (isNew) {
          baseItems.push(savedItem);
        } else {
          const idx = baseItems.findIndex((i) => i.number === savedItem.number);
          if (idx >= 0) baseItems[idx] = savedItem;
        }

        // Load and cache image BEFORE recalculating layout (always call — handles empty src for placeholder)
        await loadImageToCache(savedItem.number, savedItem.img);

        filteredBaseItems = baseItems;
        duplicatedItems = createDuplicatedItems(filteredBaseItems);
        tileItems = createTileLayout();
        hoveredItem = null;
        lastHoveredItem = null;
        emptyCanvasOverlay.style.display = "none";
        emptyVisitorOverlay.style.display = "none";
        if (typeof window.__brewistUpdateProgressNudge === "function") window.__brewistUpdateProgressNudge();

        isEditing = false;
        editorInstance = null;
        currentModalItem = savedItem;
        openModal(savedItem);
      },
      onCancel: () => {
        isEditing = false;
        editorInstance = null;
        if (item) {
          openModal(item);
        } else {
          closeModal();
        }
      },
      onDuplicate: async (dupItem) => {
        baseItems.push(dupItem);
        await loadImageToCache(dupItem.number, dupItem.img);
        filteredBaseItems = baseItems;
        duplicatedItems = createDuplicatedItems(filteredBaseItems);
        tileItems = createTileLayout();
        hoveredItem = null;
        lastHoveredItem = null;
        isEditing = false;
        editorInstance = null;
        currentModalItem = dupItem;
        openModal(dupItem);
      },
      onDelete: (deletedItem) => {
        isEditing = false;
        editorInstance = null;
        const idx = baseItems.findIndex((i) => i.number === deletedItem.number);
        if (idx >= 0) baseItems.splice(idx, 1);
        filteredBaseItems = baseItems;
        duplicatedItems = createDuplicatedItems(filteredBaseItems);
        tileItems = createTileLayout();
        imageCache.delete(deletedItem.number);
        if (typeof window.__brewistUpdateProgressNudge === "function") window.__brewistUpdateProgressNudge();
        closeModal();
      },
    });
  }

  mEdit.addEventListener("click", () => openEditor(currentModalItem));

  // Add-new button
  const addBtn = document.createElement("button");
  addBtn.className = "add-coffee-btn";
  addBtn.type = "button";
  addBtn.textContent = "+";
  addBtn.setAttribute("aria-label", "Add new coffee");
  addBtn.style.display = hasSupabase && authSession && isOwner ? "flex" : "none";
  searchBar.querySelector(".search-row").appendChild(addBtn);
  addBtn.addEventListener("click", () => openEditor(null));
  addBtn.addEventListener("mousedown", (e) => e.stopPropagation());
  addBtn.addEventListener("touchstart", (e) => e.stopPropagation());

  // Home button — navigate to own canvas when viewing someone else's
  const homeBtn = document.createElement("button");
  homeBtn.className = "home-canvas-btn";
  homeBtn.type = "button";
  homeBtn.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>`;
  homeBtn.setAttribute("aria-label", "Go to my canvas");
  homeBtn.style.display = "none";
  searchBar.querySelector(".search-row").appendChild(homeBtn);
  homeBtn.addEventListener("click", () => {
    if (currentUserProfile) {
      history.pushState({}, '', `/${currentUserProfile.username}`);
      viewingProfile = currentUserProfile;
      viewingUserId = currentUserProfile.id;
      isOwner = true;
      reloadCanvasData();
      updateAddBtnVisibility();
    }
  });
  homeBtn.addEventListener("mousedown", (e) => e.stopPropagation());
  homeBtn.addEventListener("touchstart", (e) => e.stopPropagation());

  function updateAddBtnVisibility() {
    addBtn.style.display = hasSupabase && authSession && isOwner ? "flex" : "none";
    homeBtn.style.display = hasSupabase && authSession && !isOwner ? "flex" : "none";
    updateShareProfileBtn();
  }

  // ── Share profile ─────────────────────────────────────────────────────────
  let openShareProfile = null;

  async function updateShareProfileBtn() {
    const allowed = () => hasSupabase && authSession && isOwner && baseItems.length > 0;
    if (!allowed()) {
      shareProfileBtn.style.display = "none";
      return;
    }
    const module = await import("./share-profile.js").catch(() => null);
    shareProfileBtn.style.display =
      module && allowed() && module.shareableItems(baseItems).length ? "block" : "none";
  }

  async function getBagImage(item) {
    // Plain <img> fallbacks in the cache can't be read back from a canvas, so skip them
    const cached = imageCache.get(item.number);
    if (cached instanceof ImageBitmap) return cached;
    const resp = await fetch(item.img);
    if (!resp.ok) return null;
    return createImageBitmap(await resp.blob());
  }

  shareProfileBtn.addEventListener("click", async () => {
    shareProfileBtn.disabled = true;
    shareProfileBtn.textContent = "Loading…";
    let opened = false;
    try {
      const { createShareProfile } = await import("./share-profile.js");
      openShareProfile ||= createShareProfile({ getImage: getBagImage });
      opened = await openShareProfile(baseItems, viewingProfile?.username || "");
    } catch (err) {
      console.error(err);
    }
    shareProfileBtn.disabled = false;
    shareProfileBtn.textContent = opened ? "Share" : "Couldn't load";
    if (!opened) setTimeout(() => { shareProfileBtn.textContent = "Share"; }, 2500);
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (isEditing) {
        if (editorInstance?.cancel) editorInstance.cancel();
      } else if (filterOverlay.classList.contains("open")) {
        filterOverlay.classList.remove("open");
        filterOverlay.style.display = "none";
        filterOverlay.style.visibility = "hidden";
      } else {
        closeModal();
      }
    }
  });

  // Deep-link: open recipe modal if URL is /username/number
  const deepLinkNumber = getRouteCoffeeNumber();
  if (deepLinkNumber != null && baseItems.length) {
    const deepItem = baseItems.find((i) => i.number === deepLinkNumber);
    if (deepItem) requestAnimationFrame(() => requestAnimationFrame(() => openModal(deepItem, { pushState: false })));
  }
}

main().catch((err) => {
  console.error(err);
  const app = document.querySelector("#app");
  if (app) app.innerHTML = `<pre style="padding:24px;color:red;">${String(err)}</pre>`;
});
