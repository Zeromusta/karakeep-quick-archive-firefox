// Each job gets a fresh extension iframe: SingleFile's module state and resource
// cache cannot cross between concurrent captures. Captured HTML stays in inert
// DOMParser documents; it is never navigated to or inserted in a live document.
import { getPageData } from "single-file-core/single-file.js";
import { captureOptions } from "../shared/capture-options.js";
import { CAPTURE_ORIGINS, MAX_CAPTURE_BYTES, RESOURCE_TIMEOUT_MS, blobToDataUrl, imageDataUrlToBlob, promoteDeferredImages, readLimitedResponse } from "../shared/capture.js";

globalThis.assemble = async (capture) => {
  const issues = [];
  const cache = new Map();
  let totalBytes = 0;
  const resources = { attempted: 0, failed: 0 };
  async function download(key, credentials, cacheMode) {
    const response = await fetch(key, { credentials, cache: cacheMode, signal: AbortSignal.timeout(RESOURCE_TIMEOUT_MS) });
    return readLimitedResponse(response);
  }
  async function resource(url, { counted = true } = {}) {
    const key = String(url);
    if (cache.has(key)) return cache.get(key);
    if (counted) resources.attempted++;
    const pending = (async () => {
      const parsed = new URL(key);
      if (!["http:", "https:", "data:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error("Resource unavailable");
      if (totalBytes >= MAX_CAPTURE_BYTES) throw new Error("Resource budget exceeded");
      let blob;
      try {
        blob = await download(key, "include", "force-cache");
      } catch (error) {
        if (parsed.protocol === "data:" || /too large/i.test(error.message)) throw error;
        // CDNs answering with a wildcard CORS header reject credentialed
        // requests; a plain anonymous fetch often succeeds.
        blob = await download(key, "omit", "default");
      }
      totalBytes += blob.size;
      if (totalBytes > MAX_CAPTURE_BYTES) throw new Error("Resource budget exceeded");
      return blob;
    })().catch((error) => { if (counted) resources.failed++; throw error; });
    cache.set(key, pending);
    return pending;
  }
  const fetchResource = async (url) => {
    const blob = await resource(url);
    return { status: 200, url: String(url), headers: new Headers({ "content-type": blob.type }), arrayBuffer: () => blob.arrayBuffer() };
  };
  let html = null;
  let mode = capture.mode;
  if (capture.snapshot) {
    try {
      const snapshot = capture.snapshot;
      // Absolute base also preserves resources on pages using <base href>.
      const doc = new DOMParser().parseFromString(snapshot.content, "text/html");
      promoteDeferredImages(doc, snapshot.state, snapshot.baseURI || snapshot.url);
      let base = doc.querySelector("base");
      if (!base) { base = doc.createElement("base"); doc.head.prepend(base); }
      base.href = snapshot.baseURI || snapshot.url;
      const page = await getPageData({
        ...captureOptions, ...snapshot.state,
        content: "<!doctype html>" + doc.documentElement.outerHTML,
        url: snapshot.baseURI || snapshot.url
      }, { fetch: fetchResource }, null, null);
      if (!page.content || new Blob([page.content]).size > MAX_CAPTURE_BYTES) throw new Error("Page snapshot exceeded 32 MB");
      html = page.content;
      mode = "full";
    } catch (error) {
      issues.push(`Full page assembly failed: ${error.message}`);
      html = capture.fallbackHtml;
      mode = html ? "text" : "url";
    }
  }
  let banner = null;
  for (const url of capture.bannerUrls || []) {
    try {
      const blob = await resource(url, { counted: false });
      if (!blob.type.startsWith("image/")) continue;
      banner = await normaliseBanner(blob);
      break;
    } catch { /* Try the next image; otherwise use the saved screenshot. */ }
  }
  if (resources.failed) {
    issues.push(`${resources.failed} of ${resources.attempted} page resources could not be captured`);
    if (!(await hasCapturePermission())) issues.push("Complete page capture is not allowed in Settings; images from other sites cannot be saved");
  }
  if (!banner && capture.bannerUrls?.length) issues.push("Page image unavailable; using screenshot as banner");
  return { html, mode, banner, issues, resources };
};

async function normaliseBanner(blob) {
  const dataUrl = await blobToDataUrl(blob);
  if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(blob.type)) return dataUrl;
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  const result = canvas.toDataURL("image/png");
  imageDataUrlToBlob(result); // Validate upload size.
  return result;
}

async function hasCapturePermission() {
  try { return await browser.permissions.contains({ origins: CAPTURE_ORIGINS }); } catch { return true; }
}
