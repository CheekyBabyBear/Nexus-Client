import type { FastifyInstance, FastifyRequest } from 'fastify';
import sharp from 'sharp';
import { mkdir, writeFile, unlink, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Ctx } from '../context.js';
import { badRequest, notFound } from '../lib/errors.js';
import { randomToken } from '../lib/crypto.js';

// Accepted input formats, identified by magic bytes (never by filename or client MIME type).
function sniff(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') return 'gif';
  return null;
}

export type ImageKind = 'avatar' | 'group' | 'chat';
const SIZES: Record<ImageKind, { w: number; h: number; fit: 'cover' | 'inside' }> = {
  avatar: { w: 256, h: 256, fit: 'cover' },
  group: { w: 256, h: 256, fit: 'cover' },
  chat: { w: 1600, h: 1600, fit: 'inside' },
};

const KEY_RE = /^(avatar|group|chat)_[A-Za-z0-9_-]{20,40}\.webp$/;

export function uploadsService(ctx: Ctx) {
  const dir = path.resolve(ctx.config.uploadDir);
  return {
    dir,
    /** Validate, decode and re-encode an image to WebP; returns the storage key. */
    async storeImage(buf: Buffer, kind: ImageKind): Promise<{ key: string; width: number; height: number }> {
      if (buf.length > ctx.config.maxImageBytes) throw badRequest('file_too_large', 'Image is too large');
      if (!sniff(buf)) throw badRequest('unsupported_file', 'Only JPEG, PNG, WebP or GIF images are allowed');
      const s = SIZES[kind];
      let out: { data: Buffer; info: { width: number; height: number } };
      try {
        out = await sharp(buf, { limitInputPixels: 40_000_000, animated: false })
          .rotate()
          .resize(s.w, s.h, { fit: s.fit, withoutEnlargement: s.fit === 'inside' })
          .webp({ quality: 82 })
          .toBuffer({ resolveWithObject: true });
      } catch {
        throw badRequest('invalid_image', 'That image could not be read');
      }
      await mkdir(dir, { recursive: true });
      const key = `${kind}_${randomToken(18)}.webp`;
      await writeFile(path.join(dir, key), out.data, { flag: 'wx' });
      return { key, width: out.info.width, height: out.info.height };
    },
    async remove(key: string | null | undefined) {
      if (!key || !KEY_RE.test(key)) return;
      await unlink(path.join(dir, key)).catch(() => {});
    },
    url(key: string | null | undefined) { return key ? `/uploads/${key}` : null; },
  };
}

/** Read one file from a multipart request with a hard size cap. */
export async function readSingleFile(req: FastifyRequest, max: number): Promise<Buffer> {
  const file = await (req as any).file({ limits: { fileSize: max, files: 1 } });
  if (!file) throw badRequest('no_file', 'No file uploaded');
  const buf: Buffer = await file.toBuffer();
  if (file.file.truncated) throw badRequest('file_too_large', 'Image is too large');
  return buf;
}

export async function uploadsRoutes(app: FastifyInstance, ctx: Ctx) {
  const svc = ctx.services.uploads as ReturnType<typeof uploadsService>;
  // Uploaded images are public-by-unguessable-URL. Only re-encoded WebP is ever served.
  app.get('/uploads/:key', async (req, reply) => {
    const { key } = req.params as { key: string };
    if (!KEY_RE.test(key)) throw notFound();
    const p = path.join(svc.dir, key);
    try { await stat(p); } catch { throw notFound(); }
    reply.header('Content-Type', 'image/webp')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'")
      .header('Cache-Control', 'public, max-age=31536000, immutable');
    return reply.send(await readFile(p));
  });
}
