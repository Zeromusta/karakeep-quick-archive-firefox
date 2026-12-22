import { getSettings } from "./history-store.js";
import {
  logDebug,
  normalizeSettingsInput,
  toOriginPattern
} from "../shared/utils.js";

// Uploads can be large, so they get at least this long whatever the setting says.
const CAPTURE_TIMEOUT_SECONDS = 90;

export async function archiveBookmark(item) {
  const response = await callKarakeep("/api/v1/bookmarks", {
    method: "POST",
    body: {
      type: "link",
      url: item.url,
      ...(item.title ? { title: item.title } : {})
    }
  });

  if (response.status === 200 || response.status === 201) {
    const payload = await ensureJsonObject(response);
    return {
      status: response.status === 201 ? "archived" : "skipped",
      bookmarkId: typeof payload.id === "string" ? payload.id : null
    };
  }

  throw mapKarakeepError(response.status);
}

export async function uploadPageArchive(url, html) {
  const body = new FormData();
  body.append("url", url);
  body.append("file", html, "page.html");
  const { response, payload } = await captureRequest(
    "/api/v1/bookmarks/singlefile?ifexists=overwrite-recrawl", "POST", body
  );
  if (typeof payload?.id !== "string") throw new Error("Archive upload returned no bookmark ID");
  return { status: response.status === 201 ? "archived" : "skipped", bookmarkId: payload.id };
}

export async function uploadCaptureImage(blob, name) {
  const body = new FormData();
  body.append("file", blob, name);
  const { payload } = await captureRequest("/api/v1/assets", "POST", body);
  if (typeof payload?.assetId !== "string") throw new Error("Image upload returned no asset ID");
  return payload.assetId;
}

export async function attachCaptureImage(bookmarkId, assetId, assetType) {
  const path = bookmarkPath(bookmarkId);
  const { payload } = await captureRequest(path, "GET");
  const matching = (payload.assets || []).filter((asset) => asset.assetType === assetType);
  if (matching.some((asset) => asset.id === assetId)) return; // Retried after an uncertain response.
  const previous = matching.at(-1);
  if (previous) {
    await captureRequest(`${path}/assets/${encodeURIComponent(previous.id)}`, "PUT", { assetId });
  } else {
    await captureRequest(`${path}/assets`, "POST", { id: assetId, assetType });
  }
}

export async function waitForImageProcessing(bookmarkId, { timeoutMs = 60_000, pollMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const { payload } = await captureRequest(bookmarkPath(bookmarkId), "GET");
    if (payload.content?.crawlStatus !== "pending") return payload.content?.crawlStatus;
    // The crawler writes its own image assets. Finish ours after that write so
    // an error-page image cannot replace the browser capture. Retain the local
    // payload for Retry if the worker is unavailable or its queue is backed up.
    if (Date.now() >= deadline) throw new Error("Karakeep is still processing the page; retry to finish uploading images");
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export async function addCaptureReviewTag(bookmarkId, tag) {
  await captureRequest(`${bookmarkPath(bookmarkId)}/tags`, "POST", { tags: [{ tagName: tag }] });
}

export async function removeBookmarkTags(bookmarkId, tags) {
  await captureRequest(`${bookmarkPath(bookmarkId)}/tags`, "DELETE", { tags: tags.map((tagName) => ({ tagName })) });
}

async function captureRequest(path, method, body) {
  const response = await callKarakeep(path, {
    method,
    body,
    minTimeoutSeconds: CAPTURE_TIMEOUT_SECONDS
  });
  if (![200, 201, 204].includes(response.status)) {
    throw new Error(`Capture request failed (HTTP ${response.status})`);
  }
  const payload = response.status === 204 ? null : await ensureJsonObject(response);
  return { response, payload };
}

export async function setBookmarkFavourite(bookmarkId, favourited) {
  const response = await callKarakeep(bookmarkPath(bookmarkId), {
    method: "PATCH",
    body: { favourited: Boolean(favourited) }
  });

  if (response.status === 200) {
    await ensureJsonObject(response);
    return { ok: true };
  }

  throw mapKarakeepError(response.status);
}

export async function testConnection(rawSettings) {
  const response = await callKarakeep("/api/v1/bookmarks?limit=1", {
    settings: normalizeSettingsInput(rawSettings, {
      requireCredentials: true,
      strictNumbers: true
    })
  });

  if (response.status === 200) {
    await ensureJsonPayload(response);
    return {
      ok: true,
      message: "Connection succeeded."
    };
  }

  throw mapKarakeepError(response.status);
}

// All lists for the authenticated user (manual + smart). Not paginated.
// Callers filter to type === "manual"; smart lists can't accept manual adds.
export async function getLists() {
  return fetchLists("/api/v1/lists");
}

// The lists a given bookmark already belongs to — drives the membership
// pre-check in the popup list picker.
export async function getBookmarkLists(bookmarkId) {
  return fetchLists(`${bookmarkPath(bookmarkId)}/lists`);
}

async function fetchLists(path) {
  const response = await callKarakeep(path);
  if (response.status === 200) {
    return await ensureJsonList(response);
  }
  throw mapKarakeepError(response.status);
}

export async function addBookmarkToList(bookmarkId, listId) {
  return mutateListMembership(bookmarkId, listId, "PUT");
}

export async function removeBookmarkFromList(bookmarkId, listId) {
  return mutateListMembership(bookmarkId, listId, "DELETE");
}

async function mutateListMembership(bookmarkId, listId, method) {
  const response = await callKarakeep(
    `/api/v1/lists/${encodeURIComponent(listId)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
    { method }
  );

  // Karakeep replies 204 No Content; accept 200/201 defensively.
  if ([200, 201, 204].includes(response.status)) {
    return { ok: true };
  }

  throw mapKarakeepError(response.status);
}

function bookmarkPath(bookmarkId) {
  return `/api/v1/bookmarks/${encodeURIComponent(bookmarkId)}`;
}

// Every Karakeep call goes through here: check the settings and host permission,
// attach the API key, and send. FormData bodies set their own content type.
async function callKarakeep(path, { method = "GET", body, settings, minTimeoutSeconds = 0 } = {}) {
  settings ??= await getSettings();
  validateReadySettings(settings);
  await assertHostPermission(settings.karakeepBaseUrl);

  logDebug(settings.debugLogging, "Karakeep request", method, path);

  const isForm = body instanceof FormData;
  return fetchWithTimeout(
    `${settings.karakeepBaseUrl}${path}`,
    {
      method,
      headers: buildHeaders(settings.karakeepApiKey, { json: !isForm }),
      body: body === undefined || isForm ? body : JSON.stringify(body)
    },
    Math.max(settings.requestTimeoutSeconds, minTimeoutSeconds)
  );
}

function validateReadySettings(settings) {
  normalizeSettingsInput(settings, {
    requireCredentials: true,
    strictNumbers: true
  });
}

async function assertHostPermission(baseUrl) {
  const originPattern = toOriginPattern(baseUrl);
  const hasPermission = await browser.permissions.contains({
    origins: [originPattern]
  });

  if (hasPermission) {
    return;
  }

  throw new Error("Permission to access the Karakeep host was not granted");
}

function buildHeaders(apiKey, { json }) {
  return {
    Authorization: `Bearer ${apiKey}`,
    ...(json ? { "Content-Type": "application/json" } : {}),
    Accept: "application/json"
  };
}

async function fetchWithTimeout(url, options, timeoutSeconds) {
  const abortController = new AbortController();
  const timeoutId = setTimeout(() => {
    abortController.abort();
  }, timeoutSeconds * 1000);

  try {
    return await fetch(url, {
      ...options,
      signal: abortController.signal
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("Timed out contacting Karakeep");
    }

    throw new Error("Could not reach Karakeep");
  } finally {
    clearTimeout(timeoutId);
  }
}

async function ensureJsonObject(response) {
  const payload = await ensureJsonPayload(response);
  if (!payload || typeof payload !== "object") {
    throw new Error("Karakeep returned an invalid response");
  }
  return payload;
}

async function ensureJsonPayload(response) {
  try {
    return await response.json();
  } catch {
    throw new Error("Karakeep returned an invalid response");
  }
}

async function ensureJsonList(response) {
  const payload = await ensureJsonObject(response);
  if (!Array.isArray(payload.lists)) {
    throw new Error("Karakeep returned an invalid response");
  }
  return payload.lists;
}

function mapKarakeepError(statusCode) {
  if (statusCode === 401 || statusCode === 403) {
    return new Error("API key was rejected");
  }

  if (statusCode >= 400 && statusCode < 600) {
    return new Error("Karakeep returned an error");
  }

  return new Error("Karakeep returned an invalid response");
}
