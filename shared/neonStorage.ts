import crypto from 'node:crypto';

export interface NeonStorageConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  configured: boolean;
  publicBaseUrl: string;
}

export interface StorageEnvLike {
  AWS_ENDPOINT_URL_S3?: string;
  AWS_REGION?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  NEON_STORAGE_BUCKET?: string;
  NEON_STORAGE_PUBLIC_BASE_URL?: string;
  /* Legacy aliases kept solely for backward compatibility */
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
}

export function resolveNeonStorageConfig(env: StorageEnvLike): NeonStorageConfig {
  const endpoint = String(env.AWS_ENDPOINT_URL_S3 || env.S3_ENDPOINT || '').trim().replace(/\/+$/, '');
  const region = String(env.AWS_REGION || env.S3_REGION || 'us-east-2').trim() || 'us-east-2';
  const bucket = String(env.NEON_STORAGE_BUCKET || env.S3_BUCKET || '').trim();
  const accessKeyId = String(env.AWS_ACCESS_KEY_ID || env.S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(env.AWS_SECRET_ACCESS_KEY || env.S3_SECRET_ACCESS_KEY || '').trim();
  const publicBaseUrl = String(env.NEON_STORAGE_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');

  let endpointValid = false;
  if (endpoint) {
    try {
      const u = new URL(endpoint);
      endpointValid = u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
      endpointValid = false;
    }
  }

  return {
    endpoint,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    publicBaseUrl,
    configured: Boolean(endpointValid && bucket && accessKeyId && secretAccessKey)
  };
}

export function isValidStorageKey(key: string): boolean {
  if (!key || key.length > 512) return false;
  if (key.startsWith('/') || key.includes('..') || key.includes('\\') || key.includes('\0')) return false;
  return /^[a-zA-Z0-9._\-/]+$/.test(key);
}

export function sanitizeUploadFilename(raw: string): string {
  const base = String(raw || 'file')
    .replace(/[/\\]/g, '_')
    .replace(/[^\w.\-\s()]/g, '')
    .trim()
    .slice(0, 140);
  return base || 'file';
}

export function buildNeonObjectKey(kind: 'cover' | 'thumbnail' | 'attachment' | 'video' | 'proof', mediaId: string, ext: string): string {
  const cleanExt = String(ext || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
  const prefixMap: Record<string, string> = {
    cover: 'images/covers',
    thumbnail: 'images/thumbs',
    attachment: 'documents',
    video: 'videos',
    proof: 'proofs'
  };
  const prefix = prefixMap[kind] || 'files';
  return `${prefix}/${mediaId}${cleanExt}`;
}

export const ALLOWED_UPLOAD_RULES: Record<
  'cover' | 'thumbnail' | 'attachment' | 'video' | 'proof',
  { mimes: Set<string>; maxBytes: number; defaultExt: string }
> = {
  cover: {
    mimes: new Set(['image/webp', 'image/avif', 'image/jpeg', 'image/png', 'image/gif']),
    maxBytes: 15 * 1024 * 1024,
    defaultExt: '.webp'
  },
  thumbnail: {
    mimes: new Set(['image/webp', 'image/avif', 'image/jpeg', 'image/png', 'image/gif']),
    maxBytes: 10 * 1024 * 1024,
    defaultExt: '.webp'
  },
  attachment: {
    mimes: new Set([
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/zip'
    ]),
    maxBytes: 50 * 1024 * 1024,
    defaultExt: '.pdf'
  },
  video: {
    mimes: new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska']),
    maxBytes: 2 * 1024 * 1024 * 1024,
    defaultExt: '.mp4'
  },
  proof: {
    mimes: new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
    maxBytes: 8 * 1024 * 1024,
    defaultExt: '.jpg'
  }
};

export function extForMime(mime: string, fallback = '.bin'): string {
  const m: Record<string, string> = {
    'image/webp': '.webp',
    'image/avif': '.avif',
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'application/pdf': '.pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
    'application/zip': '.zip',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
    'video/x-matroska': '.mkv'
  };
  return m[String(mime || '').toLowerCase()] || fallback;
}

export function validateUploadMeta(
  kind: string,
  mimeType: string,
  byteSize: number
): { ok: true; kind: 'cover' | 'thumbnail' | 'attachment' | 'video' | 'proof'; mime: string; ext: string } | { ok: false; error: string } {
  if (!['cover', 'thumbnail', 'attachment', 'video', 'proof'].includes(kind)) {
    return { ok: false, error: 'Invalid media kind' };
  }
  const k = kind as 'cover' | 'thumbnail' | 'attachment' | 'video' | 'proof';
  const rule = ALLOWED_UPLOAD_RULES[k];
  const normMime = String(mimeType || '').toLowerCase().trim();
  if (!rule.mimes.has(normMime)) {
    return { ok: false, error: `Unsupported file type (${normMime || 'unknown'}) for ${k}` };
  }
  if (!Number.isFinite(byteSize) || byteSize <= 0) {
    return { ok: false, error: 'File size must be greater than 0' };
  }
  if (byteSize > rule.maxBytes) {
    const mb = Math.round(rule.maxBytes / (1024 * 1024));
    return { ok: false, error: `File exceeds maximum allowed size (${mb} MB)` };
  }
  return { ok: true, kind: k, mime: normMime, ext: extForMime(normMime, rule.defaultExt) };
}

/* ----------------------------------------------------------------------------
   AWS SigV4 Helpers (Path-Style ONLY — Required by Neon Object Storage)
   ---------------------------------------------------------------------------- */
function hmacRaw(key: Buffer | string, msg: string): Buffer {
  return crypto.createHmac('sha256', key).update(msg).digest();
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function encodeRfc3986(input: string): string {
  return encodeURIComponent(input).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(key: string): string {
  return key.split('/').map(encodeRfc3986).join('/');
}

function buildCanonicalUri(endpointUrl: URL, bucket: string, key?: string): string {
  const base = endpointUrl.pathname.replace(/\/+$/, '');
  const bucketPart = encodeRfc3986(bucket);
  if (!key) return `${base}/${bucketPart}`;
  return `${base}/${bucketPart}/${encodeS3Path(key)}`;
}

function makeAmzDate(date = new Date()): { amzDate: string; dateStamp: string } {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

function deriveSigningKey(secret: string, dateStamp: string, region: string): Buffer {
  const kDate = hmacRaw(`AWS4${secret}`, dateStamp);
  const kRegion = hmacRaw(kDate, region);
  const kService = hmacRaw(kRegion, 's3');
  return hmacRaw(kService, 'aws4_request');
}

function buildCanonicalQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map(k => `${encodeRfc3986(k)}=${encodeRfc3986(params[k])}`)
    .join('&');
}

function buildSignedHeaders(
  cfg: NeonStorageConfig,
  method: string,
  canonicalUri: string,
  queryParams: Record<string, string>,
  payloadHash: string,
  extraHeaders: Record<string, string> = {}
): { url: string; headers: Record<string, string> } {
  const endpointUrl = new URL(cfg.endpoint);
  const { amzDate, dateStamp } = makeAmzDate();
  const canonicalQuery = buildCanonicalQuery(queryParams);

  const headerMap: Record<string, string> = {
    host: endpointUrl.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate
  };
  for (const [k, v] of Object.entries(extraHeaders)) {
    const lk = k.toLowerCase();
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      headerMap[lk] = String(v).trim();
    }
  }
  const sortedNames = Object.keys(headerMap).sort();
  const canonicalHeaders = sortedNames.map(k => `${k}:${headerMap[k]}\n`).join('');
  const signedHeaders = sortedNames.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonicalRequest)}`;
  const signingKey = deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region);
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const outHeaders: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  };
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      outHeaders[k] = String(v).trim();
    }
  }

  const fullUrl = `${endpointUrl.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  return { url: fullUrl, headers: outHeaders };
}

function buildPresignedUrl(
  cfg: NeonStorageConfig,
  method: 'GET' | 'PUT',
  key: string,
  expiresInSeconds: number,
  extraQuery: Record<string, string> = {}
): string {
  const endpointUrl = new URL(cfg.endpoint);
  const { amzDate, dateStamp } = makeAmzDate();
  const canonicalUri = buildCanonicalUri(endpointUrl, cfg.bucket, key);
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const ttl = Math.max(60, Math.min(7 * 24 * 3600, Math.floor(expiresInSeconds)));

  const queryParams: Record<string, string> = {
    ...extraQuery,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${cfg.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(ttl),
    'X-Amz-SignedHeaders': 'host'
  };
  const canonicalQuery = buildCanonicalQuery(queryParams);
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    `host:${endpointUrl.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD'
  ].join('\n');

  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonicalRequest)}`;
  const signingKey = deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region);
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  return `${endpointUrl.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/* ----------------------------------------------------------------------------
   High-Level Neon Object Storage Operations
   ---------------------------------------------------------------------------- */
export function presignNeonGetUrl(cfg: NeonStorageConfig, key: string, expiresInSeconds = 900, responseDisposition?: string): string {
  if (!cfg.configured || !isValidStorageKey(key)) throw new Error('Neon Object Storage not configured or invalid key');
  const extra: Record<string, string> = {};
  if (responseDisposition) extra['response-content-disposition'] = responseDisposition;
  return buildPresignedUrl(cfg, 'GET', key, expiresInSeconds, extra);
}

export function presignNeonPutUrl(cfg: NeonStorageConfig, key: string, expiresInSeconds = 900): string {
  if (!cfg.configured || !isValidStorageKey(key)) throw new Error('Neon Object Storage not configured or invalid key');
  return buildPresignedUrl(cfg, 'PUT', key, expiresInSeconds);
}

export async function neonPutObject(
  cfg: NeonStorageConfig,
  key: string,
  body: Buffer | Uint8Array,
  contentType: string,
  cacheControl = 'private, max-age=31536000, immutable'
): Promise<{ ok: boolean; status: number; etag: string }> {
  if (!cfg.configured || !isValidStorageKey(key)) return { ok: false, status: 503, etag: '' };
  const endpointUrl = new URL(cfg.endpoint);
  const canonicalUri = buildCanonicalUri(endpointUrl, cfg.bucket, key);
  const payloadHash = sha256Hex(body);
  const { url, headers } = buildSignedHeaders(cfg, 'PUT', canonicalUri, {}, payloadHash, {
    'content-type': contentType || 'application/octet-stream',
    'cache-control': cacheControl
  });
  const bodyInit = new Uint8Array(body);
  const resp = await fetch(url, { method: 'PUT', headers, body: bodyInit });
  return { ok: resp.ok, status: resp.status, etag: (resp.headers.get('etag') || '').replace(/"/g, '') };
}

export async function neonHeadObject(
  cfg: NeonStorageConfig,
  key: string
): Promise<{ exists: boolean; contentLength: number; contentType: string; etag: string }> {
  if (!cfg.configured || !isValidStorageKey(key)) {
    return { exists: false, contentLength: 0, contentType: '', etag: '' };
  }
  const endpointUrl = new URL(cfg.endpoint);
  const canonicalUri = buildCanonicalUri(endpointUrl, cfg.bucket, key);
  const { url, headers } = buildSignedHeaders(cfg, 'HEAD', canonicalUri, {}, 'UNSIGNED-PAYLOAD');
  const resp = await fetch(url, { method: 'HEAD', headers });
  if (!resp.ok) return { exists: false, contentLength: 0, contentType: '', etag: '' };
  return {
    exists: true,
    contentLength: Number(resp.headers.get('content-length') || 0),
    contentType: resp.headers.get('content-type') || '',
    etag: (resp.headers.get('etag') || '').replace(/"/g, '')
  };
}

export async function neonDeleteObject(cfg: NeonStorageConfig, key: string): Promise<boolean> {
  if (!cfg.configured || !isValidStorageKey(key)) return false;
  const endpointUrl = new URL(cfg.endpoint);
  const canonicalUri = buildCanonicalUri(endpointUrl, cfg.bucket, key);
  const { url, headers } = buildSignedHeaders(cfg, 'DELETE', canonicalUri, {}, 'UNSIGNED-PAYLOAD');
  const resp = await fetch(url, { method: 'DELETE', headers });
  return resp.ok || resp.status === 404;
}

export async function neonProbeBucket(cfg: NeonStorageConfig): Promise<{ reachable: boolean; status: number; errorCode: string }> {
  if (!cfg.configured) return { reachable: false, status: 0, errorCode: 'MISSING_NEON_STORAGE_CONFIG' };
  try {
    const endpointUrl = new URL(cfg.endpoint);
    const canonicalUri = buildCanonicalUri(endpointUrl, cfg.bucket);
    const { url, headers } = buildSignedHeaders(cfg, 'HEAD', canonicalUri, {}, 'UNSIGNED-PAYLOAD');
    const resp = await fetch(url, { method: 'HEAD', headers });
    if (resp.ok) return { reachable: true, status: resp.status, errorCode: '' };
    return { reachable: false, status: resp.status, errorCode: `HTTP_${resp.status}` };
  } catch {
    return { reachable: false, status: 0, errorCode: 'STORAGE_UNREACHABLE' };
  }
}

/* Multipart Upload (for large videos on Neon Object Storage, zero server RAM/size cap) */
export async function neonCreateMultipartUpload(
  cfg: NeonStorageConfig,
  key: string,
  contentType: string,
  cacheControl = 'private, max-age=31536000, immutable'
): Promise<{ ok: true; uploadId: string } | { ok: false; status: number; error: string }> {
  if (!cfg.configured || !isValidStorageKey(key)) {
    return { ok: false, status: 503, error: 'Neon Object Storage not configured' };
  }
  const endpointUrl = new URL(cfg.endpoint);
  const canonicalUri = buildCanonicalUri(endpointUrl, cfg.bucket, key);
  const { url, headers } = buildSignedHeaders(cfg, 'POST', canonicalUri, { uploads: '' }, sha256Hex(''), {
    'content-type': contentType || 'application/octet-stream',
    'cache-control': cacheControl
  });
  const resp = await fetch(url, { method: 'POST', headers });
  const text = await resp.text();
  if (!resp.ok) {
    return { ok: false, status: resp.status, error: `Neon storage init failed (HTTP ${resp.status})` };
  }
  const match = text.match(/<UploadId>([^<]+)<\/UploadId>/i);
  if (!match || !match[1]) {
    return { ok: false, status: 502, error: 'UploadId missing from Neon storage response' };
  }
  return { ok: true, uploadId: match[1].trim() };
}

export function neonPresignUploadPartUrl(
  cfg: NeonStorageConfig,
  key: string,
  uploadId: string,
  partNumber: number,
  expiresInSeconds = 3600
): string {
  if (!cfg.configured || !isValidStorageKey(key)) throw new Error('Neon Object Storage not configured');
  const pn = Math.max(1, Math.min(10000, Math.floor(partNumber)));
  return buildPresignedUrl(cfg, 'PUT', key, expiresInSeconds, {
    partNumber: String(pn),
    uploadId
  });
}

function escapeXml(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export async function neonCompleteMultipartUpload(
  cfg: NeonStorageConfig,
  key: string,
  uploadId: string,
  parts: Array<{ partNumber: number; etag: string }>
): Promise<{ ok: boolean; status: number }> {
  if (!cfg.configured || !isValidStorageKey(key)) return { ok: false, status: 503 };
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const xmlParts = sorted
    .map(p => `<Part><PartNumber>${Math.floor(p.partNumber)}</PartNumber><ETag>"${escapeXml(String(p.etag || '').replace(/"/g, ''))}"</ETag></Part>`)
    .join('');
  const body = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${xmlParts}</CompleteMultipartUpload>`;
  const bodyBuf = Buffer.from(body, 'utf8');
  const endpointUrl = new URL(cfg.endpoint);
  const canonicalUri = buildCanonicalUri(endpointUrl, cfg.bucket, key);
  const { url, headers } = buildSignedHeaders(cfg, 'POST', canonicalUri, { uploadId }, sha256Hex(bodyBuf), {
    'content-type': 'application/xml'
  });
  const resp = await fetch(url, { method: 'POST', headers, body: new Uint8Array(bodyBuf) });
  return { ok: resp.ok, status: resp.status };
}

export async function neonAbortMultipartUpload(cfg: NeonStorageConfig, key: string, uploadId: string): Promise<boolean> {
  if (!cfg.configured || !isValidStorageKey(key)) return false;
  const endpointUrl = new URL(cfg.endpoint);
  const canonicalUri = buildCanonicalUri(endpointUrl, cfg.bucket, key);
  const { url, headers } = buildSignedHeaders(cfg, 'DELETE', canonicalUri, { uploadId }, 'UNSIGNED-PAYLOAD');
  const resp = await fetch(url, { method: 'DELETE', headers });
  return resp.ok || resp.status === 404;
}
