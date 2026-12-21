import crypto from 'node:crypto';
import type { CFEnv, DbExecutor } from './types';

export const ADMIN_COOKIE_NAME = 'rp_admin_sid';
export const STUDENT_COOKIE_NAME = 'rp_student_sid';
export const DAY_MS = 24 * 60 * 60 * 1000;
export const REMEMBER_DAYS = 30;
export const BCRYPT_COST = 12;

export const VALID_STATUSES = new Set(['nouveau', 'contacte', 'inscrit', 'annule', 'termine']);
export const VALID_SOURCES = new Set(['inscription', 'contact']);
export const VALID_STUDENT_STATUSES = new Set(['active', 'disabled', 'deletion_requested']);
export const VALID_ORDER_STATUSES = new Set([
  'pending', 'contacted', 'awaiting_payment', 'payment_review', 'paid', 'approved', 'rejected', 'cancelled'
]);
export const VALID_PAYMENT_METHODS = new Set(['baridimob_ccp', 'cib_edahabia']);
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function str(v: unknown, max = 500): string {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, max);
}

export function normalizeEmail(raw: unknown): string {
  return str(raw, 200).toLowerCase();
}

export function isValidEmailFormat(raw: unknown, allowEmpty = false): boolean {
  const v = normalizeEmail(raw);
  if (!v) return allowEmpty;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
}

export function isStrongPassword(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  if (raw.length < 8 || raw.length > 128) return false;
  return /[a-zA-Z]/.test(raw) && /\d/.test(raw);
}

export function parseAlgerianPhone(raw: unknown): { valid: boolean; normalized: string } {
  const cleaned = str(raw, 40).replace(/[\s\-().]/g, '');
  const mLocal = cleaned.match(/^0([567]\d{8})$/);
  if (mLocal) return { valid: true, normalized: `+213${mLocal[1]}` };
  const mIntl = cleaned.match(/^(?:\+213|00213)([567]\d{8})$/);
  if (mIntl) return { valid: true, normalized: `+213${mIntl[1]}` };
  return { valid: false, normalized: '' };
}

export function sanitizeSlug(raw: unknown): string {
  return str(raw, 120)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

export function isSafeMediaUrl(raw: unknown): boolean {
  const v = str(raw, 1000);
  if (!v) return true;
  if (/^\/[a-zA-Z0-9_\-./]+$/.test(v) && !v.includes('..')) return true;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function randomId(): string {
  return crypto.randomUUID();
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function hashAdminPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyAdminPasswordHash(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  const expected = Buffer.from(hexHash, 'hex');
  const actual = crypto.scryptSync(password, salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

export function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  const len = Math.max(bufA.length, bufB.length);
  const padA = Buffer.alloc(len);
  const padB = Buffer.alloc(len);
  bufA.copy(padA);
  bufB.copy(padB);
  return crypto.timingSafeEqual(padA, padB) && bufA.length === bufB.length;
}

export function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.get('cookie');
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function isSecureRequest(req: Request): boolean {
  const proto = req.headers.get('x-forwarded-proto');
  if (proto && proto.split(',')[0].trim() === 'https') return true;
  try {
    return new URL(req.url).protocol === 'https:';
  } catch {
    return true;
  }
}

export function buildSetCookieHeader(req: Request, name: string, token: string, maxAgeSeconds: number, cookiePath: string): string {
  const attrs = [
    `${name}=${encodeURIComponent(token)}`,
    `Path=${cookiePath}`,
    `Max-Age=${Math.floor(maxAgeSeconds)}`,
    'HttpOnly'
  ];
  if (isSecureRequest(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

export function buildClearCookieHeader(req: Request, name: string, cookiePath: string): string {
  const attrs = [`${name}=`, `Path=${cookiePath}`, 'Max-Age=0', 'HttpOnly'];
  if (isSecureRequest(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

export function extractAdminToken(req: Request): { token: string; fromCookie: boolean } {
  const auth = req.headers.get('authorization') || '';
  if (auth.startsWith('Bearer ')) {
    return { token: auth.slice(7).trim(), fromCookie: false };
  }
  const cookies = parseCookies(req);
  if (cookies[ADMIN_COOKIE_NAME]) {
    return { token: cookies[ADMIN_COOKIE_NAME], fromCookie: true };
  }
  return { token: '', fromCookie: false };
}

export function extractStudentToken(req: Request): string {
  const cookies = parseCookies(req);
  return cookies[STUDENT_COOKIE_NAME] || '';
}

export function verifyCsrf(req: Request, env: CFEnv): Response | null {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())) return null;
  const customHdr = req.headers.get('x-requested-with');
  const originHdr = (req.headers.get('origin') || '').trim();
  const forwardedHost = (req.headers.get('x-forwarded-host') || '').split(',')[0].trim();
  let reqHost = '';
  try {
    reqHost = new URL(req.url).host.toLowerCase();
  } catch {
    reqHost = '';
  }
  const host = (forwardedHost || req.headers.get('host') || reqHost).trim().toLowerCase();

  if (originHdr) {
    try {
      const originHost = new URL(originHdr).host.toLowerCase();
      const allowedHosts = new Set([host]);
      const appUrl = (env.APP_URL || '').trim();
      if (appUrl) {
        try {
          allowedHosts.add(new URL(appUrl).host.toLowerCase());
        } catch {
          /* ignore */
        }
      }
      if (!allowedHosts.has(originHost)) {
        return json({ error: 'Cross-site request blocked', code: 'CSRF_ORIGIN' }, 403);
      }
      return null;
    } catch {
      return json({ error: 'Cross-site request blocked', code: 'CSRF_ORIGIN' }, 403);
    }
  }

  if (customHdr === 'RochdPro') return null;
  if ((req.headers.get('authorization') || '').startsWith('Bearer ')) return null;
  return json({ error: 'CSRF protection header missing', code: 'CSRF_HEADER' }, 403);
}

export function getBaseAppUrl(req: Request, env: CFEnv): string {
  const appUrl = (env.APP_URL || '').trim().replace(/\/+$/, '');
  if (appUrl && /^https?:\/\//i.test(appUrl) && !appUrl.includes('MY_APP_URL')) {
    return appUrl;
  }
  try {
    const u = new URL(req.url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}

export function json(body: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
  }
  if (!headers.has('Cache-Control')) {
    headers.set('Cache-Control', 'no-store');
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export async function readJsonBody(req: Request, maxBytes = 2 * 1024 * 1024): Promise<Record<string, any>> {
  const len = Number(req.headers.get('content-length') || '0');
  if (len > maxBytes) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  const text = await req.text();
  if (!text) return {};
  if (text.length > maxBytes) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  const parsed = JSON.parse(text);
  return parsed && typeof parsed === 'object' ? parsed : {};
}

export function rowToStudentSafe(row: Record<string, any>) {
  return {
    id: row.id,
    fullName: row.full_name || '',
    email: row.email || '',
    emailVerified: Boolean(row.email_verified),
    status: row.status || 'active',
    phone: row.phone || '',
    wilaya: row.wilaya || '',
    commune: row.commune || '',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || ''),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : (row.updated_at ? String(row.updated_at) : ''),
    lastLoginAt: row.last_login_at instanceof Date ? row.last_login_at.toISOString() : (row.last_login_at ? String(row.last_login_at) : ''),
    applicationCount: row.application_count != null ? Number(row.application_count) : undefined
  };
}

export function rowToRecordAdmin(row: Record<string, any>) {
  const extra = row.extra && typeof row.extra === 'object' && !Array.isArray(row.extra) ? row.extra : {};
  return {
    ...extra,
    id: row.id,
    ref: row.ref,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || ''),
    fullName: row.full_name || `${row.first_name || ''} ${row.last_name || ''}`.trim(),
    firstName: row.first_name || '',
    lastName: row.last_name || '',
    phone: row.phone || '',
    email: row.email || '',
    course: row.course || '',
    mode: row.mode || '',
    profile: row.profile || '',
    company: row.company || '',
    wilaya: row.wilaya || '',
    commune: row.commune || '',
    education: row.education || '',
    situation: row.situation || '',
    availability: row.availability || '',
    heardFrom: row.heard_from || '',
    message: row.message || '',
    status: VALID_STATUSES.has(row.status) ? row.status : 'nouveau',
    source: VALID_SOURCES.has(row.source) ? row.source : 'inscription',
    isDemo: Boolean(row.is_demo),
    notes: Array.isArray(row.notes) ? row.notes : [],
    history: Array.isArray(row.history) ? row.history : [],
    studentId: row.student_id || null,
    studentName: row.student_name || null,
    studentEmail: row.student_email || null,
    studentEmailVerified: row.student_email_verified != null ? Boolean(row.student_email_verified) : null,
    studentStatus: row.student_status || null
  };
}

export function rowToApplicationStudent(row: Record<string, any>) {
  return {
    id: row.id,
    ref: row.ref,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || ''),
    fullName: row.full_name || `${row.first_name || ''} ${row.last_name || ''}`.trim(),
    firstName: row.first_name || '',
    lastName: row.last_name || '',
    phone: row.phone || '',
    email: row.email || '',
    course: row.course || '',
    mode: row.mode || '',
    profile: row.profile || '',
    company: row.company || '',
    wilaya: row.wilaya || '',
    commune: row.commune || '',
    education: row.education || '',
    situation: row.situation || '',
    availability: row.availability || '',
    heardFrom: row.heard_from || '',
    message: row.message || '',
    status: VALID_STATUSES.has(row.status) ? row.status : 'nouveau',
    source: VALID_SOURCES.has(row.source) ? row.source : 'inscription'
  };
}

export function mapPurchaseSettings(row: Record<string, any>) {
  return {
    currency: row.currency || 'DZD',
    singlePriceDzd: Number(row.single_price_dzd || 39000),
    singlePriceMode: row.single_price_mode === 'course_price' ? 'course_price' : 'offer_price',
    bundleTwoPriceDzd: Number(row.bundle_two_price_dzd || 59000),
    bundleTwoCompareDzd: Number(row.bundle_two_compare_dzd || 78000),
    greetingTemplateFr: row.greeting_template_fr || '',
    greetingTemplateAr: row.greeting_template_ar || '',
    option1TitleFr: row.option1_title_fr || '',
    option1TitleAr: row.option1_title_ar || '',
    option1DescFr: row.option1_desc_fr || '',
    option1DescAr: row.option1_desc_ar || '',
    option2TitleFr: row.option2_title_fr || '',
    option2TitleAr: row.option2_title_ar || '',
    option2DescFr: row.option2_desc_fr || '',
    option2DescAr: row.option2_desc_ar || '',
    futureOffers: Array.isArray(row.future_offers) ? row.future_offers : [],
    baridimobEnabled: Boolean(row.baridimob_enabled),
    baridimobAccountInfo: row.baridimob_account_info || '',
    baridimobInstructionsFr: row.baridimob_instructions_fr || '',
    baridimobInstructionsAr: row.baridimob_instructions_ar || '',
    cibEnabled: Boolean(row.cib_enabled),
    cibAccountInfo: row.cib_account_info || '',
    cibInstructionsFr: row.cib_instructions_fr || '',
    cibInstructionsAr: row.cib_instructions_ar || '',
    proofUploadEnabled: Boolean(row.proof_upload_enabled),
    confirmationMsgFr: row.confirmation_msg_fr || '',
    confirmationMsgAr: row.confirmation_msg_ar || '',
    supportPhone: row.support_phone || '',
    supportWhatsapp: row.support_whatsapp || '',
    supportEmail: row.support_email || '',
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at || '')
  };
}

export function mapCourseSummary(row: Record<string, any>) {
  return {
    id: row.id,
    slug: row.slug,
    titleFr: row.title_fr,
    titleAr: row.title_ar || '',
    shortDescFr: row.short_desc_fr || '',
    shortDescAr: row.short_desc_ar || '',
    fullDescFr: row.full_desc_fr || '',
    fullDescAr: row.full_desc_ar || '',
    learnPoints: Array.isArray(row.learn_points) ? row.learn_points : [],
    category: row.category || '',
    coverUrl: isSafeMediaUrl(row.cover_url) ? (row.cover_url || '') : '',
    priceDzd: Number(row.price_dzd || 0),
    durationLabel: row.duration_label || '',
    instructorName: row.instructor_name || '',
    level: row.level || '',
    startLessonId: row.start_lesson_id || null,
    pricingNoteFr: row.pricing_note_fr || '',
    pricingNoteAr: row.pricing_note_ar || '',
    isPublished: Boolean(row.is_published),
    sortOrder: Number(row.sort_order || 0),
    lessonCount: Number(row.lesson_count || 0),
    moduleCount: Number(row.module_count || 0),
    freePreviewCount: Number(row.free_preview_count || 0),
    activeEnrollments: row.active_enrollments != null ? Number(row.active_enrollments) : undefined,
    pendingEnrollments: row.pending_enrollments != null ? Number(row.pending_enrollments) : undefined
  };
}

export function mapFormationRow(r: Record<string, any>, includeAdminMeta = false) {
  const base: Record<string, any> = {
    id: r.slug,
    dbId: r.id,
    cat: r.category_slug,
    categoryNameFr: r.category_name_fr || r.category_slug,
    categoryNameAr: r.category_name_ar || r.category_slug,
    nameFr: r.name_fr,
    nameAr: r.name_ar || (includeAdminMeta ? '' : r.name_fr),
    tools: r.tools || '',
    img: r.img || '',
    descFr: r.desc_fr || '',
    descAr: r.desc_ar || (includeAdminMeta ? '' : r.desc_fr),
    ptsFr: Array.isArray(r.pts_fr) ? r.pts_fr : [],
    ptsAr: Array.isArray(r.pts_ar) ? r.pts_ar : [],
    price: Number(r.price_dzd || 0),
    duration: r.duration_label || '',
    modes: r.modes || 'Présentiel / En ligne',
    sortOrder: Number(r.sort_order || 0),
    isPublished: Boolean(r.is_published),
    showOnHome: r.show_on_home !== false
  };
  if (includeAdminMeta) {
    base.createdAt = r.created_at;
    base.updatedAt = r.updated_at;
    base.totalRequests = Number(r.total_requests || 0);
    base.newRequests = Number(r.new_requests || 0);
  }
  return base;
}

export function mapOrderRow(o: Record<string, any>) {
  return {
    id: o.id,
    orderRef: o.order_ref,
    studentId: o.student_id || null,
    customerName: o.customer_name,
    customerEmail: o.customer_email,
    customerPhone: o.customer_phone,
    customerWilaya: o.customer_wilaya || '',
    offerType: o.offer_type,
    offerLabelFr: o.offer_label_fr,
    offerLabelAr: o.offer_label_ar,
    currency: o.currency || 'DZD',
    unitPriceDzd: Number(o.unit_price_dzd || 0),
    totalDzd: Number(o.total_dzd || 0),
    compareAtDzd: Number(o.compare_at_dzd || 0),
    paymentMethod: o.payment_method,
    paymentReference: o.payment_reference || '',
    hasProof: Boolean(o.proof_media_id),
    proofUrl: o.proof_media_id ? `/api/media/proof/${o.proof_media_id}` : '',
    status: o.status,
    accessGranted: Boolean(o.access_granted),
    approvedBy: o.approved_by || '',
    approvedAt: o.approved_at instanceof Date ? o.approved_at.toISOString() : (o.approved_at ? String(o.approved_at) : null),
    adminNotes: Array.isArray(o.admin_notes) ? o.admin_notes : [],
    history: Array.isArray(o.history) ? o.history : [],
    createdAt: o.created_at instanceof Date ? o.created_at.toISOString() : String(o.created_at || ''),
    items: Array.isArray(o.items) ? o.items : []
  };
}

export function isS3Configured(env: CFEnv): boolean {
  return Boolean(
    (env.S3_ENDPOINT || '').trim() &&
    (env.S3_BUCKET || '').trim() &&
    (env.S3_ACCESS_KEY_ID || '').trim() &&
    (env.S3_SECRET_ACCESS_KEY || '').trim()
  );
}

function hmacSha256Raw(key: Buffer | string, msg: string): Buffer {
  return crypto.createHmac('sha256', key).update(msg).digest();
}

function s3UriEncode(s: string): string {
  return s
    .split('/')
    .map(part => encodeURIComponent(part).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/');
}

export function presignS3GetUrl(env: CFEnv, key: string, expiresInSeconds = 900): string {
  const endpoint = (env.S3_ENDPOINT || '').trim().replace(/\/+$/, '');
  const region = (env.S3_REGION || 'auto').trim() || 'auto';
  const bucket = (env.S3_BUCKET || '').trim();
  const accessKeyId = (env.S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (env.S3_SECRET_ACCESS_KEY || '').trim();

  const endpointUrl = new URL(endpoint);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const canonicalUri = `${endpointUrl.pathname.replace(/\/$/, '')}/${bucket}/${s3UriEncode(key)}`;
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const params = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresInSeconds),
    'X-Amz-SignedHeaders': 'host'
  });
  params.sort();
  const canonicalQuery = params.toString();
  const canonicalRequest = `GET\n${canonicalUri}\n${canonicalQuery}\nhost:${endpointUrl.host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${crypto.createHash('sha256').update(canonicalRequest).digest('hex')}`;
  const kDate = hmacSha256Raw(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256Raw(kDate, region);
  const kService = hmacSha256Raw(kRegion, 's3');
  const kSigning = hmacSha256Raw(kService, 'aws4_request');
  const sig = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return `${endpointUrl.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${sig}`;
}

export async function sendResendEmail(
  env: CFEnv,
  params: { to: string; subject: string; html: string; text: string }
): Promise<{ sent: boolean; reason?: string }> {
  const apiKey = (env.RESEND_API_KEY || '').trim();
  const from = (env.RESEND_FROM_EMAIL || 'Rochd Pro <onboarding@resend.dev>').trim();
  if (!apiKey) return { sent: false, reason: 'RESEND_API_KEY not configured' };
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [params.to], subject: params.subject, html: params.html, text: params.text })
    });
    if (!resp.ok) return { sent: false, reason: `Resend HTTP ${resp.status}` };
    return { sent: true };
  } catch {
    return { sent: false, reason: 'Resend request failed' };
  }
}

export function buildActionEmailHtml(opts: {
  titleFr: string; bodyFr: string; ctaFr: string; expiryNoteFr: string;
  titleAr: string; bodyAr: string; ctaAr: string; expiryNoteAr: string;
  name: string; link: string;
}): string {
  const safeName = escapeHtml(opts.name);
  const safeLink = escapeHtml(opts.link);
  return `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;background:#F4F6FB;padding:24px;color:#0F172A">
  <div style="max-width:560px;margin:0 auto;background:#FFFFFF;border-radius:14px;padding:28px;border:1px solid #E2E8F0">
    <h2 style="margin:0 0 10px;color:#0B3B8C">${escapeHtml(opts.titleFr)}</h2>
    <p>Bonjour ${safeName},</p>
    <p>${escapeHtml(opts.bodyFr)}</p>
    <p style="margin:20px 0"><a href="${safeLink}" style="display:inline-block;padding:12px 22px;background:#0B3B8C;color:#FFFFFF;text-decoration:none;border-radius:8px;font-weight:700">${escapeHtml(opts.ctaFr)}</a></p>
    <p style="font-size:12px;color:#64748B">${escapeHtml(opts.expiryNoteFr)}</p>
    <hr style="border:0;border-top:1px solid #E2E8F0;margin:24px 0">
    <div dir="rtl" style="text-align:right">
      <h2 style="margin:0 0 10px;color:#0B3B8C">${escapeHtml(opts.titleAr)}</h2>
      <p>مرحباً ${safeName}،</p>
      <p>${escapeHtml(opts.bodyAr)}</p>
      <p style="margin:20px 0"><a href="${safeLink}" style="display:inline-block;padding:12px 22px;background:#0B3B8C;color:#FFFFFF;text-decoration:none;border-radius:8px;font-weight:700">${escapeHtml(opts.ctaAr)}</a></p>
      <p style="font-size:12px;color:#64748B">${escapeHtml(opts.expiryNoteAr)}</p>
    </div>
  </div></body></html>`;
}

export async function logAdminActivity(
  db: DbExecutor,
  adminUsername: string,
  action: string,
  targetType = '',
  targetId = '',
  detail = ''
): Promise<void> {
  try {
    await db.query(
      `INSERT INTO admin_activity_logs (id, admin_username, action, target_type, target_id, detail)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [randomId(), str(adminUsername, 80) || 'admin', str(action, 100), str(targetType, 60), str(targetId, 120), str(detail, 1000)]
    );
  } catch {
    /* non-blocking audit log */
  }
}

export async function createNotification(
  db: DbExecutor,
  opts: {
    recipientType: 'admin' | 'student';
    studentId?: string | null;
    type?: string;
    titleFr: string;
    titleAr?: string;
    bodyFr?: string;
    bodyAr?: string;
    linkHash?: string;
  }
): Promise<void> {
  try {
    await db.query(
      `INSERT INTO notifications (
        id, recipient_type, student_id, type, title_fr, title_ar, body_fr, body_ar, link_hash
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        randomId(), opts.recipientType, opts.studentId || null,
        str(opts.type || 'info', 40), str(opts.titleFr, 240), str(opts.titleAr || '', 240),
        str(opts.bodyFr || '', 1000), str(opts.bodyAr || '', 1000), str(opts.linkHash || '', 200)
      ]
    );
  } catch {
    /* non-blocking notification */
  }
}

export async function generateNextRefTx(db: DbExecutor): Promise<string> {
  await db.query('SELECT pg_advisory_xact_lock(98451237)');
  const yr = new Date().getFullYear();
  const prefix = `RP-${yr}-`;
  const res = await db.query(`SELECT ref FROM requests WHERE ref LIKE $1`, [`${prefix}%`]);
  let maxSeq = 0;
  for (const r of res.rows) {
    if (typeof r.ref === 'string' && r.ref.startsWith(prefix)) {
      const n = parseInt(r.ref.slice(prefix.length), 10);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  return `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
}

export async function generateNextOrderRefTx(db: DbExecutor): Promise<string> {
  await db.query('SELECT pg_advisory_xact_lock(98451238)');
  const yr = new Date().getFullYear();
  const prefix = `CMD-${yr}-`;
  const res = await db.query(`SELECT order_ref FROM course_orders WHERE order_ref LIKE $1`, [`${prefix}%`]);
  let maxSeq = 0;
  for (const r of res.rows) {
    if (typeof r.order_ref === 'string' && r.order_ref.startsWith(prefix)) {
      const n = parseInt(r.order_ref.slice(prefix.length), 10);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  return `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
}
