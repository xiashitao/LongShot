chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== "LONGSHOT_CAPTURE_VISIBLE") {
    return undefined;
  }

  Promise.resolve()
    .then(() => captureVisible(getCaptureWindowId(message, sender), message.options))
    .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error && error.message ? error.message : String(error)
      });
    });

  return true;
});

function getCaptureWindowId(message, sender) {
  if (Number.isInteger(message.windowId)) {
    return message.windowId;
  }

  if (sender && sender.tab && Number.isInteger(sender.tab.windowId)) {
    return sender.tab.windowId;
  }

  throw new Error("无法定位当前窗口。");
}

async function captureVisible(windowId, options) {
  const imageOptions = {
    format: options && options.format === "jpeg" ? "jpeg" : "png"
  };

  if (imageOptions.format === "jpeg") {
    imageOptions.quality = clampQuality(options && options.quality);
  }

  return chrome.tabs.captureVisibleTab(windowId, imageOptions);
}

function clampQuality(value) {
  const numericValue = Number(value);

  if (!Number.isFinite(numericValue)) {
    return 92;
  }

  return Math.max(0, Math.min(100, Math.round(numericValue)));
}
