// The import request carries every photo as base64 JSON; the server enforces this too.
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

// Detection and garment generation both work at 2048px. The extra pixels keep
// crops of smaller pieces sharp, while 12 phone photos stay well under the limit.
const MAX_EDGE = 3072;
const JPEG_QUALITY = 0.88;
const KEEP_ORIGINAL_BYTES = 2 * 1024 * 1024;

export const TOO_LARGE_MESSAGE = "These photos are too large to upload together. Choose fewer photos and try again.";

export function fitWithin(width, height, maxEdge = MAX_EDGE) {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

const readDataUrl = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error || new Error("Could not read that image."));
  reader.readAsDataURL(blob);
});

async function shrink(file) {
  if (file.size <= KEEP_ORIGINAL_BYTES) return file;
  let bitmap;
  let canvas;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    canvas = Object.assign(document.createElement("canvas"), fitWithin(bitmap.width, bitmap.height));
    const context = canvas.getContext("2d");
    // JPEG has no transparency; match the white background detection uses.
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file; // The server can decode some formats that the browser cannot.
  } finally {
    bitmap?.close();
    if (canvas) canvas.width = canvas.height = 0; // iOS frees canvas memory late otherwise.
  }
}

// One photo at a time: a decoded 24 MP photo takes about 100 MB on the phone.
export async function prepareUploadImages(files) {
  const images = [];
  let size = 0;
  for (const file of files) {
    const imageDataUrl = await readDataUrl(await shrink(file));
    size += imageDataUrl.length + file.name.length * 6 + 64;
    if (size > MAX_UPLOAD_BYTES) throw new Error(TOO_LARGE_MESSAGE);
    images.push({ imageDataUrl, name: file.name });
  }
  return images;
}
