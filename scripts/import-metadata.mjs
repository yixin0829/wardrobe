import { normalizeLayering } from "../src/wardrobe-model.js";

const PARTS = new Set(["upperbody", "wholebody_up", "lowerbody", "accessories_up", "shoes"]);
export const HEX_COLOR = /^#[0-9a-f]{6}$/i;

export function normalizeMetadata(value = {}, existing = {}) {
  const metadata = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const color = typeof metadata.color === "string" && HEX_COLOR.test(metadata.color) ? metadata.color.toLowerCase() : "#d8d0c2";
  const secondaryColor = typeof metadata.secondaryColor === "string" && HEX_COLOR.test(metadata.secondaryColor) ? metadata.secondaryColor.toLowerCase() : null;
  const part = PARTS.has(metadata.part) ? metadata.part : "upperbody";
  return {
    name: typeof metadata.name === "string" ? metadata.name.trim().slice(0, 120) || "New piece" : "New piece",
    part,
    color,
    secondaryColor,
    tags: Array.isArray(metadata.tags) ? metadata.tags.filter((tag) => typeof tag === "string").map((tag) => tag.trim().toLowerCase().slice(0, 40)).filter(Boolean).slice(0, 12) : [],
    boundingBox: normalizeBoundingBox(metadata.boundingBox),
    ...normalizeLayering({ ...metadata, part }, existing),
  };
}

export function normalizeBoundingBox(value = {}) {
  const box = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const number = (key, fallback) => Number.isFinite(Number(box[key])) ? Math.round(Number(box[key])) : fallback;
  const x = Math.max(0, Math.min(999, number("x", 0)));
  const y = Math.max(0, Math.min(999, number("y", 0)));
  const width = Math.max(1, Math.min(1000 - x, number("width", 1000 - x)));
  const height = Math.max(1, Math.min(1000 - y, number("height", 1000 - y)));
  return { x, y, width, height };
}

export function metadataPatch(input) {
  const supplied = input.metadata ?? input;
  if (!supplied || typeof supplied !== "object" || Array.isArray(supplied)) throw Object.assign(new Error("metadata must be an object"), { status: 400 });
  const allowed = ["name", "part", "color", "secondaryColor", "tags", "canLayer", "layeringSource"];
  const patch = Object.fromEntries(allowed.filter((key) => Object.hasOwn(supplied, key)).map((key) => [key, supplied[key]]));
  if (!Object.keys(patch).length) throw Object.assign(new Error("No editable metadata fields were supplied"), { status: 400 });
  if (Object.hasOwn(patch, "canLayer") && typeof patch.canLayer !== "boolean") throw Object.assign(new Error("canLayer must be a boolean"), { status: 400 });
  if (Object.hasOwn(patch, "layeringSource") && !["ai", "manual"].includes(patch.layeringSource)) throw Object.assign(new Error("layeringSource must be ai or manual"), { status: 400 });
  if (Object.hasOwn(patch, "part") && !PARTS.has(patch.part)) throw Object.assign(new Error("Invalid wardrobe category"), { status: 400 });
  if (Object.hasOwn(patch, "name") && (typeof patch.name !== "string" || !patch.name.trim())) throw Object.assign(new Error("name must be a nonempty string"), { status: 400 });
  if (Object.hasOwn(patch, "color") && !HEX_COLOR.test(patch.color)) throw Object.assign(new Error("color must be a six-digit hex color"), { status: 400 });
  if (Object.hasOwn(patch, "secondaryColor") && patch.secondaryColor !== null && !HEX_COLOR.test(patch.secondaryColor)) throw Object.assign(new Error("secondaryColor must be a six-digit hex color or null"), { status: 400 });
  if (Object.hasOwn(patch, "tags") && (!Array.isArray(patch.tags) || patch.tags.some((tag) => typeof tag !== "string"))) throw Object.assign(new Error("tags must be an array of strings"), { status: 400 });
  return patch;
}

export function applyMetadataPatch(existing, changes) {
  const current = normalizeLayering(existing);
  const changed = Object.hasOwn(changes, "canLayer") && changes.canLayer !== current.canLayer;
  const layeringSource = changes.layeringSource === "ai"
    ? "ai"
    : changed ? "manual" : current.layeringSource;
  return normalizeMetadata({ ...existing, ...changes, layeringSource }, existing);
}
