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
    title: "Gesture State Machine",
    subtitle: "Clean separation between pointing, drawing, and navigation.",
    bullets: [
      "Index Up → Virtual Laser Pointer",
      "Pinch Hold → Ink Stroke Layer",
      "Open Palm Sweep → Cooldown-gated Slide Navigation",
    ],
  },
  {
    title: "Next Milestones Before Jan 2",
    subtitle: "Roadmap for turning this prototype into a portfolio release.",
    bullets: [
      "Per-slide ink history + Undo & PNG export",
      "Upload custom image decks or PDFs via pdf.js",
      "Live FPS telemetry & sensitivity sliders",
    ],
  },
];

// ─────────────────────────
// DOM & CANVAS SETUP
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

let currentSlide = 0;
let handLandmarker = null;
let cameraActive = false;
let lastVideoTime = -1;

// Tracking state
let smoothX = null;
let smoothY = null;
let prevDrawPoint = null;
let isPinching = false;
let swipeHistory = [];
let lastSwipeTime = 0;

// Mouse fallback state
let mouseDrawing = false;
let lastMousePoint = null;

// ─────────────────────────
// SLIDE & CANVAS HELPERS
// ─────────────────────────
function renderSlide() {
  const s = SLIDES[currentSlide];
  slideContent.innerHTML = `
    <h1>${s.title}</h1>
    <p>${s.subtitle}</p>
    <ul>${s.bullets.map((b) => `<li>${b}</li>`).join("")}</ul>
  `;
  slideCounter.textContent = `${currentSlide + 1} / ${SLIDES.length}`;
}

function clearInk() {
  drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
}

function goSlide(delta) {
  const next = Math.max(0, Math.min(SLIDES.length - 1, currentSlide + delta));
  if (next !== currentSlide) {
    currentSlide = next;
    renderSlide();
    clearInk();
  }
}

function resizeCanvases() {
  const rect = stage.getBoundingClientRect();
  drawCanvas.width = rect.width;
  drawCanvas.height = rect.height;
  overlayCanvas.width = rect.width;
  overlayCanvas.height = rect.height;
}

function drawSegment(from, to, color = "#38bdf8", width = 4) {
  drawCtx.strokeStyle = color;
  drawCtx.lineWidth = width;
  drawCtx.lineCap = "round";
  drawCtx.lineJoin = "round";
  drawCtx.beginPath();
  drawCtx.moveTo(from.x, from.y);
  drawCtx.lineTo(to.x, to.y);
  drawCtx.stroke();
}

function drawLaser(x, y, activeDraw) {
  overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  overlayCtx.beginPath();
  overlayCtx.arc(x, y, activeDraw ? 7 : 9, 0, Math.PI * 2);
  overlayCtx.fillStyle = activeDraw ? "#38bdf8" : "#ef4444";
  overlayCtx.shadowColor = activeDraw ? "#38bdf8" : "#ef4444";
  overlayCtx.shadowBlur = 16;
  overlayCtx.fill();
  overlayCtx.shadowBlur = 0;
}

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
  overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  prevDrawPoint = null;
  isPinching = false;
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function handleLandmarks(lm, now) {
  // Draw lightweight landmark dots on PiP preview
  handCtx.clearRect(0, 0, handCanvas.width, handCanvas.height);
  handCtx.fillStyle = "#38bdf8";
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

  // Finger extension check (for upright hand)
  const indexUp = lm[8].y < lm[6].y;
  const middleUp = lm[12].y < lm[10].y;
  const ringUp = lm[16].y < lm[14].y;
  const pinkyUp = lm[20].y < lm[18].y;
  const openPalm = indexUp && middleUp && ringUp && pinkyUp && !isPinching;

  // Mirror X coordinate so cursor matches selfie view
  const rawX = (1 - lm[8].x) * overlayCanvas.width;
  const rawY = lm[8].y * overlayCanvas.height;

  // EMA smoothing (lower alpha = smoother, higher = snappier)
  const alpha = 0.35;
  smoothX = smoothX === null ? rawX : smoothX + alpha * (rawX - smoothX);
  smoothY = smoothY === null ? rawY : smoothY + alpha * (rawY - smoothY);

  // 1) Open-palm horizontal swipe detection
  if (openPalm) {
    prevDrawPoint = null;
    gestureBadge.textContent = "OPEN PALM";
    overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);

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

  // 2) Pinch to draw
  if (isPinching) {
    gestureBadge.textContent = "DRAWING";
    const pt = { x: smoothX, y: smoothY };
    drawLaser(pt.x, pt.y, true);
    if (prevDrawPoint) {
      drawSegment(prevDrawPoint, pt);
    }
    prevDrawPoint = pt;
    return;
  }

  // 3) Index pointer (laser mode)
  prevDrawPoint = null;
  if (indexUp && !middleUp) {
    gestureBadge.textContent = "LASER";
    drawLaser(smoothX, smoothY, false);
  } else {
    gestureBadge.textContent = "IDLE";
    overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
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
      overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
      gestureBadge.textContent = "NO HAND";
      prevDrawPoint = null;
      smoothX = null;
      smoothY = null;
      isPinching = false;
    }
  }

  requestAnimationFrame(processFrame);
}

// ─────────────────────────
// MOUSE & KEYBOARD FALLBACK
// ─────────────────────────
drawCanvas.addEventListener("pointerdown", (e) => {
  mouseDrawing = true;
  lastMousePoint = { x: e.offsetX, y: e.offsetY };
});

drawCanvas.addEventListener("pointermove", (e) => {
  if (!mouseDrawing) return;
  const pt = { x: e.offsetX, y: e.offsetY };
  drawSegment(lastMousePoint, pt);
  lastMousePoint = pt;
});

window.addEventListener("pointerup", () => {
  mouseDrawing = false;
  lastMousePoint = null;
});

document.getElementById("prevBtn").addEventListener("click", () => goSlide(-1));
document.getElementById("nextBtn").addEventListener("click", () => goSlide(1));
document.getElementById("clearBtn").addEventListener("click", clearInk);
camBtn.addEventListener("click", toggleCamera);

window.addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight") goSlide(1);
  if (e.key === "ArrowLeft") goSlide(-1);
  if (e.key.toLowerCase() === "c") clearInk();
});

window.addEventListener("resize", resizeCanvases);
renderSlide();
resizeCanvases();