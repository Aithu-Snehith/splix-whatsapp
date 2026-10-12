/**
 * Photo files for entry attachments. The DB row says which entry a photo
 * belongs to; this only stores bytes under random names, so a name can never
 * be guessed from an id and never escapes the directory.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const MAX_PHOTOS_PER_ENTRY = 10;

/** Image type from the bytes themselves — never trust the declared mime. */
export function sniffImage(buf: Buffer): { mime: "image/jpeg" | "image/png" | "image/webp"; ext: "jpg" | "png" | "webp" } | undefined {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return { mime: "image/png", ext: "png" };
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP")
    return { mime: "image/webp", ext: "webp" };
  return undefined;
}

const SAFE_NAME = /^[0-9a-f]{32}\.(jpg|png|webp)$/;

export class AttachmentStore {
  constructor(private dir: string) {}

  /**
   * Write bytes under a fresh random name (temp file, then rename). Owner-only
   * permissions: a bill or payment screenshot can show card / UPI details.
   */
  save(bytes: Buffer, ext: string): string {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const name = `${randomBytes(16).toString("hex")}.${ext}`;
    const tmp = join(this.dir, `.${name}.tmp`);
    writeFileSync(tmp, bytes, { mode: 0o600 });
    renameSync(tmp, join(this.dir, name));
    return name;
  }

  read(file: string): Buffer | undefined {
    if (!SAFE_NAME.test(file)) return undefined;
    try {
      return readFileSync(join(this.dir, file));
    } catch {
      return undefined;
    }
  }

  remove(file: string): void {
    if (!SAFE_NAME.test(file)) return;
    try {
      rmSync(join(this.dir, file), { force: true });
    } catch (err) {
      console.error(`attachment file remove failed (${file}):`, err);
    }
  }
}
