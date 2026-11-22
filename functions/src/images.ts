/**
 * Reading and writing item images in Firebase Storage, shared by the MCP
 * tools (set_item_photo) and the thumbnail trigger.
 */
import { randomUUID } from "node:crypto";
import { bucket } from "./firebase.js";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/heic": "heic",
};

export function imageExtension(contentType: string): string {
  return IMAGE_EXTENSIONS[contentType] ?? "jpg";
}

export interface DownloadedImage {
  bytes: Buffer;
  contentType: string;
}

/** Downloads an image from a public http(s) URL, up to MAX_IMAGE_BYTES. */
export async function fetchImage(source: string): Promise<DownloadedImage> {
  const response = await fetch(source, {
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
    headers: { Accept: "image/*" },
  });
  if (!response.ok) {
    throw new Error(`Downloading the image failed: HTTP ${response.status}`);
  }
  const contentType = (response.headers.get("content-type") ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  if (!contentType.startsWith("image/")) {
    throw new Error(`The URL is not an image (content type "${contentType || "unknown"}").`);
  }
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_IMAGE_BYTES) throw new Error("The image is larger than 10 MB.");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("The image is larger than 10 MB.");
  return { bytes, contentType };
}

/** The image type told by the file's first bytes, if it is a known one. */
export function sniffImageType(bytes: Buffer): string | undefined {
  const ascii = (start: number, end: number) =>
    bytes.subarray(start, end).toString("latin1");
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (["heic", "heix", "heim", "heis", "mif1", "msf1"].includes(brand)) {
      return "image/heic";
    }
  }
  const head = ascii(0, 512).replace(/^﻿/, "").trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) {
    return "image/svg+xml";
  }
  return undefined;
}

/**
 * Decodes an image passed inline as base64, either bare or as a data URL
 * (data:image/png;base64,…). The type comes from the bytes themselves when
 * they are a known format, else from the data URL or `mimeType`.
 */
export function decodeImage(input: string, mimeType?: string): DownloadedImage {
  let data = input.trim();
  let declared = mimeType?.trim().toLowerCase();
  const dataUrl = data.match(/^data:([^,;]*)((?:;[^,;]*)*),/i);
  if (dataUrl) {
    if (!/;base64/i.test(dataUrl[2]!)) {
      throw new Error("The data URL must be base64-encoded (data:<type>;base64,…).");
    }
    declared = dataUrl[1]!.trim().toLowerCase() || declared;
    data = data.slice(dataUrl[0].length);
  }
  data = data.replace(/\s+/g, "");
  if (!data) throw new Error("image_base64 is empty.");
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(data)) {
    throw new Error("image_base64 is not valid base64.");
  }
  // Checked before decoding, so a huge string is not decoded for nothing.
  if (Math.floor((data.length * 3) / 4) > MAX_IMAGE_BYTES + 2) {
    throw new Error("The image is larger than 10 MB.");
  }
  const bytes = Buffer.from(data, data.includes("-") || data.includes("_") ? "base64url" : "base64");
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("The image is larger than 10 MB.");

  const contentType = sniffImageType(bytes) ?? declared;
  if (!contentType) {
    throw new Error(
      "Could not tell the image type; pass mime_type or a data URL (data:image/png;base64,…).",
    );
  }
  if (!contentType.startsWith("image/")) {
    throw new Error(`The data is not an image (type "${contentType}").`);
  }
  return { bytes, contentType };
}

/**
 * The Storage path behind a Firebase download URL for this project's bucket
 * (https://firebasestorage.googleapis.com/v0/b/<bucket>/o/<path>?alt=media&token=…),
 * or undefined for any other URL.
 */
function ownStoragePath(source: string): string | undefined {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return undefined;
  }
  if (url.hostname !== "firebasestorage.googleapis.com") return undefined;
  const match = url.pathname.match(/^\/v0\/b\/([^/]+)\/o\/(.+)$/);
  if (!match || match[1] !== bucket().name) return undefined;
  return decodeURIComponent(match[2]!);
}

/**
 * Reads an image from this project's Storage (photos uploaded by the web app
 * or set_item_photo) or, for any other URL, downloads it.
 */
export async function readImage(source: string): Promise<DownloadedImage> {
  const path = ownStoragePath(source);
  if (path === undefined) return fetchImage(source);
  const file = bucket().file(path);
  const [metadata] = await file.getMetadata();
  if (Number(metadata.size ?? 0) > MAX_IMAGE_BYTES) {
    throw new Error("The image is larger than 10 MB.");
  }
  const [bytes] = await file.download();
  return { bytes, contentType: metadata.contentType ?? "" };
}

export interface StoredImage {
  path: string;
  url: string;
}

/**
 * Saves an image to Storage and returns its path and a download URL of the
 * same form the web app's uploads get (src/storageUpload.ts).
 */
export async function saveImage(
  path: string,
  bytes: Buffer,
  contentType: string,
  cacheControl?: string,
): Promise<StoredImage> {
  const token = randomUUID();
  const file = bucket().file(path);
  await file.save(bytes, {
    contentType,
    metadata: {
      ...(cacheControl ? { cacheControl } : {}),
      metadata: { firebaseStorageDownloadTokens: token },
    },
  });
  const url = `https://firebasestorage.googleapis.com/v0/b/${file.bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
  return { path, url };
}

/** Deletes a file from Storage; a file that is already gone is fine. */
export async function deleteImage(path: string): Promise<void> {
  await bucket().file(path).delete({ ignoreNotFound: true });
}
