import {
  FilesetResolver,
  HandLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/vision_bundle.mjs";

// ─────────────────────────
// DEMO SLIDES
// ─────────────────────────
const SLIDES = [
  {
    title: "AirDeck: Touchless Presentations",
    subtitle: "Real-time 21-point hand tracking running 100% locally in your browser.",
    bullets: [
      "Zero backend servers or API costs",
      "Pinch thumb + index finger to annotate live",
      "Swipe an open palm left or right to change slides",
    ],
  },
  {
    title: "How Smoothing Eliminates Jitter",
    subtitle: "Raw webcam landmarks shake frame-to-frame.",
    bullets: [
      "Exponential Moving Average (EMA) stabilizes fingertip tracking",
      "Pinch distance is normalized by palm size (wrist → middle knuckle)",
      "Hysteresis thresholds prevent flickering strokes",
    ],
  },
  {
    title: "Vector Ink Engine (Per-Slide Memory)",
    subtitle: "Every stroke is stored in normalized 0..1 stage coordinates.",
    bullets: [
      "Annotations persist automatically as you move between slides",
      "Window resizing redraws crisp vector curves with zero blur",
      "Per-slide Undo/Redo stacks and transparent Eraser compositing",
    ],
  },
  {
    title: "Next Milestones Before Jan 2",
    subtitle: "Roadmap for turning this prototype into a portfolio release.",
    bullets: [
      "Upload custom image decks or PDFs rendered via pdf.js",
      "On-screen gesture calibration & live FPS telemetry HUD",
      "Polish mobile responsiveness and technical README",
    ],
  },
];

// ─────────────────────────
// DOM & CANVAS REFERENCES
// ─────────────────────────
const stage = document.getElementById("stage");
const slideContent = document.getElementById("slideContent");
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

const swatches = [...document.querySelectorAll(".swatch")];
const sizeBtns = [...document.querySelectorAll("#sizeGroup .tool-btn")];
const eraserBtn = document.getElementById("eraserBtn");
const undoBtn = document.getElementById("undoBtn");
const redoBtn = document.getElementById("redoBtn");
const clearBtn = document.getElementById("clearBtn");
const exportBtn = document.getElementById("exportBtn");

// ─────────────────────────
// APP STATE
// ─────────────────────────
let currentSlide = 0;
let stageWidth = 1;
let stageHeight = 1;

// Per-slide vector stroke stacks (points stored in normalized 0..1 coords)
const slideStrokes = SLIDES.map(() => []);
const slideRedo = SLIDES.map(() => []);

// Brush state
let activeColor = "#38bdf8";
let activeSize = 5;
let isEraser = false;

// Tracking & MediaPipe state
let handLandmarker = null;
let cameraActive = false;
let lastVideoTime = -1;
let smoothX = null;
let smoothY = null;
let isPinching = false;
let activeHandStroke = null;
let swipeHistory = [];
let lastSwipeTime = 0;

// Mouse / touch fallback state
let activePointerStroke = null;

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
  // Skip sub-pixel micro-jitter so point arrays stay compact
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

  // Smooth quadratic interpolation through segment midpoints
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
// SLIDES, RESIZE & EXPORT
// ─────────────────────────
function renderSlide() {
  const s = SLIDES[currentSlide];
  slideContent.innerHTML = `
    <h1>${s.title}</h1>
    <p>${s.subtitle}</p>
    <ul>${s.bullets.map((b) => `<li>${b}</li>`).join("")}</ul>
  `;
  slideCounter.textContent = `${currentSlide + 1} / ${SLIDES.length}`;
  redrawInk();
  updateToolbarState();
}

function goSlide(delta) {
  const next = Math.max(0, Math.min(SLIDES.length - 1, currentSlide + delta));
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

function exportSlidePNG() {
  const scale = 2;
  const out = document.createElement("canvas");
  out.width = Math.round(stageWidth * scale);
  out.height = Math.round(stageHeight * scale);
  const ctx = out.getContext("2d");
  ctx.scale(scale, scale);

  // 1) Slide background
  ctx.fillStyle = "#111827";
  ctx.fillRect(0, 0, stageWidth, stageHeight);

  // 2) Render slide typography cleanly
  const s = SLIDES[currentSlide];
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

  // 3) Composite transparent ink layer on top (preserves erased areas cleanly)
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
async function initHandLandmarker() {
  statusText.textContent = "Loading MediaPipe model (~8 MB)...";
  const vision = await FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/wasm"
  );

  handLandmarker = await HandLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath:
        "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
      delegate: "GPU",
    },
    runningMode: "VIDEO",
    numHands: 1,
  });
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
      video: { width: 640, height: 480, facingMode: "user" },
      audio: false,
    });

    video.srcObject = stream;
    await video.play();

    handCanvas.width = video.videoWidth || 640;
    handCanvas.height = video.videoHeight || 480;
    pipBox.classList.add("active");
    statusDot.classList.add("live");
    statusText.textContent = "Camera Tracking Live";
    camBtn.textContent = "Stop Camera";
    cameraActive = true;
    requestAnimationFrame(processFrame);
  } catch (err) {
    console.error(err);
    statusText.textContent = `Camera error: ${err.message}`;
  } finally {
    camBtn.disabled = false;
  }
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
  activeHandStroke = null;
  isPinching = false;
  smoothX = null;
  smoothY = null;
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function handleLandmarks(lm, now) {
  handCtx.clearRect(0, 0, handCanvas.width, handCanvas.height);
  handCtx.fillStyle = isEraser ? "#f8fafc" : activeColor;
  for (const pt of lm) {
    handCtx.beginPath();
    handCtx.arc(pt.x * handCanvas.width, pt.y * handCanvas.height, 4, 0, Math.PI * 2);
    handCtx.fill();
  }

  // Scale-invariant pinch ratio with hysteresis
  const handScale = Math.max(dist(lm[0], lm[9]), 0.001);
  const pinchRatio = dist(lm[4], lm[8]) / handScale;

  if (!isPinching && pinchRatio < 0.32) isPinching = true;
  else if (isPinching && pinchRatio > 0.45) isPinching = false;

  const indexUp = lm[8].y < lm[6].y;
  const middleUp = lm[12].y < lm[10].y;
  const ringUp = lm[16].y < lm[14].y;
  const pinkyUp = lm[20].y < lm[18].y;
  const openPalm = indexUp && middleUp && ringUp && pinkyUp && !isPinching;

  // Mirror X in normalized 0..1 coordinates
  const rawNX = Math.min(1, Math.max(0, 1 - lm[8].x));
  const rawNY = Math.min(1, Math.max(0, lm[8].y));

  const alpha = 0.35;
  smoothX = smoothX === null ? rawNX : smoothX + alpha * (rawNX - smoothX);
  smoothY = smoothY === null ? rawNY : smoothY + alpha * (rawNY - smoothY);

  const px = smoothX * stageWidth;
  const py = smoothY * stageHeight;

  // 1) Open-palm horizontal swipe
  if (openPalm) {
    activeHandStroke = null;
    gestureBadge.textContent = "OPEN PALM";
    overlayCtx.clearRect(0, 0, stageWidth, stageHeight);

    const wristX = 1 - lm[0].x;
    swipeHistory.push({ x: wristX, t: now });
    swipeHistory = swipeHistory.filter((p) => now - p.t <= 300);

    if (swipeHistory.length >= 4 && now - lastSwipeTime > 900) {
      const dx = swipeHistory[swipeHistory.length - 1].x - swipeHistory[0].x;
      if (dx < -0.22) {
        goSlide(1);
        lastSwipeTime = now;
        swipeHistory = [];
        gestureBadge.textContent = "SWIPE → NEXT";
      } else if (dx > 0.22) {
        goSlide(-1);
        lastSwipeTime = now;
        swipeHistory = [];
        gestureBadge.textContent = "SWIPE ← PREV";
      }
    }
    return;
  }

  swipeHistory = [];

  // 2) Pinch to draw or erase
  if (isPinching) {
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

  // 3) Index pointer (laser mode)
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
    const now = performance.now();
    const results = handLandmarker.detectForVideo(video, now);

    if (results.landmarks && results.landmarks.length > 0) {
      handleLandmarks(results.landmarks[0], now);
    } else {
      handCtx.clearRect(0, 0, handCanvas.width, handCanvas.height);
      overlayCtx.clearRect(0, 0, stageWidth, stageHeight);
      gestureBadge.textContent = "NO HAND";
      activeHandStroke = null;
      smoothX = null;
      smoothY = null;
      isPinching = false;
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
  else if (e.key.toLowerCase() === "e") toggleEraser();
  else if (e.key.toLowerCase() === "c") clearInk();
  else if (["1", "2", "3", "4", "5"].includes(e.key)) {
    const swatch = swatches[Number(e.key) - 1];
    if (swatch) setColor(swatch.dataset.color);
  }
});

window.addEventListener("resize", resizeCanvases);
resizeCanvases();
renderSlide();