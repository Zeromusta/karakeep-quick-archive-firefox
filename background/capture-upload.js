import { showArchiveWarning } from "../shared/icon-theme.js";
import { assembleCapture } from "./capture-assembly.js";
import { CAPTURE_TAG, URL_ONLY_TAG, isCaptureGap } from "../shared/capture.js";
import { getCapture, putCapture } from "./capture-store.js";
import { addCaptureReviewTag, archiveBookmark, attachCaptureImage, removeBookmarkTags, uploadCaptureImage, uploadPageArchive, waitForImageProcessing } from "./karakeep-client.js";

export async function archiveWithCapture(item) {
  const stored = item.captureId ? await getCapture(item.captureId) : null;
  const capture = stored || {
    mode: "url", issues: item.captureIssues || ["Page was already closed; saved URL only"],
    capturedAt: Date.now()
  };
  if (item.captureId && !stored) capture.issues = ["Stored capture unavailable; saved URL only"];
  const checkpoint = async () => {
    if (item.captureId) await putCapture(item.captureId, capture);
  };

  if (capture.snapshot || capture.bannerUrls) {
    await assembleCapture(capture);
    await checkpoint();
  }

  // A closed-history URL save is intentional; a missing or degraded local
  // capture is a fallback and needs acknowledgement even if later steps fail.
  if (item.captureId && (capture.mode === "text" || capture.mode === "url")) {
    await showArchiveWarning();
  }

  if (!capture.result) {
    if (capture.html) {
      try { capture.result = await uploadPageArchive(item.url, capture.html); }
      catch (error) {
        capture.issues.push(`Snapshot upload failed: ${error.message}`);
        capture.mode = "url";
        await showArchiveWarning();
      }
    }
    if (!capture.result) capture.result = await archiveBookmark(item);
    if (!capture.result.bookmarkId) throw new Error("Karakeep returned no bookmark ID");
    await checkpoint();
  }

  if ((capture.screenshot && !capture.screenshotAttached) || (capture.banner && !capture.bannerAttached)) {
    const status = await waitForImageProcessing(capture.result.bookmarkId);
    if (status === "failure") capture.issues.push("Karakeep could not finish processing the page");
  }

  // Checkpoint uploads separately from attachment so retries reuse the asset ID.
  for (const [key, assetType] of [["screenshot", "screenshot"], ["banner", "bannerImage"]]) {
    if (!capture[key] || capture[`${key}Attached`]) continue;
    try {
      if (!capture[`${key}AssetId`]) {
        const extension = capture[key].type.split("/")[1]?.replace("jpeg", "jpg").replace("svg+xml", "svg") || "png";
        capture[`${key}AssetId`] = await uploadCaptureImage(capture[key], `${key}.${extension}`);
        await checkpoint();
      }
      await attachCaptureImage(capture.result.bookmarkId, capture[`${key}AssetId`], assetType);
      capture[`${key}Attached`] = true;
      await checkpoint();
    } catch (error) {
      capture.issues.push(`${key === "banner" ? "Banner" : "Screenshot"} upload failed: ${error.message}`);
      await checkpoint();
    }
  }
  capture.issues = [...new Set(capture.issues)];
  // Only real gaps get the Karakeep review tag; minor issues stay in the popup.
  const intentionalUrlSave = !item.captureId && !item.captureIssues;
  if (isCaptureGap(capture, { intentionalUrlSave })) {
    if (!capture.tagged) {
      await addCaptureReviewTag(capture.result.bookmarkId, CAPTURE_TAG);
      capture.tagged = true;
      await checkpoint();
    }
  } else if (capture.mode === "full" && capture.result.status === "skipped" && !capture.untagged) {
    // A full archive replaced an existing bookmark: clear tags from older captures.
    try { await removeBookmarkTags(capture.result.bookmarkId, [CAPTURE_TAG, URL_ONLY_TAG]); } catch { /* Best effort. */ }
    capture.untagged = true;
    await checkpoint();
  }
  return { ...capture.result, captureMode: capture.mode, captureIssues: capture.issues };
}
