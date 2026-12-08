export const CAPTURE_TAG = "capture-incomplete";
export const URL_ONLY_TAG = "only-url";
export const CAPTURE_TIMEOUT_MS = 30_000;
export const RESOURCE_TIMEOUT_MS = 15_000;
export const ASSEMBLY_TIMEOUT_MS = 90_000;
export const CAPTURE_ORIGINS = ["http://*/*", "https://*/*"];
// A full archive counts as incomplete only when most of its resources are gone.
export const MIN_FAILED_RESOURCES = 3;
export const MAX_RESOURCE_BYTES = 8 * 1024 * 1024;
export const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;

export async function withTimeout(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function imageDataUrlToBlob(dataUrl) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(dataUrl ?? "");
  if (!match || match[2].length > MAX_RESOURCE_BYTES * 1.4) {
    throw new Error("Image unavailable or too large");
  }
  const bytes = Uint8Array.from(atob(match[2]), (char) => char.charCodeAt(0));
  return new Blob([bytes], { type: match[1] });
}

export async function readLimitedResponse(response, limit = MAX_RESOURCE_BYTES) {
  if (!response.ok) throw new Error(`Resource returned HTTP ${response.status}`);
  if (Number(response.headers.get("content-length")) > limit) {
    throw new Error("Resource too large");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("Resource too large");
      chunks.push(value);
    }
    return new Blob(chunks, { type: response.headers.get("content-type") || "application/octet-stream" });
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    // Avoid TypedArray.subarray's species/constructor lookup across Firefox's
    // content-script compartments (it can throw a permission error).
    let chunk = "";
    for (let i = offset; i < Math.min(offset + 8192, bytes.length); i++) chunk += String.fromCharCode(bytes[i]);
    binary += chunk;
  }
  return `data:${blob.type};base64,${btoa(binary)}`;
}

// True when the saved archive is a real gap the user should review in Karakeep,
// as opposed to minor issues (a failed sub-resource, missing banner/screenshot,
// Karakeep's own recrawl failing) that are only shown in the popup.
export function isCaptureGap(capture, { intentionalUrlSave = false } = {}) {
  if (capture.mode === "text") return true;
  if (capture.mode === "url") return !intentionalUrlSave;
  const { attempted = 0, failed = 0 } = capture.resources || {};
  return failed >= MIN_FAILED_RESOURCES && failed * 2 >= attempted;
}

const IMAGE_ATTRIBUTE = "data-single-file-image";
const EMPTY_RESOURCE = "data:,";
const LAZY_SRC_ATTRIBUTES = ["data-src", "data-lazy-src", "data-original", "data-lazy", "data-url"];
const LAZY_SRCSET_ATTRIBUTES = ["data-srcset", "data-lazy-srcset"];

// The tab is gone before assembly, so below-the-fold images never finish
// lazy-loading. SingleFile treats an unloaded image (no natural size, no box)
// as hidden and blanks it, and JS lazy-loaders leave a placeholder as the
// current source. Point those images at their real source instead.
export function promoteDeferredImages(doc, state, baseUrl) {
  const images = state?.images;
  if (!Array.isArray(images)) return 0;
  let promoted = 0;
  for (const img of doc.querySelectorAll(`img[${IMAGE_ATTRIBUTE}]`)) {
    const data = images[Number(img.getAttribute(IMAGE_ATTRIBUTE))];
    if (!data || data.currentSrc === EMPTY_RESOURCE) continue; // Hidden on the live page.
    const hasBox = data.size && (data.size.pxWidth > 1 || data.size.pxHeight > 1);
    if (hasBox && data.currentSrc && !data.currentSrc.startsWith("data:")) continue; // Loaded normally.
    const src = img.getAttribute("src") || "";
    const candidate = lazySource(img) ||
      (img.getAttribute("loading") === "lazy" && src && !src.startsWith("data:") ? src : null);
    if (!candidate) continue;
    let url;
    try { url = new URL(candidate, baseUrl); } catch { continue; }
    if (!["http:", "https:"].includes(url.protocol)) continue;
    data.currentSrc = url.href;
    delete data.size;
    delete data.replaceable;
    promoted++;
  }
  return promoted;
}

function lazySource(img) {
  for (const name of LAZY_SRC_ATTRIBUTES) {
    const value = img.getAttribute(name)?.trim();
    if (value && !value.startsWith("data:")) return value;
  }
  for (const name of LAZY_SRCSET_ATTRIBUTES) {
    const value = img.getAttribute(name)?.trim();
    // Prefer the last (usually largest) candidate.
    const last = value?.split(",").map((part) => part.trim().split(/\s+/)[0]).filter(Boolean).at(-1);
    if (last && !last.startsWith("data:")) return last;
  }
  return null;
}
