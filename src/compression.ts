// Response compression without extra dependencies.
//
// Static files are compressed once per file version with the slowest, densest
// settings and kept in memory; the export is immutable for the process's life
// in production. JSON responses are compressed per request with fast settings.
import { readdir, stat } from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { brotliCompress, brotliCompressSync, constants, gzip, gzipSync, zstdCompressSync } from 'zlib';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

type Encoding = 'br' | 'zstd' | 'gzip';

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

// Below this size the encoding overhead outweighs the savings.
const MIN_BYTES = 1024;
const COMPRESSIBLE: Record<string, true> = {
  '.html': true, '.js': true, '.css': true, '.json': true, '.txt': true,
  '.svg': true, '.map': true, '.xml': true, '.webmanifest': true, '.ico': true,
};

// The client's acceptable encodings among `offered`, in server preference
// order, honouring q=0 exclusions.
export function negotiate(header: string | undefined, offered: readonly Encoding[]): Encoding | undefined {
  if (!header) return undefined;
  const q = new Map<string, number>();
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    const qParam = params.map(p => p.trim()).find(p => p.startsWith('q='));
    q.set(name, qParam ? Number(qParam.slice(2)) || 0 : 1);
  }
  const wildcard = q.get('*') ?? 0;
  return offered.find(e => (q.get(e) ?? wildcard) > 0);
}

// --- Static files ---
const STATIC_ENCODINGS: readonly Encoding[] = ['br', 'gzip'];
const staticCache = new Map<string, Promise<Buffer>>();

function compressStatic(file: string, version: string, encoding: Encoding): Promise<Buffer> {
  const key = `${file}\0${version}\0${encoding}`;
  let pending = staticCache.get(key);
  if (!pending) {
    pending = Bun.file(file).bytes().then(raw => {
      const data = Buffer.from(raw);
      return encoding === 'br'
        ? brotli(data, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
              [constants.BROTLI_PARAM_SIZE_HINT]: data.length,
            },
          })
        : gzipAsync(data, { level: 9 });
    });
    pending.catch(() => staticCache.delete(key));
    staticCache.set(key, pending);
  }
  return pending;
}

const fileVersion = (info: { size: number; mtimeMs: number }) =>
  `${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}`;

// Brotli-compresses every compressible file under `root` in the background so
// the first visitors after a start do not wait for maximum-quality brotli
// (about a second for the map library).
export async function warmCompressedStatic(root: string): Promise<void> {
  const entries = await readdir(root, { recursive: true }).catch(() => []);
  for (const entry of entries) {
    const file = path.join(root, entry);
    if (!Object.hasOwn(COMPRESSIBLE, path.extname(file).toLowerCase())) continue;
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile() || info.size < MIN_BYTES) continue;
    await compressStatic(file, fileVersion(info), 'br').catch(() => undefined);
  }
}

// Next.js names everything under /_next/static by content hash or build ID,
// so browsers may keep it without revalidating; everything else revalidates.
export function cacheControl(file: string): string {
  return file.includes(`${path.sep}_next${path.sep}static${path.sep}`)
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=0';
}

// Sends `file` compressed when the client accepts it and it is worth it.
// Resolves false, sending nothing, when the caller should serve it as is.
export async function sendCompressedFile(req: Request, res: Response, file: string): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const ext = path.extname(file).toLowerCase();
  if (!Object.hasOwn(COMPRESSIBLE, ext)) return false;
  // The identity fallback also depends on Accept-Encoding.
  res.vary('Accept-Encoding');
  const encoding = negotiate(req.headers['accept-encoding'], STATIC_ENCODINGS);
  if (!encoding) return false;
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile() || info.size < MIN_BYTES) return false;

  const version = fileVersion(info);
  const body = await compressStatic(file, version, encoding);
  if (body.length >= info.size) return false;

  res.type(ext);
  res.setHeader('Cache-Control', cacheControl(file));
  res.setHeader('Last-Modified', info.mtime.toUTCString());
  res.setHeader('ETag', `W/"${version}-${encoding}"`);
  if (req.fresh) {
    res.status(304).end();
    return true;
  }
  res.setHeader('Content-Encoding', encoding);
  res.setHeader('Content-Length', body.length);
  if (req.method === 'HEAD') res.end();
  else res.end(body);
  return true;
}

// Serves compressed variants of files under `root`, leaving everything else
// to the next handler (express.static for identity responses).
export function compressedStatic(root: string): RequestHandler {
  const base = path.resolve(root);
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let relative: string;
    try {
      relative = decodeURIComponent(req.path);
    } catch {
      return next();
    }
    if (relative.endsWith('/')) relative += 'index.html';
    const file = path.join(base, relative);
    if (!file.startsWith(base + path.sep)) return next();
    sendCompressedFile(req, res, file).then(sent => sent || next(), next);
  };
}

// --- Dynamic JSON ---
const DYNAMIC_ENCODINGS: readonly Encoding[] = ['zstd', 'br', 'gzip'];

// Synchronous: at these levels a 500-object response compresses in well under
// a millisecond, less than a thread-pool round trip costs.
function compressDynamic(data: Buffer, encoding: Encoding): Buffer {
  switch (encoding) {
    case 'zstd': return zstdCompressSync(data, { params: { [constants.ZSTD_c_compressionLevel]: 3 } });
    case 'br': return brotliCompressSync(data, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 4,
        [constants.BROTLI_PARAM_SIZE_HINT]: data.length,
      },
    });
    case 'gzip': return gzipSync(data, { level: 6 });
  }
}

// Compresses JSON bodies sent through res.json/res.send.
export function compressJson(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const send = res.send.bind(res);
    res.send = (body?: unknown) => {
      const type = String(res.getHeader('Content-Type') ?? '');
      if (typeof body !== 'string' || !type.includes('json') || res.getHeader('Content-Encoding')) {
        return send(body);
      }
      res.vary('Accept-Encoding');
      const encoding = negotiate(req.headers['accept-encoding'], DYNAMIC_ENCODINGS);
      if (!encoding || Buffer.byteLength(body) < MIN_BYTES) return send(body);
      res.setHeader('Content-Encoding', encoding);
      return send(compressDynamic(Buffer.from(body), encoding));
    };
    next();
  };
}
