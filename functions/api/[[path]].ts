import bcrypt from 'bcryptjs';
import {
  buildNeonObjectKey,
  isValidStorageKey,
  neonAbortMultipartUpload,
  neonCompleteMultipartUpload,
  neonCreateMultipartUpload,
  neonDeleteObject,
  neonHeadObject,
  neonPresignUploadPartUrl,
  neonProbeBucket,
  neonPutObject,
  presignNeonGetUrl,
  presignNeonPutUrl,
  resolveNeonStorageConfig,
  sanitizeUploadFilename,
  validateUploadMeta
} from '../../shared/neonStorage';
import { createDb, probeDatabase, withTransaction } from '../_shared/db';
import type { CFContext, CFEnv, DbExecutor } from '../_shared/types';
import {
  ADMIN_COOKIE_NAME,
  BCRYPT_COST,
  DAY_MS,
  REMEMBER_DAYS,
  STUDENT_COOKIE_NAME,
  UUID_RE,
  VALID_ORDER_STATUSES,
  VALID_PAYMENT_METHODS,
  VALID_STATUSES,
  VALID_STUDENT_STATUSES,
  buildActionEmailHtml,
  buildClearCookieHeader,
  buildSetCookieHeader,
  createNotification,
  extractAdminToken,
  extractStudentToken,
  generateNextOrderRefTx,
  generateNextRefTx,
  getBaseAppUrl,
  hashAdminPassword,
  hashToken,
  isSafeMediaUrl,
  isS3Configured,
  isStrongPassword,
  isValidEmailFormat,
  json,
  logAdminActivity,
  mapCourseSummary,
  mapFormationRow,
  mapOrderRow,
  mapPurchaseSettings,
  normalizeEmail,
  parseAlgerianPhone,
  presignS3GetUrl,
  randomId,
  randomToken,
  readJsonBody,
  rowToApplicationStudent,
  rowToRecordAdmin,
  rowToStudentSafe,
  safeEqualStrings,
  sanitizeSlug,
  sendResendEmail,
  str,
  verifyAdminPasswordHash,
  verifyCsrf
} from '../_shared/utils';

/* ----------------------------------------------------------------------------
   Auth Session Helpers
   ---------------------------------------------------------------------------- */
async function createAdminSession(db: DbExecutor, username: string) {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + DAY_MS).toISOString();
  await db.query(`DELETE FROM admin_sessions WHERE expires_at <= NOW()`);
  await db.query(
    `INSERT INTO admin_sessions (token_hash, username, expires_at) VALUES ($1, $2, $3)`,
    [hashToken(token), username, expiresAt]
  );
  return { token, username, expiresAt };
}

async function createStudentSession(db: DbExecutor, studentId: string, rememberMe = false) {
  const token = randomToken(32);
  const maxAgeMs = (rememberMe ? REMEMBER_DAYS : 1) * DAY_MS;
  const expiresAt = new Date(Date.now() + maxAgeMs).toISOString();
  await db.query(`DELETE FROM student_sessions WHERE expires_at <= NOW()`);
  await db.query(
    `INSERT INTO student_sessions (token_hash, student_id, remember_me, expires_at) VALUES ($1, $2, $3, $4)`,
    [hashToken(token), studentId, rememberMe, expiresAt]
  );
  return { token, maxAgeSec: Math.floor(maxAgeMs / 1000), expiresAt };
}

async function requireAdmin(
  req: Request,
  env: CFEnv,
  db: DbExecutor
): Promise<{ ok: true; username: string; tokenHash: string } | { ok: false; response: Response }> {
  const { token, fromCookie } = extractAdminToken(req);
  if (!token || token.length < 32) {
    return { ok: false, response: json({ error: 'Admin authentication required', code: 'ADMIN_AUTH_REQUIRED' }, 401) };
  }
  if (fromCookie) {
    const csrfErr = verifyCsrf(req, env);
    if (csrfErr) return { ok: false, response: csrfErr };
  }
  const tHash = hashToken(token);
  const result = await db.query(
    `SELECT username FROM admin_sessions WHERE token_hash = $1 AND expires_at > NOW()`,
    [tHash]
  );
  if (!result.rows.length) {
    return { ok: false, response: json({ error: 'Admin session expired or invalid', code: 'ADMIN_AUTH_INVALID' }, 401) };
  }
  return { ok: true, username: result.rows[0].username, tokenHash: tHash };
}

async function requireStudent(
  req: Request,
  env: CFEnv,
  db: DbExecutor
): Promise<{ ok: true; student: Record<string, any>; tokenHash: string } | { ok: false; response: Response }> {
  const token = extractStudentToken(req);
  if (!token || token.length < 32) {
    return { ok: false, response: json({ error: 'Student authentication required', code: 'STUDENT_AUTH_REQUIRED' }, 401) };
  }
  const csrfErr = verifyCsrf(req, env);
  if (csrfErr) return { ok: false, response: csrfErr };
  const tHash = hashToken(token);
  const result = await db.query(
    `SELECT s.*, ss.token_hash
     FROM student_sessions ss
     JOIN students s ON s.id = ss.student_id
     WHERE ss.token_hash = $1 AND ss.expires_at > NOW()`,
    [tHash]
  );
  if (!result.rows.length) {
    const res = json({ error: 'Session expired or invalid', code: 'STUDENT_AUTH_INVALID' }, 401);
    res.headers.append('Set-Cookie', buildClearCookieHeader(req, STUDENT_COOKIE_NAME, '/'));
    return { ok: false, response: res };
  }
  const row = result.rows[0];
  if (row.status !== 'active') {
    await db.query(`DELETE FROM student_sessions WHERE token_hash = $1`, [tHash]);
    const res = json({ error: 'Student account is not active', code: 'STUDENT_DISABLED' }, 403);
    res.headers.append('Set-Cookie', buildClearCookieHeader(req, STUDENT_COOKIE_NAME, '/'));
    return { ok: false, response: res };
  }
  return { ok: true, student: row, tokenHash: tHash };
}

async function getOptionalStudent(req: Request, db: DbExecutor | null): Promise<Record<string, any> | null> {
  if (!db) return null;
  const token = extractStudentToken(req);
  if (!token || token.length < 32) return null;
  try {
    const r = await db.query(
      `SELECT s.*
       FROM student_sessions ss
       JOIN students s ON s.id = ss.student_id
       WHERE ss.token_hash = $1 AND ss.expires_at > NOW() AND s.status = 'active'`,
      [hashToken(token)]
    );
    return r.rows.length ? r.rows[0] : null;
  } catch {
    return null;
  }
}

function getEnvAdminCreds(env: CFEnv): { username: string; password: string } {
  const procEnv = (() => {
    try {
      return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env || {};
    } catch {
      return {};
    }
  })();
  const username = (env.ADMIN_USERNAME || procEnv.ADMIN_USERNAME || 'admin').trim() || 'admin';
  const password = env.ADMIN_PASSWORD || procEnv.ADMIN_PASSWORD || '';
  return { username, password };
}

function unconfiguredDbResponse(): Response {
  return json({ error: 'DATABASE_URL not configured', code: 'DB_UNCONFIGURED' }, 503);
}

function unavailableDbResponse(code = 'DB_UNAVAILABLE'): Response {
  return json({ error: 'Database unavailable', code: code || 'DB_UNAVAILABLE' }, 503);
}

/* ----------------------------------------------------------------------------
   Main Catch-All Cloudflare Pages Function (/api/*)
   ---------------------------------------------------------------------------- */
export async function onRequest(context: CFContext): Promise<Response> {
  const { request: req, env } = context;
  const method = req.method.toUpperCase();
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '') || '/api';

  const { configured, db, databaseUrl } = createDb(env);
  const { username: envAdminUser, password: envAdminPass } = getEnvAdminCreds(env);
  const emailConfigured = Boolean((env.RESEND_API_KEY || '').trim());

  /* ---------- HEALTH ---------- */
  if (method === 'GET' && path === '/api/health') {
    const probe = await probeDatabase(db);
    return json({
      ok: true,
      runtime: 'cloudflare-pages',
      dbConfigured: configured,
      dbConnected: probe.connected,
      dbError: probe.errorCode,
      emailConfigured
    });
  }

  /* ---------- ADMIN AUTH STATUS ---------- */
  if (method === 'GET' && path === '/api/admin/auth/status') {
    const envPasswordActive = Boolean(envAdminPass);
    const probe = await probeDatabase(db);
    let hasStoredAdmin = false;
    let authenticated = false;
    let username = '';

    if (db && probe.connected) {
      try {
        const cred = await db.query(`SELECT username FROM admin_credentials WHERE id = 1`);
        hasStoredAdmin = cred.rows.length > 0;
        const { token } = extractAdminToken(req);
        if (token.length >= 32) {
          const sess = await db.query(
            `SELECT username FROM admin_sessions WHERE token_hash = $1 AND expires_at > NOW()`,
            [hashToken(token)]
          );
          if (sess.rows.length) {
            authenticated = true;
            username = sess.rows[0].username;
          }
        }
      } catch {
        /* ignore transient */
      }
    }

    return json({
      runtime: 'cloudflare-pages',
      dbConfigured: configured,
      dbConnected: probe.connected,
      dbError: probe.errorCode,
      envPasswordActive,
      setupRequired: Boolean(configured && probe.connected && !envPasswordActive && !hasStoredAdmin),
      authenticated,
      username
    });
  }

  /* Guard DB-backed routes below */
  if (!configured || !db) {
    return unconfiguredDbResponse();
  }

  /* Helper to parse JSON body safely */
  const parseBody = async (maxBytes = 2 * 1024 * 1024) => {
    try {
      return { ok: true as const, data: await readJsonBody(req, maxBytes) };
    } catch (e: any) {
      if (e?.message === 'PAYLOAD_TOO_LARGE') {
        return { ok: false as const, response: json({ error: 'Payload too large' }, 413) };
      }
      return { ok: false as const, response: json({ error: 'Invalid JSON body' }, 400) };
    }
  };

  try {
    /* ========================================================================
       PUBLIC FORMATIONS & CATEGORIES
       ======================================================================== */
    if (method === 'GET' && path === '/api/formations') {
      const [formationsRes, catsRes] = await Promise.all([
        db.query(`
          SELECT f.id, f.slug, f.category_slug, f.name_fr, f.name_ar,
                 f.tools, f.img, f.desc_fr, f.desc_ar, f.pts_fr, f.pts_ar,
                 f.price_dzd, f.duration_label, f.modes, f.is_published, f.show_on_home, f.sort_order,
                 fc.name_fr AS category_name_fr, fc.name_ar AS category_name_ar
          FROM formations f
          LEFT JOIN formation_categories fc ON fc.slug = f.category_slug
          WHERE f.is_published = TRUE
          ORDER BY f.sort_order ASC, f.created_at ASC
        `),
        db.query(`
          SELECT id, slug, name_fr, name_ar, sort_order
          FROM formation_categories
          ORDER BY sort_order ASC, created_at ASC
        `)
      ]);

      return json({
        success: true,
        formations: formationsRes.rows.map(r => mapFormationRow(r, false)),
        categories: catsRes.rows.map(c => ({
          id: c.id,
          slug: c.slug,
          nameFr: c.name_fr,
          nameAr: c.name_ar || c.name_fr,
          sortOrder: Number(c.sort_order || 0)
        }))
      });
    }

    /* ========================================================================
       PUBLIC PURCHASE CONFIG & ORDERS
       ======================================================================== */
    if (method === 'GET' && path === '/api/purchase/config') {
      const [settingsRes, catRes, coursesRes, student] = await Promise.all([
        db.query(`SELECT * FROM course_purchase_settings WHERE id = 1`),
        db.query(`SELECT id, name_fr, name_ar, sort_order FROM course_categories ORDER BY sort_order ASC, name_fr ASC`),
        db.query(`
          SELECT c.*,
            (SELECT COUNT(*)::int FROM course_lessons cl WHERE cl.course_id = c.id AND cl.is_hidden = FALSE) AS lesson_count,
            (SELECT COUNT(*)::int FROM course_modules cm WHERE cm.course_id = c.id AND cm.is_hidden = FALSE) AS module_count,
            (SELECT COUNT(*)::int FROM course_lessons cl WHERE cl.course_id = c.id AND cl.is_hidden = FALSE AND cl.is_free_preview = TRUE) AS free_preview_count
          FROM courses c
          WHERE c.is_published = TRUE
          ORDER BY c.sort_order ASC, c.created_at ASC
        `),
        getOptionalStudent(req, db)
      ]);
      const settings = settingsRes.rows[0] ? mapPurchaseSettings(settingsRes.rows[0]) : null;
      return json({
        settings,
        categories: catRes.rows.map(r => ({ id: r.id, nameFr: r.name_fr, nameAr: r.name_ar || '', sortOrder: r.sort_order })),
        courses: coursesRes.rows.map(mapCourseSummary),
        student: student ? rowToStudentSafe(student) : null
      });
    }

    if (method === 'POST' && path === '/api/purchase/orders') {
      const csrfErr = verifyCsrf(req, env);
      if (csrfErr) return csrfErr;
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const b = bodyRes.data;

      const offerType = str(b.offerType, 80);
      const paymentMethod = str(b.paymentMethod, 40);
      const rawCourseIds = Array.isArray(b.courseIds) ? b.courseIds.map((x: unknown) => str(x, 80)).filter(Boolean) : [];

      if (!VALID_PAYMENT_METHODS.has(paymentMethod)) {
        return json({ error: 'Invalid payment method', code: 'INVALID_PAYMENT_METHOD' }, 400);
      }
      if (!rawCourseIds.length) {
        return json({ error: 'Please select at least one course', code: 'NO_COURSES_SELECTED' }, 400);
      }
      if (new Set(rawCourseIds).size !== rawCourseIds.length) {
        return json({ error: 'Duplicate course selection is not allowed in a pack', code: 'DUPLICATE_COURSES' }, 400);
      }
      for (const cid of rawCourseIds) {
        if (!UUID_RE.test(cid)) return json({ error: 'Invalid course identifier' }, 400);
      }

      const sessionStudent = await getOptionalStudent(req, db);
      const txResult = await withTransaction(databaseUrl, async client => {
        const settingsRes = await client.query(`SELECT * FROM course_purchase_settings WHERE id = 1`);
        if (!settingsRes.rows.length) {
          return { status: 500, payload: { error: 'Purchase settings unavailable' } };
        }
        const cfg = settingsRes.rows[0];
        if (paymentMethod === 'baridimob_ccp' && !cfg.baridimob_enabled) {
          return { status: 400, payload: { error: 'BaridiMob / CCP is currently unavailable' } };
        }
        if (paymentMethod === 'cib_edahabia' && !cfg.cib_enabled) {
          return { status: 400, payload: { error: 'CIB / Edahabia is currently unavailable' } };
        }

        const coursesRes = await client.query(
          `SELECT id, slug, title_fr, title_ar, price_dzd FROM courses WHERE id = ANY($1::uuid[]) AND is_published = TRUE`,
          [rawCourseIds]
        );
        if (coursesRes.rows.length !== rawCourseIds.length) {
          return { status: 400, payload: { error: 'One or more selected courses are unavailable' } };
        }
        const courseById = new Map<string, any>(coursesRes.rows.map(r => [r.id, r]));
        const selectedCourses = rawCourseIds.map((cid: string) => courseById.get(cid));

        let unitPriceDzd = 0;
        let totalDzd = 0;
        let compareAtDzd = 0;
        let offerLabelFr = '';
        let offerLabelAr = '';

        if (offerType === 'single') {
          if (selectedCourses.length !== 1) {
            return { status: 400, payload: { error: 'Single course option requires exactly 1 course', code: 'INVALID_COURSE_COUNT' } };
          }
          const c = selectedCourses[0];
          totalDzd = cfg.single_price_mode === 'course_price'
            ? Math.max(0, Number(c.price_dzd || 0))
            : Math.max(0, Number(cfg.single_price_dzd || 0));
          unitPriceDzd = totalDzd;
          compareAtDzd = Math.max(totalDzd, Number(c.price_dzd || 0));
          offerLabelFr = cfg.option1_title_fr || 'Option 1 — 1 formation agréée';
          offerLabelAr = cfg.option1_title_ar || 'الخيار 1 — دورة واحدة معتمدة';
        } else if (offerType === 'bundle_two') {
          if (selectedCourses.length !== 2) {
            return { status: 400, payload: { error: 'Bundle option requires exactly 2 distinct courses', code: 'INVALID_COURSE_COUNT' } };
          }
          totalDzd = Math.max(0, Number(cfg.bundle_two_price_dzd || 0));
          unitPriceDzd = Math.round(totalDzd / 2);
          const sumIndividual = selectedCourses.reduce((acc: number, c: any) => acc + Number(c.price_dzd || 0), 0);
          compareAtDzd = Math.max(totalDzd, Number(cfg.bundle_two_compare_dzd || 0) || sumIndividual);
          offerLabelFr = cfg.option2_title_fr || 'Option 2 — Pack 2 formations agréées';
          offerLabelAr = cfg.option2_title_ar || 'الخيار 2 — باقة دورتين بسعر مخفض';
        } else if (offerType.startsWith('future:')) {
          const fid = offerType.slice(7);
          const offers = Array.isArray(cfg.future_offers) ? cfg.future_offers : [];
          const found = offers.find((o: any) => o && String(o.id) === fid && o.enabled !== false);
          if (!found) {
            return { status: 400, payload: { error: 'Selected offer is unavailable' } };
          }
          const reqCount = Math.max(1, Number(found.courseCount || 1));
          if (selectedCourses.length !== reqCount) {
            return { status: 400, payload: { error: `This offer requires ${reqCount} distinct course(s)` } };
          }
          totalDzd = Math.max(0, Math.round(Number(found.priceDzd || 0)));
          unitPriceDzd = Math.round(totalDzd / reqCount);
          compareAtDzd = Math.max(totalDzd, Math.round(Number(found.compareAtDzd || totalDzd)));
          offerLabelFr = str(found.titleFr, 200);
          offerLabelAr = str(found.titleAr, 200);
        } else {
          return { status: 400, payload: { error: 'Invalid offer type' } };
        }

        let studentRow: any = sessionStudent;
        let createdNewAccount = false;
        let verificationTokenRaw = '';

        const customerNameInput = str(b.fullName, 140);
        const phoneParsed = parseAlgerianPhone(b.phone);
        const customerWilaya = str(b.wilaya, 100);

        if (studentRow) {
          const finalName = customerNameInput.length >= 2 ? customerNameInput : (studentRow.full_name || '');
          const finalPhone = phoneParsed.valid ? phoneParsed.normalized : (studentRow.phone || '');
          const finalWilaya = customerWilaya || (studentRow.wilaya || '');
          if (!finalPhone) {
            return { status: 400, payload: { error: 'Valid Algerian phone number is required', code: 'MISSING_CONTACT_INFO' } };
          }
          await client.query(
            `UPDATE students
             SET full_name = CASE WHEN $1 <> '' THEN $1 ELSE full_name END,
                 phone = CASE WHEN $2 <> '' THEN $2 ELSE phone END,
                 wilaya = CASE WHEN $3 <> '' THEN $3 ELSE wilaya END,
                 updated_at = NOW()
             WHERE id = $4`,
            [finalName, finalPhone, finalWilaya, studentRow.id]
          );
          studentRow = { ...studentRow, full_name: finalName, phone: finalPhone, wilaya: finalWilaya };
        } else {
          const email = normalizeEmail(b.email);
          if (customerNameInput.length < 2) {
            return { status: 400, payload: { error: 'Full name is required', code: 'INVALID_NAME' } };
          }
          if (!isValidEmailFormat(email, false)) {
            return { status: 400, payload: { error: 'Invalid email address', code: 'INVALID_EMAIL' } };
          }
          if (!phoneParsed.valid) {
            return { status: 400, payload: { error: 'Invalid Algerian phone number', code: 'INVALID_PHONE' } };
          }
          const existingStu = await client.query(`SELECT * FROM students WHERE email = $1`, [email]);
          if (existingStu.rows.length) {
            studentRow = existingStu.rows[0];
            await client.query(
              `UPDATE students SET full_name = $1, phone = $2, updated_at = NOW() WHERE id = $3`,
              [customerNameInput, phoneParsed.normalized, studentRow.id]
            );
            studentRow = { ...studentRow, full_name: customerNameInput, phone: phoneParsed.normalized };
          } else {
            const newStudentId = randomId();
            const rawPw = (typeof b.password === 'string' && b.password.length >= 8) ? b.password : randomToken(16);
            const pwHash = await bcrypt.hash(rawPw, BCRYPT_COST);
            const insStu = await client.query(
              `INSERT INTO students (
                id, full_name, email, password_hash, email_verified, status, phone, wilaya, terms_accepted_at, last_login_at
              ) VALUES ($1,$2,$3,$4,FALSE,'active',$5,$6,NOW(),NOW())
              RETURNING *`,
              [newStudentId, customerNameInput, email, pwHash, phoneParsed.normalized, customerWilaya || '']
            );
            studentRow = insStu.rows[0];
            createdNewAccount = true;
            verificationTokenRaw = randomToken(32);
            await client.query(
              `INSERT INTO email_verification_tokens (token_hash, student_id, expires_at) VALUES ($1,$2,$3)`,
              [hashToken(verificationTokenRaw), newStudentId, new Date(Date.now() + DAY_MS).toISOString()]
            );
          }
        }

        const orderId = randomId();
        const orderRef = await generateNextOrderRefTx(client);
        const nowIso = new Date().toISOString();
        const insOrder = await client.query(
          `INSERT INTO course_orders (
            id, order_ref, student_id, customer_name, customer_email, customer_phone, customer_wilaya,
            offer_type, offer_label_fr, offer_label_ar, currency, unit_price_dzd, total_dzd, compare_at_dzd,
            payment_method, payment_reference, proof_media_id, status, access_granted, history
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'',NULL,'pending',FALSE,$16::jsonb)
          RETURNING *`,
          [
            orderId, orderRef, studentRow.id, studentRow.full_name, studentRow.email,
            studentRow.phone, studentRow.wilaya, offerType, offerLabelFr, offerLabelAr,
            cfg.currency || 'DZD', unitPriceDzd, totalDzd, compareAtDzd,
            paymentMethod, JSON.stringify([{ status: 'pending', at: nowIso }])
          ]
        );

        const items: any[] = [];
        for (const c of selectedCourses) {
          const itemId = randomId();
          await client.query(
            `INSERT INTO course_order_items (
              id, order_id, course_id, course_slug, course_title_fr, course_title_ar, historical_price_dzd
            ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [itemId, orderId, c.id, c.slug, c.title_fr, c.title_ar || '', Number(c.price_dzd || 0)]
          );
          items.push({
            id: itemId, courseId: c.id, courseSlug: c.slug, courseTitleFr: c.title_fr,
            courseTitleAr: c.title_ar || '', historicalPriceDzd: Number(c.price_dzd || 0)
          });
        }

        const titlesFr = selectedCourses.map((c: any) => c.title_fr).join(', ');
        const titlesAr = selectedCourses.map((c: any) => c.title_ar || c.title_fr).join('، ');
        await createNotification(client, {
          recipientType: 'admin',
          type: 'new_order',
          titleFr: `Nouvelle commande ${orderRef} · ${studentRow.full_name}`,
          titleAr: `طلب شراء جديد ${orderRef} · ${studentRow.full_name}`,
          bodyFr: `${titlesFr} — ${totalDzd.toLocaleString('fr-FR')} ${cfg.currency || 'DZD'} (${paymentMethod})`,
          bodyAr: `${titlesAr} — ${totalDzd.toLocaleString('fr-FR')} ${cfg.currency || 'DZD'}`,
          linkHash: `#/admin/commandes?id=${orderId}`
        });
        await createNotification(client, {
          recipientType: 'student',
          studentId: studentRow.id,
          type: 'order_created',
          titleFr: `Commande ${orderRef} enregistrée`,
          titleAr: `تم استلام طلبك ${orderRef}`,
          bodyFr: `Votre demande pour (${titlesFr}) est en attente de validation par notre équipe.`,
          bodyAr: `طلبك للدورات (${titlesAr}) قيد المراجعة وسيتم التواصل معك قريباً.`,
          linkHash: '#/mon-compte'
        });

        const row = insOrder.rows[0];
        return {
          status: 201,
          createdNewAccount,
          studentRow,
          verificationTokenRaw,
          cfg,
          titlesFr,
          titlesAr,
          payload: {
            ok: true,
            createdNewAccount,
            student: rowToStudentSafe(studentRow),
            confirmationMessageFr: cfg.confirmation_msg_fr,
            confirmationMessageAr: cfg.confirmation_msg_ar,
            order: {
              id: row.id, orderRef: row.order_ref, offerType: row.offer_type,
              offerLabelFr: row.offer_label_fr, offerLabelAr: row.offer_label_ar,
              currency: row.currency, totalDzd: Number(row.total_dzd), compareAtDzd: Number(row.compare_at_dzd),
              paymentMethod: row.payment_method, paymentReference: '', status: row.status,
              accessGranted: false,
              createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
              items
            }
          }
        };
      });

      if (txResult.status !== 201) {
        return json(txResult.payload, txResult.status);
      }
      const res = json(txResult.payload, 201);
      if (txResult.createdNewAccount && txResult.studentRow) {
        const sess = await createStudentSession(db, txResult.studentRow.id, false);
        res.headers.append('Set-Cookie', buildSetCookieHeader(req, STUDENT_COOKIE_NAME, sess.token, sess.maxAgeSec, '/'));
        if (txResult.verificationTokenRaw) {
          const link = `${getBaseAppUrl(req, env)}/#/verify-email?token=${encodeURIComponent(txResult.verificationTokenRaw)}`;
          const mail = sendResendEmail(env, {
            to: txResult.studentRow.email,
            subject: `Commande ${txResult.payload.order.orderRef} — Rochd Pro`,
            html: buildActionEmailHtml({
              titleFr: `Commande ${txResult.payload.order.orderRef} bien reçue`,
              bodyFr: `Votre demande (${txResult.titlesFr}) est enregistrée. Vérifiez votre email ci-dessous.`,
              ctaFr: 'Vérifier mon email',
              expiryNoteFr: txResult.cfg.confirmation_msg_fr || '',
              titleAr: `تم استلام طلبك ${txResult.payload.order.orderRef}`,
              bodyAr: `تم تسجيل طلبك (${txResult.titlesAr}). يرجى تأكيد بريدك الإلكتروني.`,
              ctaAr: 'تأكيد البريد الإلكتروني',
              expiryNoteAr: txResult.cfg.confirmation_msg_ar || '',
              name: txResult.studentRow.full_name,
              link
            }),
            text: `Commande ${txResult.payload.order.orderRef} enregistrée : ${link}`
          });
          context.waitUntil?.(mail.catch(() => {}));
        }
      }
      return res;
    }

    /* ========================================================================
       PUBLIC COURSES CATALOG & DETAIL
       ======================================================================== */
    if (method === 'GET' && path === '/api/courses') {
      const cat = str(url.searchParams.get('category'), 120);
      const q = str(url.searchParams.get('q'), 120).toLowerCase();
      const params: unknown[] = [];
      const conds = [`c.is_published = TRUE`];
      if (cat) {
        params.push(cat);
        conds.push(`c.category = $${params.length}`);
      }
      if (q) {
        params.push(`%${q}%`);
        conds.push(`(LOWER(c.title_fr) LIKE $${params.length} OR LOWER(c.title_ar) LIKE $${params.length} OR LOWER(c.short_desc_fr) LIKE $${params.length})`);
      }
      const [coursesRes, catsRes] = await Promise.all([
        db.query(`
          SELECT c.*,
            (SELECT COUNT(*)::int FROM course_lessons cl WHERE cl.course_id = c.id AND cl.is_hidden = FALSE) AS lesson_count,
            (SELECT COUNT(*)::int FROM course_modules cm WHERE cm.course_id = c.id AND cm.is_hidden = FALSE) AS module_count,
            (SELECT COUNT(*)::int FROM course_lessons cl WHERE cl.course_id = c.id AND cl.is_hidden = FALSE AND cl.is_free_preview = TRUE) AS free_preview_count
          FROM courses c
          WHERE ${conds.join(' AND ')}
          ORDER BY c.sort_order ASC, c.created_at ASC
        `, params),
        db.query(`SELECT id, name_fr, name_ar, sort_order FROM course_categories ORDER BY sort_order ASC, name_fr ASC`)
      ]);
      return json({
        courses: coursesRes.rows.map(mapCourseSummary),
        categories: catsRes.rows.map(r => ({ id: r.id, nameFr: r.name_fr, nameAr: r.name_ar || '', sortOrder: r.sort_order }))
      });
    }

    const courseSlugMatch = path.match(/^\/api\/courses\/([^/]+)$/);
    if (method === 'GET' && courseSlugMatch) {
      const slug = decodeURIComponent(courseSlugMatch[1]);
      const cRes = await db.query(`SELECT * FROM courses WHERE slug = $1 AND is_published = TRUE`, [slug]);
      if (!cRes.rows.length) return json({ error: 'Course not found' }, 404);
      const course = cRes.rows[0];
      const student = await getOptionalStudent(req, db);
      const [modRes, lesRes, enrRes] = await Promise.all([
        db.query(`SELECT * FROM course_modules WHERE course_id = $1 AND is_hidden = FALSE ORDER BY sort_order ASC, created_at ASC`, [course.id]),
        db.query(`SELECT * FROM course_lessons WHERE course_id = $1 AND is_hidden = FALSE ORDER BY sort_order ASC, created_at ASC`, [course.id]),
        student
          ? db.query(`SELECT * FROM course_enrollments WHERE student_id = $1 AND course_id = $2 LIMIT 1`, [student.id, course.id])
          : Promise.resolve({ rows: [] as any[], rowCount: 0 })
      ]);
      const enr = enrRes.rows[0] || null;
      const now = Date.now();
      const hasAccess = Boolean(
        enr && enr.status === 'active' &&
        (!enr.starts_at || new Date(enr.starts_at).getTime() <= now) &&
        (!enr.expires_at || new Date(enr.expires_at).getTime() > now)
      );
      const lessonsByMod = new Map<string, any[]>();
      for (const l of lesRes.rows) {
        const arr = lessonsByMod.get(l.module_id) || [];
        arr.push({
          id: l.id, moduleId: l.module_id, titleFr: l.title_fr, titleAr: l.title_ar || '',
          descriptionFr: l.description_fr || '', descriptionAr: l.description_ar || '',
          durationSeconds: Number(l.duration_seconds || 0),
          isFreePreview: Boolean(l.is_free_preview),
          locked: !hasAccess && !l.is_free_preview,
          sortOrder: Number(l.sort_order || 0)
        });
        lessonsByMod.set(l.module_id, arr);
      }
      return json({
        course: mapCourseSummary({ ...course, module_count: modRes.rows.length, lesson_count: lesRes.rows.length }),
        hasAccess,
        enrollment: enr ? { id: enr.id, status: enr.status, expiresAt: enr.expires_at } : null,
        modules: modRes.rows.map(m => ({
          id: m.id, titleFr: m.title_fr, titleAr: m.title_ar || '', sortOrder: Number(m.sort_order || 0),
          lessons: lessonsByMod.get(m.id) || []
        }))
      });
    }

    /* ========================================================================
       PUBLIC / STUDENT REQUESTS (Inscription + Contact)
       ======================================================================== */
    if (method === 'POST' && path === '/api/requests') {
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const b = bodyRes.data;
      const source = b.source === 'contact' ? 'contact' : 'inscription';

      let sessionStudent: Record<string, any> | null = null;
      if (source === 'inscription') {
        const csrfErr = verifyCsrf(req, env);
        if (csrfErr) return csrfErr;
        sessionStudent = await getOptionalStudent(req, db);
        if (!sessionStudent) {
          return json({ error: 'Please sign in to submit a course registration', code: 'STUDENT_AUTH_REQUIRED' }, 401);
        }
        if (!sessionStudent.email_verified) {
          return json({ error: 'Please verify your email address before registering', code: 'EMAIL_NOT_VERIFIED' }, 403);
        }
      } else {
        sessionStudent = await getOptionalStudent(req, db);
      }

      const firstName = str(b.firstName, 120);
      const lastName = str(b.lastName, 120);
      const phoneParsed = parseAlgerianPhone(b.phone);
      const email = sessionStudent && source === 'inscription' ? sessionStudent.email : normalizeEmail(b.email);

      if (!firstName || !lastName) return json({ error: 'First name and last name are required' }, 400);
      if (!phoneParsed.valid) return json({ error: 'Invalid Algerian phone number' }, 400);
      if (!isValidEmailFormat(email, true)) return json({ error: 'Invalid email address' }, 400);
      if (source === 'inscription' && (!str(b.course, 180) || !str(b.mode, 80) || !str(b.profile, 80) || !str(b.wilaya, 100))) {
        return json({ error: 'Course, mode, profile, and wilaya are required' }, 400);
      }
      if (source === 'contact' && !str(b.message, 2000)) {
        return json({ error: 'Message is required' }, 400);
      }

      const courseName = str(b.course, 180);
      const result = await withTransaction(databaseUrl, async client => {
        if (source === 'inscription' && sessionStudent) {
          const dup = await client.query(
            `SELECT ref FROM requests
             WHERE student_id = $1 AND course = $2 AND source = 'inscription'
               AND status IN ('nouveau','contacte') AND created_at > NOW() - INTERVAL '24 hours'
             LIMIT 1`,
            [sessionStudent.id, courseName]
          );
          if (dup.rows.length) {
            return {
              status: 409,
              payload: {
                error: `You already submitted a recent application for this course (${dup.rows[0].ref})`,
                code: 'DUPLICATE_APPLICATION',
                existingRef: dup.rows[0].ref
              }
            };
          }
        }
        const ref = await generateNextRefTx(client);
        const id = randomId();
        const now = new Date().toISOString();
        const fullName = `${firstName} ${lastName}`.trim();
        const inserted = await client.query(
          `INSERT INTO requests (
            id, ref, created_at, full_name, first_name, last_name, phone, email,
            course, mode, profile, company, wilaya, commune, education, situation,
            availability, heard_from, message, status, source, is_demo, notes, history, extra, student_id
          ) VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'nouveau',$20,FALSE,'[]'::jsonb,$21::jsonb,'{}'::jsonb,$22
          ) RETURNING *`,
          [
            id, ref, now, fullName, firstName, lastName, phoneParsed.normalized, email,
            courseName, str(b.mode, 80), str(b.profile, 80), str(b.company, 180),
            str(b.wilaya, 100), str(b.commune, 120), str(b.education, 100), str(b.situation, 100),
            str(b.availability, 100), str(b.heardFrom, 100), str(b.message, 2000), source,
            JSON.stringify([{ status: 'nouveau', at: now }]), sessionStudent ? sessionStudent.id : null
          ]
        );
        if (sessionStudent && source === 'inscription') {
          await client.query(
            `UPDATE students
             SET phone = CASE WHEN phone = '' THEN $1 ELSE phone END,
                 wilaya = CASE WHEN wilaya = '' THEN $2 ELSE wilaya END,
                 commune = CASE WHEN commune = '' THEN $3 ELSE commune END,
                 updated_at = NOW()
             WHERE id = $4`,
            [phoneParsed.normalized, str(b.wilaya, 100), str(b.commune, 120), sessionStudent.id]
          );
        }
        return { status: 201, payload: rowToApplicationStudent(inserted.rows[0]) };
      });
      return json(result.payload, result.status);
    }

    /* ========================================================================
       STUDENT AUTH & ACCOUNT ROUTES (/api/student/*)
       ======================================================================== */
    if (method === 'POST' && path === '/api/student/register') {
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const b = bodyRes.data;
      const fullName = str(b.fullName, 140);
      const email = normalizeEmail(b.email);
      const password = typeof b.password === 'string' ? b.password : '';
      const confirmPassword = typeof b.confirmPassword === 'string' ? b.confirmPassword : '';
      const termsAccepted = b.termsAccepted === true;

      if (fullName.length < 2) return json({ error: 'Full name is required', code: 'INVALID_NAME' }, 400);
      if (!isValidEmailFormat(email, false)) return json({ error: 'Invalid email address', code: 'INVALID_EMAIL' }, 400);
      if (!isStrongPassword(password)) return json({ error: 'Password must be at least 8 characters and contain letters and numbers', code: 'WEAK_PASSWORD' }, 400);
      if (password !== confirmPassword) return json({ error: 'Passwords do not match', code: 'PASSWORD_MISMATCH' }, 400);
      if (!termsAccepted) return json({ error: 'You must accept the terms of service', code: 'TERMS_REQUIRED' }, 400);

      const exists = await db.query(`SELECT id FROM students WHERE email = $1`, [email]);
      if (exists.rows.length) {
        return json({ error: 'An account with this email already exists', code: 'EMAIL_EXISTS' }, 409);
      }

      const id = randomId();
      const pwHash = await bcrypt.hash(password, BCRYPT_COST);
      await db.query(
        `INSERT INTO students (id, full_name, email, password_hash, email_verified, status, terms_accepted_at)
         VALUES ($1,$2,$3,$4,FALSE,'active',NOW())`,
        [id, fullName, email, pwHash]
      );
      const rawTok = randomToken(32);
      await db.query(
        `INSERT INTO email_verification_tokens (token_hash, student_id, expires_at) VALUES ($1,$2,$3)`,
        [hashToken(rawTok), id, new Date(Date.now() + DAY_MS).toISOString()]
      );
      const link = `${getBaseAppUrl(req, env)}/#/verify-email?token=${encodeURIComponent(rawTok)}`;
      const emailSent = await sendResendEmail(env, {
        to: email,
        subject: 'Vérifiez votre email — Rochd Pro',
        html: buildActionEmailHtml({
          titleFr: 'Confirmez votre adresse email',
          bodyFr: 'Merci pour votre inscription sur Rochd Pro. Cliquez ci-dessous pour activer votre compte.',
          ctaFr: 'Vérifier mon email',
          expiryNoteFr: 'Ce lien expire dans 24 heures.',
          titleAr: 'تأكيد بريدك الإلكتروني',
          bodyAr: 'شكراً لتسجيلك في رشد برو. اضغط أدناه لتفعيل حسابك.',
          ctaAr: 'تأكيد البريد الإلكتروني',
          expiryNoteAr: 'تنتهي صلاحية هذا الرابط خلال 24 ساعة.',
          name: fullName,
          link
        }),
        text: `Vérifiez votre email : ${link}`
      });
      return json({ ok: true, emailSent: emailSent.sent, message: 'Account created. Please verify your email.' }, 201);
    }

    if (method === 'POST' && path === '/api/student/verify-email') {
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const token = str(bodyRes.data.token, 200);
      if (!token) return json({ error: 'Token is required', code: 'INVALID_TOKEN' }, 400);
      const tHash = hashToken(token);
      const r = await db.query(
        `SELECT student_id, expires_at FROM email_verification_tokens WHERE token_hash = $1`,
        [tHash]
      );
      if (!r.rows.length || new Date(r.rows[0].expires_at).getTime() <= Date.now()) {
        return json({ error: 'Invalid or expired verification link', code: 'INVALID_TOKEN' }, 400);
      }
      await db.query(`UPDATE students SET email_verified = TRUE, updated_at = NOW() WHERE id = $1`, [r.rows[0].student_id]);
      await db.query(`DELETE FROM email_verification_tokens WHERE student_id = $1`, [r.rows[0].student_id]);
      return json({ ok: true });
    }

    if (method === 'POST' && path === '/api/student/resend-verification') {
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const email = normalizeEmail(bodyRes.data.email);
      if (isValidEmailFormat(email, false)) {
        const r = await db.query(`SELECT id, full_name, email_verified FROM students WHERE email = $1`, [email]);
        if (r.rows.length && !r.rows[0].email_verified) {
          const stu = r.rows[0];
          const rawTok = randomToken(32);
          await db.query(`DELETE FROM email_verification_tokens WHERE student_id = $1`, [stu.id]);
          await db.query(
            `INSERT INTO email_verification_tokens (token_hash, student_id, expires_at) VALUES ($1,$2,$3)`,
            [hashToken(rawTok), stu.id, new Date(Date.now() + DAY_MS).toISOString()]
          );
          const link = `${getBaseAppUrl(req, env)}/#/verify-email?token=${encodeURIComponent(rawTok)}`;
          context.waitUntil?.(
            sendResendEmail(env, {
              to: email,
              subject: 'Nouveau lien de vérification — Rochd Pro',
              html: buildActionEmailHtml({
                titleFr: 'Vérifiez votre email',
                bodyFr: 'Voici votre nouveau lien de vérification.',
                ctaFr: 'Vérifier mon email',
                expiryNoteFr: 'Expire dans 24 heures.',
                titleAr: 'تأكيد البريد الإلكتروني',
                bodyAr: 'إليك رابط التأكيد الجديد.',
                ctaAr: 'تأكيد البريد',
                expiryNoteAr: 'ينتهي خلال 24 ساعة.',
                name: stu.full_name,
                link
              }),
              text: `Vérifiez votre email : ${link}`
            }).catch(() => {})
          );
        }
      }
      return json({ ok: true });
    }

    if (method === 'POST' && path === '/api/student/login') {
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const email = normalizeEmail(bodyRes.data.email);
      const password = typeof bodyRes.data.password === 'string' ? bodyRes.data.password : '';
      const rememberMe = Boolean(bodyRes.data.rememberMe);
      if (!email || !password) return json({ error: 'Email and password are required', code: 'MISSING_FIELDS' }, 400);

      const r = await db.query(`SELECT * FROM students WHERE email = $1`, [email]);
      if (!r.rows.length) {
        await bcrypt.compare(password, '$2a$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW').catch(() => {});
        return json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' }, 401);
      }
      const student = r.rows[0];
      const match = await bcrypt.compare(password, student.password_hash);
      if (!match) return json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' }, 401);
      if (student.status === 'disabled') return json({ error: 'This account has been disabled', code: 'ACCOUNT_DISABLED' }, 403);
      if (student.status === 'deletion_requested') return json({ error: 'Account deletion has been requested for this account', code: 'ACCOUNT_DELETING' }, 403);
      if (!student.email_verified) return json({ error: 'Please verify your email address before signing in', code: 'EMAIL_NOT_VERIFIED' }, 403);

      await db.query(`UPDATE students SET last_login_at = NOW() WHERE id = $1`, [student.id]);
      const sess = await createStudentSession(db, student.id, rememberMe);
      const res = json({ ok: true, student: rowToStudentSafe(student), expiresAt: sess.expiresAt });
      res.headers.append('Set-Cookie', buildSetCookieHeader(req, STUDENT_COOKIE_NAME, sess.token, sess.maxAgeSec, '/'));
      return res;
    }

    if (method === 'POST' && path === '/api/student/logout') {
      const csrfErr = verifyCsrf(req, env);
      if (csrfErr) return csrfErr;
      const token = extractStudentToken(req);
      if (token && token.length >= 32) {
        await db.query(`DELETE FROM student_sessions WHERE token_hash = $1`, [hashToken(token)]).catch(() => {});
      }
      const res = json({ ok: true });
      res.headers.append('Set-Cookie', buildClearCookieHeader(req, STUDENT_COOKIE_NAME, '/'));
      return res;
    }

    if (method === 'GET' && path === '/api/student/me') {
      const student = await getOptionalStudent(req, db);
      if (!student) return json({ authenticated: false, student: null });
      return json({ authenticated: true, student: rowToStudentSafe(student) });
    }

    if (method === 'PATCH' && path === '/api/student/me') {
      const auth = await requireStudent(req, env, db);
      if (!auth.ok) return auth.response;
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const b = bodyRes.data;
      const fullName = b.fullName !== undefined ? str(b.fullName, 140) : auth.student.full_name;
      const rawPhone = b.phone !== undefined ? str(b.phone, 40) : auth.student.phone;
      let phone = auth.student.phone || '';
      if (rawPhone) {
        const parsed = parseAlgerianPhone(rawPhone);
        if (!parsed.valid) return json({ error: 'Invalid Algerian phone number' }, 400);
        phone = parsed.normalized;
      } else if (b.phone === '') {
        phone = '';
      }
      const wilaya = b.wilaya !== undefined ? str(b.wilaya, 100) : auth.student.wilaya;
      const commune = b.commune !== undefined ? str(b.commune, 120) : auth.student.commune;
      if (fullName.length < 2) return json({ error: 'Full name is required' }, 400);
      const upd = await db.query(
        `UPDATE students SET full_name=$1, phone=$2, wilaya=$3, commune=$4, updated_at=NOW() WHERE id=$5 RETURNING *`,
        [fullName, phone, wilaya, commune, auth.student.id]
      );
      return json({ ok: true, student: rowToStudentSafe(upd.rows[0]) });
    }

    if (method === 'POST' && path === '/api/student/change-password') {
      const auth = await requireStudent(req, env, db);
      if (!auth.ok) return auth.response;
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const currentPassword = typeof bodyRes.data.currentPassword === 'string' ? bodyRes.data.currentPassword : '';
      const newPassword = typeof bodyRes.data.newPassword === 'string' ? bodyRes.data.newPassword : '';
      if (!isStrongPassword(newPassword)) return json({ error: 'Password must be at least 8 characters and contain letters and numbers' }, 400);
      const ok = await bcrypt.compare(currentPassword, auth.student.password_hash);
      if (!ok) return json({ error: 'Current password is incorrect' }, 400);
      const newHash = await bcrypt.hash(newPassword, BCRYPT_COST);
      await db.query(`UPDATE students SET password_hash=$1, updated_at=NOW() WHERE id=$2`, [newHash, auth.student.id]);
      return json({ ok: true });
    }

    if (method === 'POST' && path === '/api/student/forgot-password') {
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const email = normalizeEmail(bodyRes.data.email);
      if (isValidEmailFormat(email, false)) {
        const r = await db.query(`SELECT id, full_name FROM students WHERE email = $1`, [email]);
        if (r.rows.length) {
          const stu = r.rows[0];
          const rawTok = randomToken(32);
          await db.query(`DELETE FROM password_reset_tokens WHERE student_id = $1`, [stu.id]);
          await db.query(
            `INSERT INTO password_reset_tokens (token_hash, student_id, expires_at) VALUES ($1,$2,$3)`,
            [hashToken(rawTok), stu.id, new Date(Date.now() + 60 * 60 * 1000).toISOString()]
          );
          const link = `${getBaseAppUrl(req, env)}/#/reset-password?token=${encodeURIComponent(rawTok)}`;
          context.waitUntil?.(
            sendResendEmail(env, {
              to: email,
              subject: 'Réinitialisation du mot de passe — Rochd Pro',
              html: buildActionEmailHtml({
                titleFr: 'Réinitialiser votre mot de passe',
                bodyFr: 'Cliquez ci-dessous pour choisir un nouveau mot de passe.',
                ctaFr: 'Réinitialiser',
                expiryNoteFr: 'Ce lien expire dans 1 heure.',
                titleAr: 'إعادة تعيين كلمة المرور',
                bodyAr: 'اضغط أدناه لاختيار كلمة مرور جديدة.',
                ctaAr: 'إعادة التعيين',
                expiryNoteAr: 'تنتهي صلاحية الرابط خلال ساعة واحدة.',
                name: stu.full_name,
                link
              }),
              text: `Réinitialiser votre mot de passe : ${link}`
            }).catch(() => {})
          );
        }
      }
      return json({ ok: true });
    }

    if (method === 'POST' && path === '/api/student/reset-password') {
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const token = str(bodyRes.data.token, 200);
      const newPassword = typeof bodyRes.data.newPassword === 'string' ? bodyRes.data.newPassword : '';
      if (!token || !isStrongPassword(newPassword)) {
        return json({ error: 'Valid token and strong password required' }, 400);
      }
      const r = await db.query(
        `SELECT student_id, expires_at FROM password_reset_tokens WHERE token_hash = $1`,
        [hashToken(token)]
      );
      if (!r.rows.length || new Date(r.rows[0].expires_at).getTime() <= Date.now()) {
        return json({ error: 'Invalid or expired reset link' }, 400);
      }
      const newHash = await bcrypt.hash(newPassword, BCRYPT_COST);
      await db.query(`UPDATE students SET password_hash=$1, updated_at=NOW() WHERE id=$2`, [newHash, r.rows[0].student_id]);
      await db.query(`DELETE FROM password_reset_tokens WHERE student_id = $1`, [r.rows[0].student_id]);
      await db.query(`DELETE FROM student_sessions WHERE student_id = $1`, [r.rows[0].student_id]);
      return json({ ok: true });
    }

    if (method === 'GET' && path === '/api/student/applications') {
      const auth = await requireStudent(req, env, db);
      if (!auth.ok) return auth.response;
      const r = await db.query(`SELECT * FROM requests WHERE student_id = $1 ORDER BY created_at DESC`, [auth.student.id]);
      return json(r.rows.map(rowToApplicationStudent));
    }

    const stuAppMatch = path.match(/^\/api\/student\/applications\/([^/]+)$/);
    if (method === 'GET' && stuAppMatch) {
      const auth = await requireStudent(req, env, db);
      if (!auth.ok) return auth.response;
      const r = await db.query(`SELECT * FROM requests WHERE id = $1 AND student_id = $2`, [decodeURIComponent(stuAppMatch[1]), auth.student.id]);
      if (!r.rows.length) return json({ error: 'Application not found' }, 404);
      return json(rowToApplicationStudent(r.rows[0]));
    }

    if (method === 'POST' && path === '/api/student/request-deletion') {
      const auth = await requireStudent(req, env, db);
      if (!auth.ok) return auth.response;
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const ok = await bcrypt.compare(String(bodyRes.data.password || ''), auth.student.password_hash);
      if (!ok) return json({ error: 'Password is incorrect' }, 400);
      await db.query(`UPDATE students SET status='deletion_requested', updated_at=NOW() WHERE id=$1`, [auth.student.id]);
      await db.query(`DELETE FROM student_sessions WHERE student_id=$1`, [auth.student.id]);
      const res = json({ ok: true });
      res.headers.append('Set-Cookie', buildClearCookieHeader(req, STUDENT_COOKIE_NAME, '/'));
      return res;
    }

    if (method === 'GET' && path === '/api/student/orders') {
      const auth = await requireStudent(req, env, db);
      if (!auth.ok) return auth.response;
      const r = await db.query(
        `SELECT o.*,
                COALESCE(json_agg(json_build_object(
                  'id', oi.id, 'courseId', oi.course_id, 'courseSlug', oi.course_slug,
                  'courseTitleFr', oi.course_title_fr, 'courseTitleAr', oi.course_title_ar,
                  'historicalPriceDzd', oi.historical_price_dzd
                )) FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
         FROM course_orders o
         LEFT JOIN course_order_items oi ON oi.order_id = o.id
         WHERE o.student_id = $1
         GROUP BY o.id
         ORDER BY o.created_at DESC`,
        [auth.student.id]
      );
      return json({
        orders: r.rows.map(o => ({
          id: o.id, orderRef: o.order_ref, offerType: o.offer_type,
          offerLabelFr: o.offer_label_fr, offerLabelAr: o.offer_label_ar,
          currency: o.currency || 'DZD', totalDzd: Number(o.total_dzd || 0),
          compareAtDzd: Number(o.compare_at_dzd || 0), paymentMethod: o.payment_method,
          status: o.status, accessGranted: Boolean(o.access_granted),
          createdAt: o.created_at instanceof Date ? o.created_at.toISOString() : String(o.created_at),
          items: Array.isArray(o.items) ? o.items : []
        }))
      });
    }

    if (method === 'GET' && path === '/api/student/courses') {
      const auth = await requireStudent(req, env, db);
      if (!auth.ok) return auth.response;
      const r = await db.query(
        `SELECT c.*, ce.id AS enrollment_id, ce.status AS enrollment_status, ce.starts_at, ce.expires_at,
          (SELECT COUNT(*)::int FROM course_lessons cl WHERE cl.course_id = c.id AND cl.is_hidden = FALSE) AS lesson_count,
          (SELECT COUNT(*)::int FROM lesson_progress lp JOIN course_lessons cl ON cl.id = lp.lesson_id WHERE lp.student_id = $1 AND cl.course_id = c.id AND lp.is_completed = TRUE) AS completed_count
         FROM course_enrollments ce
         JOIN courses c ON c.id = ce.course_id
         WHERE ce.student_id = $1
         ORDER BY ce.created_at DESC`,
        [auth.student.id]
      );
      return json({
        courses: r.rows.map(row => ({
          ...mapCourseSummary(row),
          enrollmentId: row.enrollment_id,
          enrollmentStatus: row.enrollment_status,
          startsAt: row.starts_at,
          expiresAt: row.expires_at,
          completedCount: Number(row.completed_count || 0)
        }))
      });
    }

    if (method === 'GET' && path === '/api/student/notifications') {
      const auth = await requireStudent(req, env, db);
      if (!auth.ok) return auth.response;
      const r = await db.query(
        `SELECT * FROM notifications WHERE recipient_type = 'student' AND student_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [auth.student.id]
      );
      return json({ notifications: r.rows });
    }

    if (method === 'POST' && path === '/api/student/notifications/read') {
      const auth = await requireStudent(req, env, db);
      if (!auth.ok) return auth.response;
      await db.query(`UPDATE notifications SET is_read = TRUE WHERE recipient_type = 'student' AND student_id = $1`, [auth.student.id]);
      return json({ ok: true });
    }

    /* ========================================================================
       ADMIN AUTHENTICATION
       ======================================================================== */
    if (method === 'POST' && path === '/api/admin/setup') {
      if (envAdminPass) return json({ error: 'Admin password is managed by environment secrets' }, 409);
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const username = str(bodyRes.data.username, 60) || 'admin';
      const password = typeof bodyRes.data.password === 'string' ? bodyRes.data.password : '';
      if (password.length < 8) return json({ error: 'Password must be at least 8 characters' }, 400);
      const pwHash = hashAdminPassword(password);
      const inserted = await db.query(
        `INSERT INTO admin_credentials (id, username, password_hash, updated_at)
         VALUES (1, $1, $2, NOW()) ON CONFLICT (id) DO NOTHING RETURNING username`,
        [username, pwHash]
      );
      if (!inserted.rows.length) return json({ error: 'Admin account already configured' }, 409);
      const session = await createAdminSession(db, inserted.rows[0].username);
      const res = json(session, 201);
      res.headers.append('Set-Cookie', buildSetCookieHeader(req, ADMIN_COOKIE_NAME, session.token, DAY_MS / 1000, '/api/admin'));
      return res;
    }

    if (method === 'POST' && path === '/api/admin/login') {
      const bodyRes = await parseBody();
      if (!bodyRes.ok) return bodyRes.response;
      const username = str(bodyRes.data.username, 60);
      const password = typeof bodyRes.data.password === 'string' ? bodyRes.data.password : '';
      if (!username || !password) return json({ error: 'Username and password are required' }, 400);

      let valid = false;
      let resolvedUser = username;
      if (envAdminPass) {
        valid = safeEqualStrings(username, envAdminUser) && safeEqualStrings(password, envAdminPass);
        resolvedUser = envAdminUser;
      } else {
        const cred = await db.query(`SELECT username, password_hash FROM admin_credentials WHERE id = 1`);
        if (!cred.rows.length) return json({ error: 'Admin setup required', setupRequired: true }, 409);
        const row = cred.rows[0];
        if (safeEqualStrings(username, row.username) && verifyAdminPasswordHash(password, row.password_hash)) {
          valid = true;
          resolvedUser = row.username;
        }
      }
      if (!valid) return json({ error: 'Invalid username or password' }, 401);
      const session = await createAdminSession(db, resolvedUser);
      const res = json(session);
      res.headers.append('Set-Cookie', buildSetCookieHeader(req, ADMIN_COOKIE_NAME, session.token, DAY_MS / 1000, '/api/admin'));
      return res;
    }

    if (method === 'POST' && path === '/api/admin/logout') {
      const auth = await requireAdmin(req, env, db);
      if (!auth.ok) return auth.response;
      await db.query(`DELETE FROM admin_sessions WHERE token_hash = $1`, [auth.tokenHash]);
      const res = json({ ok: true });
      res.headers.append('Set-Cookie', buildClearCookieHeader(req, ADMIN_COOKIE_NAME, '/api/admin'));
      return res;
    }

    /* ========================================================================
       ADMIN PROTECTED ROUTES
       ======================================================================== */
    if (path.startsWith('/api/admin/')) {
      const auth = await requireAdmin(req, env, db);
      if (!auth.ok) return auth.response;

      /* Requests */
      if (method === 'GET' && path === '/api/admin/requests') {
        const r = await db.query(`
          SELECT r.*,
                 s.full_name AS student_name, s.email AS student_email,
                 s.email_verified AS student_email_verified, s.status AS student_status
          FROM requests r
          LEFT JOIN students s ON s.id = r.student_id
          ORDER BY r.created_at DESC
        `);
        return json(r.rows.map(rowToRecordAdmin));
      }

      if (method === 'GET' && path === '/api/admin/stats') {
        const [reqStat, stuStat] = await Promise.all([
          db.query(`
            SELECT COUNT(*)::int AS total,
                   COUNT(*) FILTER (WHERE is_demo = TRUE)::int AS demo,
                   COUNT(*) FILTER (WHERE is_demo = FALSE)::int AS real,
                   COALESCE(pg_total_relation_size('requests'), 0)::bigint AS bytes
            FROM requests
          `),
          db.query(`
            SELECT COUNT(*)::int AS total,
                   COUNT(*) FILTER (WHERE email_verified = TRUE)::int AS verified,
                   COUNT(*) FILTER (WHERE status = 'disabled')::int AS disabled,
                   COUNT(*) FILTER (WHERE status = 'deletion_requested')::int AS deletion_requested
            FROM students
          `)
        ]);
        const rr = reqStat.rows[0];
        const sr = stuStat.rows[0];
        return json({
          total: rr.total, demo: rr.demo, real: rr.real, bytes: Number(rr.bytes),
          studentsTotal: sr.total, studentsVerified: sr.verified,
          studentsDisabled: sr.disabled, studentsDeletionRequested: sr.deletion_requested
        });
      }

      const reqStatusMatch = path.match(/^\/api\/admin\/requests\/([^/]+)\/status$/);
      if (method === 'PATCH' && reqStatusMatch) {
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const status = str(bodyRes.data.status, 30);
        if (!VALID_STATUSES.has(status)) return json({ error: 'Invalid status value' }, 400);
        const entry = JSON.stringify([{ status, at: new Date().toISOString() }]);
        const updated = await db.query(
          `UPDATE requests SET status=$1, history=COALESCE(history,'[]'::jsonb)||$2::jsonb WHERE id=$3 RETURNING *`,
          [status, entry, decodeURIComponent(reqStatusMatch[1])]
        );
        if (!updated.rows.length) return json({ error: 'Request not found' }, 404);
        return json(rowToRecordAdmin(updated.rows[0]));
      }

      if (method === 'POST' && path === '/api/admin/requests/bulk-status') {
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const ids = Array.isArray(bodyRes.data.ids) ? bodyRes.data.ids.map((x: unknown) => str(x, 120)).filter(Boolean) : [];
        const status = str(bodyRes.data.status, 30);
        if (!ids.length || !VALID_STATUSES.has(status)) return json({ error: 'Valid ids and status are required' }, 400);
        const entry = JSON.stringify([{ status, at: new Date().toISOString() }]);
        const updated = await db.query(
          `UPDATE requests SET status=$1, history=COALESCE(history,'[]'::jsonb)||$2::jsonb WHERE id=ANY($3::text[]) RETURNING *`,
          [status, entry, ids]
        );
        return json({ updatedCount: updated.rows.length, records: updated.rows.map(rowToRecordAdmin) });
      }

      const reqNotesMatch = path.match(/^\/api\/admin\/requests\/([^/]+)\/notes$/);
      if (method === 'POST' && reqNotesMatch) {
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const content = str(bodyRes.data.content, 2000);
        if (!content) return json({ error: 'Note content is required' }, 400);
        const note = { id: randomId(), content, createdAt: new Date().toISOString() };
        const updated = await db.query(
          `UPDATE requests SET notes=COALESCE(notes,'[]'::jsonb)||$1::jsonb WHERE id=$2 RETURNING *`,
          [JSON.stringify([note]), decodeURIComponent(reqNotesMatch[1])]
        );
        if (!updated.rows.length) return json({ error: 'Request not found' }, 404);
        return json(rowToRecordAdmin(updated.rows[0]), 201);
      }

      if (method === 'POST' && path === '/api/admin/requests/bulk-delete') {
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const ids = Array.isArray(bodyRes.data.ids) ? bodyRes.data.ids.map((x: unknown) => str(x, 120)).filter(Boolean) : [];
        if (!ids.length) return json({ error: 'ids array is required' }, 400);
        const deleted = await db.query(`DELETE FROM requests WHERE id=ANY($1::text[]) RETURNING *`, [ids]);
        return json({ deletedCount: deleted.rows.length, deleted: deleted.rows.map(rowToRecordAdmin) });
      }

      const reqDelMatch = path.match(/^\/api\/admin\/requests\/([^/]+)$/);
      if (method === 'DELETE' && reqDelMatch) {
        const deleted = await db.query(`DELETE FROM requests WHERE id=$1 RETURNING *`, [decodeURIComponent(reqDelMatch[1])]);
        if (!deleted.rows.length) return json({ error: 'Request not found' }, 404);
        return json({ deleted: rowToRecordAdmin(deleted.rows[0]) });
      }

      /* Students */
      if (method === 'GET' && path === '/api/admin/students') {
        const q = str(url.searchParams.get('q'), 120).toLowerCase();
        const params: unknown[] = [];
        let where = '';
        if (q) {
          params.push(`%${q}%`);
          where = `WHERE LOWER(s.full_name) LIKE $1 OR LOWER(s.email) LIKE $1 OR s.phone LIKE $1`;
        }
        const r = await db.query(
          `SELECT s.id, s.full_name, s.email, s.email_verified, s.status, s.phone, s.wilaya, s.commune,
                  s.created_at, s.updated_at, s.last_login_at,
                  (SELECT COUNT(*)::int FROM requests r WHERE r.student_id = s.id) AS application_count
           FROM students s ${where} ORDER BY s.created_at DESC`,
          params
        );
        return json(r.rows.map(rowToStudentSafe));
      }

      const stuStatusMatch = path.match(/^\/api\/admin\/students\/([^/]+)\/status$/);
      if (method === 'PATCH' && stuStatusMatch) {
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const status = str(bodyRes.data.status, 30);
        if (!VALID_STUDENT_STATUSES.has(status)) return json({ error: 'Invalid status' }, 400);
        const upd = await db.query(`UPDATE students SET status=$1, updated_at=NOW() WHERE id=$2 RETURNING *`, [status, decodeURIComponent(stuStatusMatch[1])]);
        if (!upd.rows.length) return json({ error: 'Student not found' }, 404);
        if (status !== 'active') await db.query(`DELETE FROM student_sessions WHERE student_id=$1`, [upd.rows[0].id]);
        return json(rowToStudentSafe(upd.rows[0]));
      }

      /* Formations CRUD */
      if (method === 'GET' && path === '/api/admin/formations') {
        const [formationsRes, catsRes] = await Promise.all([
          db.query(`
            SELECT f.*, fc.name_fr AS category_name_fr, fc.name_ar AS category_name_ar,
                   (SELECT COUNT(*)::int FROM requests r WHERE r.course = f.name_fr) AS total_requests,
                   (SELECT COUNT(*)::int FROM requests r WHERE r.course = f.name_fr AND r.status = 'nouveau') AS new_requests
            FROM formations f
            LEFT JOIN formation_categories fc ON fc.slug = f.category_slug
            ORDER BY f.sort_order ASC, f.created_at ASC
          `),
          db.query(`
            SELECT fc.*, (SELECT COUNT(*)::int FROM formations f WHERE f.category_slug = fc.slug) AS formation_count
            FROM formation_categories fc
            ORDER BY fc.sort_order ASC, fc.created_at ASC
          `)
        ]);
        return json({
          success: true,
          formations: formationsRes.rows.map(r => mapFormationRow(r, true)),
          categories: catsRes.rows.map(c => ({
            id: c.id, slug: c.slug, nameFr: c.name_fr, nameAr: c.name_ar || '',
            sortOrder: Number(c.sort_order || 0), formationCount: Number(c.formation_count || 0)
          }))
        });
      }

      if (method === 'POST' && path === '/api/admin/formations') {
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const b = bodyRes.data;
        const nameFr = str(b.nameFr, 240);
        const nameAr = str(b.nameAr, 240);
        let slug = sanitizeSlug(b.slug || nameFr) || `formation-${Date.now()}`;
        const categorySlug = str(b.cat || b.categorySlug, 80);
        const tools = str(b.tools, 300);
        const img = str(b.img, 1000);
        const descFr = str(b.descFr, 2000);
        const descAr = str(b.descAr, 2000);
        const priceDzd = Math.max(0, Math.round(Number(b.priceDzd ?? b.price ?? 0) || 0));
        const durationLabel = str(b.duration || b.durationLabel, 100);
        const modes = str(b.modes, 120) || 'Présentiel / En ligne';
        const isPublished = b.isPublished !== false;
        const showOnHome = b.showOnHome !== false;
        if (!nameFr) return json({ error: 'Le nom en français est requis' }, 400);
        if (!isSafeMediaUrl(img)) return json({ error: 'URL d\'image invalide' }, 400);
        const ptsFr = Array.isArray(b.ptsFr) ? b.ptsFr.map((p: any) => str(p, 300)).filter(Boolean) : [];
        const ptsAr = Array.isArray(b.ptsAr) ? b.ptsAr.map((p: any) => str(p, 300)).filter(Boolean) : [];
        let sortOrder = Number(b.sortOrder);
        if (!Number.isFinite(sortOrder) || sortOrder <= 0) {
          const maxRes = await db.query(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM formations`);
          sortOrder = Number(maxRes.rows[0]?.next_order || 1);
        }
        const id = randomId();
        try {
          const ins = await db.query(
            `INSERT INTO formations (
              id, slug, category_slug, name_fr, name_ar, tools, img,
              desc_fr, desc_ar, pts_fr, pts_ar, price_dzd, duration_label, modes,
              is_published, show_on_home, sort_order
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16,$17) RETURNING *`,
            [id, slug, categorySlug, nameFr, nameAr, tools, img, descFr, descAr, JSON.stringify(ptsFr), JSON.stringify(ptsAr), priceDzd, durationLabel, modes, isPublished, showOnHome, sortOrder]
          );
          await logAdminActivity(db, auth.username, 'create_formation', 'formation', id, `Created formation: ${nameFr}`);
          return json({ success: true, formation: mapFormationRow(ins.rows[0], true) }, 201);
        } catch (err: any) {
          if (err?.code === '23505') return json({ error: 'Un identifiant (slug) identique existe déjà.' }, 409);
          throw err;
        }
      }

      if (method === 'POST' && path === '/api/admin/formations/upload-image') {
        const storageCfg = resolveNeonStorageConfig(env);
        if (!storageCfg.configured) {
          return json({
            error: 'Neon Object Storage غير مهيأ على Cloudflare Pages. أضف المتغيرات: AWS_ENDPOINT_URL_S3, AWS_REGION, NEON_STORAGE_BUCKET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY ثم أعد النشر.',
            code: 'NEON_STORAGE_UNCONFIGURED',
            missingEnvVars: [
              !storageCfg.endpoint ? 'AWS_ENDPOINT_URL_S3' : '',
              !storageCfg.bucket ? 'NEON_STORAGE_BUCKET' : '',
              !storageCfg.accessKeyId ? 'AWS_ACCESS_KEY_ID' : '',
              !storageCfg.secretAccessKey ? 'AWS_SECRET_ACCESS_KEY' : ''
            ].filter(Boolean)
          }, 503);
        }
        const bodyRes = await parseBody(12 * 1024 * 1024);
        if (!bodyRes.ok) return bodyRes.response;
        const dataUrl = bodyRes.data.dataUrl || bodyRes.data.image;
        if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
          return json({ error: 'Format d\'image base64 requis (PNG, JPG, WEBP, AVIF ou GIF)' }, 400);
        }
        const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|avif|gif);base64,(.+)$/i);
        if (!match) return json({ error: 'Format d\'image non autorisé' }, 400);
        const rawExt = match[1].toLowerCase();
        const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
        const mimeType = `image/${rawExt === 'jpg' ? 'jpeg' : rawExt}`;
        const buf = Buffer.from(match[2], 'base64');
        if (!buf.length || buf.length > 8 * 1024 * 1024) {
          return json({ error: 'Taille d\'image invalide (max 8 Mo)' }, 400);
        }
        const mediaId = randomId();
        const storageKey = buildNeonObjectKey('cover', mediaId, `.${ext}`);
        const up = await neonPutObject(storageCfg, storageKey, buf, mimeType, 'public, max-age=31536000, immutable');
        if (!up.ok) return json({ error: `Échec de l'envoi vers Neon Object Storage (HTTP ${up.status})` }, 502);
        const accessUrl = `/api/media/asset/${mediaId}`;
        await db.query(
          `INSERT INTO media_assets (id, kind, driver, storage_key, original_filename, mime_type, byte_size, is_public, public_url, created_by, entity_type)
           VALUES ($1,'cover','s3',$2,$3,$4,$5,TRUE,$6,$7,'formation')`,
          [mediaId, storageKey, `formation_${mediaId.slice(0, 8)}.${ext}`, mimeType, buf.length, accessUrl, auth.username]
        );
        await logAdminActivity(db, auth.username, 'upload_formation_image', 'formation', mediaId, `Uploaded to Neon Object Storage: ${storageKey}`);
        return json({ success: true, mediaId, url: accessUrl, driver: 's3' });
      }

      if (method === 'POST' && path === '/api/admin/formations/reorder') {
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const orderedIds = Array.isArray(bodyRes.data.orderedIds) ? bodyRes.data.orderedIds : [];
        if (!orderedIds.length) return json({ error: 'Liste d\'identifiants requise' }, 400);
        for (let i = 0; i < orderedIds.length; i++) {
          await db.query(`UPDATE formations SET sort_order=$1, updated_at=NOW() WHERE id::text=$2 OR slug=$2`, [i + 1, str(orderedIds[i], 100)]);
        }
        return json({ success: true });
      }

      const fmToggleVisMatch = path.match(/^\/api\/admin\/formations\/([^/]+)\/toggle-visibility$/);
      if (method === 'POST' && fmToggleVisMatch) {
        const target = decodeURIComponent(fmToggleVisMatch[1]);
        const upd = await db.query(
          `UPDATE formations SET is_published = NOT is_published, updated_at=NOW() WHERE id::text=$1 OR slug=$1 RETURNING *`,
          [target]
        );
        if (!upd.rows.length) return json({ error: 'Formation introuvable' }, 404);
        return json({ success: true, isPublished: Boolean(upd.rows[0].is_published), formation: mapFormationRow(upd.rows[0], true) });
      }

      const fmToggleHomeMatch = path.match(/^\/api\/admin\/formations\/([^/]+)\/toggle-home$/);
      if (method === 'POST' && fmToggleHomeMatch) {
        const target = decodeURIComponent(fmToggleHomeMatch[1]);
        const upd = await db.query(
          `UPDATE formations SET show_on_home = NOT COALESCE(show_on_home, TRUE), updated_at=NOW() WHERE id::text=$1 OR slug=$1 RETURNING *`,
          [target]
        );
        if (!upd.rows.length) return json({ error: 'Formation introuvable' }, 404);
        return json({ success: true, showOnHome: upd.rows[0].show_on_home !== false, formation: mapFormationRow(upd.rows[0], true) });
      }

      const fmItemMatch = path.match(/^\/api\/admin\/formations\/([^/]+)$/);
      if (method === 'PATCH' && fmItemMatch) {
        const target = decodeURIComponent(fmItemMatch[1]);
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const b = bodyRes.data;
        const curRes = await db.query(`SELECT * FROM formations WHERE id::text=$1 OR slug=$1`, [target]);
        if (!curRes.rows.length) return json({ error: 'Formation introuvable' }, 404);
        const cur = curRes.rows[0];
        const nameFr = b.nameFr !== undefined ? str(b.nameFr, 240) : cur.name_fr;
        const nameAr = b.nameAr !== undefined ? str(b.nameAr, 240) : cur.name_ar;
        const slug = (b.slug !== undefined ? sanitizeSlug(b.slug) : cur.slug) || cur.slug;
        const categorySlug = b.cat !== undefined ? str(b.cat, 80) : (b.categorySlug !== undefined ? str(b.categorySlug, 80) : cur.category_slug);
        const tools = b.tools !== undefined ? str(b.tools, 300) : cur.tools;
        const img = b.img !== undefined ? str(b.img, 1000) : cur.img;
        const descFr = b.descFr !== undefined ? str(b.descFr, 2000) : cur.desc_fr;
        const descAr = b.descAr !== undefined ? str(b.descAr, 2000) : cur.desc_ar;
        const priceDzd = b.priceDzd !== undefined ? Math.max(0, Math.round(Number(b.priceDzd) || 0)) : (b.price !== undefined ? Math.max(0, Math.round(Number(b.price) || 0)) : cur.price_dzd);
        const durationLabel = b.duration !== undefined ? str(b.duration, 100) : (b.durationLabel !== undefined ? str(b.durationLabel, 100) : cur.duration_label);
        const modes = b.modes !== undefined ? str(b.modes, 120) : cur.modes;
        const isPublished = b.isPublished !== undefined ? Boolean(b.isPublished) : cur.is_published;
        const showOnHome = b.showOnHome !== undefined ? Boolean(b.showOnHome) : (cur.show_on_home !== false);
        const sortOrder = b.sortOrder !== undefined ? Math.round(Number(b.sortOrder) || 0) : cur.sort_order;
        if (!nameFr) return json({ error: 'Le nom en français est requis' }, 400);
        if (!isSafeMediaUrl(img)) return json({ error: 'URL d\'image invalide' }, 400);
        const ptsFr = Array.isArray(b.ptsFr) ? b.ptsFr.map((p: any) => str(p, 300)).filter(Boolean) : (cur.pts_fr || []);
        const ptsAr = Array.isArray(b.ptsAr) ? b.ptsAr.map((p: any) => str(p, 300)).filter(Boolean) : (cur.pts_ar || []);
        try {
          const upd = await db.query(
            `UPDATE formations SET slug=$1, category_slug=$2, name_fr=$3, name_ar=$4, tools=$5, img=$6,
             desc_fr=$7, desc_ar=$8, pts_fr=$9::jsonb, pts_ar=$10::jsonb, price_dzd=$11,
             duration_label=$12, modes=$13, is_published=$14, show_on_home=$15, sort_order=$16, updated_at=NOW()
             WHERE id=$17 RETURNING *`,
            [slug, categorySlug, nameFr, nameAr, tools, img, descFr, descAr, JSON.stringify(ptsFr), JSON.stringify(ptsAr), priceDzd, durationLabel, modes, isPublished, showOnHome, sortOrder, cur.id]
          );
          await logAdminActivity(db, auth.username, 'update_formation', 'formation', cur.id, `Updated formation: ${nameFr}`);
          return json({ success: true, formation: mapFormationRow(upd.rows[0], true) });
        } catch (err: any) {
          if (err?.code === '23505') return json({ error: 'Un identifiant (slug) identique existe déjà.' }, 409);
          throw err;
        }
      }

      if (method === 'DELETE' && fmItemMatch) {
        const target = decodeURIComponent(fmItemMatch[1]);
        const del = await db.query(`DELETE FROM formations WHERE id::text=$1 OR slug=$1 RETURNING id, name_fr`, [target]);
        if (!del.rows.length) return json({ error: 'Formation introuvable' }, 404);
        await logAdminActivity(db, auth.username, 'delete_formation', 'formation', del.rows[0].id, `Deleted formation: ${del.rows[0].name_fr}`);
        return json({ success: true });
      }

      /* Formation Categories CRUD */
      if (method === 'GET' && path === '/api/admin/formation-categories') {
        const r = await db.query(`
          SELECT fc.*, (SELECT COUNT(*)::int FROM formations f WHERE f.category_slug = fc.slug) AS formation_count
          FROM formation_categories fc ORDER BY fc.sort_order ASC, fc.created_at ASC
        `);
        return json({
          success: true,
          categories: r.rows.map(c => ({
            id: c.id, slug: c.slug, nameFr: c.name_fr, nameAr: c.name_ar || '',
            sortOrder: Number(c.sort_order || 0), formationCount: Number(c.formation_count || 0)
          }))
        });
      }

      if (method === 'POST' && path === '/api/admin/formation-categories') {
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const nameFr = str(bodyRes.data.nameFr, 100);
        const nameAr = str(bodyRes.data.nameAr, 100);
        const slug = sanitizeSlug(bodyRes.data.slug || nameFr) || `cat-${Date.now()}`;
        if (!nameFr) return json({ error: 'Le nom en français est requis' }, 400);
        let sortOrder = Number(bodyRes.data.sortOrder);
        if (!Number.isFinite(sortOrder) || sortOrder <= 0) {
          const maxRes = await db.query(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM formation_categories`);
          sortOrder = Number(maxRes.rows[0]?.next_order || 1);
        }
        try {
          const r = await db.query(
            `INSERT INTO formation_categories (id, slug, name_fr, name_ar, sort_order) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
            [randomId(), slug, nameFr, nameAr, sortOrder]
          );
          return json({
            success: true,
            category: { id: r.rows[0].id, slug: r.rows[0].slug, nameFr: r.rows[0].name_fr, nameAr: r.rows[0].name_ar, sortOrder: Number(r.rows[0].sort_order), formationCount: 0 }
          }, 201);
        } catch (err: any) {
          if (err?.code === '23505') return json({ error: 'Une catégorie avec cet identifiant existe déjà.' }, 409);
          throw err;
        }
      }

      if (method === 'POST' && path === '/api/admin/formation-categories/reorder') {
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const orderedIds = Array.isArray(bodyRes.data.orderedIds) ? bodyRes.data.orderedIds : [];
        for (let i = 0; i < orderedIds.length; i++) {
          await db.query(`UPDATE formation_categories SET sort_order=$1, updated_at=NOW() WHERE id::text=$2 OR slug=$2`, [i + 1, str(orderedIds[i], 100)]);
        }
        return json({ success: true });
      }

      const catMatch = path.match(/^\/api\/admin\/formation-categories\/([^/]+)$/);
      if (method === 'PATCH' && catMatch) {
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const target = decodeURIComponent(catMatch[1]);
        const curRes = await db.query(`SELECT * FROM formation_categories WHERE id::text=$1 OR slug=$1`, [target]);
        if (!curRes.rows.length) return json({ error: 'Catégorie introuvable' }, 404);
        const cur = curRes.rows[0];
        const nameFr = bodyRes.data.nameFr !== undefined ? str(bodyRes.data.nameFr, 100) : null;
        if (nameFr !== null && !nameFr.trim()) return json({ error: 'Le nom en français est requis' }, 400);
        const nameAr = bodyRes.data.nameAr !== undefined ? str(bodyRes.data.nameAr, 100) : null;
        const sortOrder = bodyRes.data.sortOrder !== undefined ? Math.round(Number(bodyRes.data.sortOrder) || 0) : null;
        const r = await db.query(
          `UPDATE formation_categories SET name_fr=COALESCE($1,name_fr), name_ar=COALESCE($2,name_ar), sort_order=COALESCE($3,sort_order), updated_at=NOW() WHERE id=$4 RETURNING *`,
          [nameFr, nameAr, sortOrder, cur.id]
        );
        return json({ success: true, category: { id: r.rows[0].id, slug: r.rows[0].slug, nameFr: r.rows[0].name_fr, nameAr: r.rows[0].name_ar, sortOrder: Number(r.rows[0].sort_order) } });
      }

      if (method === 'DELETE' && catMatch) {
        const target = decodeURIComponent(catMatch[1]);
        const reassignTo = str(url.searchParams.get('reassignTo'), 80);
        const curRes = await db.query(`SELECT * FROM formation_categories WHERE id::text=$1 OR slug=$1`, [target]);
        if (!curRes.rows.length) return json({ error: 'Catégorie introuvable' }, 404);
        const cur = curRes.rows[0];
        const cntRes = await db.query(`SELECT COUNT(*)::int AS count FROM formations WHERE category_slug=$1`, [cur.slug]);
        const cnt = Number(cntRes.rows[0]?.count || 0);
        if (cnt > 0) {
          if (reassignTo && reassignTo !== cur.slug) {
            const dest = await db.query(`SELECT slug FROM formation_categories WHERE slug=$1`, [reassignTo]);
            if (!dest.rows.length) return json({ error: 'La catégorie de destination est introuvable.' }, 400);
            await db.query(`UPDATE formations SET category_slug=$1, updated_at=NOW() WHERE category_slug=$2`, [reassignTo, cur.slug]);
          } else {
            return json({ error: `Impossible de supprimer cette catégorie car elle contient ${cnt} formation(s).`, formationCount: cnt }, 400);
          }
        }
        await db.query(`DELETE FROM formation_categories WHERE id=$1`, [cur.id]);
        return json({ success: true });
      }

      /* Orders */
      if (method === 'GET' && path === '/api/admin/orders') {
        const status = str(url.searchParams.get('status'), 40);
        const q = str(url.searchParams.get('q'), 120).toLowerCase();
        const conds: string[] = [];
        const params: unknown[] = [];
        if (VALID_ORDER_STATUSES.has(status)) {
          params.push(status);
          conds.push(`o.status = $${params.length}`);
        }
        if (q) {
          params.push(`%${q}%`);
          conds.push(`(LOWER(o.customer_name) LIKE $${params.length} OR LOWER(o.customer_email) LIKE $${params.length} OR LOWER(o.order_ref) LIKE $${params.length} OR o.customer_phone LIKE $${params.length})`);
        }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const r = await db.query(
          `SELECT o.*,
                  COALESCE(json_agg(json_build_object(
                    'id', oi.id, 'courseId', oi.course_id, 'courseSlug', oi.course_slug,
                    'courseTitleFr', oi.course_title_fr, 'courseTitleAr', oi.course_title_ar,
                    'historicalPriceDzd', oi.historical_price_dzd
                  )) FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
           FROM course_orders o LEFT JOIN course_order_items oi ON oi.order_id = o.id
           ${where} GROUP BY o.id ORDER BY o.created_at DESC`,
          params
        );
        return json({ orders: r.rows.map(mapOrderRow) });
      }

      const ordStatusMatch = path.match(/^\/api\/admin\/orders\/([^/]+)\/status$/);
      if (method === 'PATCH' && ordStatusMatch) {
        const id = decodeURIComponent(ordStatusMatch[1]);
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const status = str(bodyRes.data.status, 40);
        if (!UUID_RE.test(id) || !VALID_ORDER_STATUSES.has(status)) return json({ error: 'Valid order id and status required' }, 400);
        const txOut = await withTransaction(databaseUrl, async client => {
          const ordRes = await client.query(`SELECT * FROM course_orders WHERE id=$1 FOR UPDATE`, [id]);
          if (!ordRes.rows.length) return { status: 404, payload: { error: 'Order not found' } };
          const ord = ordRes.rows[0];
          const nowIso = new Date().toISOString();
          const hist = Array.isArray(ord.history) ? ord.history : [];
          if (status === 'approved') {
            const itemsRes = await client.query(`SELECT * FROM course_order_items WHERE order_id=$1`, [id]);
            if (ord.student_id) {
              for (const item of itemsRes.rows) {
                await client.query(
                  `INSERT INTO course_enrollments (id, student_id, course_id, status, starts_at, created_at, updated_at)
                   VALUES ($1,$2,$3,'active',NOW(),NOW(),NOW())
                   ON CONFLICT (student_id, course_id) DO UPDATE SET status='active', updated_at=NOW()`,
                  [randomId(), ord.student_id, item.course_id]
                );
              }
            }
            const upd = await client.query(
              `UPDATE course_orders SET status='approved', access_granted=TRUE, approved_by=$1, approved_at=NOW(), history=$2::jsonb, updated_at=NOW() WHERE id=$3 RETURNING *`,
              [auth.username, JSON.stringify([...hist, { status: 'approved', by: auth.username, at: nowIso }]), id]
            );
            return { status: 200, payload: { ok: true, order: upd.rows[0] } };
          }
          const upd = await client.query(
            `UPDATE course_orders SET status=$1, history=$2::jsonb, updated_at=NOW() WHERE id=$3 RETURNING *`,
            [status, JSON.stringify([...hist, { status, by: auth.username, at: nowIso }]), id]
          );
          return { status: 200, payload: { ok: true, order: upd.rows[0] } };
        });
        return json(txOut.payload, txOut.status);
      }

      /* Purchase Settings */
      if (method === 'GET' && path === '/api/admin/purchase-settings') {
        const r = await db.query(`SELECT * FROM course_purchase_settings WHERE id = 1`);
        if (!r.rows.length) return json({ error: 'Purchase settings not found' }, 404);
        return json(mapPurchaseSettings(r.rows[0]));
      }

      if (method === 'PATCH' && path === '/api/admin/purchase-settings') {
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const b = bodyRes.data;
        const curRes = await db.query(`SELECT * FROM course_purchase_settings WHERE id = 1`);
        if (!curRes.rows.length) return json({ error: 'Purchase settings not found' }, 404);
        const cur = curRes.rows[0];
        const upd = await db.query(
          `UPDATE course_purchase_settings SET
            single_price_dzd=$1, single_price_mode=$2, bundle_two_price_dzd=$3, bundle_two_compare_dzd=$4,
            baridimob_enabled=$5, cib_enabled=$6, confirmation_msg_fr=$7, confirmation_msg_ar=$8,
            support_phone=$9, support_whatsapp=$10, support_email=$11, updated_at=NOW()
           WHERE id=1 RETURNING *`,
          [
            b.singlePriceDzd !== undefined ? Math.max(0, Math.round(Number(b.singlePriceDzd) || 0)) : cur.single_price_dzd,
            b.singlePriceMode === 'course_price' ? 'course_price' : (b.singlePriceMode !== undefined ? 'offer_price' : cur.single_price_mode),
            b.bundleTwoPriceDzd !== undefined ? Math.max(0, Math.round(Number(b.bundleTwoPriceDzd) || 0)) : cur.bundle_two_price_dzd,
            b.bundleTwoCompareDzd !== undefined ? Math.max(0, Math.round(Number(b.bundleTwoCompareDzd) || 0)) : cur.bundle_two_compare_dzd,
            b.baridimobEnabled !== undefined ? Boolean(b.baridimobEnabled) : cur.baridimob_enabled,
            b.cibEnabled !== undefined ? Boolean(b.cibEnabled) : cur.cib_enabled,
            b.confirmationMsgFr !== undefined ? str(b.confirmationMsgFr, 1000) : cur.confirmation_msg_fr,
            b.confirmationMsgAr !== undefined ? str(b.confirmationMsgAr, 1000) : cur.confirmation_msg_ar,
            b.supportPhone !== undefined ? str(b.supportPhone, 60) : cur.support_phone,
            b.supportWhatsapp !== undefined ? str(b.supportWhatsapp, 60) : cur.support_whatsapp,
            b.supportEmail !== undefined ? str(b.supportEmail, 180) : cur.support_email
          ]
        );
        return json(mapPurchaseSettings(upd.rows[0]));
      }

      /* Courses (Admin List) */
      if (method === 'GET' && path === '/api/admin/courses') {
        const r = await db.query(`
          SELECT c.*,
            (SELECT COUNT(*)::int FROM course_lessons cl WHERE cl.course_id = c.id) AS lesson_count,
            (SELECT COUNT(*)::int FROM course_modules cm WHERE cm.course_id = c.id) AS module_count,
            (SELECT COUNT(*)::int FROM course_enrollments ce WHERE ce.course_id = c.id AND ce.status = 'active') AS active_enrollments
          FROM courses c ORDER BY c.sort_order ASC, c.created_at ASC
        `);
        return json({ courses: r.rows.map(mapCourseSummary) });
      }

      if (method === 'GET' && path === '/api/admin/notifications') {
        const r = await db.query(`SELECT * FROM notifications WHERE recipient_type='admin' ORDER BY created_at DESC LIMIT 50`);
        return json({ notifications: r.rows });
      }

      if (method === 'POST' && path === '/api/admin/notifications/read') {
        await db.query(`UPDATE notifications SET is_read=TRUE WHERE recipient_type='admin'`);
        return json({ ok: true });
      }

      if (method === 'GET' && path === '/api/admin/activity-logs') {
        const r = await db.query(`SELECT * FROM admin_activity_logs ORDER BY created_at DESC LIMIT 100`);
        return json({ logs: r.rows });
      }

      if (method === 'GET' && path === '/api/admin/storage/status') {
        const storageCfg = resolveNeonStorageConfig(env);
        const [imgStat, vidStat, attStat, prfStat, probe] = await Promise.all([
          db.query(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM(byte_size), 0)::bigint AS bytes FROM media_assets WHERE kind IN ('cover','thumbnail')`),
          db.query(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM(byte_size), 0)::bigint AS bytes FROM media_assets WHERE kind = 'video'`),
          db.query(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM(byte_size), 0)::bigint AS bytes FROM media_assets WHERE kind = 'attachment'`),
          db.query(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM(byte_size), 0)::bigint AS bytes FROM media_assets WHERE kind = 'proof'`),
          storageCfg.configured ? neonProbeBucket(storageCfg) : Promise.resolve({ reachable: false, status: 0, errorCode: 'MISSING_NEON_STORAGE_CONFIG' })
        ]);
        const missingEnvVars = [
          !storageCfg.endpoint ? 'AWS_ENDPOINT_URL_S3' : '',
          !storageCfg.bucket ? 'NEON_STORAGE_BUCKET' : '',
          !storageCfg.accessKeyId ? 'AWS_ACCESS_KEY_ID' : '',
          !storageCfg.secretAccessKey ? 'AWS_SECRET_ACCESS_KEY' : ''
        ].filter(Boolean);
        return json({
          provider: storageCfg.configured ? 'neon_object_storage' : 'unconfigured',
          driver: storageCfg.configured ? 's3' : 'none',
          neonStorageConfigured: storageCfg.configured,
          s3Configured: storageCfg.configured,
          bucketReachable: probe.reachable,
          bucketError: probe.errorCode,
          missingEnvVars,
          localDiskAvailable: false,
          runtime: 'cloudflare-pages',
          imagesCount: imgStat.rows[0].cnt,
          imagesBytes: Number(imgStat.rows[0].bytes),
          videosCount: vidStat.rows[0].cnt,
          videosBytes: Number(vidStat.rows[0].bytes),
          attachmentsCount: attStat.rows[0].cnt,
          attachmentsBytes: Number(attStat.rows[0].bytes),
          proofsCount: prfStat.rows[0].cnt,
          proofsBytes: Number(prfStat.rows[0].bytes),
          totalBytes: Number(imgStat.rows[0].bytes) + Number(vidStat.rows[0].bytes) + Number(attStat.rows[0].bytes) + Number(prfStat.rows[0].bytes)
        });
      }

      /* Media Library: List, Presign, Complete, Multipart, Patch, Delete */
      const mapMediaRow = (m: Record<string, any>) => ({
        id: m.id,
        kind: m.kind,
        driver: m.driver,
        storageKey: m.storage_key,
        originalFilename: m.original_filename || '',
        mimeType: m.mime_type || 'application/octet-stream',
        byteSize: Number(m.byte_size || 0),
        isPublic: Boolean(m.is_public),
        accessUrl: m.public_url && /^(\/|https?:\/\/)/.test(String(m.public_url)) ? String(m.public_url) : `/api/media/asset/${m.id}`,
        entityType: m.entity_type || '',
        entityId: m.entity_id || '',
        titleFr: m.title_fr || '',
        titleAr: m.title_ar || '',
        createdBy: m.created_by || '',
        replacedById: m.replaced_by_id || null,
        createdAt: m.created_at instanceof Date ? m.created_at.toISOString() : String(m.created_at || ''),
        updatedAt: m.updated_at instanceof Date ? m.updated_at.toISOString() : (m.updated_at ? String(m.updated_at) : '')
      });

      if (method === 'GET' && path === '/api/admin/media') {
        const kind = str(url.searchParams.get('kind'), 30);
        const entityType = str(url.searchParams.get('entityType'), 40);
        const q = str(url.searchParams.get('q'), 120).toLowerCase();
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 100) || 100));
        const conds: string[] = [];
        const params: unknown[] = [];
        if (kind === 'image') conds.push(`kind IN ('cover','thumbnail')`);
        else if (['cover', 'thumbnail', 'attachment', 'video', 'proof'].includes(kind)) {
          params.push(kind);
          conds.push(`kind = $${params.length}`);
        }
        if (entityType) {
          params.push(entityType);
          conds.push(`entity_type = $${params.length}`);
        }
        if (q) {
          params.push(`%${q}%`);
          conds.push(`(LOWER(original_filename) LIKE $${params.length} OR LOWER(COALESCE(title_fr,'')) LIKE $${params.length} OR LOWER(COALESCE(title_ar,'')) LIKE $${params.length})`);
        }
        params.push(limit);
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const r = await db.query(`SELECT * FROM media_assets ${where} ORDER BY created_at DESC LIMIT $${params.length}`, params);
        return json({ success: true, items: r.rows.map(mapMediaRow) });
      }

      if (method === 'POST' && path === '/api/admin/media/presign') {
        const storageCfg = resolveNeonStorageConfig(env);
        if (!storageCfg.configured) {
          return json({
            error: 'Neon Object Storage is not configured',
            code: 'NEON_STORAGE_UNCONFIGURED',
            missingEnvVars: [
              !storageCfg.endpoint ? 'AWS_ENDPOINT_URL_S3' : '',
              !storageCfg.bucket ? 'NEON_STORAGE_BUCKET' : '',
              !storageCfg.accessKeyId ? 'AWS_ACCESS_KEY_ID' : '',
              !storageCfg.secretAccessKey ? 'AWS_SECRET_ACCESS_KEY' : ''
            ].filter(Boolean)
          }, 503);
        }
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const b = bodyRes.data;
        const check = validateUploadMeta(str(b.kind, 30), str(b.mimeType, 120), Number(b.byteSize || 0));
        if (!check.ok) return json({ error: check.error }, 400);
        const mediaId = randomId();
        const storageKey = buildNeonObjectKey(check.kind, mediaId, check.ext);
        const uploadUrl = presignNeonPutUrl(storageCfg, storageKey, 900);
        return json({
          ok: true, mediaId, kind: check.kind, mimeType: check.mime, storageKey, uploadUrl,
          accessUrl: `/api/media/asset/${mediaId}`, expiresIn: 900, method: 'PUT',
          requiredHeaders: { 'Content-Type': check.mime }
        });
      }

      if (method === 'POST' && path === '/api/admin/media/complete') {
        const storageCfg = resolveNeonStorageConfig(env);
        if (!storageCfg.configured) return json({ error: 'Neon Object Storage is not configured', code: 'NEON_STORAGE_UNCONFIGURED' }, 503);
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const b = bodyRes.data;
        const mediaId = str(b.mediaId, 80);
        const storageKey = str(b.storageKey, 500);
        const replaceMediaId = str(b.replaceMediaId, 80);
        const check = validateUploadMeta(str(b.kind, 30), str(b.mimeType, 120), Number(b.byteSize || 0));
        if (!UUID_RE.test(mediaId) || !isValidStorageKey(storageKey) || !check.ok) {
          return json({ error: check.ok ? 'Invalid media identifier or key' : check.error }, 400);
        }
        const head = await neonHeadObject(storageCfg, storageKey);
        if (!head.exists) return json({ error: 'Uploaded file was not found in Neon Object Storage. Please retry.' }, 400);
        const isPublic = b.isPublic !== undefined ? Boolean(b.isPublic) : (check.kind === 'cover' || check.kind === 'thumbnail');
        const accessUrl = `/api/media/asset/${mediaId}`;
        const originalFilename = sanitizeUploadFilename(b.originalFilename || 'file');
        const realSize = head.contentLength > 0 ? head.contentLength : Number(b.byteSize || 0);
        const ins = await db.query(
          `INSERT INTO media_assets (
            id, kind, driver, storage_key, original_filename, mime_type, byte_size,
            is_public, public_url, created_by, entity_type, entity_id, title_fr, title_ar
          ) VALUES ($1,$2,'s3',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
          [mediaId, check.kind, storageKey, originalFilename, check.mime, realSize, isPublic, accessUrl, auth.username, str(b.entityType, 40), str(b.entityId, 120), str(b.titleFr, 240), str(b.titleAr, 240)]
        );
        if (replaceMediaId && UUID_RE.test(replaceMediaId) && replaceMediaId !== mediaId) {
          const oldRes = await db.query(`SELECT * FROM media_assets WHERE id = $1`, [replaceMediaId]);
          if (oldRes.rows.length) {
            const old = oldRes.rows[0];
            const oldUrl = `/api/media/asset/${old.id}`;
            await db.query(`UPDATE formations SET img = $1, updated_at = NOW() WHERE img = $2`, [accessUrl, oldUrl]);
            await db.query(`UPDATE courses SET cover_url = $1, updated_at = NOW() WHERE cover_url = $2`, [accessUrl, oldUrl]);
            await db.query(`UPDATE course_lessons SET video_url = $1 WHERE video_url = $2`, [accessUrl, oldUrl]);
            await db.query(`UPDATE lesson_video_parts SET media_id = $1, updated_at = NOW() WHERE media_id = $2`, [mediaId, old.id]);
            await db.query(`UPDATE media_assets SET replaced_by_id = $1, updated_at = NOW() WHERE id = $2`, [mediaId, old.id]);
            if (old.driver === 's3') await neonDeleteObject(storageCfg, old.storage_key);
            await db.query(`DELETE FROM media_assets WHERE id = $1`, [old.id]);
            await logAdminActivity(db, auth.username, 'replace_media', 'media_asset', mediaId, `Replaced ${old.original_filename}`);
          }
        } else {
          await logAdminActivity(db, auth.username, 'upload_media', 'media_asset', mediaId, originalFilename);
        }
        return json({ success: true, item: mapMediaRow(ins.rows[0]), url: accessUrl, mediaId }, 201);
      }

      if (method === 'POST' && path === '/api/admin/media/multipart/init') {
        const storageCfg = resolveNeonStorageConfig(env);
        if (!storageCfg.configured) return json({ error: 'Neon Object Storage is not configured', code: 'NEON_STORAGE_UNCONFIGURED' }, 503);
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const b = bodyRes.data;
        const check = validateUploadMeta(str(b.kind, 30), str(b.mimeType, 120), Number(b.byteSize || 0));
        if (!check.ok) return json({ error: check.error }, 400);
        const mediaId = randomId();
        const storageKey = buildNeonObjectKey(check.kind, mediaId, check.ext);
        const init = await neonCreateMultipartUpload(storageCfg, storageKey, check.mime);
        if (!init.ok) return json({ error: init.error }, 502);
        const chunkSize = Math.max(5 * 1024 * 1024, Math.min(20 * 1024 * 1024, Number(b.chunkSize || 5 * 1024 * 1024)));
        return json({
          ok: true, mediaId, storageKey, uploadId: init.uploadId, kind: check.kind, mimeType: check.mime,
          chunkSize, totalParts: Math.ceil(Number(b.byteSize) / chunkSize)
        }, 201);
      }

      if (method === 'POST' && path === '/api/admin/media/multipart/sign-part') {
        const storageCfg = resolveNeonStorageConfig(env);
        if (!storageCfg.configured) return json({ error: 'Neon Object Storage is not configured', code: 'NEON_STORAGE_UNCONFIGURED' }, 503);
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const storageKey = str(bodyRes.data.storageKey, 500);
        const uploadId = str(bodyRes.data.uploadId, 300);
        const partNumber = Math.floor(Number(bodyRes.data.partNumber || 0));
        if (!isValidStorageKey(storageKey) || !uploadId || partNumber < 1 || partNumber > 10000) {
          return json({ error: 'Invalid multipart parameters' }, 400);
        }
        return json({ ok: true, partNumber, uploadUrl: neonPresignUploadPartUrl(storageCfg, storageKey, uploadId, partNumber, 3600) });
      }

      if (method === 'POST' && path === '/api/admin/media/multipart/complete') {
        const storageCfg = resolveNeonStorageConfig(env);
        if (!storageCfg.configured) return json({ error: 'Neon Object Storage is not configured', code: 'NEON_STORAGE_UNCONFIGURED' }, 503);
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const b = bodyRes.data;
        const mediaId = str(b.mediaId, 80);
        const storageKey = str(b.storageKey, 500);
        const uploadId = str(b.uploadId, 300);
        const replaceMediaId = str(b.replaceMediaId, 80);
        const parts = Array.isArray(b.parts)
          ? b.parts.map((p: any) => ({ partNumber: Math.floor(Number(p?.partNumber || 0)), etag: str(p?.etag, 120) })).filter((p: any) => p.partNumber >= 1 && p.etag)
          : [];
        const check = validateUploadMeta(str(b.kind, 30), str(b.mimeType, 120), Number(b.byteSize || 0));
        if (!UUID_RE.test(mediaId) || !isValidStorageKey(storageKey) || !uploadId || !parts.length || !check.ok) {
          return json({ error: 'Invalid multipart completion payload' }, 400);
        }
        const comp = await neonCompleteMultipartUpload(storageCfg, storageKey, uploadId, parts);
        if (!comp.ok) return json({ error: `Failed to assemble multipart upload (HTTP ${comp.status})` }, 502);
        const head = await neonHeadObject(storageCfg, storageKey);
        if (!head.exists) return json({ error: 'Assembled object missing from Neon Object Storage' }, 502);
        const isPublic = b.isPublic !== undefined ? Boolean(b.isPublic) : (check.kind === 'cover' || check.kind === 'thumbnail');
        const accessUrl = `/api/media/asset/${mediaId}`;
        const originalFilename = sanitizeUploadFilename(b.originalFilename || 'video.mp4');
        const ins = await db.query(
          `INSERT INTO media_assets (
            id, kind, driver, storage_key, original_filename, mime_type, byte_size,
            is_public, public_url, created_by, entity_type, entity_id, title_fr, title_ar
          ) VALUES ($1,$2,'s3',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
          [mediaId, check.kind, storageKey, originalFilename, check.mime, head.contentLength || Number(b.byteSize), isPublic, accessUrl, auth.username, str(b.entityType, 40), str(b.entityId, 120), str(b.titleFr, 240), str(b.titleAr, 240)]
        );
        if (replaceMediaId && UUID_RE.test(replaceMediaId) && replaceMediaId !== mediaId) {
          const oldRes = await db.query(`SELECT * FROM media_assets WHERE id = $1`, [replaceMediaId]);
          if (oldRes.rows.length) {
            const old = oldRes.rows[0];
            const oldUrl = `/api/media/asset/${old.id}`;
            await db.query(`UPDATE formations SET img = $1, updated_at = NOW() WHERE img = $2`, [accessUrl, oldUrl]);
            await db.query(`UPDATE courses SET cover_url = $1, updated_at = NOW() WHERE cover_url = $2`, [accessUrl, oldUrl]);
            await db.query(`UPDATE course_lessons SET video_url = $1 WHERE video_url = $2`, [accessUrl, oldUrl]);
            await db.query(`UPDATE lesson_video_parts SET media_id = $1, updated_at = NOW() WHERE media_id = $2`, [mediaId, old.id]);
            await db.query(`UPDATE media_assets SET replaced_by_id = $1, updated_at = NOW() WHERE id = $2`, [mediaId, old.id]);
            if (old.driver === 's3') await neonDeleteObject(storageCfg, old.storage_key);
            await db.query(`DELETE FROM media_assets WHERE id = $1`, [old.id]);
          }
        }
        await logAdminActivity(db, auth.username, 'upload_media_multipart', 'media_asset', mediaId, originalFilename);
        return json({ success: true, item: mapMediaRow(ins.rows[0]), url: accessUrl, mediaId }, 201);
      }

      if (method === 'POST' && path === '/api/admin/media/multipart/abort') {
        const storageCfg = resolveNeonStorageConfig(env);
        if (storageCfg.configured) {
          const bodyRes = await parseBody();
          if (bodyRes.ok) {
            const storageKey = str(bodyRes.data.storageKey, 500);
            const uploadId = str(bodyRes.data.uploadId, 300);
            if (isValidStorageKey(storageKey) && uploadId) {
              await neonAbortMultipartUpload(storageCfg, storageKey, uploadId).catch(() => {});
            }
          }
        }
        return json({ ok: true });
      }

      const mediaItemAdminMatch = path.match(/^\/api\/admin\/media\/([^/]+)$/);
      if (method === 'PATCH' && mediaItemAdminMatch) {
        const mediaId = decodeURIComponent(mediaItemAdminMatch[1]);
        if (!UUID_RE.test(mediaId)) return json({ error: 'Invalid media id' }, 400);
        const bodyRes = await parseBody();
        if (!bodyRes.ok) return bodyRes.response;
        const b = bodyRes.data;
        const curRes = await db.query(`SELECT * FROM media_assets WHERE id = $1`, [mediaId]);
        if (!curRes.rows.length) return json({ error: 'Media asset not found' }, 404);
        const cur = curRes.rows[0];
        const upd = await db.query(
          `UPDATE media_assets SET title_fr=$1, title_ar=$2, entity_type=$3, entity_id=$4, is_public=$5, updated_at=NOW()
           WHERE id=$6 RETURNING *`,
          [
            b.titleFr !== undefined ? str(b.titleFr, 240) : (cur.title_fr || ''),
            b.titleAr !== undefined ? str(b.titleAr, 240) : (cur.title_ar || ''),
            b.entityType !== undefined ? str(b.entityType, 40) : (cur.entity_type || ''),
            b.entityId !== undefined ? str(b.entityId, 120) : (cur.entity_id || ''),
            b.isPublic !== undefined ? Boolean(b.isPublic) : Boolean(cur.is_public),
            mediaId
          ]
        );
        return json({ success: true, item: mapMediaRow(upd.rows[0]) });
      }

      if (method === 'DELETE' && mediaItemAdminMatch) {
        const mediaId = decodeURIComponent(mediaItemAdminMatch[1]);
        if (!UUID_RE.test(mediaId)) return json({ error: 'Invalid media id' }, 400);
        const mRes = await db.query(`SELECT * FROM media_assets WHERE id = $1`, [mediaId]);
        if (!mRes.rows.length) return json({ error: 'Media asset not found' }, 404);
        const m = mRes.rows[0];
        if (m.driver === 's3') {
          const storageCfg = resolveNeonStorageConfig(env);
          if (storageCfg.configured) {
            await neonDeleteObject(storageCfg, m.storage_key);
          }
        }
        await db.query(`DELETE FROM media_assets WHERE id = $1`, [mediaId]);
        await logAdminActivity(db, auth.username, 'delete_media', 'media_asset', mediaId, m.original_filename);
        return json({ ok: true, mediaId });
      }

      if (path.startsWith('/api/admin/uploads')) {
        return json({
          error: 'Utilisez les endpoints directs Neon Object Storage (/api/admin/media/presign ou /api/admin/media/multipart/init) sur Cloudflare Pages.',
          code: 'USE_NEON_OBJECT_STORAGE'
        }, 501);
      }
    }

    /* ========================================================================
       PERMANENT MEDIA ASSET ROUTE (/api/media/asset/:mediaId) — Neon Object Storage
       ======================================================================== */
    const assetMatch = path.match(/^\/api\/media\/asset\/([^/]+)$/);
    if (method === 'GET' && assetMatch) {
      const mediaId = decodeURIComponent(assetMatch[1]);
      if (!UUID_RE.test(mediaId)) return json({ error: 'Invalid media ID' }, 400);
      const r = await db.query(`SELECT * FROM media_assets WHERE id = $1`, [mediaId]);
      if (!r.rows.length) return json({ error: 'Media not found' }, 404);
      const asset = r.rows[0];
      const isPublicImage = Boolean(asset.is_public) && (asset.kind === 'cover' || asset.kind === 'thumbnail');

      if (!isPublicImage) {
        let authorized = false;
        const { token: adminTok } = extractAdminToken(req);
        if (adminTok.length >= 32) {
          const aRes = await db.query(`SELECT username FROM admin_sessions WHERE token_hash = $1 AND expires_at > NOW()`, [hashToken(adminTok)]);
          if (aRes.rows.length) authorized = true;
        }
        if (!authorized && asset.kind === 'proof') {
          const stu = await getOptionalStudent(req, db);
          if (stu) {
            const own = await db.query(`SELECT id FROM course_orders WHERE proof_media_id = $1 AND student_id = $2 LIMIT 1`, [mediaId, stu.id]);
            if (own.rows.length) authorized = true;
          }
        } else if (!authorized && asset.kind === 'video') {
          const stu = await getOptionalStudent(req, db);
          const partRes = await db.query(
            `SELECT l.is_free_preview, l.is_hidden, m.is_hidden AS module_hidden, c.is_published, c.id AS course_id
             FROM lesson_video_parts p
             JOIN course_lessons l ON l.id = p.lesson_id
             JOIN course_modules m ON m.id = l.module_id
             JOIN courses c ON c.id = l.course_id
             WHERE p.media_id = $1 LIMIT 1`,
            [mediaId]
          );
          if (partRes.rows.length) {
            const pr = partRes.rows[0];
            if (pr.is_published && !pr.is_hidden && !pr.module_hidden) {
              if (pr.is_free_preview) authorized = true;
              else if (stu) {
                const enRes = await db.query(
                  `SELECT status, starts_at, expires_at FROM course_enrollments WHERE student_id = $1 AND course_id = $2 AND status = 'active' LIMIT 1`,
                  [stu.id, pr.course_id]
                );
                if (enRes.rows.length) {
                  const en = enRes.rows[0];
                  const now = Date.now();
                  if ((!en.starts_at || new Date(en.starts_at).getTime() <= now) && (!en.expires_at || new Date(en.expires_at).getTime() > now)) {
                    authorized = true;
                  }
                }
              }
            }
          }
        }
        if (!authorized) return json({ error: 'Access denied', code: 'MEDIA_ACCESS_DENIED' }, 403);
      }

      if (asset.driver === 's3') {
        const storageCfg = resolveNeonStorageConfig(env);
        if (!storageCfg.configured) return json({ error: 'Neon Object Storage is not configured', code: 'NEON_STORAGE_UNCONFIGURED' }, 503);
        const disp = asset.kind === 'attachment' && asset.original_filename
          ? `inline; filename="${sanitizeUploadFilename(asset.original_filename).replace(/"/g, '')}"`
          : undefined;
        const signed = presignNeonGetUrl(storageCfg, asset.storage_key, isPublicImage ? 3600 : 900, disp);
        return new Response(null, {
          status: 302,
          headers: {
            Location: signed,
            'Cache-Control': isPublicImage ? 'public, max-age=300' : 'private, no-store'
          }
        });
      }
      return json({
        error: 'Ce fichier historique est sur le disque local Node.js. Re-téléversez-le dans Neon Object Storage.',
        code: 'LEGACY_LOCAL_FILE'
      }, 501);
    }

    /* ========================================================================
       MEDIA STREAM / ATTACHMENT / PROOF (authorized Neon Object Storage redirect)
       ======================================================================== */
    const mediaMatch = path.match(/^\/api\/media\/(stream|attachment|proof)\/([^/]+)$/);
    if (method === 'GET' && mediaMatch) {
      const kind = mediaMatch[1];
      const mediaId = decodeURIComponent(mediaMatch[2]);
      if (!UUID_RE.test(mediaId)) return json({ error: 'Invalid media ID' }, 400);

      let authorized = false;
      const { token: adminTok } = extractAdminToken(req);
      if (adminTok.length >= 32) {
        const aRes = await db.query(
          `SELECT username FROM admin_sessions WHERE token_hash = $1 AND expires_at > NOW()`,
          [hashToken(adminTok)]
        );
        if (aRes.rows.length) authorized = true;
      }

      if (!authorized && kind === 'proof') {
        const stu = await getOptionalStudent(req, db);
        if (stu) {
          const own = await db.query(
            `SELECT id FROM course_orders WHERE proof_media_id = $1 AND student_id = $2 LIMIT 1`,
            [mediaId, stu.id]
          );
          if (own.rows.length) authorized = true;
        }
      } else if (!authorized && kind === 'stream') {
        const stu = await getOptionalStudent(req, db);
        const partRes = await db.query(
          `SELECT l.is_free_preview, l.is_hidden, m.is_hidden AS module_hidden, c.is_published, c.id AS course_id
           FROM lesson_video_parts p
           JOIN course_lessons l ON l.id = p.lesson_id
           JOIN course_modules m ON m.id = l.module_id
           JOIN courses c ON c.id = l.course_id
           WHERE p.media_id = $1 LIMIT 1`,
          [mediaId]
        );
        if (partRes.rows.length) {
          const pr = partRes.rows[0];
          if (pr.is_published && !pr.is_hidden && !pr.module_hidden) {
            if (pr.is_free_preview) {
              authorized = true;
            } else if (stu) {
              const enRes = await db.query(
                `SELECT status, starts_at, expires_at FROM course_enrollments WHERE student_id = $1 AND course_id = $2 AND status = 'active' LIMIT 1`,
                [stu.id, pr.course_id]
              );
              if (enRes.rows.length) {
                const en = enRes.rows[0];
                const now = Date.now();
                if ((!en.starts_at || new Date(en.starts_at).getTime() <= now) && (!en.expires_at || new Date(en.expires_at).getTime() > now)) {
                  authorized = true;
                }
              }
            }
          }
        }
      }

      if (!authorized) {
        return json({ error: 'Access denied', code: 'MEDIA_ACCESS_DENIED' }, 403);
      }

      const expectedKind = kind === 'stream' ? 'video' : kind;
      const r = await db.query(`SELECT driver, storage_key FROM media_assets WHERE id = $1 AND kind = $2`, [mediaId, expectedKind]);
      if (!r.rows.length) return json({ error: 'Media not found' }, 404);
      const asset = r.rows[0];
      const storageCfg = resolveNeonStorageConfig(env);
      if (asset.driver === 's3' && storageCfg.configured) {
        return Response.redirect(presignNeonGetUrl(storageCfg, asset.storage_key, kind === 'proof' ? 300 : 900), 302);
      }
      return json({
        error: 'Ce fichier n\'est pas disponible dans Neon Object Storage.',
        code: 'NEON_STORAGE_UNAVAILABLE'
      }, 501);
    }

    return json({ error: 'API endpoint not found on Cloudflare Pages runtime', code: 'NOT_FOUND', path }, 404);
  } catch (err: any) {
    console.error('[CF Pages API] Error:', err?.code || err?.name || 'ERR', path);
    if (err?.code === 'ECONNREFUSED' || err?.code === 'ENOTFOUND' || err?.code === '28P01') {
      return unavailableDbResponse(err.code);
    }
    return json({ error: 'Internal server error', code: 'SERVER_ERROR' }, 500);
  }
}
