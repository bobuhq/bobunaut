import { SRGBColorSpace, Texture } from "three";

export type MarsCreativeRevision = Readonly<{
  allocationId: string;
  creativeId: string;
  revision: string;
  approvedSourceSha256: string;
}>;

export type MarsCreativeVariant = Readonly<MarsCreativeRevision & {
  sourceSha256: string;
  outputSha256: string;
  status: "published" | "revoked";
  expiresAtMs: number;
  mimeType: "image/webp";
  box: 256;
  quality: 55;
  width: number;
  height: number;
  url: string;
}>;

export type MarsCreativeDelivery =
  | { mode: "legacy" }
  | { mode: "trusted"; current: MarsCreativeRevision | null; variant?: MarsCreativeVariant };

const SHA256 = /^[a-f0-9]{64}$/;
const MAX_LEASE_MS = 5 * 60_000;
const MAX_WEBP_BYTES = 512 * 1024;

export function selectMarsCreativeImage(
  allocationId: string,
  originalImageUrl: string | null,
  delivery: MarsCreativeDelivery,
  now: number,
) {
  if (delivery.mode === "legacy") {
    return originalImageUrl ? { url: originalImageUrl, variant: null } : null;
  }

  const { current, variant } = delivery;
  if (!current || !variant ||
      current.allocationId !== allocationId || variant.allocationId !== allocationId ||
      typeof current.creativeId !== "string" || !current.creativeId ||
      variant.creativeId !== current.creativeId ||
      typeof current.revision !== "string" || !/^[1-9][0-9]*$/.test(current.revision) ||
      variant.revision !== current.revision ||
      typeof current.approvedSourceSha256 !== "string" || !SHA256.test(current.approvedSourceSha256) ||
      variant.approvedSourceSha256 !== current.approvedSourceSha256 ||
      variant.sourceSha256 !== current.approvedSourceSha256 ||
      typeof variant.outputSha256 !== "string" || !SHA256.test(variant.outputSha256) ||
      variant.status !== "published" || !Number.isSafeInteger(variant.expiresAtMs) ||
      variant.expiresAtMs <= now || variant.expiresAtMs - now > MAX_LEASE_MS ||
      variant.mimeType !== "image/webp" || variant.box !== 256 || variant.quality !== 55 ||
      ![variant.width, variant.height].every((side) => Number.isInteger(side) && side >= 1 && side <= 256) ||
      typeof variant.url !== "string" ||
      !/^\/api\/mars-creative-media\/[a-zA-Z0-9_-]{16,256}$/.test(variant.url)) return null;

  return { url: variant.url, variant };
}

export async function loadTrustedMarsCreative(variant: MarsCreativeVariant): Promise<Texture> {
  const deadline = Math.min(15_000, variant.expiresAtMs - Date.now());
  if (deadline <= 0) throw new Error("Creative authorization expired");
  const response = await fetch(variant.url, {
    cache: "no-store",
    redirect: "error",
    credentials: "same-origin",
    signal: AbortSignal.timeout(deadline),
  });
  if (!response.ok || response.headers.get("Content-Type") !== "image/webp" || !response.body) {
    await response.body?.cancel();
    throw new Error("Invalid creative response");
  }

  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_WEBP_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > bytes.length) {
        await reader.cancel();
        throw new Error("Creative exceeds byte limit");
      }
      bytes.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const webp = bytes.subarray(0, length);
  const hash = await crypto.subtle.digest("SHA-256", webp);
  const actual = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (actual !== variant.outputSha256) throw new Error("Creative response hash mismatch");

  const image = await createImageBitmap(new Blob([webp], { type: "image/webp" }), { imageOrientation: "flipY" });
  if (image.width !== variant.width || image.height !== variant.height || Date.now() >= variant.expiresAtMs) {
    image.close();
    throw new Error("Creative dimensions or authorization changed");
  }
  const texture = new Texture(image);
  texture.flipY = false;
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  texture.addEventListener("dispose", () => image.close());
  return texture;
}
