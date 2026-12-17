import {
  FilesetResolver,
  HandLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/vision_bundle.mjs";

// Pinned PDF.js version (lazy-loaded only when a user uploads a PDF)
const PDFJS_VERSION = "4.5.136";
const PDFJS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`;
const PDFJS_WORKER_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;
const CAL_STORAGE_KEY = "airdeck_calibration_v1";

// ─────────────────────────
// BUILT-IN DEMO DECK
// ─────────────────────────
const DEMO_SLIDES = [
  {
    type: "demo",
    title: "AirDeck: Touchless Presentations",
    subtitle: "Real-time 21-point hand tracking running 100% locally in your browser.",
    bullets: [
      "Upload any PDF or image deck—files never leave your device",
      "Pinch thumb + index finger to annotate live",
      "Swipe an open palm left or right to navigate slides",
    ],
  },
  {
    type: "demo",
    title: "Live Calibration & Signal Filtering",
    subtitle: "Raw webcam landmarks shake frame-to-frame.",
    bullets: [
      "Open Calibrate (top right) to see your real-time pinch ratio meter",
      "Velocity-adaptive EMA stays steady on slow lines and fast on quick moves",
      "Adjustable camera active-zone box reaches every corner comfortably",
    ],
  },
  {
    type: "demo",
    title: "Vector Ink Engine (Per-Slide Memory)",
    subtitle: "Every stroke is stored in normalized 0..1 stage coordinates.",
    bullets: [
      "Annotations persist automatically across every slide and PDF page",
      "Window resizing redraws crisp vector curves with zero blur",
      "Per-slide Undo/Redo stacks, Eraser compositing, and 2x PNG export",
    ],
  },
  {
    type: "demo",
    title: "Try Your Own Slides Now",
    subtitle: "Click Upload Deck or drag a PDF / image set onto this stage.",
    bullets: [
      "PDFs lazy-render page by page so large decks open instantaneously",
      "Annotated PDF and image slides export cleanly via Export PNG",
      "Mouse and keyboard shortcuts remain active with camera off",
    ],
  },
];

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [0, 17], [17, 18], [18, 19], [19, 20],
];

const DEFAULT_CAL = {
  pinchStart: 0.40,
  smoothingPct: 60, // 0 = snappy, 100 = ultra smooth
  marginPct: 16,    // Active camera box border %
  swipePct: 20,     // Horizontal palm travel % to flip slide
};

// ─────────────────────────
// DOM & CANVAS REFERENCES
// ─────────────────────────
const stage = document.getElementById("stage");
const slideContent = document.getElementById("slideContent");
const slideMedia = document.getElementById("slideMedia");
const slideImage = document.getElementById("slideImage");
const pdfCanvas = document.getElementById("pdfCanvas");
const pdfCtx = pdfCanvas.getContext("2d");
const deckLoading = document.getElementById("deckLoading");
const dropBanner = document.getElementById("dropBanner");
const slideCounter = document.getElementById("slideCounter");

const drawCanvas = document.getElementById("drawCanvas");
const drawCtx = drawCanvas.getContext("2d");
const overlayCanvas = document.getElementById("overlayCanvas");
const overlayCtx = overlayCanvas.getContext("2d");
const video = document.getElementById("webcam");
const handCanvas = document.getElementById("handCanvas");
const handCtx = handCanvas.getContext("2d");
const pipBox = document.getElementById("pipBox");
const camBtn = document.getElementById("camBtn");
const statusText = document.getElementById("statusText");
const statusDot = document.getElementById("statusDot");
const gestureBadge = document.getElementById("gestureBadge");

const deckInput = document.getElementById("deckInput");
const uploadBtn = document.getElementById("uploadBtn");
const resetDeckBtn = document.getElementById("resetDeckBtn");
const exportBtn = document.getElementById("exportBtn");
const calibrateBtn = document.getElementById("calibrateBtn");

const swatches = [...document.querySelectorAll(".swatch")];
const sizeBtns = [...document.querySelectorAll("#sizeGroup .tool-btn")];
const eraserBtn = document.getElementById("eraserBtn");
const undoBtn = document.getElementById("undoBtn");
const redoBtn = document.getElementById("redoBtn");
const clearBtn = document.getElementById("clearBtn");

// Calibration UI
const calibrationPanel = document.getElementById("calibrationPanel");
const closeCalBtn = document.getElementById("closeCalBtn");
const livePinchVal = document.getElementById("livePinchVal");
const pinchMeterFill = document.getElementById("pinchMeterFill");
const pinchMeterMarker = document.getElementById("pinchMeterMarker");
const pinchSlider = document.getElementById("pinchSlider");
const smoothSlider = document.getElementById("smoothSlider");
const marginSlider = document.getElementById("marginSlider");
const swipeSlider = document.getElementById("swipeSlider");
const pinchVal = document.getElementById("pinchVal");
const smoothVal = document.getElementById("smoothVal");
const marginVal = document.getElementById("marginVal");
const swipeVal = document.getElementById("swipeVal");
const resetCalBtn = document.getElementById("resetCalBtn");

// ─────────────────────────
// APP & CALIBRATION STATE
// ─────────────────────────
let calibration = loadCalibration();
let slides = [...DEMO_SLIDES];
let currentSlide = 0;
let stageWidth = 1;
let stageHeight = 1;

let slideStrokes = slides.map(() => []);
let slideRedo = slides.map(() => []);

// PDF & uploaded object-URL lifecycle state
let pdfjsLib = null;
let activePdfDoc = null;
let pdfPageCache = new Map(); // pageNum -> HTMLCanvasElement
let activeObjectUrls = [];
let slideRenderToken = 0;

// Brush state
let activeColor = "#38bdf8";
let activeSize = 5;
let isEraser = false;

// Tracking & MediaPipe state
let handLandmarker = null;
let activeDelegate = "GPU";
let cameraActive = false;
let lastVideoTime = -1;
let smoothX = null;
let smoothY = null;
let isPinching = false;
let pinchHoldFrames = 0;
let lastHandSeenTime = 0;
let activeHandStroke = null;
let swipeHistory = [];
let lastSwipeTime = 0;

// Telemetry
let fpsFrameCount = 0;
let fpsWindowStart = 0;
let lastInferenceMs = 0;

// Pointer fallback
let activePointerStroke = null;

// ─────────────────────────
// CALIBRATION PERSISTENCE
// ─────────────────────────
function loadCalibration() {
  try {
    const saved = JSON.parse(localStorage.getItem(CAL_STORAGE_KEY) || "null");
    if (saved && typeof saved === "object") {
      return { ...DEFAULT_CAL, ...saved };
    }
  } catch (_) {
    // Ignore corrupt storage
  }
  return { ...DEFAULT_CAL };
}

function saveCalibration() {
  try {
    localStorage.setItem(CAL_STORAGE_KEY, JSON.stringify(calibration));
  } catch (_) {
    // Ignore storage quota errors
  }
}

function getTrackingParams() {
  const s = calibration.smoothingPct / 100;
  const margin = calibration.marginPct / 100;
  const pinchStart = calibration.pinchStart;
  return {
    marginX: margin,
    marginY: Math.max(0.05, margin - 0.02),
    pinchStart,
    pinchRelease: pinchStart + 0.14, // Keep hysteresis gap fixed so it never inverts
    pinchConfirmFrames: 2,
    dropGraceMs: 180,
    deadband: 0.001 + s * 0.0035,
    minAlpha: 0.42 - s * 0.32,       // 0.42 (snappy) -> 0.10 (ultra smooth)
    maxAlpha: 0.78 - s * 0.25,
    swipeDist: calibration.swipePct / 100,
    swipeWindowMs: 320,
    swipeCooldownMs: 850,
  };
}

function syncCalibrationUI() {
  pinchSlider.value = calibration.pinchStart.toFixed(2);
  smoothSlider.value = String(calibration.smoothingPct);
  marginSlider.value = String(calibration.marginPct);
  swipeSlider.value = String(calibration.swipePct);

  pinchVal.textContent = calibration.pinchStart.toFixed(2);
  smoothVal.textContent = `${calibration.smoothingPct}%`;
  marginVal.textContent = `${calibration.marginPct}%`;
  swipeVal.textContent = `${calibration.swipePct}%`;
  pinchMeterMarker.style.left = `${Math.min(100, calibration.pinchStart * 100)}%`;
}

function updateLivePinchMeter(ratio) {
  if (calibrationPanel.hidden) return;
  if (ratio === null) {
    livePinchVal.textContent = "--";
    pinchMeterFill.style.width = "0%";
    pinchMeterFill.classList.remove("pinched");
    return;
  }
  livePinchVal.textContent = ratio.toFixed(2);
  pinchMeterFill.style.width = `${Math.min(100, Math.max(0, ratio * 100))}%`;
  pinchMeterFill.classList.toggle("pinched", isPinching);
}

function toggleCalibrationPanel(forceOpen) {
  const shouldOpen =
    typeof forceOpen === "boolean" ? forceOpen : calibrationPanel.hidden;
  calibrationPanel.hidden = !shouldOpen;
  calibrateBtn.classList.toggle("active-toggle", shouldOpen);
}

calibrateBtn.addEventListener("click", () => toggleCalibrationPanel());
closeCalBtn.addEventListener("click", () => toggleCalibrationPanel(false));

pinchSlider.addEventListener("input", () => {
  calibration.pinchStart = Number(pinchSlider.value);
  syncCalibrationUI();
  saveCalibration();
});

smoothSlider.addEventListener("input", () => {
  calibration.smoothingPct = Number(smoothSlider.value);
  syncCalibrationUI();
  saveCalibration();
});

marginSlider.addEventListener("input", () => {
  calibration.marginPct = Number(marginSlider.value);
  syncCalibrationUI();
  saveCalibration();
});

swipeSlider.addEventListener("input", () => {
  calibration.swipePct = Number(swipeSlider.value);
  syncCalibrationUI();
  saveCalibration();
});

resetCalBtn.addEventListener("click", () => {
  calibration = { ...DEFAULT_CAL };
  syncCalibrationUI();
  saveCalibration();
});

// ─────────────────────────
// CUSTOM DECK LOADER (PDF & IMAGES)
// ─────────────────────────
async function ensurePdfJs() {
  if (pdfjsLib) return pdfjsLib;
  deckLoading.textContent = "Loading PDF engine...";
  deckLoading.hidden = false;
  const mod = await import(PDFJS_URL);
  mod.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
  pdfjsLib = mod;
  return pdfjsLib;
}

async function cleanupCustomDeck() {
  for (const url of activeObjectUrls) {
    URL.revokeObjectURL(url);
  }
  activeObjectUrls = [];
  pdfPageCache.clear();

  if (activePdfDoc) {
    try {
      await activePdfDoc.destroy();
    } catch (_) {
      // Ignore teardown errors
    }
    activePdfDoc = null;
  }
}

function resetDeckState(newSlides, isCustom) {
  slides = newSlides;
  currentSlide = 0;
  slideStrokes = slides.map(() => []);
  slideRedo = slides.map(() => []);
  activeHandStroke = null;
  activePointerStroke = null;
  resetDeckBtn.hidden = !isCustom;
  renderSlide();
}

async function loadPdfFile(file) {
  deckLoading.textContent = `Opening ${file.name}...`;
  deckLoading.hidden = false;

  try {
    const lib = await ensurePdfJs();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const doc = await lib.getDocument({ data: bytes }).promise;

    await cleanupCustomDeck();
    activePdfDoc = doc;

    const pdfSlides = Array.from({ length: doc.numPages }, (_, i) => ({
      type: "pdf",
      pageNum: i + 1,
      name: file.name,
    }));

    resetDeckState(pdfSlides, true);
  } catch (err) {
    console.error("PDF load failed:", err);
    alert(`Could not open PDF: ${err.message || "Invalid or encrypted file."}`);
  } finally {
    deckLoading.hidden = true;
  }
}

async function loadImageFiles(fileList) {
  const imageFiles = [...fileList]
    .filter((f) => f.type.startsWith("image/"))
    .sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
    );

  if (imageFiles.length === 0) return;

  await cleanupCustomDeck();

  const imgSlides = imageFiles.map((file) => {
    const url = URL.createObjectURL(file);
    activeObjectUrls.push(url);
    return { type: "image", url, name: file.name };
  });

  resetDeckState(imgSlides, true);
}

async function handleUploadedFiles(files) {
  if (!files || files.length === 0) return;
  const list = [...files];
  const pdf = list.find(
    (f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")
  );

  if (pdf) {
    await loadPdfFile(pdf);
  } else {
    const images = list.filter((f) => f.type.startsWith("image/"));
    if (images.length > 0) {
      await loadImageFiles(images);
    } else {
      alert("Please upload a PDF file or PNG/JPG/WebP slide images.");
    }
  }
}

async function renderPdfPageToCache(pageNum) {
  if (pdfPageCache.has(pageNum)) return pdfPageCache.get(pageNum);
  if (!activePdfDoc) return null;

  const page = await activePdfDoc.getPage(pageNum);
  // Render at crisp ~2x target resolution capped for smooth memory usage
  const baseViewport = page.getViewport({ scale: 1 });
  const targetWidth = Math.min(Math.max(stageWidth * 1.8, 1280), 2200);
  const scale = targetWidth / baseViewport.width;
  const viewport = page.getViewport({ scale });

  const offscreen = document.createElement("canvas");
  offscreen.width = Math.round(viewport.width);
  offscreen.height = Math.round(viewport.height);

  await page.render({
    canvasContext: offscreen.getContext("2d"),
    viewport,
  }).promise;

  // Keep memory bounded on very large PDFs (cache up to 15 pages)
  if (pdfPageCache.size >= 15) {
    const oldestKey = pdfPageCache.keys().next().value;
    pdfPageCache.delete(oldestKey);
  }
  pdfPageCache.set(pageNum, offscreen);
  return offscreen;
}

uploadBtn.addEventListener("click", () => deckInput.click());
deckInput.addEventListener("change", async (e) => {
  await handleUploadedFiles(e.target.files);
  deckInput.value = "";
});

resetDeckBtn.addEventListener("click", async () => {
  await cleanupCustomDeck();
  resetDeckState([...DEMO_SLIDES], false);
});

// Drag-and-drop PDF/images directly onto stage
let dragCounter = 0;
stage.addEventListener("dragenter", (e) => {
  e.preventDefault();
  dragCounter++;
  stage.classList.add("drag-over");
  dropBanner.hidden = false;
});

stage.addEventListener("dragover", (e) => {
  e.preventDefault();
});

stage.addEventListener("dragleave", (e) => {
  e.preventDefault();
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) {
    stage.classList.remove("drag-over");
    dropBanner.hidden = true;
  }
});

stage.addEventListener("drop", async (e) => {
  e.preventDefault();
  dragCounter = 0;
  stage.classList.remove("drag-over");
  dropBanner.hidden = true;
  await handleUploadedFiles(e.dataTransfer?.files);
});

// ─────────────────────────
// VECTOR INK ENGINE
// ─────────────────────────
function currentStrokes() {
  return slideStrokes[currentSlide];
}

function currentRedoStack() {
  return slideRedo[currentSlide];
}

function updateToolbarState() {
  const hasStrokes = currentStrokes().length > 0;
  const hasRedo = currentRedoStack().length > 0;
  undoBtn.disabled = !hasStrokes;
  clearBtn.disabled = !hasStrokes;
  redoBtn.disabled = !hasRedo;
}

function createStroke(nx, ny) {
  const stroke = {
    color: activeColor,
    size: isEraser ? activeSize * 4 : activeSize,
    isEraser,
    points: [{ x: nx, y: ny }],
  };
  currentStrokes().push(stroke);
  currentRedoStack().length = 0;
  updateToolbarState();
  return stroke;
}

function appendPoint(stroke, nx, ny) {
  const pts = stroke.points;
  const last = pts[pts.length - 1];
  if (Math.hypot(nx - last.x, ny - last.y) < 0.002) return;
  pts.push({ x: nx, y: ny });
}

function renderStroke(ctx, stroke, width, height) {
  const pts = stroke.points;
  if (pts.length === 0) return;

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = stroke.size;

  if (stroke.isEraser) {
    ctx.globalCompositeOperation = "destination-out";
    ctx.strokeStyle = "rgba(0,0,0,1)";
    ctx.fillStyle = "rgba(0,0,0,1)";
  } else {
    ctx.globalCompositeOperation = "source-over";
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
  }

  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0].x * width, pts[0].y * height, stroke.size / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(pts[0].x * width, pts[0].y * height);

  for (let i = 1; i < pts.length - 1; i++) {
    const xc = ((pts[i].x + pts[i + 1].x) / 2) * width;
    const yc = ((pts[i].y + pts[i + 1].y) / 2) * height;
    ctx.quadraticCurveTo(pts[i].x * width, pts[i].y * height, xc, yc);
  }

  const last = pts[pts.length - 1];
  ctx.lineTo(last.x * width, last.y * height);
  ctx.stroke();
  ctx.restore();
}

function redrawInk() {
  drawCtx.clearRect(0, 0, stageWidth, stageHeight);
  for (const stroke of currentStrokes()) {
    renderStroke(drawCtx, stroke, stageWidth, stageHeight);
  }
}

function undo() {
  const strokes = currentStrokes();
  if (strokes.length === 0) return;
  currentRedoStack().push(strokes.pop());
  activeHandStroke = null;
  activePointerStroke = null;
  redrawInk();
  updateToolbarState();
}

function redo() {
  const redoStack = currentRedoStack();
  if (redoStack.length === 0) return;
  currentStrokes().push(redoStack.pop());
  redrawInk();
  updateToolbarState();
}

function clearInk() {
  if (currentStrokes().length === 0) return;
  currentStrokes().length = 0;
  currentRedoStack().length = 0;
  activeHandStroke = null;
  activePointerStroke = null;
  redrawInk();
  updateToolbarState();
}

// ─────────────────────────
// SLIDE RENDERING & EXPORT
// ─────────────────────────
async function renderSlide() {
  const token = ++slideRenderToken;
  const s = slides[currentSlide];
  slideCounter.textContent = `${currentSlide + 1} / ${slides.length}`;
  redrawInk();
  updateToolbarState();

  if (s.type === "demo") {
    slideMedia.hidden = true;
    slideContent.hidden = false;
    slideContent.innerHTML = `
      <h1>${s.title}</h1>
      <p>${s.subtitle}</p>
      <ul>${s.bullets.map((b) => `<li>${b}</li>`).join("")}</ul>
    `;
    return;
  }

  slideContent.hidden = true;
  slideMedia.hidden = false;

  if (s.type === "image") {
    pdfCanvas.hidden = true;
    slideImage.hidden = false;
    slideImage.src = s.url;
    return;
  }

  if (s.type === "pdf") {
    slideImage.hidden = true;
    pdfCanvas.hidden = false;
    deckLoading.textContent = `Rendering page ${s.pageNum}...`;
    deckLoading.hidden = false;

    try {
      const rendered = await renderPdfPageToCache(s.pageNum);
      if (token !== slideRenderToken || !rendered) return;
      pdfCanvas.width = rendered.width;
      pdfCanvas.height = rendered.height;
      pdfCtx.clearRect(0, 0, rendered.width, rendered.height);
      pdfCtx.drawImage(rendered, 0, 0);
    } catch (err) {
      console.error("Page render error:", err);
    } finally {
      if (token === slideRenderToken) {
        deckLoading.hidden = true;
      }
    }
  }
}

function goSlide(delta) {
  const next = Math.max(0, Math.min(slides.length - 1, currentSlide + delta));
  if (next !== currentSlide) {
    activeHandStroke = null;
    activePointerStroke = null;
    currentSlide = next;
    renderSlide();
  }
}

function resizeCanvases() {
  const rect = stage.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  stageWidth = Math.max(rect.width, 1);
  stageHeight = Math.max(rect.height, 1);

  for (const [canvas, ctx] of [
    [drawCanvas, drawCtx],
    [overlayCanvas, overlayCtx],
  ]) {
    canvas.width = Math.round(stageWidth * dpr);
    canvas.height = Math.round(stageHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  redrawInk();
}

function drawWrappedText(ctx, text, x, y, maxWidth, lineHeight) {
  const words = text.split(" ");
  let line = "";
  let cursorY = y;

  for (const word of words) {
    const testLine = line ? `${line} ${word}` : word;
    if (ctx.measureText(testLine).width > maxWidth && line) {
      ctx.fillText(line, x, cursorY);
      line = word;
      cursorY += lineHeight;
    } else {
      line = testLine;
    }
  }
  if (line) {
    ctx.fillText(line, x, cursorY);
    cursorY += lineHeight;
  }
  return cursorY;
}

function drawContained(ctx, source, srcW, srcH, boxW, boxH) {
  const scale = Math.min(boxW / srcW, boxH / srcH);
  const drawW = srcW * scale;
  const drawH = srcH * scale;
  const offsetX = (boxW - drawW) / 2;
  const offsetY = (boxH - drawH) / 2;
  ctx.drawImage(source, offsetX, offsetY, drawW, drawH);
}

async function exportSlidePNG() {
  const scale = 2;
  const out = document.createElement("canvas");
  out.width = Math.round(stageWidth * scale);
  out.height = Math.round(stageHeight * scale);
  const ctx = out.getContext("2d");
  ctx.scale(scale, scale);

  const s = slides[currentSlide];
  ctx.fillStyle = s.type === "demo" ? "#111827" : "#0f172a";
  ctx.fillRect(0, 0, stageWidth, stageHeight);

  if (s.type === "demo") {
    const padX = 64;
    const maxW = Math.max(stageWidth - padX * 2, 240);
    let y = Math.max(stageHeight * 0.24, 96);

    ctx.fillStyle = "#ffffff";
    ctx.font = "700 38px system-ui, -apple-system, sans-serif";
    y = drawWrappedText(ctx, s.title, padX, y, maxW, 46) + 12;

    ctx.fillStyle = "#94a3b8";
    ctx.font = "400 20px system-ui, -apple-system, sans-serif";
    y = drawWrappedText(ctx, s.subtitle, padX, y, maxW, 30) + 16;

    ctx.fillStyle = "#cbd5e1";
    ctx.font = "400 18px system-ui, -apple-system, sans-serif";
    for (const bullet of s.bullets) {
      y = drawWrappedText(ctx, `•  ${bullet}`, padX + 8, y, maxW - 16, 28) + 6;
    }
  } else if (s.type === "image" && slideImage.naturalWidth > 0) {
    drawContained(
      ctx,
      slideImage,
      slideImage.naturalWidth,
      slideImage.naturalHeight,
      stageWidth,
      stageHeight
    );
  } else if (s.type === "pdf") {
    const cached = await renderPdfPageToCache(s.pageNum);
    if (cached) {
      drawContained(ctx, cached, cached.width, cached.height, stageWidth, stageHeight);
    }
  }

  // Composite transparent vector ink layer on top
  ctx.drawImage(drawCanvas, 0, 0, stageWidth, stageHeight);

  const link = document.createElement("a");
  link.download = `airdeck-slide-${currentSlide + 1}.png`;
  link.href = out.toDataURL("image/png");
  link.click();
}

function drawCursorOverlay(x, y, mode) {
  overlayCtx.clearRect(0, 0, stageWidth, stageHeight);
  overlayCtx.save();

  if (mode === "erase") {
    overlayCtx.beginPath();
    overlayCtx.arc(x, y, (activeSize * 4) / 2, 0, Math.PI * 2);
    overlayCtx.strokeStyle = "#f8fafc";
    overlayCtx.lineWidth = 2;
    overlayCtx.setLineDash([4, 4]);
    overlayCtx.stroke();
  } else {
    const color = mode === "draw" ? activeColor : "#ef4444";
    const radius = mode === "draw" ? Math.max(activeSize * 0.9, 5) : 9;
    overlayCtx.beginPath();
    overlayCtx.arc(x, y, radius, 0, Math.PI * 2);
    overlayCtx.fillStyle = color;
    overlayCtx.shadowColor = color;
    overlayCtx.shadowBlur = 16;
    overlayCtx.fill();
  }

  overlayCtx.restore();
}

// ─────────────────────────
// TOOLBAR CONTROLS
// ─────────────────────────
function setColor(hex) {
  activeColor = hex;
  isEraser = false;
  eraserBtn.classList.remove("active");
  swatches.forEach((btn) =>
    btn.classList.toggle("active", btn.dataset.color === hex)
  );
}

function setSize(size) {
  activeSize = Number(size);
  sizeBtns.forEach((btn) =>
    btn.classList.toggle("active", Number(btn.dataset.size) === activeSize)
  );
}

function toggleEraser(forceState) {
  isEraser = typeof forceState === "boolean" ? forceState : !isEraser;
  eraserBtn.classList.toggle("active", isEraser);
  if (isEraser) {
    swatches.forEach((btn) => btn.classList.remove("active"));
  } else {
    swatches.forEach((btn) =>
      btn.classList.toggle("active", btn.dataset.color === activeColor)
    );
  }
}

swatches.forEach((btn) =>
  btn.addEventListener("click", () => setColor(btn.dataset.color))
);
sizeBtns.forEach((btn) =>
  btn.addEventListener("click", () => setSize(btn.dataset.size))
);
eraserBtn.addEventListener("click", () => toggleEraser());
undoBtn.addEventListener("click", undo);
redoBtn.addEventListener("click", redo);
clearBtn.addEventListener("click", clearInk);
exportBtn.addEventListener("click", exportSlidePNG);

// ─────────────────────────
// MEDIAPIPE HAND TRACKING
// ─────────────────────────
async function createLandmarker(vision, delegate) {
  return HandLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath:
        "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
      delegate,
    },
    runningMode: "VIDEO",
    numHands: 1,
    minHandDetectionConfidence: 0.5,
    minHandPresenceConfidence: 0.4,
    minTrackingConfidence: 0.4,
  });
}

async function initHandLandmarker() {
  statusText.textContent = "Loading MediaPipe model (~8 MB)...";
  const vision = await FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/wasm"
  );

  try {
    handLandmarker = await createLandmarker(vision, "GPU");
    activeDelegate = "GPU";
  } catch (gpuErr) {
    console.warn("GPU delegate failed, falling back to CPU:", gpuErr);
    handLandmarker = await createLandmarker(vision, "CPU");
    activeDelegate = "CPU";
  }
}

async function toggleCamera() {
  if (cameraActive) {
    stopCamera();
    return;
  }

  camBtn.disabled = true;
  try {
    if (!handLandmarker) {
      await initHandLandmarker();
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: 640 },
        height: { ideal: 480 },
        frameRate: { ideal: 30 },
        facingMode: "user",
      },
      audio: false,
    });

    video.srcObject = stream;
    await video.play();

    handCanvas.width = video.videoWidth || 640;
    handCanvas.height = video.videoHeight || 480;
    pipBox.classList.add("active");
    statusDot.classList.add("live");
    statusText.textContent = `Camera Live (${activeDelegate})`;
    camBtn.textContent = "Stop Camera";
    cameraActive = true;
    fpsFrameCount = 0;
    fpsWindowStart = performance.now();
    requestAnimationFrame(processFrame);
  } catch (err) {
    console.error(err);
    statusText.textContent = `Camera error: ${err.message}`;
  } finally {
    camBtn.disabled = false;
  }
}

function resetTrackingState() {
  activeHandStroke = null;
  isPinching = false;
  pinchHoldFrames = 0;
  smoothX = null;
  smoothY = null;
  swipeHistory = [];
  updateLivePinchMeter(null);
}

function stopCamera() {
  cameraActive = false;
  if (video.srcObject) {
    video.srcObject.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  }
  pipBox.classList.remove("active");
  statusDot.classList.remove("live");
  statusText.textContent = "Mouse Mode (Camera Off)";
  camBtn.textContent = "Enable Camera";
  overlayCtx.clearRect(0, 0, stageWidth, stageHeight);
  handCtx.clearRect(0, 0, handCanvas.width, handCanvas.height);
  resetTrackingState();
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function isFingerExtended(lm, tipIdx, pipIdx) {
  return dist(lm[tipIdx], lm[0]) > dist(lm[pipIdx], lm[0]) * 1.15;
}

function mapToActiveZone(val, margin) {
  return Math.min(1, Math.max(0, (val - margin) / (1 - margin * 2)));
}

function drawPipOverlay(lm, cfg) {
  const w = handCanvas.width;
  const h = handCanvas.height;
  handCtx.clearRect(0, 0, w, h);

  handCtx.save();
  handCtx.strokeStyle = "rgba(148, 163, 184, 0.5)";
  handCtx.lineWidth = 2;
  handCtx.setLineDash([6, 6]);
  handCtx.strokeRect(
    cfg.marginX * w,
    cfg.marginY * h,
    (1 - cfg.marginX * 2) * w,
    (1 - cfg.marginY * 2) * h
  );
  handCtx.restore();

  if (!lm) return;

  handCtx.strokeStyle = "rgba(226, 232, 240, 0.7)";
  handCtx.lineWidth = 2;
  handCtx.beginPath();
  for (const [a, b] of HAND_CONNECTIONS) {
    handCtx.moveTo(lm[a].x * w, lm[a].y * h);
    handCtx.lineTo(lm[b].x * w, lm[b].y * h);
  }
  handCtx.stroke();

  for (let i = 0; i < lm.length; i++) {
    const isPinchTip = i === 4 || i === 8;
    handCtx.fillStyle = isPinchTip
      ? isPinching ? "#22c55e" : "#facc15"
      : isEraser ? "#f8fafc" : activeColor;
    handCtx.beginPath();
    handCtx.arc(lm[i].x * w, lm[i].y * h, isPinchTip ? 5 : 3, 0, Math.PI * 2);
    handCtx.fill();
  }
}

function handleLandmarks(lm, now) {
  const cfg = getTrackingParams();
  lastHandSeenTime = now;

  const handScale = Math.max(dist(lm[0], lm[9]), 0.001);
  const pinchRatio = dist(lm[4], lm[8]) / handScale;

  if (!isPinching && pinchRatio < cfg.pinchStart) {
    isPinching = true;
  } else if (isPinching && pinchRatio > cfg.pinchRelease) {
    isPinching = false;
  }

  pinchHoldFrames = isPinching ? pinchHoldFrames + 1 : 0;
  updateLivePinchMeter(pinchRatio);
  drawPipOverlay(lm, cfg);

  const indexUp = isFingerExtended(lm, 8, 6);
  const middleUp = isFingerExtended(lm, 12, 10);
  const ringUp = isFingerExtended(lm, 16, 14);
  const pinkyUp = isFingerExtended(lm, 20, 18);
  const openPalm = indexUp && middleUp && ringUp && pinkyUp && !isPinching;

  const anchorX = isPinching ? (lm[4].x + lm[8].x) * 0.5 : lm[8].x;
  const anchorY = isPinching ? (lm[4].y + lm[8].y) * 0.5 : lm[8].y;

  const rawNX = mapToActiveZone(1 - anchorX, cfg.marginX);
  const rawNY = mapToActiveZone(anchorY, cfg.marginY);

  if (smoothX === null) {
    smoothX = rawNX;
    smoothY = rawNY;
  } else {
    const delta = Math.hypot(rawNX - smoothX, rawNY - smoothY);
    if (delta > cfg.deadband) {
      const alpha = Math.min(cfg.maxAlpha, Math.max(cfg.minAlpha, delta * 14));
      smoothX += alpha * (rawNX - smoothX);
      smoothY += alpha * (rawNY - smoothY);
    }
  }

  const px = smoothX * stageWidth;
  const py = smoothY * stageHeight;

  // 1) Open-palm horizontal swipe
  if (openPalm) {
    activeHandStroke = null;
    gestureBadge.textContent = "OPEN PALM";
    overlayCtx.clearRect(0, 0, stageWidth, stageHeight);

    const palmX = 1 - lm[9].x;
    swipeHistory.push({ x: palmX, t: now });
    swipeHistory = swipeHistory.filter((p) => now - p.t <= cfg.swipeWindowMs);

    if (
      swipeHistory.length >= 4 &&
      now - lastSwipeTime > cfg.swipeCooldownMs
    ) {
      const dx = swipeHistory[swipeHistory.length - 1].x - swipeHistory[0].x;
      if (dx < -cfg.swipeDist) {
        goSlide(1);
        lastSwipeTime = now;
        swipeHistory = [];
        gestureBadge.textContent = "SWIPE → NEXT";
      } else if (dx > cfg.swipeDist) {
        goSlide(-1);
        lastSwipeTime = now;
        swipeHistory = [];
        gestureBadge.textContent = "SWIPE ← PREV";
      }
    }
    return;
  }

  swipeHistory = [];

  // 2) Confirmed pinch -> draw or erase
  if (isPinching && pinchHoldFrames >= cfg.pinchConfirmFrames) {
    gestureBadge.textContent = isEraser ? "ERASING" : "DRAWING";
    drawCursorOverlay(px, py, isEraser ? "erase" : "draw");

    if (!activeHandStroke) {
      activeHandStroke = createStroke(smoothX, smoothY);
    } else {
      appendPoint(activeHandStroke, smoothX, smoothY);
    }
    redrawInk();
    return;
  }

  // 3) Index pointer -> laser mode
  activeHandStroke = null;
  if (indexUp && !middleUp) {
    gestureBadge.textContent = "LASER";
    drawCursorOverlay(px, py, "laser");
  } else {
    gestureBadge.textContent = "IDLE";
    overlayCtx.clearRect(0, 0, stageWidth, stageHeight);
  }
}

function processFrame() {
  if (!cameraActive) return;

  if (video.readyState >= 2 && video.currentTime !== lastVideoTime) {
    lastVideoTime = video.currentTime;
    const t0 = performance.now();
    const results = handLandmarker.detectForVideo(video, t0);
    lastInferenceMs = performance.now() - t0;

    fpsFrameCount++;
    const elapsed = t0 - fpsWindowStart;
    if (elapsed >= 500) {
      const fps = Math.round((fpsFrameCount * 1000) / elapsed);
      statusText.textContent = `${activeDelegate} · ${fps} FPS · ${Math.round(lastInferenceMs)} ms`;
      fpsFrameCount = 0;
      fpsWindowStart = t0;
    }

    const cfg = getTrackingParams();
    if (results.landmarks && results.landmarks.length > 0) {
      handleLandmarks(results.landmarks[0], t0);
    } else {
      drawPipOverlay(null, cfg);
      if (t0 - lastHandSeenTime > cfg.dropGraceMs) {
        overlayCtx.clearRect(0, 0, stageWidth, stageHeight);
        gestureBadge.textContent = "NO HAND";
        resetTrackingState();
      }
    }
  }

  requestAnimationFrame(processFrame);
}

// ─────────────────────────
// MOUSE / TOUCH & KEYBOARD
// ─────────────────────────
function pointerToNormalized(e) {
  const rect = drawCanvas.getBoundingClientRect();
  return {
    nx: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
    ny: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
  };
}

drawCanvas.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  drawCanvas.setPointerCapture(e.pointerId);
  const { nx, ny } = pointerToNormalized(e);
  activePointerStroke = createStroke(nx, ny);
  redrawInk();
});

drawCanvas.addEventListener("pointermove", (e) => {
  if (!activePointerStroke) return;
  const { nx, ny } = pointerToNormalized(e);
  appendPoint(activePointerStroke, nx, ny);
  redrawInk();
});

function endPointerStroke() {
  activePointerStroke = null;
}

drawCanvas.addEventListener("pointerup", endPointerStroke);
drawCanvas.addEventListener("pointercancel", endPointerStroke);

document.getElementById("prevBtn").addEventListener("click", () => goSlide(-1));
document.getElementById("nextBtn").addEventListener("click", () => goSlide(1));
camBtn.addEventListener("click", toggleCamera);

window.addEventListener("keydown", (e) => {
  if (e.target.matches("input, textarea")) return;

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
    e.preventDefault();
    e.shiftKey ? redo() : undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
    e.preventDefault();
    redo();
    return;
  }

  if (e.key === "ArrowRight") goSlide(1);
  else if (e.key === "ArrowLeft") goSlide(-1);
  else if (e.key === "Escape" && !calibrationPanel.hidden) toggleCalibrationPanel(false);
  else if (e.key.toLowerCase() === "e") toggleEraser();
  else if (e.key.toLowerCase() === "c") clearInk();
  else if (["1", "2", "3", "4", "5"].includes(e.key)) {
    const swatch = swatches[Number(e.key) - 1];
    if (swatch) setColor(swatch.dataset.color);
  }
});

window.addEventListener("resize", resizeCanvases);
syncCalibrationUI();
resizeCanvases();
renderSlide();