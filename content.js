(() => {
  const CONTENT_VERSION = 2;

  if (
    window.__longshotContentVersion >= CONTENT_VERSION &&
    typeof window.__longshotStartAreaSelection === "function"
  ) {
    return;
  }

  if (typeof window.__longshotContentTeardown === "function") {
    try {
      window.__longshotContentTeardown();
    } catch (_error) {
      // A failed cleanup should not block installing the current content script.
    }
  }

  window.__longshotContentInstalled = true;
  window.__longshotContentVersion = CONTENT_VERSION;

  const state = {
    active: false,
    originalScrollX: 0,
    originalScrollY: 0,
    originalHtmlScrollBehavior: "",
    originalBodyScrollBehavior: "",
    fixedElements: [],
    fixedHidden: false,
    styleElement: null,
    restoreTimer: null,
    settleDelay: 180
  };

  const CAPTURE_INTERVAL_MS = 650;
  const MAX_FRAMES = 220;
  const MAX_CANVAS_DIMENSION = 32000;
  const MAX_CANVAS_PIXELS = 150000000;
  const MIN_SELECTION_SIZE = 8;

  let lastContentCaptureAt = 0;

  const selectionState = {
    active: false,
    dragging: false,
    host: null,
    stage: null,
    selectionElement: null,
    labelElement: null,
    hintElement: null,
    pointerId: null,
    autoScrollFrame: null,
    startDocX: 0,
    startDocY: 0,
    currentClientX: 0,
    currentClientY: 0,
    rect: null,
    options: null,
    restoreScrollX: 0,
    restoreScrollY: 0
  };

  const runtimeMessageListener = (message, _sender, sendResponse) => {
    if (!message || typeof message.type !== "string" || !message.type.startsWith("LONGSHOT_")) {
      return undefined;
    }

    handleMessage(message)
      .then((payload) => sendResponse({ ok: true, ...payload }))
      .catch((error) => {
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error)
        });
      });

    return true;
  };

  chrome.runtime.onMessage.addListener(runtimeMessageListener);

  window.__longshotStartAreaSelection = (options) => startAreaSelection(options || {});
  window.__longshotContentTeardown = () => {
    chrome.runtime.onMessage.removeListener(runtimeMessageListener);
    stopAreaAutoScroll();

    if (selectionState.active) {
      removeAreaSelection();
    }

    if (state.active) {
      restorePage();
    }
  };

  async function handleMessage(message) {
    switch (message.type) {
      case "LONGSHOT_PING":
        return { ready: true };
      case "LONGSHOT_PREPARE":
        return prepareCapture(message.options || {});
      case "LONGSHOT_SCROLL":
        return scrollForCapture(message);
      case "LONGSHOT_RESTORE":
        return restorePage();
      case "LONGSHOT_SELECT_AREA":
        return startAreaSelection(message.options || {});
      default:
        throw new Error("未知的 LongShot 指令。");
    }
  }

  function startAreaSelection(options) {
    if (selectionState.active) {
      cancelAreaSelection(false);
    }

    if (state.active) {
      restorePage({ restoreScroll: false });
    }

    installAreaSelection(options);

    return { selecting: true };
  }

  function installAreaSelection(options) {
    const host = document.createElement("longshot-area-selector");
    const shadow = host.attachShadow({ mode: "open" });

    host.style.position = "fixed";
    host.style.display = "block";
    host.style.inset = "0";
    host.style.zIndex = "2147483647";
    host.style.pointerEvents = "auto";

    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          display: block;
          position: fixed;
          inset: 0;
          z-index: 2147483647;
          pointer-events: auto;
        }

        .stage {
          position: fixed;
          inset: 0;
          overflow: hidden;
          cursor: crosshair;
          font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          touch-action: none;
          user-select: none;
        }

        .selection {
          position: absolute;
          display: none;
          border: 2px solid #0d9488;
          border-radius: 2px;
          background: rgba(13, 148, 136, 0.14);
          box-shadow: 0 0 0 99999px rgba(16, 35, 33, 0.46);
        }

        .label,
        .hint {
          position: fixed;
          border: 1px solid rgba(255, 255, 255, 0.18);
          background: #102321;
          color: #ffffff;
          font-size: 12px;
          font-weight: 700;
          letter-spacing: 0;
          line-height: 1.3;
          pointer-events: none;
          white-space: nowrap;
        }

        .label {
          display: none;
          padding: 4px 6px;
          border-radius: 4px;
        }

        .hint {
          top: 16px;
          left: 50%;
          max-width: min(320px, calc(100vw - 32px));
          overflow: hidden;
          padding: 8px 12px;
          border-radius: 6px;
          text-overflow: ellipsis;
          transform: translateX(-50%);
        }
      </style>
      <div class="stage">
        <div class="selection"></div>
        <div class="label"></div>
        <div class="hint">拖拽选择截图范围，Esc 取消</div>
      </div>
    `;

    const stage = shadow.querySelector(".stage");

    selectionState.active = true;
    selectionState.dragging = false;
    selectionState.host = host;
    selectionState.stage = stage;
    selectionState.selectionElement = shadow.querySelector(".selection");
    selectionState.labelElement = shadow.querySelector(".label");
    selectionState.hintElement = shadow.querySelector(".hint");
    selectionState.pointerId = null;
    selectionState.rect = null;
    selectionState.options = normalizeCaptureOptions(options);
    selectionState.restoreScrollX = window.scrollX;
    selectionState.restoreScrollY = window.scrollY;

    stage.addEventListener("pointerdown", onAreaPointerDown, true);
    stage.addEventListener("pointermove", onAreaPointerMove, true);
    stage.addEventListener("pointerup", onAreaPointerUp, true);
    stage.addEventListener("pointercancel", onAreaPointerCancel, true);
    window.addEventListener("keydown", onAreaKeyDown, true);
    window.addEventListener("scroll", renderAreaSelection, true);

    document.documentElement.appendChild(host);
  }

  function onAreaPointerDown(event) {
    if (!selectionState.active || event.button !== 0) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const metrics = getPageMetrics();
    const startPoint = getDocumentPointFromClient(event.clientX, event.clientY, metrics);

    selectionState.dragging = true;
    selectionState.pointerId = event.pointerId;
    selectionState.startDocX = startPoint.x;
    selectionState.startDocY = startPoint.y;
    selectionState.currentClientX = clamp(event.clientX, 0, metrics.viewportWidth);
    selectionState.currentClientY = clamp(event.clientY, 0, metrics.viewportHeight);
    selectionState.rect = createSelectionRect(startPoint.x, startPoint.y, startPoint.x, startPoint.y);

    if (selectionState.stage && selectionState.stage.setPointerCapture) {
      selectionState.stage.setPointerCapture(event.pointerId);
    }

    setAreaHint("拖拽选择截图范围，Esc 取消");
    renderAreaSelection();
    startAreaAutoScroll();
  }

  function onAreaPointerMove(event) {
    if (!selectionState.dragging || event.pointerId !== selectionState.pointerId) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    updateAreaSelection(event.clientX, event.clientY);
  }

  function onAreaPointerUp(event) {
    if (!selectionState.dragging || event.pointerId !== selectionState.pointerId) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    updateAreaSelection(event.clientX, event.clientY);
    selectionState.dragging = false;
    stopAreaAutoScroll();

    if (selectionState.stage && selectionState.stage.releasePointerCapture) {
      try {
        selectionState.stage.releasePointerCapture(event.pointerId);
      } catch (_error) {
        // Pointer capture may already be released by the browser.
      }
    }

    finishAreaSelection();
  }

  function onAreaPointerCancel(event) {
    if (selectionState.dragging && event.pointerId === selectionState.pointerId) {
      selectionState.dragging = false;
      stopAreaAutoScroll();
    }
  }

  function onAreaKeyDown(event) {
    if (event.key !== "Escape" || !selectionState.active) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    cancelAreaSelection(true);
  }

  function updateAreaSelection(clientX, clientY) {
    const metrics = getPageMetrics();
    const currentPoint = getDocumentPointFromClient(clientX, clientY, metrics);

    selectionState.currentClientX = clamp(clientX, 0, metrics.viewportWidth);
    selectionState.currentClientY = clamp(clientY, 0, metrics.viewportHeight);
    selectionState.rect = createSelectionRect(
      selectionState.startDocX,
      selectionState.startDocY,
      currentPoint.x,
      currentPoint.y
    );

    renderAreaSelection();
  }

  function renderAreaSelection() {
    const rect = selectionState.rect;

    if (!rect || !selectionState.selectionElement || !selectionState.labelElement) {
      return;
    }

    const metrics = getPageMetrics();
    const left = rect.left - window.scrollX;
    const top = rect.top - window.scrollY;
    const width = Math.max(0, rect.width);
    const height = Math.max(0, rect.height);
    const labelText = `${Math.round(width)} x ${Math.round(height)}`;

    selectionState.selectionElement.style.display = "block";
    selectionState.selectionElement.style.left = `${left}px`;
    selectionState.selectionElement.style.top = `${top}px`;
    selectionState.selectionElement.style.width = `${width}px`;
    selectionState.selectionElement.style.height = `${height}px`;

    selectionState.labelElement.textContent = labelText;
    selectionState.labelElement.style.display = "block";

    const labelWidth = selectionState.labelElement.offsetWidth || 80;
    const labelHeight = selectionState.labelElement.offsetHeight || 24;
    const maxLabelLeft = Math.max(8, metrics.viewportWidth - labelWidth - 8);
    const maxLabelTop = Math.max(8, metrics.viewportHeight - labelHeight - 8);
    const labelLeft = clamp(left + width - labelWidth, 8, maxLabelLeft);
    const labelTop = clamp(top + height + 8, 8, maxLabelTop);

    selectionState.labelElement.style.left = `${labelLeft}px`;
    selectionState.labelElement.style.top = `${labelTop}px`;
  }

  function finishAreaSelection() {
    const rect = selectionState.rect;
    const options = selectionState.options || normalizeCaptureOptions({});
    const restorePosition = {
      x: selectionState.restoreScrollX,
      y: selectionState.restoreScrollY
    };

    if (!rect || rect.width < MIN_SELECTION_SIZE || rect.height < MIN_SELECTION_SIZE) {
      selectionState.rect = null;
      if (selectionState.selectionElement) {
        selectionState.selectionElement.style.display = "none";
      }
      if (selectionState.labelElement) {
        selectionState.labelElement.style.display = "none";
      }
      setAreaHint("选区太小，请重新框选");
      return;
    }

    removeAreaSelection();

    const statusUi = createCaptureStatus();

    captureSelectedArea(rect, options, statusUi, restorePosition)
      .then((result) => {
        statusUi.finish(`已保存 ${result.width} x ${result.height}`);
      })
      .catch((error) => {
        statusUi.error(getFriendlyCaptureError(error));
      });
  }

  function cancelAreaSelection(showStatus) {
    stopAreaAutoScroll();
    removeAreaSelection();

    if (showStatus) {
      const statusUi = createCaptureStatus();
      statusUi.finish("已取消截图");
    }
  }

  function removeAreaSelection() {
    if (selectionState.stage) {
      selectionState.stage.removeEventListener("pointerdown", onAreaPointerDown, true);
      selectionState.stage.removeEventListener("pointermove", onAreaPointerMove, true);
      selectionState.stage.removeEventListener("pointerup", onAreaPointerUp, true);
      selectionState.stage.removeEventListener("pointercancel", onAreaPointerCancel, true);
    }

    window.removeEventListener("keydown", onAreaKeyDown, true);
    window.removeEventListener("scroll", renderAreaSelection, true);

    if (selectionState.host) {
      selectionState.host.remove();
    }

    selectionState.active = false;
    selectionState.dragging = false;
    selectionState.host = null;
    selectionState.stage = null;
    selectionState.selectionElement = null;
    selectionState.labelElement = null;
    selectionState.hintElement = null;
    selectionState.pointerId = null;
    selectionState.rect = null;
    selectionState.options = null;
    selectionState.restoreScrollX = 0;
    selectionState.restoreScrollY = 0;
  }

  function startAreaAutoScroll() {
    if (!selectionState.autoScrollFrame) {
      selectionState.autoScrollFrame = requestAnimationFrame(runAreaAutoScroll);
    }
  }

  function stopAreaAutoScroll() {
    if (selectionState.autoScrollFrame) {
      cancelAnimationFrame(selectionState.autoScrollFrame);
      selectionState.autoScrollFrame = null;
    }
  }

  function runAreaAutoScroll() {
    selectionState.autoScrollFrame = null;

    if (!selectionState.dragging) {
      return;
    }

    const scrollSpeed = getAreaAutoScrollSpeed();

    if (scrollSpeed !== 0) {
      window.scrollBy(0, scrollSpeed);
      updateAreaSelection(selectionState.currentClientX, selectionState.currentClientY);
    }

    startAreaAutoScroll();
  }

  function getAreaAutoScrollSpeed() {
    const metrics = getPageMetrics();
    const margin = Math.min(96, Math.max(48, metrics.viewportHeight * 0.16));
    const maxSpeed = 28;
    const y = selectionState.currentClientY;

    if (y < margin) {
      return -Math.ceil(((margin - y) / margin) * maxSpeed);
    }

    if (y > metrics.viewportHeight - margin) {
      return Math.ceil(((y - (metrics.viewportHeight - margin)) / margin) * maxSpeed);
    }

    return 0;
  }

  function setAreaHint(message) {
    if (selectionState.hintElement) {
      selectionState.hintElement.textContent = message;
    }
  }

  function getDocumentPointFromClient(clientX, clientY, metrics) {
    const viewportX = clamp(clientX, 0, metrics.viewportWidth);
    const viewportY = clamp(clientY, 0, metrics.viewportHeight);

    return {
      x: clamp(window.scrollX + viewportX, 0, metrics.scrollWidth),
      y: clamp(window.scrollY + viewportY, 0, metrics.scrollHeight)
    };
  }

  function createSelectionRect(x1, y1, x2, y2) {
    const left = Math.min(x1, x2);
    const top = Math.min(y1, y2);
    const right = Math.max(x1, x2);
    const bottom = Math.max(y1, y2);

    return {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top
    };
  }

  function prepareCapture(options) {
    if (state.active) {
      restorePage({ restoreScroll: false });
    }

    const html = document.documentElement;
    const body = document.body;

    state.active = true;
    state.originalScrollX = window.scrollX;
    state.originalScrollY = window.scrollY;
    state.originalHtmlScrollBehavior = html.style.scrollBehavior || "";
    state.originalBodyScrollBehavior = body ? body.style.scrollBehavior || "" : "";
    state.settleDelay = Number.isFinite(Number(options.settleDelay))
      ? Math.max(80, Math.min(800, Number(options.settleDelay)))
      : 180;

    html.style.scrollBehavior = "auto";
    if (body) {
      body.style.scrollBehavior = "auto";
    }

    installCaptureStyle();

    state.fixedElements = options.hideFixed ? collectFixedElements() : [];
    setFixedElementsHidden(false);
    armRestoreTimer();

    return { metrics: getPageMetrics() };
  }

  async function scrollForCapture(message) {
    if (!state.active) {
      prepareCapture({});
    }

    const metrics = getPageMetrics();
    const targetY = clamp(Number(message.y) || 0, 0, metrics.maxScrollY);
    const targetX = clamp(state.originalScrollX, 0, Math.max(0, metrics.scrollWidth - metrics.viewportWidth));

    setFixedElementsHidden(Boolean(message.hideFixed));
    window.scrollTo(targetX, targetY);
    await waitForLayout();
    armRestoreTimer();

    return {
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      ...getPageMetrics()
    };
  }

  async function captureSelectedArea(selection, options, statusUi, restorePosition) {
    const frames = [];
    let restored = false;

    statusUi.set("正在准备页面", 4);

    try {
      const prepared = prepareCapture({
        hideFixed: options.hideFixed,
        settleDelay: 180
      });

      if (restorePosition) {
        state.originalScrollX = restorePosition.x;
        state.originalScrollY = restorePosition.y;
      }

      let metrics = prepared.metrics;
      let targetArea = clampSelectionToPage(selection, metrics);

      if (targetArea.width < MIN_SELECTION_SIZE || targetArea.height < MIN_SELECTION_SIZE) {
        throw new Error("选区太小，无法截图。");
      }

      let nextY = clamp(Math.min(targetArea.top, metrics.maxScrollY), 0, metrics.maxScrollY);

      for (let index = 0; index < MAX_FRAMES; index += 1) {
        const scrolled = await scrollForCapture({
          y: nextY,
          hideFixed: options.hideFixed
        });

        metrics = {
          ...metrics,
          scrollHeight: Math.max(metrics.scrollHeight, scrolled.scrollHeight),
          scrollWidth: Math.max(metrics.scrollWidth, scrolled.scrollWidth),
          viewportHeight: scrolled.viewportHeight,
          viewportWidth: scrolled.viewportWidth,
          maxScrollY: scrolled.maxScrollY
        };

        targetArea = clampSelectionToPage(targetArea, metrics);

        const estimatedTotal = Math.max(1, Math.ceil(targetArea.height / Math.max(1, scrolled.viewportHeight)));
        statusUi.set(`正在截取第 ${frames.length + 1} / ${estimatedTotal} 屏`, Math.min(88, 8 + (frames.length / estimatedTotal) * 76));

        const capture = await captureVisibleFromContent(options, statusUi);
        frames.push({
          dataUrl: capture.dataUrl,
          scrollX: scrolled.scrollX,
          scrollY: scrolled.scrollY,
          viewportWidth: scrolled.viewportWidth,
          viewportHeight: scrolled.viewportHeight
        });

        const maxScrollY = Math.max(0, metrics.scrollHeight - scrolled.viewportHeight);
        const frameBottom = scrolled.scrollY + scrolled.viewportHeight;

        if (frameBottom >= targetArea.bottom || scrolled.scrollY >= maxScrollY) {
          break;
        }

        const newY = Math.min(scrolled.scrollY + scrolled.viewportHeight, maxScrollY);

        if (newY <= scrolled.scrollY || newY === nextY) {
          break;
        }

        nextY = newY;

        if (index === MAX_FRAMES - 1) {
          throw new Error("选区太长，已达到本次截取上限。");
        }
      }

      statusUi.set("正在拼接图片", 92);
      restorePage();
      restored = true;

      return stitchSelectionAndDownload(frames, targetArea, metrics, options);
    } finally {
      if (!restored) {
        try {
          restorePage();
        } catch (_error) {
          // Restore is best-effort after a failed capture.
        }
      }
    }
  }

  function clampSelectionToPage(selection, metrics) {
    const left = clamp(selection.left, 0, Math.max(0, metrics.scrollWidth - 1));
    const top = clamp(selection.top, 0, Math.max(0, metrics.scrollHeight - 1));
    const right = clamp(selection.right, left + 1, metrics.scrollWidth);
    const bottom = clamp(selection.bottom, top + 1, metrics.scrollHeight);

    return {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top
    };
  }

  async function captureVisibleFromContent(options, statusUi) {
    const elapsed = Date.now() - lastContentCaptureAt;

    if (elapsed < CAPTURE_INTERVAL_MS) {
      await wait(CAPTURE_INTERVAL_MS - elapsed);
    }

    if (statusUi) {
      statusUi.setHidden(true);
      await waitForAnimationFrame();
    }

    try {
      const response = await chrome.runtime.sendMessage({
        type: "LONGSHOT_CAPTURE_VISIBLE",
        options: {
          format: options.format,
          quality: options.quality
        }
      });

      if (!response || response.ok !== true) {
        throw new Error(response && response.error ? response.error : "截屏失败。");
      }

      return response;
    } finally {
      lastContentCaptureAt = Date.now();

      if (statusUi) {
        statusUi.setHidden(false);
      }
    }
  }

  async function stitchSelectionAndDownload(frames, selection, metrics, options) {
    if (!frames.length) {
      throw new Error("没有可拼接的截图。");
    }

    const firstImage = await loadImage(frames[0].dataUrl);
    const baseScaleX = firstImage.width / frames[0].viewportWidth;
    const baseScaleY = firstImage.height / frames[0].viewportHeight;
    const rawWidth = Math.ceil(selection.width * baseScaleX);
    const rawHeight = Math.ceil(selection.height * baseScaleY);
    const canvasScale = getCanvasScale(rawWidth, rawHeight);
    const width = Math.max(1, Math.floor(rawWidth * canvasScale));
    const height = Math.max(1, Math.ceil(rawHeight * canvasScale));
    const canvas = document.createElement("canvas");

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

    const outputScaleX = width / selection.width;
    const outputScaleY = height / selection.height;
    let drawnFrames = 0;

    if (drawSelectionFrame(context, firstImage, frames[0], selection, outputScaleX, outputScaleY)) {
      drawnFrames += 1;
    }

    for (let index = 1; index < frames.length; index += 1) {
      const image = await loadImage(frames[index].dataUrl);

      if (drawSelectionFrame(context, image, frames[index], selection, outputScaleX, outputScaleY)) {
        drawnFrames += 1;
      }
    }

    if (drawnFrames === 0) {
      throw new Error("选区没有可拼接内容。");
    }

    const mimeType = options.format === "jpeg" ? "image/jpeg" : "image/png";
    const blob = await canvasToBlob(canvas, mimeType, options.quality / 100);
    const filename = buildFilename(metrics.title, options.format, "area");

    downloadBlob(blob, filename);

    return { width, height };
  }

  function drawSelectionFrame(context, image, frame, selection, outputScaleX, outputScaleY) {
    const frameRect = {
      left: frame.scrollX,
      top: frame.scrollY,
      right: frame.scrollX + frame.viewportWidth,
      bottom: frame.scrollY + frame.viewportHeight
    };
    const intersection = getRectIntersection(frameRect, selection);

    if (!intersection) {
      return false;
    }

    const sourceScaleX = image.width / frame.viewportWidth;
    const sourceScaleY = image.height / frame.viewportHeight;
    const sourceX = (intersection.left - frameRect.left) * sourceScaleX;
    const sourceY = (intersection.top - frameRect.top) * sourceScaleY;
    const sourceWidth = intersection.width * sourceScaleX;
    const sourceHeight = intersection.height * sourceScaleY;
    const targetX = (intersection.left - selection.left) * outputScaleX;
    const targetY = (intersection.top - selection.top) * outputScaleY;
    const targetWidth = intersection.width * outputScaleX;
    const targetHeight = intersection.height * outputScaleY;

    context.drawImage(
      image,
      sourceX,
      sourceY,
      sourceWidth,
      sourceHeight,
      targetX,
      targetY,
      targetWidth,
      targetHeight
    );

    return true;
  }

  function getRectIntersection(rectA, rectB) {
    const left = Math.max(rectA.left, rectB.left);
    const top = Math.max(rectA.top, rectB.top);
    const right = Math.min(rectA.right, rectB.right);
    const bottom = Math.min(rectA.bottom, rectB.bottom);

    if (right <= left || bottom <= top) {
      return null;
    }

    return {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top
    };
  }

  function restorePage(options = {}) {
    const shouldRestoreScroll = options.restoreScroll !== false;
    const html = document.documentElement;
    const body = document.body;

    clearRestoreTimer();
    setFixedElementsHidden(false);
    restoreFixedElements();
    removeCaptureStyle();

    html.style.scrollBehavior = state.originalHtmlScrollBehavior;
    if (body) {
      body.style.scrollBehavior = state.originalBodyScrollBehavior;
    }

    if (shouldRestoreScroll) {
      window.scrollTo(state.originalScrollX, state.originalScrollY);
    }

    state.active = false;

    return { restored: true };
  }

  function armRestoreTimer() {
    clearRestoreTimer();

    state.restoreTimer = setTimeout(() => {
      if (state.active) {
        restorePage();
      }
    }, 15000);
  }

  function clearRestoreTimer() {
    if (state.restoreTimer) {
      clearTimeout(state.restoreTimer);
      state.restoreTimer = null;
    }
  }

  function getPageMetrics() {
    const html = document.documentElement;
    const body = document.body;
    const viewportWidth = window.innerWidth || html.clientWidth || 1;
    const viewportHeight = window.innerHeight || html.clientHeight || 1;
    const scrollWidth = Math.max(
      html.scrollWidth,
      html.offsetWidth,
      html.clientWidth,
      body ? body.scrollWidth : 0,
      body ? body.offsetWidth : 0,
      viewportWidth
    );
    const scrollHeight = Math.max(
      html.scrollHeight,
      html.offsetHeight,
      html.clientHeight,
      body ? body.scrollHeight : 0,
      body ? body.offsetHeight : 0,
      viewportHeight
    );

    return {
      title: document.title,
      url: location.href,
      viewportWidth,
      viewportHeight,
      scrollWidth,
      scrollHeight,
      maxScrollY: Math.max(0, scrollHeight - viewportHeight),
      devicePixelRatio: window.devicePixelRatio || 1
    };
  }

  function installCaptureStyle() {
    if (state.styleElement) {
      return;
    }

    state.styleElement = document.createElement("style");
    state.styleElement.id = "longshot-capture-style";
    state.styleElement.textContent = `
      html, body, * {
        scroll-behavior: auto !important;
        scroll-snap-type: none !important;
      }
    `;
    document.documentElement.appendChild(state.styleElement);
  }

  function removeCaptureStyle() {
    if (state.styleElement) {
      state.styleElement.remove();
      state.styleElement = null;
    }
  }

  function collectFixedElements() {
    const root = document.body || document.documentElement;
    const elements = Array.from(root.querySelectorAll("*"));
    const fixedElements = [];

    for (const element of elements) {
      const style = window.getComputedStyle(element);

      if (style.position !== "fixed") {
        continue;
      }

      const rect = element.getBoundingClientRect();

      if (rect.width < 1 || rect.height < 1) {
        continue;
      }

      fixedElements.push({
        element,
        visibility: element.style.getPropertyValue("visibility"),
        priority: element.style.getPropertyPriority("visibility")
      });
    }

    return fixedElements;
  }

  function setFixedElementsHidden(hidden) {
    if (state.fixedHidden === hidden) {
      return;
    }

    for (const item of state.fixedElements) {
      if (!item.element.isConnected) {
        continue;
      }

      if (hidden) {
        item.element.style.setProperty("visibility", "hidden", "important");
      } else if (item.visibility) {
        item.element.style.setProperty("visibility", item.visibility, item.priority);
      } else {
        item.element.style.removeProperty("visibility");
      }
    }

    state.fixedHidden = hidden;
  }

  function restoreFixedElements() {
    setFixedElementsHidden(false);
    state.fixedElements = [];
    state.fixedHidden = false;
  }

  function normalizeCaptureOptions(options) {
    const quality = Number(options && options.quality);

    return {
      format: options && options.format === "jpeg" ? "jpeg" : "png",
      quality: Number.isFinite(quality) ? clamp(Math.round(quality), 0, 100) : 92,
      hideFixed: Boolean(options && options.hideFixed)
    };
  }

  function createCaptureStatus() {
    const host = document.createElement("longshot-capture-status");
    const shadow = host.attachShadow({ mode: "open" });

    host.style.position = "fixed";
    host.style.display = "block";
    host.style.top = "0";
    host.style.left = "0";
    host.style.zIndex = "2147483647";
    host.style.pointerEvents = "none";

    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          display: block;
          position: fixed;
          inset: 0 auto auto 0;
          z-index: 2147483647;
          pointer-events: none;
        }

        .toast {
          position: fixed;
          top: 16px;
          left: 50%;
          width: min(280px, calc(100vw - 32px));
          overflow: hidden;
          border: 1px solid rgba(255, 255, 255, 0.18);
          border-radius: 8px;
          background: #102321;
          box-shadow: 0 14px 34px rgba(16, 35, 33, 0.22);
          color: #ffffff;
          font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          transform: translateX(-50%);
        }

        .toast.error {
          background: #7f1d1d;
        }

        .text {
          overflow: hidden;
          padding: 10px 12px 8px;
          font-size: 12px;
          font-weight: 700;
          letter-spacing: 0;
          line-height: 1.35;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .track {
          width: 100%;
          height: 4px;
          background: rgba(255, 255, 255, 0.18);
        }

        .bar {
          width: 0%;
          height: 100%;
          background: linear-gradient(90deg, #14b8a6, #f97316);
          transition: width 180ms ease;
        }

        @media (prefers-reduced-motion: reduce) {
          .bar {
            transition: none;
          }
        }
      </style>
      <div class="toast" role="status" aria-live="polite">
        <div class="text">正在准备页面</div>
        <div class="track"><div class="bar"></div></div>
      </div>
    `;

    const toast = shadow.querySelector(".toast");
    const text = shadow.querySelector(".text");
    const bar = shadow.querySelector(".bar");
    let removeTimer = null;

    document.documentElement.appendChild(host);

    return {
      set(message, progressValue = 0) {
        const progress = clamp(Math.round(progressValue), 0, 100);

        text.textContent = message;
        bar.style.width = `${progress}%`;
      },
      setHidden(hidden) {
        host.style.visibility = hidden ? "hidden" : "visible";
      },
      finish(message) {
        this.set(message, 100);
        window.clearTimeout(removeTimer);
        removeTimer = window.setTimeout(() => host.remove(), 1600);
      },
      error(message) {
        toast.classList.add("error");
        this.set(message, 100);
        window.clearTimeout(removeTimer);
        removeTimer = window.setTimeout(() => host.remove(), 4200);
      }
    };
  }

  function getFriendlyCaptureError(error) {
    const message = error && error.message ? error.message : String(error);

    if (/Cannot access|The extensions gallery|chrome:|edge:|about:/i.test(message)) {
      return "当前页面不允许扩展注入脚本。";
    }

    if (/activeTab|permission|Cannot capture/i.test(message)) {
      return "没有当前标签页的截屏权限，请重新点击扩展图标。";
    }

    return message;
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
    const root = document.body || document.documentElement;

    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    root.appendChild(anchor);
    anchor.click();
    anchor.remove();

    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function buildFilename(title, format, suffix) {
    const extension = format === "jpeg" ? "jpg" : "png";
    const safeTitle = String(title || "page")
      .replace(/[\\/:*?"<>|]+/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 70) || "page";
    const safeSuffix = suffix ? `-${suffix}` : "";
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");

    return `longshot-${safeTitle}${safeSuffix}-${timestamp}.${extension}`;
  }

  function getCanvasScale(width, height) {
    const dimensionScale = Math.min(1, MAX_CANVAS_DIMENSION / Math.max(width, height));
    const pixelScale = Math.min(1, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, width * height)));

    return Math.min(dimensionScale, pixelScale);
  }

  async function waitForLayout() {
    await waitForAnimationFrame();
    await waitForAnimationFrame();
    await wait(state.settleDelay);
  }

  function waitForAnimationFrame() {
    return new Promise((resolve) => requestAnimationFrame(resolve));
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }
})();
