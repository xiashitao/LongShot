const captureButton = document.getElementById("captureBtn");
const captureButtonLabel = captureButton.querySelector("span");
const captureModeInputs = Array.from(document.querySelectorAll('input[name="captureMode"]'));
const formatInput = document.getElementById("format");
const qualityInput = document.getElementById("quality");
const hideFixedInput = document.getElementById("hideFixed");
const progressBar = document.getElementById("progressBar");
const progress = document.querySelector(".progress");
const statusText = document.getElementById("status");
const pageTitle = document.getElementById("pageTitle");

const CAPTURE_INTERVAL_MS = 650;
const MAX_FRAMES = 220;
const MAX_CANVAS_DIMENSION = 32000;
const MAX_CANVAS_PIXELS = 150000000;

let lastCaptureAt = 0;

initPopup();

captureButton.addEventListener("click", () => {
  const task = getCaptureMode() === "area" ? startAreaSelection() : captureCurrentPage();

  task.catch((error) => {
    setStatus(getFriendlyError(error), true);
    setProgress(0);
    setBusy(false);
  });
});

formatInput.addEventListener("change", () => {
  qualityInput.disabled = formatInput.value !== "jpeg";
});

for (const input of captureModeInputs) {
  input.addEventListener("change", updateCaptureButtonLabel);
}

async function initPopup() {
  qualityInput.disabled = formatInput.value !== "jpeg";
  updateCaptureButtonLabel();

  try {
    const tab = await getActiveTab();
    pageTitle.textContent = tab.title || "当前标签页";
  } catch (_error) {
    pageTitle.textContent = "当前标签页";
  }
}

async function startAreaSelection() {
  const tab = await getActiveTab();

  if (!tab.id) {
    throw new Error("无法读取当前标签页。");
  }

  const options = readOptions();

  setBusy(true);
  setStatus("正在启用选区");
  setProgress(4);

  try {
    await ensureContentScript(tab.id);
    const selectionResult = await executeAreaSelection(tab.id, options);

    if (!selectionResult || selectionResult.selecting !== true) {
      throw new Error("选区工具没有启动。");
    }

    setProgress(0);
    setStatus("请在页面上框选截图范围");
    setTimeout(() => window.close(), 220);
  } finally {
    setBusy(false);
  }
}

async function executeAreaSelection(tabId, options) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (captureOptions) => {
      if (typeof window.__longshotStartAreaSelection !== "function") {
        throw new Error("页面脚本未完成初始化。");
      }

      return window.__longshotStartAreaSelection(captureOptions);
    },
    args: [options]
  });

  return results && results[0] ? results[0].result : null;
}

async function captureCurrentPage() {
  const tab = await getActiveTab();

  if (!tab.id || !tab.windowId) {
    throw new Error("无法读取当前标签页。");
  }

  const options = readOptions();
  const frames = [];
  let metrics;
  let nextY = 0;

  setBusy(true);
  setStatus("正在准备页面");
  setProgress(4);

  try {
    await ensureContentScript(tab.id);
    const prepared = await sendToContent(tab.id, {
      type: "LONGSHOT_PREPARE",
      options: {
        hideFixed: options.hideFixed,
        settleDelay: 180
      }
    });

    metrics = prepared.metrics;

    if (!metrics || !metrics.viewportWidth || !metrics.viewportHeight) {
      throw new Error("无法读取页面尺寸。");
    }

    for (let index = 0; index < MAX_FRAMES; index += 1) {
      const scrolled = await sendToContent(tab.id, {
        type: "LONGSHOT_SCROLL",
        y: nextY,
        hideFixed: options.hideFixed && nextY > 0
      });

      metrics.scrollHeight = Math.max(metrics.scrollHeight, scrolled.scrollHeight);
      metrics.viewportHeight = scrolled.viewportHeight;
      metrics.viewportWidth = scrolled.viewportWidth;

      const estimatedTotal = Math.max(1, Math.ceil(metrics.scrollHeight / metrics.viewportHeight));
      setStatus(`正在截取第 ${frames.length + 1} / ${estimatedTotal} 屏`);
      setProgress(Math.min(88, 8 + (frames.length / estimatedTotal) * 76));

      const capture = await captureVisibleTab(tab.windowId, options);
      frames.push({
        dataUrl: capture.dataUrl,
        scrollY: scrolled.scrollY,
        viewportWidth: scrolled.viewportWidth,
        viewportHeight: scrolled.viewportHeight
      });

      const maxScrollY = Math.max(0, metrics.scrollHeight - scrolled.viewportHeight);

      if (scrolled.scrollY >= maxScrollY) {
        break;
      }

      const newY = Math.min(scrolled.scrollY + scrolled.viewportHeight, maxScrollY);

      if (newY === nextY) {
        break;
      }

      nextY = newY;

      if (index === MAX_FRAMES - 1) {
        throw new Error("页面太长，已达到本次截取上限。");
      }
    }

    setStatus("正在拼接图片");
    setProgress(92);

    await sendToContent(tab.id, { type: "LONGSHOT_RESTORE" }).catch(() => {});
    const result = await stitchAndDownload(frames, metrics, options, tab.title);

    setProgress(100);
    setStatus(`已保存 ${result.width} x ${result.height}`);
  } finally {
    await sendToContent(tab.id, { type: "LONGSHOT_RESTORE" }).catch(() => {});
    setBusy(false);
  }
}

function readOptions() {
  return {
    format: formatInput.value === "jpeg" ? "jpeg" : "png",
    quality: Number(qualityInput.value) || 92,
    hideFixed: hideFixedInput.checked
  };
}

function getCaptureMode() {
  const checkedInput = captureModeInputs.find((input) => input.checked);

  return checkedInput && checkedInput.value === "area" ? "area" : "full";
}

function updateCaptureButtonLabel() {
  if (!captureButtonLabel) {
    return;
  }

  captureButtonLabel.textContent = getCaptureMode() === "area" ? "截取选区" : "截取整页";
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs && tabs[0];

  if (!tab) {
    throw new Error("没有找到当前标签页。");
  }

  return tab;
}

async function ensureContentScript(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"]
  });

  await sendToContent(tabId, { type: "LONGSHOT_PING" });
}

async function sendToContent(tabId, message) {
  const response = await chrome.tabs.sendMessage(tabId, message);

  if (!response || response.ok !== true) {
    throw new Error(response && response.error ? response.error : "页面脚本没有响应。");
  }

  return response;
}

async function captureVisibleTab(windowId, options) {
  const elapsed = Date.now() - lastCaptureAt;

  if (elapsed < CAPTURE_INTERVAL_MS) {
    await wait(CAPTURE_INTERVAL_MS - elapsed);
  }

  const response = await chrome.runtime.sendMessage({
    type: "LONGSHOT_CAPTURE_VISIBLE",
    windowId,
    options: {
      format: options.format,
      quality: options.quality
    }
  });

  lastCaptureAt = Date.now();

  if (!response || response.ok !== true) {
    throw new Error(response && response.error ? response.error : "截屏失败。");
  }

  return response;
}

async function stitchAndDownload(frames, metrics, options, tabTitle) {
  if (!frames.length) {
    throw new Error("没有可拼接的截图。");
  }

  const firstImage = await loadImage(frames[0].dataUrl);
  const baseScale = firstImage.width / metrics.viewportWidth;
  const totalHeightCss = frames.reduce((height, frame) => {
    return Math.max(height, frame.scrollY + frame.viewportHeight);
  }, metrics.scrollHeight);
  const rawWidth = firstImage.width;
  const rawHeight = Math.ceil(totalHeightCss * baseScale);
  const canvasScale = getCanvasScale(rawWidth, rawHeight);
  const canvas = document.createElement("canvas");
  const width = Math.max(1, Math.floor(rawWidth * canvasScale));
  const height = Math.max(1, Math.ceil(rawHeight * canvasScale));

  canvas.width = width;
  canvas.height = height;

  const context = canvas.getContext("2d");

  if (!context) {
    throw new Error("浏览器无法创建画布。");
  }

  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);

  const cssToCanvasScale = width / metrics.viewportWidth;

  await drawFrame(context, firstImage, frames[0], width, cssToCanvasScale);

  for (let index = 1; index < frames.length; index += 1) {
    const image = await loadImage(frames[index].dataUrl);
    await drawFrame(context, image, frames[index], width, cssToCanvasScale);
  }

  const mimeType = options.format === "jpeg" ? "image/jpeg" : "image/png";
  const blob = await canvasToBlob(canvas, mimeType, options.quality / 100);
  const filename = buildFilename(tabTitle || metrics.title, options.format);

  downloadBlob(blob, filename);

  return { width, height };
}

async function drawFrame(context, image, frame, targetWidth, cssToCanvasScale) {
  const targetHeight = Math.round(image.height * (targetWidth / image.width));
  const targetY = Math.round(frame.scrollY * cssToCanvasScale);

  context.drawImage(image, 0, 0, image.width, image.height, 0, targetY, targetWidth, targetHeight);
}

function getCanvasScale(width, height) {
  const dimensionScale = Math.min(1, MAX_CANVAS_DIMENSION / Math.max(width, height));
  const pixelScale = Math.min(1, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, width * height)));

  return Math.min(dimensionScale, pixelScale);
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();

    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("截图图片加载失败。"));
    image.src = dataUrl;
  });
}

function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error("图片导出失败。"));
      }
    }, mimeType, quality);
  });
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");

  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();

  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function buildFilename(title, format) {
  const extension = format === "jpeg" ? "jpg" : "png";
  const safeTitle = String(title || "page")
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 70) || "page";
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");

  return `longshot-${safeTitle}-${timestamp}.${extension}`;
}

function setBusy(isBusy) {
  captureButton.disabled = isBusy;
  for (const input of captureModeInputs) {
    input.disabled = isBusy;
  }
  formatInput.disabled = isBusy;
  qualityInput.disabled = isBusy || formatInput.value !== "jpeg";
  hideFixedInput.disabled = isBusy;
}

function setStatus(message, isError = false) {
  statusText.textContent = message;
  statusText.classList.toggle("error", isError);
}

function setProgress(value) {
  const progressValue = Math.max(0, Math.min(100, Math.round(value)));

  progressBar.style.width = `${progressValue}%`;
  progress.setAttribute("aria-valuenow", String(progressValue));
}

function getFriendlyError(error) {
  const message = error && error.message ? error.message : String(error);

  if (/Cannot access|The extensions gallery|chrome:|edge:|about:/i.test(message)) {
    return "当前页面不允许扩展注入脚本。";
  }

  if (/activeTab|permission|Cannot capture/i.test(message)) {
    return "没有当前标签页的截屏权限，请重新点击扩展图标。";
  }

  return message;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
