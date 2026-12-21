import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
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
} from './shared/neonStorage.js';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isProd = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 3000;

/* ----------------------------------------------------------------------------
   Server-Side Environment Config (NEVER exposed to browser)
   ---------------------------------------------------------------------------- */
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const ENV_ADMIN_USER = (process.env.ADMIN_USERNAME || 'admin').trim() || 'admin';
const ENV_ADMIN_PASS = process.env.ADMIN_PASSWORD || '';
const RESEND_API_KEY = (process.env.RESEND_API_KEY || '').trim();
const RESEND_FROM_EMAIL = (process.env.RESEND_FROM_EMAIL || 'Rochd Pro <onboarding@resend.dev>').trim();
const APP_URL_ENV = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
const MEDIA_SIGNING_SECRET = (process.env.MEDIA_SIGNING_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');

const neonStorageCfg = resolveNeonStorageConfig(process.env);
const S3_ENDPOINT = neonStorageCfg.endpoint;
const S3_REGION = neonStorageCfg.region;
const S3_BUCKET = neonStorageCfg.bucket;
const S3_ACCESS_KEY_ID = neonStorageCfg.accessKeyId;
const S3_SECRET_ACCESS_KEY = neonStorageCfg.secretAccessKey;

const PRIVATE_STORAGE_DIR = path.resolve(__dirname, 'storage', 'private');
const PRIVATE_VIDEOS_DIR = path.join(PRIVATE_STORAGE_DIR, 'videos');
const PRIVATE_ATTACH_DIR = path.join(PRIVATE_STORAGE_DIR, 'attachments');
const PRIVATE_PROOFS_DIR = path.join(PRIVATE_STORAGE_DIR, 'proofs');
const PRIVATE_TMP_DIR = path.join(PRIVATE_STORAGE_DIR, 'tmp');
const PUBLIC_UPLOADS_DIR = path.resolve(__dirname, 'public', 'uploads');
const PUBLIC_COVERS_DIR = path.join(PUBLIC_UPLOADS_DIR, 'covers');
const PUBLIC_THUMBS_DIR = path.join(PUBLIC_UPLOADS_DIR, 'thumbs');

function ensureStorageDirs(): void {
  for (const d of [
    PRIVATE_STORAGE_DIR, PRIVATE_VIDEOS_DIR, PRIVATE_ATTACH_DIR, PRIVATE_PROOFS_DIR,
    PRIVATE_TMP_DIR, PUBLIC_UPLOADS_DIR, PUBLIC_COVERS_DIR, PUBLIC_THUMBS_DIR
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

async function seedPurchaseSettingsAndCategoriesAndMigrateParts(): Promise<void> {
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO course_purchase_settings (
        id, currency, single_price_dzd, single_price_mode, bundle_two_price_dzd, bundle_two_compare_dzd,
        greeting_template_fr, greeting_template_ar,
        option1_title_fr, option1_title_ar, option1_desc_fr, option1_desc_ar,
        option2_title_fr, option2_title_ar, option2_desc_fr, option2_desc_ar,
        future_offers,
        baridimob_enabled, baridimob_account_info, baridimob_instructions_fr, baridimob_instructions_ar,
        cib_enabled, cib_account_info, cib_instructions_fr, cib_instructions_ar,
        proof_upload_enabled,
        confirmation_msg_fr, confirmation_msg_ar,
        support_phone, support_whatsapp, support_email
      ) VALUES (
        1, 'DZD', 39000, 'offer_price', 59000, 78000,
        $1, $2,
        $3, $4, $5, $6,
        $7, $8, $9, $10,
        '[]'::jsonb,
        TRUE, '', $11, $12,
        TRUE, '', $13, $14,
        TRUE,
        $15, $16,
        '', '', ''
      ) ON CONFLICT (id) DO NOTHING`,
      [
        'Bonjour {name}, nous vous proposons 2 façons d’accéder à nos formations.',
        'مرحباً {name}، نقترح عليك طريقتين للوصول إلى دوراتنا التكوينية.',
        'Option 1 — Acheter une (1) formation agréée',
        'الخيار 1 — شراء دورة تدريبية معتمدة واحدة (1)',
        'Payez uniquement pour la formation qui vous intéresse.',
        'ادفع فقط مقابل الدورة التدريبية التي تهمك.',
        'Option 2 — Acheter deux (2) formations agréées de votre choix à tarif réduit',
        'الخيار 2 — شراء دورتين تدريبيتين معتمدتين (2) من اختيارك بسعر مخفض',
        'Accès complet à 2 formations au choix pendant 6 mois.',
        'وصول كامل إلى دورتين من اختيارك بسعر تفضيلي.',
        'Virement via BaridiMob ou CCP (les coordonnées et instructions vous seront communiquées par notre équipe).',
        'تحويل عبر بريدي موب أو حساب CCP (سيتم تزويدك بالبيانات والتعليمات من طرف فريقنا).',
        'Paiement par carte CIB ou Edahabia (les instructions vous seront communiquées par notre équipe).',
        'الدفع عبر بطاقة الذهبية أو CIB (سيتم تزويدك بالتعليمات والتفاصيل من طرف فريقنا).',
        'Merci pour votre confiance ! Votre demande a bien été reçue. Notre équipe vous contactera dans les plus brefs délais pour confirmer votre inscription et vous communiquer les détails du paiement.',
        'شكراً لثقتك بنا! تم استلام طلبك بنجاح. سيتواصل معك فريقنا في أقرب وقت لتأكيد تسجيلك وتزويدك بتفاصيل الدفع.'
      ]
    );

    await pool.query(
      `UPDATE course_purchase_settings
       SET confirmation_msg_fr = $1, confirmation_msg_ar = $2,
           baridimob_instructions_fr = $3, baridimob_instructions_ar = $4,
           cib_instructions_fr = $5, cib_instructions_ar = $6
       WHERE id = 1`,
      [
        'Merci pour votre confiance ! Votre demande a bien été reçue. Notre équipe vous contactera dans les plus brefs délais pour confirmer votre inscription et vous communiquer les détails du paiement.',
        'شكراً لثقتك بنا! تم استلام طلبك بنجاح. سيتواصل معك فريقنا في أقرب وقت لتأكيد تسجيلك وتزويدك بتفاصيل الدفع.',
        'Virement via BaridiMob ou CCP (les coordonnées et instructions vous seront communiquées par notre équipe).',
        'تحويل عبر بريدي موب أو حساب CCP (سيتم تزويدك بالبيانات والتعليمات من طرف فريقنا).',
        'Paiement par carte CIB ou Edahabia (les instructions vous seront communiquées par notre équipe).',
        'الدفع عبر بطاقة الذهبية أو CIB (سيتم تزويدك بالتعليمات والتفاصيل من طرف فريقنا).'
      ]
    );

    const defaultCats = [
      { fr: 'Web & WordPress', ar: 'الويب و WordPress', order: 1 },
      { fr: 'Marketing Digital', ar: 'التسويق الرقمي', order: 2 }
    ];
    for (const cat of defaultCats) {
      await pool.query(
        `INSERT INTO course_categories (id, name_fr, name_ar, sort_order)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (name_fr) DO NOTHING`,
        [crypto.randomUUID(), cat.fr, cat.ar, cat.order]
      );
    }

    const existingCats = await pool.query(`SELECT DISTINCT category FROM courses WHERE TRIM(category) <> ''`);
    for (const row of existingCats.rows) {
      await pool.query(
        `INSERT INTO course_categories (id, name_fr, name_ar, sort_order)
         VALUES ($1, $2, $3, 10)
         ON CONFLICT (name_fr) DO NOTHING`,
        [crypto.randomUUID(), str(row.category, 80), str(row.category, 80)]
      );
    }

    /* Non-destructive migration: copy legacy lesson.video_url into lesson_video_parts Partie 1 if lesson has no parts yet */
    const legacyLessons = await pool.query(`
      SELECT l.id, l.course_id, l.video_url
      FROM course_lessons l
      WHERE TRIM(COALESCE(l.video_url, '')) <> ''
        AND NOT EXISTS (SELECT 1 FROM lesson_video_parts p WHERE p.lesson_id = l.id)
    `);
    for (const l of legacyLessons.rows) {
      await pool.query(
        `INSERT INTO lesson_video_parts (
          id, lesson_id, course_id, title_fr, title_ar, source_type, external_url, sort_order
        ) VALUES ($1,$2,$3,'Partie 1','الجزء 1','url',$4,1)`,
        [crypto.randomUUID(), l.id, l.course_id, l.video_url.trim()]
      );
    }
  } catch (err) {
    console.error('[DB] LMS seed/migration error:', err instanceof Error ? err.message : err);
  }
}

async function seedFormationsAndCategories(): Promise<void> {
  if (!pool) return;
  try {
    const defaultCategories = [
      { slug: 'tech', nameFr: 'Tech & IA', nameAr: 'تطوير وذكاء اصطناعي', sortOrder: 1 },
      { slug: 'design', nameFr: 'Design & Bureautique', nameAr: 'تصميم ومكتبية', sortOrder: 2 },
      { slug: 'data', nameFr: 'Data & Finance', nameAr: 'بيانات ومالية', sortOrder: 3 },
      { slug: 'metiers', nameFr: 'Gestion & Métiers', nameAr: 'تسيير ومهن', sortOrder: 4 }
    ];

    for (const cat of defaultCategories) {
      await pool.query(
        `INSERT INTO formation_categories (id, slug, name_fr, name_ar, sort_order)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (slug) DO NOTHING`,
        [crypto.randomUUID(), cat.slug, cat.nameFr, cat.nameAr, cat.sortOrder]
      );
    }

    const countRes = await pool.query(`SELECT COUNT(*)::int AS count FROM formations`);
    if (countRes.rows[0]?.count > 0) {
      return;
    }

    const defaultFormations = [
      {
        slug: 'dev-web',
        cat: 'tech',
        nameFr: 'Développement Web',
        nameAr: 'تطوير الويب',
        tools: 'HTML · CSS · JavaScript',
        img: '/assets/aistudio/imgi_33_WhatsApp-Image-2026-01-08-at-07.12.43-rhce69blkfummvkafv02fhmhzl1vgd9rnuy7b6nlc4_2ae09a0a.jpeg',
        descFr: 'Concevez et mettez en ligne des sites et applications web modernes avec des projets pratiques de bout en bout.',
        descAr: 'صمّم وطوّر مواقع وتطبيقات ويب حديثة من خلال مشاريع تطبيقية متكاملة.',
        ptsFr: ['Structuration HTML5 et mise en page CSS3 responsive', 'Interactions dynamiques avec JavaScript', 'Bonnes pratiques et mise en ligne de projets'],
        ptsAr: ['بناء صفحات HTML5 وتصميم متجاوب بـ CSS3', 'تفاعلات ديناميكية باستخدام JavaScript', 'مشاريع عملية ونشر المواقع'],
        price: 39000,
        duration: '3 mois · 60h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'wordpress',
        cat: 'tech',
        nameFr: 'Création de site web avec WordPress',
        nameAr: 'إنشاء المواقع بواسطة WordPress',
        tools: 'WordPress · SEO · E-commerce · Plugins',
        img: '/assets/aistudio/imgi_35_WhatsApp-Image-2026-01-02-at-08.49.47-2-2-rh21acwe9zjjj6j0lb0x6ypj6tqzepbe1pxsyqemys_e1f0f4da.jpeg',
        descFr: 'Créez des sites vitrines et boutiques e-commerce professionnelles sur WordPress, du choix des plugins au référencement SEO.',
        descAr: 'أنشئ مواقع احترافية ومتاجر إلكترونية عبر WordPress مع تهيئة الإضافات وتحسين محركات البحث SEO.',
        ptsFr: ['Installation, hébergement et configuration des plugins essentiels', 'Création de sites vitrines et boutiques e-commerce', 'Optimisation SEO de base et gestion autonome'],
        ptsAr: ['التثبيت وإعداد الإضافات الأساسية والاستضافة', 'تصميم مواقع العرض والمتاجر الإلكترونية', 'تحسين محركات البحث SEO وإدارة الموقع باستقلالية'],
        price: 39000,
        duration: '2 mois · 40h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'marketing',
        cat: 'design',
        nameFr: 'Marketing Digital',
        nameAr: 'التسويق الرقمي',
        tools: 'SEO · SEA · Sponsoring / Meta Ads',
        img: '/assets/aistudio/imgi_36_WhatsApp-Image-2026-01-08-at-08.01.21-rhcf1uob9z3kv1o7yimn8im8rtc064ozc8bpzzt878_7622c0be.jpeg',
        descFr: 'Maîtrisez la stratégie de contenu, le référencement SEO/SEA et le sponsoring Meta Ads pour développer votre visibilité.',
        descAr: 'تحكّم في استراتيجيات المحتوى وSEO/SEA وإعلانات Meta Ads الممولة لتنمية حضورك الرقمي.',
        ptsFr: ['Stratégie éditoriale et animation des réseaux sociaux', 'Bases du référencement naturel (SEO) et payant (SEA)', 'Campagnes de sponsoring Meta Ads et analyse des résultats'],
        ptsAr: ['استراتيجية المحتوى وإدارة منصات التواصل', 'أساسيات SEO وSEA', 'إدارة حملات Meta Ads الممولة وتحليل النتائج'],
        price: 39000,
        duration: '2 mois · 40h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'ia-python',
        cat: 'tech',
        nameFr: 'Intelligence Artificielle avec Python',
        nameAr: 'الذكاء الاصطناعي بـ Python',
        tools: 'Python · Données · IA appliquée',
        img: '/assets/aistudio/imgi_37_WhatsApp-Image-2026-01-08-at-08.00.26-rhcf0iqjlf9yexluqfwo7cpqh5wa9keo5n1yivsb0k_0d57e689.jpeg',
        descFr: 'Initiez-vous à la programmation Python et aux fondamentaux de l\'intelligence artificielle appliquée aux données.',
        descAr: 'تعلّم أساسيات البرمجة بلغة Python ومبادئ الذكاء الاصطناعي وتطبيقاته العملية.',
        ptsFr: ['Fondamentaux Python et logique de programmation', 'Manipulation et préparation de jeux de données', 'Premiers modèles et cas pratiques guidés'],
        ptsAr: ['أساسيات لغة Python ومنطق البرمجة', 'معالجة البيانات وتحليلها', 'بناء نماذج أولية وتطبيقات موجهة'],
        price: 39000,
        duration: '3 mois · 60h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'infographie',
        cat: 'design',
        nameFr: 'Infographie',
        nameAr: 'التصميم الغرافيكي',
        tools: 'Photoshop · Illustrator · InDesign',
        img: '/assets/aistudio/imgi_38_WhatsApp-Image-2026-01-08-at-08.01.20-2-rhcf1kc36spfbc38mw5qz3868kqytgjxmt5dpy8k3o_4f71a219.jpeg',
        descFr: 'Développez votre sens créatif avec Photoshop, Illustrator et InDesign pour concevoir des identités visuelles et supports print/web.',
        descAr: 'طوّر حسّك الإبداعي باستخدام Photoshop وIllustrator وInDesign لتصميم الهويات البصرية والمطبوعات.',
        ptsFr: ['Retouche et composition visuelle sur Photoshop', 'Création vectorielle de logos et supports sur Illustrator', 'Mise en page professionnelle et print sur InDesign'],
        ptsAr: ['تعديل الصور والتكوين البصري عبر Photoshop', 'تصميم الشعارات والرسوم المتجهية عبر Illustrator', 'تخطيط الصفحات والمطبوعات عبر InDesign'],
        price: 39000,
        duration: '3 mois · 60h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'bureautique',
        cat: 'design',
        nameFr: 'Bureautique',
        nameAr: 'الإعلام الآلي والمكتبية',
        tools: 'Word · Excel · PowerPoint',
        img: '/assets/aistudio/imgi_34_IMG_8001-scaled-r353iwug84jg6k6otcvz17xuqm1pgqzx7ltbfwmb44_dac71cf4.jpeg',
        descFr: 'Acquérez une maîtrise solide de Word, Excel et PowerPoint pour être efficace dans tout environnement de bureau.',
        descAr: 'أتقن استخدام Word وExcel وPowerPoint لتكون أكثر كفاءة في بيئة العمل المكتبية.',
        ptsFr: ['Mise en forme professionnelle sur Word', 'Tableaux et formules essentielles sur Excel', 'Présentations claires et structurées sur PowerPoint'],
        ptsAr: ['تنسيق الوثائق الاحترافية عبر Word', 'الجداول والصيغ الأساسية عبر Excel', 'إنشاء عروض تقديمية واضحة عبر PowerPoint'],
        price: 29000,
        duration: '2 mois · 40h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'excel-avance',
        cat: 'data',
        nameFr: 'Excel Avancé',
        nameAr: 'Excel المتقدم',
        tools: 'Fonctions avancées · TCD · Automatisation',
        img: '/assets/aistudio/imgi_39_WhatsApp-Image-2026-01-08-at-08.00.28-2-rhcf0xrymrujkp00amepb8x3zbu5oq2djphq7b6090_e645d640.jpeg',
        descFr: 'Automatisez vos classeurs, exploitez les tableaux croisés dynamiques et construisez des rapports fiables.',
        descAr: 'أتمت ملفاتك واستغل الجداول المحورية لإعداد تقارير دقيقة ولوحات متابعة عملية.',
        ptsFr: ['Fonctions avancées de recherche et d\'analyse', 'Tableaux croisés dynamiques et graphiques', 'Nettoyage de données et automatisation'],
        ptsAr: ['الدوال المتقدمة للبحث والتحليل', 'الجداول المحورية والرسوم البيانية', 'تنظيم البيانات وأتمتة التقارير'],
        price: 35000,
        duration: '2 mois · 35h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'power-bi',
        cat: 'data',
        nameFr: 'Power BI',
        nameAr: 'Power BI وتحليل البيانات',
        tools: 'Power Query · Modélisation · Dashboards',
        img: '/assets/aistudio/imgi_45_WhatsApp-Image-2026-01-08-at-08.00.27-rhcf0r73axljbf9kd1kbbskvtmql6uc96sxbudfrgk_0fa3a5db.jpeg',
        descFr: 'Transformez vos données brutes en tableaux de bord interactifs clairs pour faciliter la prise de décision.',
        descAr: 'حوّل البيانات الخام إلى لوحات تحكم تفاعلية واضحة تدعم اتخاذ القرار.',
        ptsFr: ['Connexion et transformation via Power Query', 'Modélisation de données et indicateurs clés', 'Conception de dashboards interactifs'],
        ptsAr: ['ربط وتنظيف البيانات عبر Power Query', 'نمذجة البيانات ومؤشرات الأداء', 'تصميم لوحات قيادة تفاعلية'],
        price: 39000,
        duration: '2 mois · 40h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'compta',
        cat: 'data',
        nameFr: 'Comptabilité et Gestion Financière',
        nameAr: 'المحاسبة والتسيير المالي',
        tools: 'Comptabilité générale · PC Compta · PC Paie',
        img: '/assets/aistudio/imgi_43_WhatsApp-Image-2026-01-08-at-07.12.44-rhce6e0sim128xdgof179yfsyiepiusfci7mpkgmh0_0f931a27.jpeg',
        descFr: 'Maîtrisez la comptabilité générale, le suivi financier et les logiciels métiers PC Compta et PC Paie.',
        descAr: 'أتقن المحاسبة العامة والمتابعة المالية والعمل التطبيقي على برنامجي PC Compta وPC Paie.',
        ptsFr: ['Enregistrement des opérations et lecture des états financiers', 'Pratique directe sur PC Compta', 'Initiation et traitement de la paie sur PC Paie'],
        ptsAr: ['تسجيل العمليات المحاسبية وقراءة القوائم المالية', 'تطبيق عملي مباشر على PC Compta', 'إعداد ومعالجة الأجور عبر PC Paie'],
        price: 39000,
        duration: '3 mois · 60h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'rh',
        cat: 'metiers',
        nameFr: 'Gestion des Ressources Humaines',
        nameAr: 'تسيير الموارد البشرية',
        tools: 'GRH · Gestion du personnel · PC Paie',
        img: '/assets/aistudio/imgi_42_WhatsApp-Image-2026-01-08-at-07.12.42-rhce66i2zxqro1odwbs6q0c47ffrt9ykngzqvcrrus_6945c21f.jpeg',
        descFr: 'Maîtrisez les processus clés des ressources humaines : recrutement, suivi administratif et traitement sur PC Paie.',
        descAr: 'أتقن أسس الموارد البشرية: التوظيف، المتابعة الإدارية ومعالجة الأجور عبر PC Paie.',
        ptsFr: ['Processus de recrutement et intégration', 'Gestion administrative du personnel', 'Traitement pratique de la paie avec PC Paie'],
        ptsAr: ['مراحل التوظيف والإدماج', 'التسيير الإداري لشؤون الموظفين', 'المعالجة التطبيقية للأجور باستخدام PC Paie'],
        price: 39000,
        duration: '3 mois · 60h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'entrepreneuriat',
        cat: 'metiers',
        nameFr: 'Entrepreneuriat et Gestion de Projet',
        nameAr: 'ريادة الأعمال وتسيير المشاريع',
        tools: 'Plan d\'action · Pilotage · Gestion de projets',
        img: '/assets/aistudio/imgi_44_WhatsApp-Image-2026-01-08-at-07.12.41-3-rhce5tccc98r5i7i163er3nnw18mtiibxnuy5hba9w_042512ac.jpeg',
        descFr: 'Structurez votre idée, planifiez vos ressources et pilotez efficacement un projet de sa conception à sa réalisation.',
        descAr: 'هيكل فكرتك وخطط لمواردك وقد مشروعك بكفاءة من التصور إلى التنفيذ.',
        ptsFr: ['Définition du modèle économique et plan d\'action', 'Planification des étapes et gestion des priorités', 'Pilotage de l\'exécution et présentation du projet'],
        ptsAr: ['بناء نموذج العمل وخطة التنفيذ', 'جدولة المراحل وإدارة الأولويات', 'قيادة المشروع وعرضه'],
        price: 39000,
        duration: '2 mois · 40h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'agent-accueil',
        cat: 'metiers',
        nameFr: "Agent d'accueil",
        nameAr: 'عون استقبال',
        tools: 'Accueil physique & téléphonique · Communication',
        img: '/assets/aistudio/imgi_40_rawpixel-1066968-unsplash-qy8ywkicvylncjz2kpd4dfe8cu2vtzbipwmjofgxqc_89e76752.jpeg',
        descFr: 'Développez une posture professionnelle irréprochable en accueil physique, téléphonique et orientation des visiteurs.',
        descAr: 'طوّر مهاراتك المهنية في الاستقبال الحضوري والهاتفي وتوجيه الزوار بلباقة.',
        ptsFr: ['Techniques d\'accueil physique et téléphonique', 'Communication professionnelle et orientation', 'Organisation administrative du poste d\'accueil'],
        ptsAr: ['تقنيات الاستقبال الحضوري والهاتفي', 'التواصل المهني والتوجيه', 'تنظيم مكتب الاستقبال'],
        price: 29000,
        duration: '2 mois · 30h',
        modes: 'Présentiel / En ligne'
      },
      {
        slug: 'educatrice',
        cat: 'metiers',
        nameFr: 'Éducatrice de la Petite Enfance',
        nameAr: 'مربية الطفولة المبكرة',
        tools: 'Éveil · Pédagogie · Hygiène & sécurité',
        img: '/assets/aistudio/imgi_41_WhatsApp-Image-2026-01-08-at-08.01.20-3-rhcf1p1a4yvuxdwevg6vtk1h7i3svy2lbget4c1l8k_6121891b.jpeg',
        descFr: 'Accompagnez le développement, l\'éveil et la sécurité des jeunes enfants grâce à des méthodes pédagogiques adaptées.',
        descAr: 'رافق نمو الأطفال الصغار وإيقاظ مهاراتهم في بيئة تربوية آمنة ومحفّزة.',
        ptsFr: ['Étapes du développement et besoins de l\'enfant', 'Animation d\'activités d\'éveil et pédagogiques', 'Hygiène, sécurité et communication avec les parents'],
        ptsAr: ['مراحل نمو الطفل واحتياجاته', 'تنشيط الأنشطة التربوية والإيقاظ', 'النظافة والسلامة والتواصل مع الأولياء'],
        price: 35000,
        duration: '3 mois · 60h',
        modes: 'Présentiel / En ligne'
      }
    ];

    let order = 1;
    for (const f of defaultFormations) {
      await pool.query(
        `INSERT INTO formations (
          id, slug, category_slug, name_fr, name_ar, tools, img,
          desc_fr, desc_ar, pts_fr, pts_ar, price_dzd, duration_label, modes,
          is_published, sort_order
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14, TRUE, $15)
        ON CONFLICT (slug) DO NOTHING`,
        [
          crypto.randomUUID(), f.slug, f.cat, f.nameFr, f.nameAr, f.tools, f.img,
          f.descFr, f.descAr, JSON.stringify(f.ptsFr), JSON.stringify(f.ptsAr),
          f.price, f.duration, f.modes, order++
        ]
      );
    }
  } catch (err) {
    console.error('[DB] seedFormationsAndCategories error:', err);
  }
}
ensureStorageDirs();

const ADMIN_COOKIE_NAME = 'rp_admin_sid';
const STUDENT_COOKIE_NAME = 'rp_student_sid';
const DAY_MS = 24 * 60 * 60 * 1000;
const REMEMBER_DAYS = 30;
const BCRYPT_COST = 12;

const isLocalDb = (url: string) => /@(localhost|127\.0\.0\.1)(:|\/|$)/.test(url);

const pool: pg.Pool | null = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: isLocalDb(DATABASE_URL) ? false : { rejectUnauthorized: true },
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000
    })
  : null;

let dbReady = false;
let dbInitError = '';

/* ----------------------------------------------------------------------------
   Safe Idempotent Schema Migrations (Neon PostgreSQL)
   - Preserves all existing tables and data (requests, admin_credentials, admin_sessions)
   - Adds completely isolated student tables with strict foreign keys & indexes
   ---------------------------------------------------------------------------- */
async function initDatabase(): Promise<void> {
  if (!pool) {
    dbReady = false;
    dbInitError = 'DATABASE_URL not configured';
    return;
  }
  try {
    await pool.query(`
      /* Existing Admin & Requests tables (preserved untouched) */
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY,
        ref TEXT UNIQUE NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        full_name TEXT NOT NULL DEFAULT '',
        first_name TEXT NOT NULL DEFAULT '',
        last_name TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        course TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT '',
        profile TEXT NOT NULL DEFAULT '',
        company TEXT NOT NULL DEFAULT '',
        wilaya TEXT NOT NULL DEFAULT '',
        commune TEXT NOT NULL DEFAULT '',
        education TEXT NOT NULL DEFAULT '',
        situation TEXT NOT NULL DEFAULT '',
        availability TEXT NOT NULL DEFAULT '',
        heard_from TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'nouveau' CHECK (status IN ('nouveau','contacte','inscrit','annule','termine')),
        source TEXT NOT NULL DEFAULT 'inscription' CHECK (source IN ('inscription','contact')),
        is_demo BOOLEAN NOT NULL DEFAULT FALSE,
        notes JSONB NOT NULL DEFAULT '[]'::jsonb,
        history JSONB NOT NULL DEFAULT '[]'::jsonb,
        extra JSONB NOT NULL DEFAULT '{}'::jsonb
      );

      CREATE INDEX IF NOT EXISTS idx_requests_created_at ON requests (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_requests_status ON requests (status);
      CREATE INDEX IF NOT EXISTS idx_requests_course ON requests (course);
      CREATE INDEX IF NOT EXISTS idx_requests_is_demo ON requests (is_demo);

      CREATE TABLE IF NOT EXISTS admin_credentials (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS admin_sessions (
        token_hash TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_admin_sessions_exp ON admin_sessions (expires_at);

      /* Isolated Student Accounts & Auth Tables */
      CREATE TABLE IF NOT EXISTS students (
        id UUID PRIMARY KEY,
        full_name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        email_verified BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled','deletion_requested')),
        phone TEXT NOT NULL DEFAULT '',
        wilaya TEXT NOT NULL DEFAULT '',
        commune TEXT NOT NULL DEFAULT '',
        terms_accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_login_at TIMESTAMPTZ
      );

      CREATE INDEX IF NOT EXISTS idx_students_email ON students (email);
      CREATE INDEX IF NOT EXISTS idx_students_status ON students (status);
      CREATE INDEX IF NOT EXISTS idx_students_created_at ON students (created_at DESC);

      CREATE TABLE IF NOT EXISTS student_sessions (
        token_hash TEXT PRIMARY KEY,
        student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        remember_me BOOLEAN NOT NULL DEFAULT FALSE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_student_sessions_student ON student_sessions (student_id);
      CREATE INDEX IF NOT EXISTS idx_student_sessions_exp ON student_sessions (expires_at);

      CREATE TABLE IF NOT EXISTS email_verification_tokens (
        token_hash TEXT PRIMARY KEY,
        student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_email_verif_student ON email_verification_tokens (student_id);

      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        token_hash TEXT PRIMARY KEY,
        student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_pw_reset_student ON password_reset_tokens (student_id);
    `);

    /* Safe additive migration: link requests -> students (nullable so legacy rows stay intact) */
    await pool.query(`
      ALTER TABLE requests
      ADD COLUMN IF NOT EXISTS student_id UUID REFERENCES students(id) ON DELETE SET NULL;
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_requests_student_id ON requests (student_id);
    `);

    /* Safe additive migration: widen status CHECK constraint to include 'termine' (completed) if older constraint exists */
    await pool.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'requests_status_check'
            AND conrelid = 'requests'::regclass
            AND pg_get_constraintdef(oid) NOT LIKE '%termine%'
        ) THEN
          ALTER TABLE requests DROP CONSTRAINT requests_status_check;
          ALTER TABLE requests ADD CONSTRAINT requests_status_check
            CHECK (status IN ('nouveau','contacte','inscrit','annule','termine'));
        END IF;
      END $$;
    `);

    /* E-Learning Online Courses Tables (strictly independent from vocational 'requests') */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS courses (
        id UUID PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        title_fr TEXT NOT NULL,
        title_ar TEXT NOT NULL DEFAULT '',
        short_desc_fr TEXT NOT NULL DEFAULT '',
        short_desc_ar TEXT NOT NULL DEFAULT '',
        full_desc_fr TEXT NOT NULL DEFAULT '',
        full_desc_ar TEXT NOT NULL DEFAULT '',
        learn_points JSONB NOT NULL DEFAULT '[]'::jsonb,
        category TEXT NOT NULL DEFAULT '',
        cover_url TEXT NOT NULL DEFAULT '',
        price_dzd INTEGER NOT NULL DEFAULT 0 CHECK (price_dzd >= 0),
        duration_label TEXT NOT NULL DEFAULT '',
        pricing_note_fr TEXT NOT NULL DEFAULT '',
        pricing_note_ar TEXT NOT NULL DEFAULT '',
        is_published BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_courses_published ON courses (is_published, sort_order);

      CREATE TABLE IF NOT EXISTS course_modules (
        id UUID PRIMARY KEY,
        course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        title_fr TEXT NOT NULL,
        title_ar TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_course_modules_course ON course_modules (course_id, sort_order);

      CREATE TABLE IF NOT EXISTS course_lessons (
        id UUID PRIMARY KEY,
        course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        module_id UUID NOT NULL REFERENCES course_modules(id) ON DELETE CASCADE,
        title_fr TEXT NOT NULL,
        title_ar TEXT NOT NULL DEFAULT '',
        description_fr TEXT NOT NULL DEFAULT '',
        description_ar TEXT NOT NULL DEFAULT '',
        video_url TEXT NOT NULL DEFAULT '',
        duration_minutes INTEGER CHECK (duration_minutes IS NULL OR duration_minutes >= 0),
        is_free_preview BOOLEAN NOT NULL DEFAULT FALSE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_course_lessons_module ON course_lessons (module_id, sort_order);
      CREATE INDEX IF NOT EXISTS idx_course_lessons_course ON course_lessons (course_id, sort_order);

      CREATE TABLE IF NOT EXISTS course_enrollments (
        id UUID PRIMARY KEY,
        student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','revoked')),
        enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_lesson_id UUID REFERENCES course_lessons(id) ON DELETE SET NULL,
        UNIQUE (student_id, course_id)
      );

      CREATE INDEX IF NOT EXISTS idx_course_enrollments_student ON course_enrollments (student_id);
      CREATE INDEX IF NOT EXISTS idx_course_enrollments_course ON course_enrollments (course_id);

      CREATE TABLE IF NOT EXISTS lesson_progress (
        student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        lesson_id UUID NOT NULL REFERENCES course_lessons(id) ON DELETE CASCADE,
        completed BOOLEAN NOT NULL DEFAULT TRUE,
        completed_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (student_id, lesson_id)
      );

      CREATE INDEX IF NOT EXISTS idx_lesson_progress_student_course ON lesson_progress (student_id, course_id);

      /* Course Categories */
      CREATE TABLE IF NOT EXISTS course_categories (
        id UUID PRIMARY KEY,
        name_fr TEXT UNIQUE NOT NULL,
        name_ar TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      /* Media Assets & Resumable Chunked Upload Sessions (Private server disk or optional S3/R2) */
      CREATE TABLE IF NOT EXISTS media_assets (
        id UUID PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('video','attachment','cover','thumbnail','proof')),
        driver TEXT NOT NULL DEFAULT 'local_private' CHECK (driver IN ('local_private','local_public','s3')),
        storage_key TEXT NOT NULL,
        original_filename TEXT NOT NULL DEFAULT '',
        mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        byte_size BIGINT NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
        is_public BOOLEAN NOT NULL DEFAULT FALSE,
        public_url TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_media_assets_kind ON media_assets (kind, created_at DESC);

      CREATE TABLE IF NOT EXISTS upload_sessions (
        id UUID PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('video','attachment','cover','thumbnail')),
        original_filename TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        total_bytes BIGINT NOT NULL CHECK (total_bytes > 0),
        chunk_size INTEGER NOT NULL CHECK (chunk_size > 0),
        total_chunks INTEGER NOT NULL CHECK (total_chunks > 0),
        uploaded_chunks JSONB NOT NULL DEFAULT '[]'::jsonb,
        temp_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading','completed','aborted')),
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
      );

      /* Multi-part Lesson Video Parts */
      CREATE TABLE IF NOT EXISTS lesson_video_parts (
        id UUID PRIMARY KEY,
        lesson_id UUID NOT NULL REFERENCES course_lessons(id) ON DELETE CASCADE,
        course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        title_fr TEXT NOT NULL DEFAULT 'Partie 1',
        title_ar TEXT NOT NULL DEFAULT 'الجزء 1',
        source_type TEXT NOT NULL DEFAULT 'upload' CHECK (source_type IN ('upload','url','embed')),
        media_id UUID REFERENCES media_assets(id) ON DELETE SET NULL,
        external_url TEXT NOT NULL DEFAULT '',
        thumbnail_url TEXT NOT NULL DEFAULT '',
        duration_seconds INTEGER CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
        sort_order INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_lesson_parts_lesson ON lesson_video_parts (lesson_id, sort_order);

      /* Per-Part Resume Position & Completion Tracking */
      CREATE TABLE IF NOT EXISTS lesson_part_progress (
        student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        lesson_id UUID NOT NULL REFERENCES course_lessons(id) ON DELETE CASCADE,
        part_id UUID NOT NULL REFERENCES lesson_video_parts(id) ON DELETE CASCADE,
        position_seconds INTEGER NOT NULL DEFAULT 0 CHECK (position_seconds >= 0),
        completed BOOLEAN NOT NULL DEFAULT FALSE,
        completed_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (student_id, part_id)
      );

      CREATE INDEX IF NOT EXISTS idx_part_progress_student_course ON lesson_part_progress (student_id, course_id);

      /* Dynamic Purchase & Payment Settings (Singleton id=1 editable from Admin) */
      CREATE TABLE IF NOT EXISTS course_purchase_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        currency TEXT NOT NULL DEFAULT 'DZD',
        single_price_dzd INTEGER NOT NULL DEFAULT 39000 CHECK (single_price_dzd >= 0),
        single_price_mode TEXT NOT NULL DEFAULT 'offer_price' CHECK (single_price_mode IN ('offer_price','course_price')),
        bundle_two_price_dzd INTEGER NOT NULL DEFAULT 59000 CHECK (bundle_two_price_dzd >= 0),
        bundle_two_compare_dzd INTEGER NOT NULL DEFAULT 78000 CHECK (bundle_two_compare_dzd >= 0),
        greeting_template_fr TEXT NOT NULL DEFAULT '',
        greeting_template_ar TEXT NOT NULL DEFAULT '',
        option1_title_fr TEXT NOT NULL DEFAULT '',
        option1_title_ar TEXT NOT NULL DEFAULT '',
        option1_desc_fr TEXT NOT NULL DEFAULT '',
        option1_desc_ar TEXT NOT NULL DEFAULT '',
        option2_title_fr TEXT NOT NULL DEFAULT '',
        option2_title_ar TEXT NOT NULL DEFAULT '',
        option2_desc_fr TEXT NOT NULL DEFAULT '',
        option2_desc_ar TEXT NOT NULL DEFAULT '',
        future_offers JSONB NOT NULL DEFAULT '[]'::jsonb,
        baridimob_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        baridimob_account_info TEXT NOT NULL DEFAULT '',
        baridimob_instructions_fr TEXT NOT NULL DEFAULT '',
        baridimob_instructions_ar TEXT NOT NULL DEFAULT '',
        cib_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        cib_account_info TEXT NOT NULL DEFAULT '',
        cib_instructions_fr TEXT NOT NULL DEFAULT '',
        cib_instructions_ar TEXT NOT NULL DEFAULT '',
        proof_upload_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        confirmation_msg_fr TEXT NOT NULL DEFAULT '',
        confirmation_msg_ar TEXT NOT NULL DEFAULT '',
        support_phone TEXT NOT NULL DEFAULT '',
        support_whatsapp TEXT NOT NULL DEFAULT '',
        support_email TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      /* Course Purchase Orders & Historical Order Items */
      CREATE TABLE IF NOT EXISTS course_orders (
        id UUID PRIMARY KEY,
        order_ref TEXT UNIQUE NOT NULL,
        student_id UUID REFERENCES students(id) ON DELETE SET NULL,
        customer_name TEXT NOT NULL,
        customer_email TEXT NOT NULL,
        customer_phone TEXT NOT NULL,
        customer_wilaya TEXT NOT NULL DEFAULT '',
        offer_type TEXT NOT NULL DEFAULT 'single',
        offer_label_fr TEXT NOT NULL DEFAULT '',
        offer_label_ar TEXT NOT NULL DEFAULT '',
        currency TEXT NOT NULL DEFAULT 'DZD',
        unit_price_dzd INTEGER NOT NULL DEFAULT 0 CHECK (unit_price_dzd >= 0),
        total_dzd INTEGER NOT NULL DEFAULT 0 CHECK (total_dzd >= 0),
        compare_at_dzd INTEGER NOT NULL DEFAULT 0 CHECK (compare_at_dzd >= 0),
        payment_method TEXT NOT NULL CHECK (payment_method IN ('baridimob_ccp','cib_edahabia')),
        payment_reference TEXT NOT NULL DEFAULT '',
        proof_media_id UUID REFERENCES media_assets(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','contacted','awaiting_payment','payment_review','paid','approved','rejected','cancelled')),
        access_granted BOOLEAN NOT NULL DEFAULT FALSE,
        approved_by TEXT NOT NULL DEFAULT '',
        approved_at TIMESTAMPTZ,
        admin_notes JSONB NOT NULL DEFAULT '[]'::jsonb,
        history JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_course_orders_student ON course_orders (student_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_course_orders_status ON course_orders (status, created_at DESC);

      CREATE TABLE IF NOT EXISTS course_order_items (
        id UUID PRIMARY KEY,
        order_id UUID NOT NULL REFERENCES course_orders(id) ON DELETE CASCADE,
        course_id UUID NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
        course_slug TEXT NOT NULL,
        course_title_fr TEXT NOT NULL,
        course_title_ar TEXT NOT NULL DEFAULT '',
        historical_price_dzd INTEGER NOT NULL DEFAULT 0 CHECK (historical_price_dzd >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_order_items_order ON course_order_items (order_id);

      /* In-App Notifications (Admin + Student) */
      CREATE TABLE IF NOT EXISTS notifications (
        id UUID PRIMARY KEY,
        recipient_type TEXT NOT NULL CHECK (recipient_type IN ('admin','student')),
        student_id UUID REFERENCES students(id) ON DELETE CASCADE,
        type TEXT NOT NULL DEFAULT 'info',
        title_fr TEXT NOT NULL,
        title_ar TEXT NOT NULL DEFAULT '',
        body_fr TEXT NOT NULL DEFAULT '',
        body_ar TEXT NOT NULL DEFAULT '',
        link_hash TEXT NOT NULL DEFAULT '',
        is_read BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications (recipient_type, student_id, is_read, created_at DESC);

      /* Admin Activity Audit Logs */
      CREATE TABLE IF NOT EXISTS admin_activity_logs (
        id UUID PRIMARY KEY,
        admin_username TEXT NOT NULL,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL DEFAULT '',
        target_id TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_admin_activity_created ON admin_activity_logs (created_at DESC);

      /* Vocational Training Formations & Categories (Fully dynamic & manageable from Admin) */
      CREATE TABLE IF NOT EXISTS formation_categories (
        id UUID PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        name_fr TEXT NOT NULL,
        name_ar TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_formation_categories_order ON formation_categories (sort_order ASC, created_at ASC);

      CREATE TABLE IF NOT EXISTS formations (
        id UUID PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        category_slug TEXT NOT NULL,
        name_fr TEXT NOT NULL,
        name_ar TEXT NOT NULL DEFAULT '',
        tools TEXT NOT NULL DEFAULT '',
        img TEXT NOT NULL DEFAULT '',
        desc_fr TEXT NOT NULL DEFAULT '',
        desc_ar TEXT NOT NULL DEFAULT '',
        pts_fr JSONB NOT NULL DEFAULT '[]'::jsonb,
        pts_ar JSONB NOT NULL DEFAULT '[]'::jsonb,
        price_dzd INTEGER NOT NULL DEFAULT 0 CHECK (price_dzd >= 0),
        duration_label TEXT NOT NULL DEFAULT '',
        modes TEXT NOT NULL DEFAULT 'Présentiel / En ligne',
        is_published BOOLEAN NOT NULL DEFAULT TRUE,
        show_on_home BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_formations_published ON formations (is_published, sort_order ASC);
      CREATE INDEX IF NOT EXISTS idx_formations_category ON formations (category_slug);
    `);

    /* Safe additive column migration for formations */
    await pool.query(`
      ALTER TABLE formations ADD COLUMN IF NOT EXISTS show_on_home BOOLEAN NOT NULL DEFAULT TRUE;
    `);

    /* Safe additive column migrations for media_assets (Neon Object Storage library metadata) */
    await pool.query(`
      ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS entity_type TEXT NOT NULL DEFAULT '';
      ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS entity_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS title_fr TEXT NOT NULL DEFAULT '';
      ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS title_ar TEXT NOT NULL DEFAULT '';
      ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS replaced_by_id UUID;
      ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    `);

    /* Safe additive column migrations for existing LMS tables */
    await pool.query(`
      ALTER TABLE courses ADD COLUMN IF NOT EXISTS instructor_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE courses ADD COLUMN IF NOT EXISTS level TEXT NOT NULL DEFAULT '';
      ALTER TABLE courses ADD COLUMN IF NOT EXISTS start_lesson_id UUID REFERENCES course_lessons(id) ON DELETE SET NULL;

      ALTER TABLE course_modules ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE;

      ALTER TABLE course_lessons ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE course_lessons ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;

      ALTER TABLE course_enrollments ADD COLUMN IF NOT EXISTS granted_by TEXT NOT NULL DEFAULT '';
      ALTER TABLE course_enrollments ADD COLUMN IF NOT EXISTS grant_type TEXT NOT NULL DEFAULT 'purchased';
      ALTER TABLE course_enrollments ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ;
      ALTER TABLE course_enrollments ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
      ALTER TABLE course_enrollments ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
      ALTER TABLE course_enrollments ADD COLUMN IF NOT EXISTS order_id UUID;
      ALTER TABLE course_enrollments ADD COLUMN IF NOT EXISTS last_part_id UUID;
      ALTER TABLE course_enrollments ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '';
    `);

    /* Idempotent Seed for the 2 Confirmed Legacy Courses (errochd-pro.com/courses/) — NEVER overwrites existing Admin edits */
    await seedLegacyCourses();
    await seedPurchaseSettingsAndCategoriesAndMigrateParts();
    await seedFormationsAndCategories();

    /* Cleanup expired sessions and tokens */
    await pool.query('DELETE FROM admin_sessions WHERE expires_at <= NOW()');
    await pool.query('DELETE FROM student_sessions WHERE expires_at <= NOW()');
    await pool.query('DELETE FROM email_verification_tokens WHERE expires_at <= NOW() OR used_at IS NOT NULL');
    await pool.query('DELETE FROM password_reset_tokens WHERE expires_at <= NOW() OR used_at IS NOT NULL');
    await pool.query(`DELETE FROM upload_sessions WHERE expires_at <= NOW() AND status = 'uploading'`);

    dbReady = true;
    dbInitError = '';
  } catch (err) {
    dbReady = false;
    dbInitError = err instanceof Error ? err.message : 'Database initialization failed';
    console.error('[DB] Initialization error:', dbInitError);
  }
}

/* ----------------------------------------------------------------------------
   Idempotent Seed for Confirmed Legacy Online Courses (WordPress & Meta Ads)
   - Only inserts if slug does not yet exist; never overwrites Admin updates.
   - Zero fake videos: video_url starts empty ('') until added from Admin.
   - Base card prices only (WordPress: 39,000 DZD, Meta Ads: 29,000 DZD).
   ---------------------------------------------------------------------------- */
interface SeedLesson { fr: string; ar: string; free?: boolean; descFr?: string; descAr?: string }
interface SeedModule { fr: string; ar: string; lessons: SeedLesson[] }
interface SeedCourse {
  slug: string; titleFr: string; titleAr: string;
  shortFr: string; shortAr: string; fullFr: string; fullAr: string;
  category: string; coverUrl: string; priceDzd: number; durationLabel: string;
  pricingNoteFr: string; pricingNoteAr: string; sortOrder: number;
  learnPoints: Array<{ fr: string; ar: string }>;
  modules: SeedModule[];
}

const LEGACY_COURSES_SEED: SeedCourse[] = [
  {
    slug: 'wordpress-sites-professionnels',
    titleFr: 'Créez des sites professionnels et modernes avec WordPress',
    titleAr: 'إنشاء مواقع احترافية وعصرية باستخدام WordPress',
    shortFr: 'Maîtrisez la création de sites vitrines, landing pages Elementor et boutiques e-commerce WooCommerce, de l’installation à la sécurisation.',
    shortAr: 'أتقن إنشاء المواقع التعريفية وصفحات الهبوط باستخدام Elementor والمتاجر الإلكترونية بـ WooCommerce من التثبيت حتى التأمين.',
    fullFr: 'Ce cours en ligne structuré en 23 leçons vous accompagne étape par étape dans la conception de sites WordPress professionnels et modernes : préparation de l’environnement, prise en main du tableau de bord, thèmes, création de landing pages avec Elementor, personnalisation du header/footer/menus, création de boutique e-commerce avec WooCommerce (produits, catégories, codes promo, gestion des commandes) et optimisation technique (extensions, sécurité, sauvegarde).',
    fullAr: 'تأخذك هذه الدورة الإلكترونية المنظمة في 23 درساً خطوة بخطوة لبناء مواقع WordPress احترافية وعصرية: تجهيز بيئة العمل، فهم لوحة التحكم، تثبيت القوالب، إنشاء صفحات الهبوط بـ Elementor، تخصيص الهيدر والفوتر والقوائم، إنشاء متجر إلكتروني باستخدام WooCommerce (المنتجات، التصنيفات، أكواد الخصم، إدارة الطلبات)، والإضافات والتحسين والتأمين والنسخ الاحتياطي.',
    category: 'Web & WordPress',
    coverUrl: '/assets/aistudio/Capture-decran-2025-12-30-a-12.45.54-PM-2048x1330_1f57b589.webp',
    priceDzd: 39000,
    durationLabel: '',
    pricingNoteFr: '',
    pricingNoteAr: '',
    sortOrder: 1,
    learnPoints: [
      { fr: 'Installer et configurer l’environnement de travail et le tableau de bord WordPress', ar: 'تثبيت بيئة العمل وضبط لوحة تحكم WordPress' },
      { fr: 'Choisir et personnaliser des thèmes professionnels', ar: 'اختيار القوالب الاحترافية وتثبيتها وتخصيصها' },
      { fr: 'Créer des Landing Pages modernes avec Elementor', ar: 'إنشاء صفحات هبوط (Landing Pages) عصرية باستخدام Elementor' },
      { fr: 'Personnaliser le Header, le Footer et les menus de navigation', ar: 'تخصيص الترويسة (Header) والتذييل (Footer) والقوائم' },
      { fr: 'Déployer une boutique WooCommerce complète (produits, catégories, codes promo, commandes)', ar: 'بناء متجر WooCommerce متكامل (المنتجات، التصنيفات، أكواد الخصم، إدارة الطلبات)' },
      { fr: 'Gérer les extensions, l’optimisation, la sécurité et les sauvegardes', ar: 'إدارة الإضافات وتحسين الأداء وتأمين الموقع والنسخ الاحتياطي' }
    ],
    modules: [
      {
        fr: 'Module 1 — Introduction & environnement WordPress',
        ar: 'الوحدة 1 — مقدمة إلى WordPress وبيئة العمل',
        lessons: [
          { fr: 'Introduction à WordPress', ar: 'مقدمة إلى WordPress', free: true, descFr: 'Aperçu de l’écosystème WordPress et des types de sites réalisables.', descAr: 'نظرة شاملة على نظام WordPress وأنواع المواقع التي يمكن إنشاؤها.' },
          { fr: 'Installation de l’environnement de travail', ar: 'تثبيت بيئة العمل' },
          { fr: 'Découverte du tableau de bord WordPress', ar: 'لوحة تحكم WordPress' },
          { fr: 'Installation et configuration des thèmes', ar: 'تثبيت القوالب وإعدادها' }
        ]
      },
      {
        fr: 'Module 2 — Landing Pages & design avec Elementor',
        ar: 'الوحدة 2 — إنشاء الصفحات والتصميم باستخدام Elementor',
        lessons: [
          { fr: 'Prise en main d’Elementor', ar: 'التعرف على محرر Elementor' },
          { fr: 'Structuration des sections et colonnes', ar: 'تنظيم الأقسام والأعمدة' },
          { fr: 'Création de Landing Pages avec Elementor', ar: 'إنشاء Landing Pages باستخدام Elementor' },
          { fr: 'Personnalisation du Header, du Footer et des menus', ar: 'تخصيص Header وFooter والقوائم' },
          { fr: 'Adaptation mobile et affichage responsive', ar: 'التجاوب مع الهاتف والأجهزة المختلفة' }
        ]
      },
      {
        fr: 'Module 3 — E-commerce avec WooCommerce',
        ar: 'الوحدة 3 — التجارة الإلكترونية باستخدام WooCommerce',
        lessons: [
          { fr: 'Mise en place de la boutique WooCommerce', ar: 'تثبيت وإعداد متجر WooCommerce' },
          { fr: 'Création des catégories de produits', ar: 'إضافة وتنظيم التصنيفات' },
          { fr: 'Ajout de produits simples et fiches complètes', ar: 'إضافة المنتجات وتفاصيلها' },
          { fr: 'Gestion des variations et attributs produits', ar: 'إدارة خيارات ومتغيرات المنتجات' },
          { fr: 'Création et gestion des codes promo', ar: 'إنشاء وإدارة أكواد الخصم' },
          { fr: 'Statistiques et gestion des commandes', ar: 'إحصائيات وإدارة الطلبات' }
        ]
      },
      {
        fr: 'Module 4 — Extensions, optimisation, sécurité & sauvegarde',
        ar: 'الوحدة 4 — الإضافات والتحسين والتأمين والنسخ الاحتياطي',
        lessons: [
          { fr: 'Sélection et installation des extensions essentielles', ar: 'اختيار وتثبيت الإضافات الأساسية' },
          { fr: 'Bonnes pratiques de structure et visibilité SEO', ar: 'أساسيات تحسين الموقع لمحركات البحث' },
          { fr: 'Optimisation de la vitesse et des performances', ar: 'تحسين سرعة وأداء الموقع' },
          { fr: 'Sécurisation du site WordPress', ar: 'تأمين موقع WordPress' },
          { fr: 'Gestion des utilisateurs, accès et rôles', ar: 'إدارة المستخدمين والصلاحيات' },
          { fr: 'Sauvegarde complète du site (Backup)', ar: 'النسخ الاحتياطي للموقع' },
          { fr: 'Restauration et maintenance préventive', ar: 'الاستعادة والصيانة الدورية' },
          { fr: 'Vérifications finales et mise en ligne', ar: 'المراجعة النهائية وإطلاق الموقع' }
        ]
      }
    ]
  },
  {
    slug: 'meta-ads-ciblage-2026',
    titleFr: 'Maîtrisez Meta Ads avec les Dernières Techniques de Ciblage de 2026',
    titleAr: 'إتقان إعلانات Meta Ads بأحدث تقنيات الاستهداف 2026',
    shortFr: 'Apprenez à bâtir des stratégies publicitaires efficaces sur Facebook et Instagram, gérer vos campagnes, optimiser les coûts et analyser vos résultats.',
    shortAr: 'تعلم بناء استراتيجيات إعلانية فعّالة على منصات Meta وإنشاء الحملات وإدارتها وتحليلها وتحسين أدائها بأحدث تقنيات الاستهداف.',
    fullFr: 'Ce cours en ligne structuré en 22 leçons couvre les axes fondamentaux de Meta Ads : la stratégie publicitaire, la maîtrise des plateformes publicitaires, la création et la gestion quotidienne des campagnes, l’optimisation et l’analyse des performances, ainsi que des conseils pratiques pour obtenir des résultats durables.',
    fullAr: 'تغطي هذه الدورة الإلكترونية المنظمة في 22 درساً المحاور الأساسية لإعلانات Meta Ads: استراتيجية الإعلانات، المنصات الإعلانية، الإنشاء والإدارة، التحسين والتحليل، إضافة إلى النصائح العملية لتحقيق نتائج مستدامة.',
    category: 'Marketing Digital',
    coverUrl: '/assets/aistudio/2d6f2391-1592-46b7-8ea0-851dd789fee9_ad2b9123.png',
    priceDzd: 29000,
    durationLabel: '',
    pricingNoteFr: '',
    pricingNoteAr: '',
    sortOrder: 2,
    learnPoints: [
      { fr: 'Structurer une stratégie publicitaire cohérente sur Meta', ar: 'بناء استراتيجية إعلانية متكاملة على منصات Meta' },
      { fr: 'Maîtriser les plateformes publicitaires Facebook & Instagram', ar: 'التحكم في المنصات الإعلانية (فيسبوك وإنستغرام)' },
      { fr: 'Créer, configurer et piloter vos campagnes publicitaires', ar: 'إنشاء وإدارة الحملات الإعلانية بفعالية' },
      { fr: 'Optimiser les budgets et analyser les indicateurs clés', ar: 'تحسين الأداء وتحليل النتائج والمؤشرات' },
      { fr: 'Appliquer des conseils pratiques et éviter les erreurs courantes', ar: 'تطبيق نصائح عملية وتجنب الأخطاء الشائعة' }
    ],
    modules: [
      {
        fr: 'Module 1 — Stratégie publicitaire',
        ar: 'الوحدة 1 — استراتيجية الإعلانات',
        lessons: [
          { fr: 'Fondamentaux de la stratégie publicitaire Meta', ar: 'أساسيات استراتيجية الإعلانات على Meta', free: true, descFr: 'Vue d’ensemble des principes d’une stratégie publicitaire efficace.', descAr: 'نظرة عامة على مبادئ بناء استراتيجية إعلانية ناجحة.' },
          { fr: 'Définir des objectifs publicitaires pertinents', ar: 'تحديد أهداف الحملات الإعلانية' },
          { fr: 'Comprendre le parcours de conversion client', ar: 'فهم مسار العميل والتحويل' },
          { fr: 'Planifier le budget et structurer l’offre', ar: 'تخطيط الميزانية وهيكلة العرض' }
        ]
      },
      {
        fr: 'Module 2 — Plateformes publicitaires',
        ar: 'الوحدة 2 — المنصات الإعلانية',
        lessons: [
          { fr: 'Panorama de l’écosystème publicitaire Meta', ar: 'نظرة على المنصات الإعلانية لـ Meta' },
          { fr: 'Configuration du compte publicitaire', ar: 'إعداد الحساب الإعلاني' },
          { fr: 'Navigation dans le gestionnaire de publicités', ar: 'استخدام مدير الإعلانات' },
          { fr: 'Ciblage et construction des audiences', ar: 'تقنيات الاستهداف وبناء الجماهير' }
        ]
      },
      {
        fr: 'Module 3 — Création et gestion',
        ar: 'الوحدة 3 — الإنشاء والإدارة',
        lessons: [
          { fr: 'Structure d’une campagne, ensembles et annonces', ar: 'هيكلة الحملة والمجموعات الإعلانية والإعلانات' },
          { fr: 'Choix des formats et placements publicitaires', ar: 'اختيار الصيغ ومواضع الظهور' },
          { fr: 'Préparation des messages et visuels publicitaires', ar: 'إعداد الرسائل والمحتوى الإعلاني' },
          { fr: 'Lancement d’une campagne étape par étape', ar: 'إطلاق الحملة خطوة بخطوة' },
          { fr: 'Suivi quotidien et gestion active', ar: 'المتابعة اليومية وإدارة الحملات' }
        ]
      },
      {
        fr: 'Module 4 — Optimisation et analyse',
        ar: 'الوحدة 4 — التحسين والتحليل',
        lessons: [
          { fr: 'Lecture des indicateurs de performance (KPI)', ar: 'قراءة مؤشرات الأداء الأساسية' },
          { fr: 'Analyser les campagnes et repérer les blocages', ar: 'تحليل الحملات وتحديد نقاط التحسين' },
          { fr: 'Méthodes de test sur les audiences et créations', ar: 'اختبار الجماهير والمحتوى الإعلاني' },
          { fr: 'Optimisation du budget et du coût par résultat', ar: 'تحسين الميزانية وتكلفة النتيجة' },
          { fr: 'Synthèse des résultats et prise de décision', ar: 'إعداد التقارير واتخاذ القرارات' }
        ]
      },
      {
        fr: 'Module 5 — Conseils pratiques',
        ar: 'الوحدة 5 — النصائح العملية',
        lessons: [
          { fr: 'Erreurs fréquentes à éviter en publicité Meta', ar: 'أخطاء شائعة يجب تجنبها' },
          { fr: 'Bonnes pratiques pour stabiliser ses campagnes', ar: 'ممارسات عملية لاستقرار الأداء' },
          { fr: 'Gestion progressive de la croissance des campagnes', ar: 'التوسع التدريجي في الحملات' },
          { fr: 'Plan d’action et conseils de mise en pratique', ar: 'خطة العمل والنصائح الختامية' }
        ]
      }
    ]
  }
];

async function seedLegacyCourses(): Promise<void> {
  if (!pool) return;
  try {
    await pool.query(
      `UPDATE courses
       SET pricing_note_fr = '', pricing_note_ar = '', updated_at = NOW()
       WHERE pricing_note_fr LIKE '%restent à confirmer%'
          OR pricing_note_ar LIKE '%قيد المراجعة%'`
    );
  } catch {}
  for (const c of LEGACY_COURSES_SEED) {
    const existing = await pool.query(`SELECT id, cover_url FROM courses WHERE slug = $1`, [c.slug]);
    if (existing.rows.length > 0) {
      if (c.slug === 'wordpress-sites-professionnels' && existing.rows[0].cover_url === '/assets/courses/wordpress.jpg') {
        await pool.query(
          `UPDATE courses SET cover_url = $1, updated_at = NOW() WHERE id = $2`,
          ['/assets/aistudio/Capture-decran-2025-12-30-a-12.45.54-PM-2048x1330_1f57b589.webp', existing.rows[0].id]
        );
      }
      if (c.slug === 'meta-ads-ciblage-2026' && existing.rows[0].cover_url === '/assets/courses/meta-ads.jpg') {
        await pool.query(
          `UPDATE courses SET cover_url = $1, updated_at = NOW() WHERE id = $2`,
          [c.coverUrl, existing.rows[0].id]
        );
      }
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const courseId = crypto.randomUUID();
      await client.query(
        `INSERT INTO courses (
          id, slug, title_fr, title_ar, short_desc_fr, short_desc_ar,
          full_desc_fr, full_desc_ar, learn_points, category, cover_url,
          price_dzd, duration_label, pricing_note_fr, pricing_note_ar, is_published, sort_order
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,TRUE,$16)`,
        [
          courseId, c.slug, c.titleFr, c.titleAr, c.shortFr, c.shortAr,
          c.fullFr, c.fullAr, JSON.stringify(c.learnPoints), c.category, c.coverUrl,
          c.priceDzd, c.durationLabel, c.pricingNoteFr, c.pricingNoteAr, c.sortOrder
        ]
      );
      let globalLessonOrder = 1;
      for (let mi = 0; mi < c.modules.length; mi++) {
        const m = c.modules[mi];
        const moduleId = crypto.randomUUID();
        await client.query(
          `INSERT INTO course_modules (id, course_id, title_fr, title_ar, sort_order)
           VALUES ($1,$2,$3,$4,$5)`,
          [moduleId, courseId, m.fr, m.ar, mi + 1]
        );
        for (let li = 0; li < m.lessons.length; li++) {
          const l = m.lessons[li];
          await client.query(
            `INSERT INTO course_lessons (
              id, course_id, module_id, title_fr, title_ar, description_fr, description_ar,
              video_url, duration_minutes, is_free_preview, sort_order
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,'',NULL,$8,$9)`,
            [
              crypto.randomUUID(), courseId, moduleId, l.fr, l.ar,
              l.descFr || '', l.descAr || '', Boolean(l.free), globalLessonOrder++
            ]
          );
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`[DB] Course seed error (${c.slug}):`, err instanceof Error ? err.message : err);
    } finally {
      client.release();
    }
  }
}

/* ----------------------------------------------------------------------------
   Crypto, Cookie, CSRF, Validation & Email Helpers
   ---------------------------------------------------------------------------- */
const VALID_STATUSES = new Set(['nouveau', 'contacte', 'inscrit', 'annule', 'termine']);
const VALID_SOURCES = new Set(['inscription', 'contact']);
const VALID_STUDENT_STATUSES = new Set(['active', 'disabled']);
const KNOWN_FIELDS = new Set([
  'id', 'ref', 'createdAt', 'fullName', 'firstName', 'lastName', 'phone', 'email',
  'course', 'mode', 'profile', 'company', 'wilaya', 'commune', 'education',
  'situation', 'availability', 'heardFrom', 'message', 'status', 'source',
  'isDemo', 'notes', 'history', 'extra', 'studentId', 'studentName', 'studentEmail',
  'studentEmailVerified', 'studentStatus'
]);

const str = (v: unknown, max = 500): string =>
  typeof v === 'string' ? v.trim().slice(0, max) : v == null ? '' : String(v).trim().slice(0, max);

const normalizeEmail = (v: unknown): string => str(v, 180).toLowerCase();

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function hashAdminPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyAdminPasswordHash(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  const expected = Buffer.from(hexHash, 'hex');
  const actual = crypto.scryptSync(password, salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  const len = Math.max(bufA.length, bufB.length);
  const padA = Buffer.alloc(len);
  const padB = Buffer.alloc(len);
  bufA.copy(padA);
  bufB.copy(padB);
  return crypto.timingSafeEqual(padA, padB) && bufA.length === bufB.length;
}

const hashToken = (token: string): string =>
  crypto.createHash('sha256').update(token).digest('hex');

function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.cookie;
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

function isSecureRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') return true;
  return false;
}

function setSessionCookie(req: Request, res: Response, name: string, token: string, maxAgeSeconds: number, cookiePath: string): void {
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
  res.append('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(req: Request, res: Response, name: string, cookiePath: string): void {
  const attrs = [
    `${name}=`,
    `Path=${cookiePath}`,
    'Max-Age=0',
    'HttpOnly'
  ];
  if (isSecureRequest(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.append('Set-Cookie', attrs.join('; '));
}

/* CSRF Guard for cookie-authenticated mutations */
function verifyCsrf(req: Request, res: Response): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  const customHdr = req.headers['x-requested-with'];
  const originHdr = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0].trim() : '';
  const host = (forwardedHost || req.headers.host || '').trim().toLowerCase();

  let originHostMatches = false;
  if (originHdr) {
    try {
      const originHost = new URL(originHdr).host.toLowerCase();
      const allowedHosts = new Set([host]);
      if (APP_URL_ENV) {
        try { allowedHosts.add(new URL(APP_URL_ENV).host.toLowerCase()); } catch { /* ignore */ }
      }
      originHostMatches = allowedHosts.has(originHost);
    } catch {
      originHostMatches = false;
    }
    if (!originHostMatches) {
      res.status(403).json({ error: 'Cross-site request blocked', code: 'CSRF_ORIGIN' });
      return false;
    }
    return true;
  }

  /* When Origin header is absent (same-origin or non-browser client), require explicit header on cookie mutations */
  if (customHdr === 'RochdPro') return true;
  /* Allow Bearer-only API clients without cookie */
  if (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')) return true;
  res.status(403).json({ error: 'CSRF protection header missing', code: 'CSRF_HEADER' });
  return false;
}

function getBaseAppUrl(req: Request): string {
  if (APP_URL_ENV && /^https?:\/\//i.test(APP_URL_ENV) && !APP_URL_ENV.includes('MY_APP_URL')) {
    return APP_URL_ENV;
  }
  const proto = isSecureRequest(req) ? 'https' : 'http';
  const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0].trim() : '';
  const host = forwardedHost || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function parseAlgerianPhone(raw: unknown): { valid: boolean; normalized: string } {
  const cleaned = str(raw, 40).replace(/[\s\-().]/g, '');
  const mLocal = cleaned.match(/^0([567]\d{8})$/);
  if (mLocal) return { valid: true, normalized: `+213${mLocal[1]}` };
  const mIntl = cleaned.match(/^(?:\+213|00213)([567]\d{8})$/);
  if (mIntl) return { valid: true, normalized: `+213${mIntl[1]}` };
  return { valid: false, normalized: '' };
}

function isValidEmailFormat(raw: unknown, allowEmpty = false): boolean {
  const v = normalizeEmail(raw);
  if (!v) return allowEmpty;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
}

function isStrongPassword(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  if (raw.length < 8 || raw.length > 128) return false;
  return /[a-zA-Z]/.test(raw) && /\d/.test(raw);
}

function isValidDate(raw: unknown): boolean {
  if (!raw) return false;
  const t = Date.parse(String(raw));
  return Number.isFinite(t);
}

function rowToStudentSafe(row: Record<string, any>) {
  return {
    id: row.id,
    fullName: row.full_name || '',
    email: row.email || '',
    emailVerified: Boolean(row.email_verified),
    status: row.status || 'active',
    phone: row.phone || '',
    wilaya: row.wilaya || '',
    commune: row.commune || '',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : (row.updated_at ? String(row.updated_at) : ''),
    lastLoginAt: row.last_login_at instanceof Date ? row.last_login_at.toISOString() : (row.last_login_at ? String(row.last_login_at) : ''),
    applicationCount: row.application_count != null ? Number(row.application_count) : undefined
  };
}

function rowToRecordAdmin(row: Record<string, any>) {
  const extra = row.extra && typeof row.extra === 'object' && !Array.isArray(row.extra) ? row.extra : {};
  return {
    ...extra,
    id: row.id,
    ref: row.ref,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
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

/* Student-facing view NEVER exposes internal notes, history, or admin fields */
function rowToApplicationStudent(row: Record<string, any>) {
  return {
    id: row.id,
    ref: row.ref,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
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

/* Resend Email Sender (server-side only) */
async function sendResendEmail(params: { to: string; subject: string; html: string; text: string }): Promise<{ sent: boolean; reason?: string }> {
  if (!RESEND_API_KEY) {
    return { sent: false, reason: 'RESEND_API_KEY not configured' };
  }
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: RESEND_FROM_EMAIL,
        to: [params.to],
        subject: params.subject,
        html: params.html,
        text: params.text
      })
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      console.error('[Resend] Send failed:', resp.status, errText.slice(0, 200));
      return { sent: false, reason: `Resend HTTP ${resp.status}` };
    }
    return { sent: true };
  } catch (err) {
    console.error('[Resend] Network error:', err instanceof Error ? err.message : err);
    return { sent: false, reason: 'Email delivery error' };
  }
}

function buildActionEmailHtml(opts: {
  titleFr: string;
  bodyFr: string;
  ctaFr: string;
  titleAr: string;
  bodyAr: string;
  ctaAr: string;
  name: string;
  link: string;
  expiryNoteFr: string;
  expiryNoteAr: string;
}): string {
  const safeName = escapeHtml(opts.name);
  const safeLink = escapeHtml(opts.link);
  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#F4F6FA;font-family:Arial,Helvetica,sans-serif;color:#0C0F1A">
  <div style="max-width:560px;margin:0 auto;background:#FFFFFF;border-radius:16px;border:1px solid #E2E8F0;overflow:hidden">
    <div style="background:#0C0F1A;padding:22px 28px;color:#FFFFFF">
      <strong style="font-size:20px;letter-spacing:-0.02em">Rochd<span style="color:#FF8A3D">Pro</span></strong>
    </div>
    <div style="padding:28px">
      <h2 style="margin:0 0 10px;font-size:19px">${escapeHtml(opts.titleFr)}</h2>
      <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#475569">Bonjour ${safeName},<br>${escapeHtml(opts.bodyFr)}</p>
      <p style="margin:0 0 10px">
        <a href="${safeLink}" style="display:inline-block;padding:12px 24px;border-radius:10px;background:#E94B16;color:#FFFFFF;font-weight:700;text-decoration:none;font-size:14px">${escapeHtml(opts.ctaFr)}</a>
      </p>
      <p style="margin:10px 0 24px;font-size:12px;color:#64748B">${escapeHtml(opts.expiryNoteFr)}</p>
      <hr style="border:0;border-top:1px solid #E2E8F0;margin:24px 0">
      <div dir="rtl" style="text-align:right;font-family:Arial,Tahoma,sans-serif">
        <h2 style="margin:0 0 10px;font-size:19px">${escapeHtml(opts.titleAr)}</h2>
        <p style="margin:0 0 18px;font-size:14px;line-height:1.7;color:#475569">مرحباً ${safeName}،<br>${escapeHtml(opts.bodyAr)}</p>
        <p style="margin:0 0 10px">
          <a href="${safeLink}" style="display:inline-block;padding:12px 24px;border-radius:10px;background:#E94B16;color:#FFFFFF;font-weight:700;text-decoration:none;font-size:14px">${escapeHtml(opts.ctaAr)}</a>
        </p>
        <p style="margin:10px 0 0;font-size:12px;color:#64748B">${escapeHtml(opts.expiryNoteAr)}</p>
      </div>
    </div>
    <div style="padding:14px 28px;background:#F8FAFC;border-top:1px solid #E2E8F0;font-size:11px;color:#64748B">
      Rochd Pro · 94 Avenue des Frères Abdeslami, Vieux Kouba, Alger
    </div>
  </div>
</body></html>`;
}

async function generateNextRefTx(client: pg.PoolClient, year?: number): Promise<string> {
  await client.query('SELECT pg_advisory_xact_lock(98451237)');
  const yr = year || new Date().getFullYear();
  const prefix = `RP-${yr}-`;
  const res = await client.query(`SELECT ref FROM requests WHERE ref LIKE $1`, [`${prefix}%`]);
  let maxSeq = 0;
  for (const r of res.rows) {
    if (typeof r.ref === 'string' && r.ref.startsWith(prefix)) {
      const n = parseInt(r.ref.slice(prefix.length), 10);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  return `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
}

/* Session Creators (persisted in Neon PostgreSQL) */
async function createAdminSession(username: string): Promise<{ token: string; expiresAt: string; username: string }> {
  if (!pool) throw new Error('Database not configured');
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + DAY_MS);
  await pool.query(
    `INSERT INTO admin_sessions (token_hash, username, expires_at) VALUES ($1, $2, $3)`,
    [tokenHash, username, expiresAt.toISOString()]
  );
  return { token, username, expiresAt: expiresAt.toISOString() };
}

async function createStudentSession(studentId: string, rememberMe: boolean): Promise<{ token: string; expiresAt: string; maxAgeSec: number }> {
  if (!pool) throw new Error('Database not configured');
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(token);
  const maxAgeMs = rememberMe ? REMEMBER_DAYS * DAY_MS : DAY_MS;
  const expiresAt = new Date(Date.now() + maxAgeMs);
  await pool.query(
    `INSERT INTO student_sessions (token_hash, student_id, remember_me, expires_at) VALUES ($1, $2, $3, $4)`,
    [tokenHash, studentId, Boolean(rememberMe), expiresAt.toISOString()]
  );
  return { token, expiresAt: expiresAt.toISOString(), maxAgeSec: Math.floor(maxAgeMs / 1000) };
}

/* Rate Limiter Factory */
function makeRateLimiter(maxHits: number, windowMs: number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return (key: string): boolean => {
    const now = Date.now();
    const e = buckets.get(key);
    if (!e || now > e.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    e.count += 1;
    return e.count <= maxHits;
  };
}
const limitAdminAuth = makeRateLimiter(20, 15 * 60_000);
const limitStudentLogin = makeRateLimiter(15, 15 * 60_000);
const limitStudentRegister = makeRateLimiter(10, 15 * 60_000);
const limitStudentEmail = makeRateLimiter(6, 15 * 60_000);
const limitPurchaseOrder = makeRateLimiter(15, 15 * 60_000);
const limitProofUpload = makeRateLimiter(20, 15 * 60_000);

/* ----------------------------------------------------------------------------
   Demo Data Builder (used only when Admin explicitly clicks Load Demo)
   ---------------------------------------------------------------------------- */
const DEMO_SEED_SPEC = [
  { fn: 'Amine', ln: 'Benali', course: 'Développement Web', mode: 'Présentiel', profile: 'Particulier', wilaya: 'Alger', commune: 'Kouba', edu: 'Bac+2', sit: 'Étudiant', avail: 'Soir', heard: 'Instagram', status: 'inscrit', source: 'inscription', daysAgo: 1 },
  { fn: 'Sara', ln: 'Khelifi', course: 'Marketing Digital', mode: 'En ligne', profile: 'Indépendant', wilaya: 'Oran', commune: 'Es Sénia', edu: 'Licence', sit: 'Entrepreneur', avail: 'Après-midi', heard: 'Facebook', status: 'contacte', source: 'inscription', daysAgo: 2 },
  { fn: 'Yacine', ln: 'Mansouri', course: 'Power BI', mode: 'Sur mesure', profile: 'Entreprise', company: 'Atlas Logistics (Démo)', wilaya: 'Alger', commune: 'Hydra', edu: 'Master et plus', sit: 'Salarié', avail: 'Matin', heard: 'YouTube', status: 'nouveau', source: 'inscription', daysAgo: 2 },
  { fn: 'Lina', ln: 'Boudiaf', course: 'Infographie', mode: 'Présentiel', profile: 'Particulier', wilaya: 'Blida', commune: 'Blida', edu: 'Baccalauréat', sit: 'Étudiant', avail: 'Week-end', heard: 'TikTok', status: 'inscrit', source: 'inscription', daysAgo: 3 },
  { fn: 'Mehdi', ln: 'Touati', course: 'Intelligence Artificielle avec Python', mode: 'En ligne', profile: 'Particulier', wilaya: 'Constantine', commune: 'El Khroub', edu: 'Master et plus', sit: "Demandeur d'emploi", avail: 'Soir', heard: 'YouTube', status: 'nouveau', source: 'inscription', daysAgo: 4 },
  { fn: 'Nadia', ln: 'Chergui', course: 'Comptabilité et Gestion Financière', mode: 'Présentiel', profile: 'Particulier', wilaya: 'Tipaza', commune: 'Koléa', edu: 'Licence', sit: 'Salarié', avail: 'Week-end', heard: 'Bouche à oreille', status: 'contacte', source: 'inscription', daysAgo: 5 },
  { fn: 'Sofiane', ln: 'Haddad', course: 'Excel Avancé', mode: 'Sur mesure', profile: 'Entreprise', company: 'Numidia Tech (Démo)', wilaya: 'Sétif', commune: 'Sétif', edu: 'Bac+2', sit: 'Salarié', avail: 'Matin', heard: 'Autre', status: 'inscrit', source: 'inscription', daysAgo: 6 },
  { fn: 'Imane', ln: 'Ziane', course: 'Création de site web avec WordPress', mode: 'En ligne', profile: 'Indépendant', wilaya: 'Béjaïa', commune: 'Béjaïa', edu: 'Licence', sit: 'Entrepreneur', avail: 'Soir', heard: 'Instagram', status: 'nouveau', source: 'inscription', daysAgo: 7 },
  { fn: 'Rami', ln: 'Meziane', course: 'Bureautique', mode: 'Présentiel', profile: 'Particulier', wilaya: 'Alger', commune: 'Hussein Dey', edu: 'Niveau secondaire', sit: "Demandeur d'emploi", avail: 'Matin', heard: 'Facebook', status: 'contacte', source: 'inscription', daysAgo: 8 },
  { fn: 'Kenza', ln: 'Belkacem', course: 'Gestion des Ressources Humaines', mode: 'Présentiel', profile: 'Particulier', wilaya: 'Tizi Ouzou', commune: 'Tizi Ouzou', edu: 'Master et plus', sit: 'Salarié', avail: 'Week-end', heard: 'Bouche à oreille', status: 'inscrit', source: 'inscription', daysAgo: 10 },
  { fn: 'Walid', ln: 'Saadi', course: 'Entrepreneuriat et Gestion de Projet', mode: 'En ligne', profile: 'Indépendant', wilaya: 'Annaba', commune: 'Annaba', edu: 'Licence', sit: 'Entrepreneur', avail: 'Soir', heard: 'TikTok', status: 'nouveau', source: 'inscription', daysAgo: 11 },
  { fn: 'Meriem', ln: 'Ouali', course: 'Éducatrice de la Petite Enfance', mode: 'Présentiel', profile: 'Particulier', wilaya: 'Boumerdès', commune: 'Boumerdès', edu: 'Baccalauréat', sit: "Demandeur d'emploi", avail: 'Matin', heard: 'Facebook', status: 'contacte', source: 'inscription', daysAgo: 12 },
  { fn: 'Bilal', ln: 'Ferah', course: "Agent d'accueil", mode: 'Présentiel', profile: 'Particulier', wilaya: 'Alger', commune: 'Bab El Oued', edu: 'Niveau secondaire', sit: "Demandeur d'emploi", avail: 'Après-midi', heard: 'Autre', status: 'annule', source: 'inscription', daysAgo: 13 },
  { fn: 'Ines', ln: 'Djerroud', course: 'Développement Web', mode: 'En ligne', profile: 'Particulier', wilaya: 'Tlemcen', commune: 'Tlemcen', edu: 'Licence', sit: 'Étudiant', avail: 'Soir', heard: 'Instagram', status: 'nouveau', source: 'inscription', daysAgo: 14 },
  { fn: 'Tariq', ln: 'Azzouz', course: 'Power BI', mode: 'En ligne', profile: 'Indépendant', wilaya: 'Batna', commune: 'Batna', edu: 'Master et plus', sit: 'Salarié', avail: 'Week-end', heard: 'YouTube', status: 'inscrit', source: 'inscription', daysAgo: 16 },
  { fn: 'Yasmine', ln: 'Amrani', course: 'Marketing Digital', mode: 'Présentiel', profile: 'Entreprise', company: 'Horizon Media (Démo)', wilaya: 'Alger', commune: 'El Biar', edu: 'Licence', sit: 'Entrepreneur', avail: 'Après-midi', heard: 'Instagram', status: 'contacte', source: 'inscription', daysAgo: 17 },
  { fn: 'Hicham', ln: 'Kaci', course: 'Comptabilité et Gestion Financière', mode: 'En ligne', profile: 'Particulier', wilaya: 'Chlef', commune: 'Chlef', edu: 'Bac+2', sit: 'Salarié', avail: 'Soir', heard: 'Facebook', status: 'nouveau', source: 'inscription', daysAgo: 19 },
  { fn: 'Rym', ln: 'Slimani', course: 'Infographie', mode: 'Présentiel', profile: 'Particulier', wilaya: 'Alger', commune: 'Bir Mourad Raïs', edu: 'Baccalauréat', sit: 'Étudiant', avail: 'Week-end', heard: 'TikTok', status: 'contacte', source: 'inscription', daysAgo: 20 },
  { fn: 'Farid', ln: 'Guerroudj', course: 'Excel Avancé', mode: 'Présentiel', profile: 'Entreprise', company: 'Ciments Nord (Démo)', wilaya: 'Blida', commune: 'Boufarik', edu: 'Licence', sit: 'Salarié', avail: 'Matin', heard: 'Bouche à oreille', status: 'inscrit', source: 'inscription', daysAgo: 22 },
  { fn: 'Salma', ln: 'Hamidi', course: 'Création de site web avec WordPress', mode: 'En ligne', profile: 'Indépendant', wilaya: 'Oran', commune: 'Oran', edu: 'Licence', sit: 'Entrepreneur', avail: 'Soir', heard: '', status: 'nouveau', source: 'inscription', daysAgo: 23 },
  { fn: 'Adel', ln: 'Larbi', course: 'Intelligence Artificielle avec Python', mode: 'Sur mesure', profile: 'Entreprise', company: 'DataWave DZ (Démo)', wilaya: 'Alger', commune: 'Dély Ibrahim', edu: 'Master et plus', sit: 'Salarié', avail: 'Week-end', heard: 'YouTube', status: 'contacte', source: 'inscription', daysAgo: 25 },
  { fn: 'Soumia', ln: 'Bensalem', course: '', mode: '', profile: '', wilaya: '', commune: '', edu: '', sit: '', avail: '', heard: '', status: 'nouveau', source: 'contact', daysAgo: 4, msg: 'Bonjour, je souhaite connaître les horaires des prochains groupes en présentiel à Vieux Kouba.' },
  { fn: 'Mourad', ln: 'Nait', course: '', mode: '', profile: '', wilaya: '', commune: '', edu: '', sit: '', avail: '', heard: '', status: 'contacte', source: 'contact', daysAgo: 15, msg: 'Demande de devis pour une formation Excel Avancé intra-entreprise (10 collaborateurs).' },
  { fn: 'Asma', ln: 'Brahimi', course: '', mode: '', profile: '', wilaya: '', commune: '', edu: '', sit: '', avail: '', heard: '', status: 'annule', source: 'contact', daysAgo: 27, msg: 'Question concernant les modalités de cours en ligne depuis Skikda.' }
];

/* ----------------------------------------------------------------------------
   Express App & Auth Middlewares (Strict Admin / Student Separation)
   ---------------------------------------------------------------------------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  if (req.path === '/api/admin/formations/upload-image') return next();
  express.json({ limit: '2mb' })(req, res, next);
});
app.use('/uploads', express.static(PUBLIC_UPLOADS_DIR));

const requireDb = (_req: Request, res: Response, next: NextFunction) => {
  if (!pool) {
    res.status(503).json({ error: 'DATABASE_URL not configured', code: 'DB_UNCONFIGURED' });
    return;
  }
  if (!dbReady) {
    initDatabase()
      .then(() => {
        if (!dbReady) {
          res.status(503).json({ error: dbInitError || 'Database unavailable', code: 'DB_UNAVAILABLE' });
          return;
        }
        next();
      })
      .catch(() => res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' }));
    return;
  }
  next();
};

interface AdminAuthedRequest extends Request {
  adminUser?: string;
  adminTokenHash?: string;
}
interface StudentAuthedRequest extends Request {
  student?: Record<string, any>;
  studentTokenHash?: string;
}

function extractAdminToken(req: Request): { token: string; fromCookie: boolean } {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return { token: authHeader.slice(7).trim(), fromCookie: false };
  }
  const cookies = parseCookies(req);
  if (cookies[ADMIN_COOKIE_NAME]) {
    return { token: cookies[ADMIN_COOKIE_NAME], fromCookie: true };
  }
  return { token: '', fromCookie: false };
}

function extractStudentToken(req: Request): string {
  const cookies = parseCookies(req);
  return cookies[STUDENT_COOKIE_NAME] || '';
}

/* Strictly verifies ADMIN sessions ONLY (student cookies are ignored & rejected) */
const requireAdmin = async (req: AdminAuthedRequest, res: Response, next: NextFunction) => {
  try {
    const { token, fromCookie } = extractAdminToken(req);
    if (!token || token.length < 32) {
      res.status(401).json({ error: 'Admin authentication required', code: 'ADMIN_AUTH_REQUIRED' });
      return;
    }
    if (fromCookie && !verifyCsrf(req, res)) return;
    const tHash = hashToken(token);
    const result = await pool!.query(
      `SELECT username FROM admin_sessions WHERE token_hash = $1 AND expires_at > NOW()`,
      [tHash]
    );
    if (!result.rows.length) {
      res.status(401).json({ error: 'Admin session expired or invalid', code: 'ADMIN_AUTH_INVALID' });
      return;
    }
    req.adminUser = result.rows[0].username;
    req.adminTokenHash = tHash;
    next();
  } catch {
    res.status(500).json({ error: 'Admin session verification failed' });
  }
};

/* Strictly verifies STUDENT sessions ONLY (admin tokens/cookies are ignored & rejected) */
const requireStudent = async (req: StudentAuthedRequest, res: Response, next: NextFunction) => {
  try {
    const token = extractStudentToken(req);
    if (!token || token.length < 32) {
      res.status(401).json({ error: 'Student authentication required', code: 'STUDENT_AUTH_REQUIRED' });
      return;
    }
    if (!verifyCsrf(req, res)) return;
    const tHash = hashToken(token);
    const result = await pool!.query(
      `SELECT s.*, ss.token_hash
       FROM student_sessions ss
       JOIN students s ON s.id = ss.student_id
       WHERE ss.token_hash = $1 AND ss.expires_at > NOW()`,
      [tHash]
    );
    if (!result.rows.length) {
      clearSessionCookie(req, res, STUDENT_COOKIE_NAME, '/');
      res.status(401).json({ error: 'Session expired or invalid', code: 'STUDENT_AUTH_INVALID' });
      return;
    }
    const row = result.rows[0];
    if (row.status !== 'active') {
      await pool!.query(`DELETE FROM student_sessions WHERE token_hash = $1`, [tHash]);
      clearSessionCookie(req, res, STUDENT_COOKIE_NAME, '/');
      res.status(403).json({ error: 'Student account is not active', code: 'STUDENT_DISABLED' });
      return;
    }
    req.student = row;
    req.studentTokenHash = tHash;
    /* Refresh last_seen_at asynchronously without blocking request */
    pool!.query(`UPDATE student_sessions SET last_seen_at = NOW() WHERE token_hash = $1`, [tHash]).catch(() => {});
    next();
  } catch {
    res.status(500).json({ error: 'Student session verification failed' });
  }
};

/* Helper: optionally resolve authenticated student without failing public endpoints */
async function getOptionalStudent(req: Request): Promise<Record<string, any> | null> {
  const token = extractStudentToken(req);
  if (!token || token.length < 32 || !pool || !dbReady) return null;
  try {
    const r = await pool.query(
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

/* ----------------------------------------------------------------------------
   Public Health Check
   ---------------------------------------------------------------------------- */
app.get('/api/health', async (_req, res) => {
  if (pool && !dbReady) await initDatabase();
  res.json({
    ok: true,
    runtime: 'node-express',
    dbConfigured: Boolean(pool),
    dbConnected: dbReady,
    dbError: dbReady ? '' : (pool ? 'CONNECTION_FAILED' : 'MISSING_DATABASE_URL'),
    storageConfigured: isS3Configured(),
    missingStorageVars: getMissingNeonStorageVars(),
    emailConfigured: Boolean(RESEND_API_KEY)
  });
});

/* ----------------------------------------------------------------------------
   STUDENT AUTHENTICATION & ACCOUNT ROUTES (/api/student/*)
   ---------------------------------------------------------------------------- */
app.post('/api/student/register', requireDb, async (req, res) => {
  const ip = req.ip || 'unknown';
  if (!limitStudentRegister(ip)) {
    res.status(429).json({ error: 'Too many registration attempts. Please try again later.', code: 'RATE_LIMITED' });
    return;
  }
  const fullName = str(req.body?.fullName, 140);
  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const confirmPassword = typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword : '';
  const termsAccepted = req.body?.termsAccepted === true;

  if (fullName.length < 2) {
    res.status(400).json({ error: 'Full name is required', code: 'INVALID_NAME' });
    return;
  }
  if (!isValidEmailFormat(email, false)) {
    res.status(400).json({ error: 'Invalid email address', code: 'INVALID_EMAIL' });
    return;
  }
  if (!isStrongPassword(password)) {
    res.status(400).json({ error: 'Password must be at least 8 characters and contain letters and numbers', code: 'WEAK_PASSWORD' });
    return;
  }
  if (password !== confirmPassword) {
    res.status(400).json({ error: 'Passwords do not match', code: 'PASSWORD_MISMATCH' });
    return;
  }
  if (!termsAccepted) {
    res.status(400).json({ error: 'You must accept the terms of use and privacy policy', code: 'TERMS_REQUIRED' });
    return;
  }

  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    const exists = await client.query(`SELECT id FROM students WHERE email = $1`, [email]);
    if (exists.rows.length) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'An account with this email already exists', code: 'EMAIL_EXISTS' });
      return;
    }

    const studentId = crypto.randomUUID();
    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
    await client.query(
      `INSERT INTO students (id, full_name, email, password_hash, email_verified, status, terms_accepted_at)
       VALUES ($1, $2, $3, $4, FALSE, 'active', NOW())`,
      [studentId, fullName, email, passwordHash]
    );

    const rawToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + DAY_MS);
    await client.query(
      `INSERT INTO email_verification_tokens (token_hash, student_id, expires_at)
       VALUES ($1, $2, $3)`,
      [hashToken(rawToken), studentId, expiresAt.toISOString()]
    );
    await client.query('COMMIT');

    const verifyUrl = `${getBaseAppUrl(req)}/#/verify-email?token=${encodeURIComponent(rawToken)}`;
    const mail = await sendResendEmail({
      to: email,
      subject: 'Vérifiez votre email · تأكيد البريد الإلكتروني — Rochd Pro',
      html: buildActionEmailHtml({
        titleFr: 'Confirmez votre adresse email',
        bodyFr: 'Merci de vous être inscrit sur Rochd Pro. Cliquez sur le bouton ci-dessous pour activer votre compte étudiant.',
        ctaFr: 'Vérifier mon email',
        expiryNoteFr: 'Ce lien est valide pendant 24 heures et à usage unique.',
        titleAr: 'تأكيد عنوان بريدك الإلكتروني',
        bodyAr: 'شكراً لتسجيلك في مدرسة رشد برو. اضغط على الزر أدناه لتفعيل حسابك الطلابي.',
        ctaAr: 'تأكيد البريد الإلكتروني',
        expiryNoteAr: 'هذا الرابط صالح لمدة 24 ساعة ويُستخدم مرة واحدة فقط.',
        name: fullName,
        link: verifyUrl
      }),
      text: `Bonjour ${fullName}, vérifiez votre email Rochd Pro : ${verifyUrl}\n\nمرحباً ${fullName}، لتأكيد بريدك الإلكتروني: ${verifyUrl}`
    });

    res.status(201).json({
      ok: true,
      emailSent: mail.sent,
      emailNotConfigured: !RESEND_API_KEY
    });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    if (err && err.code === '23505') {
      res.status(409).json({ error: 'An account with this email already exists', code: 'EMAIL_EXISTS' });
      return;
    }
    console.error('[API] student register error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Unable to create account' });
  } finally {
    client.release();
  }
});

app.post('/api/student/verify-email', requireDb, async (req, res) => {
  const token = str(req.body?.token, 200);
  if (!token || token.length < 32) {
    res.status(400).json({ error: 'Invalid verification token', code: 'INVALID_TOKEN' });
    return;
  }
  const tHash = hashToken(token);
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    const tok = await client.query(
      `UPDATE email_verification_tokens
       SET used_at = NOW()
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
       RETURNING student_id`,
      [tHash]
    );
    if (!tok.rows.length) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Verification link is invalid or expired', code: 'TOKEN_EXPIRED' });
      return;
    }
    const studentId = tok.rows[0].student_id;
    const st = await client.query(
      `UPDATE students
       SET email_verified = TRUE, updated_at = NOW(), last_login_at = NOW()
       WHERE id = $1 AND status = 'active'
       RETURNING *`,
      [studentId]
    );
    if (!st.rows.length) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Account unavailable', code: 'ACCOUNT_DISABLED' });
      return;
    }
    /* Invalidate any other unused verification tokens for this student */
    await client.query(
      `DELETE FROM email_verification_tokens WHERE student_id = $1 AND used_at IS NULL`,
      [studentId]
    );
    await client.query('COMMIT');

    /* Auto sign in securely after verification */
    const sess = await createStudentSession(studentId, false);
    setSessionCookie(req, res, STUDENT_COOKIE_NAME, sess.token, sess.maxAgeSec, '/');
    res.json({ ok: true, student: rowToStudentSafe(st.rows[0]) });
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'Email verification failed' });
  } finally {
    client.release();
  }
});

app.post('/api/student/resend-verification', requireDb, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const ip = req.ip || 'unknown';
  if (!limitStudentEmail(`verif:${ip}`) || !limitStudentEmail(`verif:${email}`)) {
    res.status(429).json({ error: 'Too many requests. Please wait before trying again.', code: 'RATE_LIMITED' });
    return;
  }
  if (!isValidEmailFormat(email, false)) {
    res.status(400).json({ error: 'Invalid email address', code: 'INVALID_EMAIL' });
    return;
  }
  try {
    const r = await pool!.query(
      `SELECT id, full_name, email, email_verified, status FROM students WHERE email = $1`,
      [email]
    );
    let emailSent = true;
    if (r.rows.length && !r.rows[0].email_verified && r.rows[0].status === 'active') {
      const s = r.rows[0];
      await pool!.query(`DELETE FROM email_verification_tokens WHERE student_id = $1 AND used_at IS NULL`, [s.id]);
      const rawToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + DAY_MS);
      await pool!.query(
        `INSERT INTO email_verification_tokens (token_hash, student_id, expires_at) VALUES ($1, $2, $3)`,
        [hashToken(rawToken), s.id, expiresAt.toISOString()]
      );
      const verifyUrl = `${getBaseAppUrl(req)}/#/verify-email?token=${encodeURIComponent(rawToken)}`;
      const mail = await sendResendEmail({
        to: s.email,
        subject: 'Vérifiez votre email · تأكيد البريد الإلكتروني — Rochd Pro',
        html: buildActionEmailHtml({
          titleFr: 'Nouveau lien de vérification',
          bodyFr: 'Voici votre nouveau lien pour confirmer votre adresse email et activer votre compte Rochd Pro.',
          ctaFr: 'Vérifier mon email',
          expiryNoteFr: 'Ce lien est valide pendant 24 heures et à usage unique.',
          titleAr: 'رابط جديد لتأكيد البريد الإلكتروني',
          bodyAr: 'إليك رابطاً جديداً لتأكيد بريدك الإلكتروني وتفعيل حسابك في رشد برو.',
          ctaAr: 'تأكيد البريد الإلكتروني',
          expiryNoteAr: 'هذا الرابط صالح لمدة 24 ساعة ويُستخدم مرة واحدة فقط.',
          name: s.full_name,
          link: verifyUrl
        }),
        text: `Vérifiez votre email Rochd Pro : ${verifyUrl}`
      });
      emailSent = mail.sent;
    }
    /* Always return generic response so account existence isn't leaked */
    res.json({ ok: true, emailSent, emailNotConfigured: !RESEND_API_KEY });
  } catch {
    res.status(500).json({ error: 'Unable to send verification email' });
  }
});

app.post('/api/student/login', requireDb, async (req, res) => {
  const ip = req.ip || 'unknown';
  if (!limitStudentLogin(ip)) {
    res.status(429).json({ error: 'Too many login attempts. Please wait 15 minutes.', code: 'RATE_LIMITED' });
    return;
  }
  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const rememberMe = Boolean(req.body?.rememberMe);

  if (!email || !password) {
    res.status(400).json({ error: 'Email and password are required', code: 'MISSING_FIELDS' });
    return;
  }
  try {
    const r = await pool!.query(`SELECT * FROM students WHERE email = $1`, [email]);
    /* Generic error without revealing whether email exists */
    const genericFail = () => res.status(401).json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });
    if (!r.rows.length) {
      /* Perform dummy compare to reduce timing differences */
      await bcrypt.compare(password, '$2a$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW').catch(() => {});
      genericFail();
      return;
    }
    const student = r.rows[0];
    const match = await bcrypt.compare(password, student.password_hash);
    if (!match) {
      genericFail();
      return;
    }
    if (student.status === 'disabled') {
      res.status(403).json({ error: 'This account has been disabled', code: 'ACCOUNT_DISABLED' });
      return;
    }
    if (student.status === 'deletion_requested') {
      res.status(403).json({ error: 'Account deletion has been requested for this account', code: 'ACCOUNT_DELETING' });
      return;
    }
    if (!student.email_verified) {
      res.status(403).json({ error: 'Please verify your email address before signing in', code: 'EMAIL_NOT_VERIFIED' });
      return;
    }

    await pool!.query(`UPDATE students SET last_login_at = NOW() WHERE id = $1`, [student.id]);
    const sess = await createStudentSession(student.id, rememberMe);
    setSessionCookie(req, res, STUDENT_COOKIE_NAME, sess.token, sess.maxAgeSec, '/');
    res.json({ ok: true, student: rowToStudentSafe(student), expiresAt: sess.expiresAt });
  } catch {
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/student/logout', requireDb, async (req, res) => {
  if (!verifyCsrf(req, res)) return;
  const token = extractStudentToken(req);
  try {
    if (token && token.length >= 32) {
      await pool!.query(`DELETE FROM student_sessions WHERE token_hash = $1`, [hashToken(token)]);
    }
  } catch { /* ignore */ }
  clearSessionCookie(req, res, STUDENT_COOKIE_NAME, '/');
  res.json({ ok: true });
});

app.get('/api/student/me', requireDb, async (req, res) => {
  const token = extractStudentToken(req);
  if (!token || token.length < 32) {
    res.json({ authenticated: false, student: null });
    return;
  }
  try {
    const r = await pool!.query(
      `SELECT s.*
       FROM student_sessions ss
       JOIN students s ON s.id = ss.student_id
       WHERE ss.token_hash = $1 AND ss.expires_at > NOW()`,
      [hashToken(token)]
    );
    if (!r.rows.length || r.rows[0].status !== 'active') {
      clearSessionCookie(req, res, STUDENT_COOKIE_NAME, '/');
      res.json({ authenticated: false, student: null });
      return;
    }
    res.json({ authenticated: true, student: rowToStudentSafe(r.rows[0]) });
  } catch {
    res.status(500).json({ error: 'Unable to check session' });
  }
});

app.patch('/api/student/me', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  const studentId = req.student!.id;
  const fullName = str(req.body?.fullName, 140);
  const phoneRaw = str(req.body?.phone, 40);
  const wilaya = str(req.body?.wilaya, 100);
  const commune = str(req.body?.commune, 120);

  if (fullName.length < 2) {
    res.status(400).json({ error: 'Full name is required', code: 'INVALID_NAME' });
    return;
  }
  let phone = '';
  if (phoneRaw) {
    const parsed = parseAlgerianPhone(phoneRaw);
    if (!parsed.valid) {
      res.status(400).json({ error: 'Invalid Algerian phone number', code: 'INVALID_PHONE' });
      return;
    }
    phone = parsed.normalized;
  }

  try {
    const updated = await pool!.query(
      `UPDATE students
       SET full_name = $1, phone = $2, wilaya = $3, commune = $4, updated_at = NOW()
       WHERE id = $5
       RETURNING *`,
      [fullName, phone, wilaya, commune, studentId]
    );
    res.json({ ok: true, student: rowToStudentSafe(updated.rows[0]) });
  } catch {
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

app.post('/api/student/change-password', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  const studentId = req.student!.id;
  const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  const confirmPassword = typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword : '';

  if (!currentPassword || !isStrongPassword(newPassword)) {
    res.status(400).json({ error: 'Current password required and new password must be at least 8 characters with letters and numbers', code: 'WEAK_PASSWORD' });
    return;
  }
  if (newPassword !== confirmPassword) {
    res.status(400).json({ error: 'Passwords do not match', code: 'PASSWORD_MISMATCH' });
    return;
  }
  try {
    const ok = await bcrypt.compare(currentPassword, req.student!.password_hash);
    if (!ok) {
      res.status(401).json({ error: 'Current password is incorrect', code: 'INVALID_CURRENT_PASSWORD' });
      return;
    }
    const newHash = await bcrypt.hash(newPassword, BCRYPT_COST);
    await pool!.query(`UPDATE students SET password_hash = $1, updated_at = NOW() WHERE id = $2`, [newHash, studentId]);
    /* Revoke all other active sessions for security */
    await pool!.query(
      `DELETE FROM student_sessions WHERE student_id = $1 AND token_hash <> $2`,
      [studentId, req.studentTokenHash]
    );
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to change password' });
  }
});

app.post('/api/student/forgot-password', requireDb, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const ip = req.ip || 'unknown';
  if (!limitStudentEmail(`reset:${ip}`) || !limitStudentEmail(`reset:${email}`)) {
    res.status(429).json({ error: 'Too many password reset requests. Please try again later.', code: 'RATE_LIMITED' });
    return;
  }
  if (!isValidEmailFormat(email, false)) {
    res.status(400).json({ error: 'Invalid email address', code: 'INVALID_EMAIL' });
    return;
  }
  try {
    const r = await pool!.query(`SELECT id, full_name, email, status FROM students WHERE email = $1`, [email]);
    if (r.rows.length && r.rows[0].status === 'active') {
      const s = r.rows[0];
      await pool!.query(`DELETE FROM password_reset_tokens WHERE student_id = $1 AND used_at IS NULL`, [s.id]);
      const rawToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); /* 1 hour */
      await pool!.query(
        `INSERT INTO password_reset_tokens (token_hash, student_id, expires_at) VALUES ($1, $2, $3)`,
        [hashToken(rawToken), s.id, expiresAt.toISOString()]
      );
      const resetUrl = `${getBaseAppUrl(req)}/#/reset-password?token=${encodeURIComponent(rawToken)}`;
      await sendResendEmail({
        to: s.email,
        subject: 'Réinitialisation du mot de passe · استعادة كلمة المرور — Rochd Pro',
        html: buildActionEmailHtml({
          titleFr: 'Réinitialisez votre mot de passe',
          bodyFr: 'Vous avez demandé la réinitialisation de votre mot de passe étudiant Rochd Pro. Cliquez sur le bouton ci-dessous.',
          ctaFr: 'Choisir un nouveau mot de passe',
          expiryNoteFr: 'Ce lien est valide pendant 1 heure et à usage unique. Si vous n\'êtes pas à l\'origine de cette demande, ignorez cet email.',
          titleAr: 'إعادة تعيين كلمة المرور',
          bodyAr: 'لقد طلبت إعادة تعيين كلمة المرور الخاصة بحسابك الطلابي في رشد برو. اضغط على الزر أدناه لاختيار كلمة مرور جديدة.',
          ctaAr: 'تعيين كلمة مرور جديدة',
          expiryNoteAr: 'هذا الرابط صالح لمدة ساعة واحدة ويُستخدم مرة واحدة فقط. إذا لم تطلب ذلك، يمكنك تجاهل هذه الرسالة.',
          name: s.full_name,
          link: resetUrl
        }),
        text: `Réinitialisez votre mot de passe Rochd Pro : ${resetUrl}`
      });
    }
    /* Always generic response so account existence is never leaked */
    res.json({ ok: true, emailNotConfigured: !RESEND_API_KEY });
  } catch {
    res.status(500).json({ error: 'Unable to process reset request' });
  }
});

app.post('/api/student/reset-password', requireDb, async (req, res) => {
  const token = str(req.body?.token, 200);
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  const confirmPassword = typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword : '';

  if (!token || token.length < 32) {
    res.status(400).json({ error: 'Invalid reset token', code: 'INVALID_TOKEN' });
    return;
  }
  if (!isStrongPassword(newPassword)) {
    res.status(400).json({ error: 'Password must be at least 8 characters and contain letters and numbers', code: 'WEAK_PASSWORD' });
    return;
  }
  if (newPassword !== confirmPassword) {
    res.status(400).json({ error: 'Passwords do not match', code: 'PASSWORD_MISMATCH' });
    return;
  }

  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    const tok = await client.query(
      `UPDATE password_reset_tokens
       SET used_at = NOW()
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
       RETURNING student_id`,
      [hashToken(token)]
    );
    if (!tok.rows.length) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Reset link is invalid or expired', code: 'TOKEN_EXPIRED' });
      return;
    }
    const studentId = tok.rows[0].student_id;
    const newHash = await bcrypt.hash(newPassword, BCRYPT_COST);
    await client.query(`UPDATE students SET password_hash = $1, updated_at = NOW() WHERE id = $2`, [newHash, studentId]);
    /* Revoke ALL existing sessions & unused reset tokens */
    await client.query(`DELETE FROM student_sessions WHERE student_id = $1`, [studentId]);
    await client.query(`DELETE FROM password_reset_tokens WHERE student_id = $1 AND used_at IS NULL`, [studentId]);
    await client.query('COMMIT');
    clearSessionCookie(req, res, STUDENT_COOKIE_NAME, '/');
    res.json({ ok: true });
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'Password reset failed' });
  } finally {
    client.release();
  }
});

app.get('/api/student/applications', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  try {
    const r = await pool!.query(
      `SELECT id, ref, created_at, full_name, first_name, last_name, phone, email,
              course, mode, profile, company, wilaya, commune, education, situation,
              availability, heard_from, message, status, source
       FROM requests
       WHERE student_id = $1
       ORDER BY created_at DESC`,
      [req.student!.id]
    );
    res.json(r.rows.map(rowToApplicationStudent));
  } catch {
    res.status(500).json({ error: 'Failed to load applications' });
  }
});

/* Strict ownership check (prevents IDOR across student accounts) */
app.get('/api/student/applications/:id', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  const appId = str(req.params.id, 120);
  try {
    const r = await pool!.query(
      `SELECT id, ref, created_at, full_name, first_name, last_name, phone, email,
              course, mode, profile, company, wilaya, commune, education, situation,
              availability, heard_from, message, status, source
       FROM requests
       WHERE id = $1 AND student_id = $2`,
      [appId, req.student!.id]
    );
    if (!r.rows.length) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    res.json(rowToApplicationStudent(r.rows[0]));
  } catch {
    res.status(500).json({ error: 'Failed to load application' });
  }
});

app.post('/api/student/request-deletion', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) {
    res.status(400).json({ error: 'Password confirmation is required', code: 'PASSWORD_REQUIRED' });
    return;
  }
  try {
    const ok = await bcrypt.compare(password, req.student!.password_hash);
    if (!ok) {
      res.status(401).json({ error: 'Incorrect password', code: 'INVALID_CREDENTIALS' });
      return;
    }
    await pool!.query(
      `UPDATE students SET status = 'deletion_requested', updated_at = NOW() WHERE id = $1`,
      [req.student!.id]
    );
    await pool!.query(`DELETE FROM student_sessions WHERE student_id = $1`, [req.student!.id]);
    clearSessionCookie(req, res, STUDENT_COOKIE_NAME, '/');
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to submit deletion request' });
  }
});

/* ----------------------------------------------------------------------------
   PUBLIC / STUDENT-AUTHENTICATED REQUEST SUBMISSION
   - source='inscription' REQUIRES verified active student session & uses req.student.id
   - source='contact' stays public (and optionally links student_id if signed in)
   ---------------------------------------------------------------------------- */
app.post('/api/requests', requireDb, async (req, res) => {
  const b = req.body || {};
  const source = b.source === 'contact' ? 'contact' : 'inscription';

  /* NEVER accept student_id from request body — derive strictly from server session */
  let sessionStudent: Record<string, any> | null = null;
  if (source === 'inscription') {
    if (!verifyCsrf(req, res)) return;
    sessionStudent = await getOptionalStudent(req);
    if (!sessionStudent) {
      res.status(401).json({ error: 'Please sign in to submit a course registration', code: 'STUDENT_AUTH_REQUIRED' });
      return;
    }
    if (!sessionStudent.email_verified) {
      res.status(403).json({ error: 'Please verify your email address before registering', code: 'EMAIL_NOT_VERIFIED' });
      return;
    }
  } else {
    sessionStudent = await getOptionalStudent(req);
  }

  const firstName = str(b.firstName, 120);
  const lastName = str(b.lastName, 120);
  const phoneParsed = parseAlgerianPhone(b.phone);
  const email = sessionStudent && source === 'inscription'
    ? sessionStudent.email
    : normalizeEmail(b.email);

  if (!firstName || !lastName) {
    res.status(400).json({ error: 'First name and last name are required' });
    return;
  }
  if (!phoneParsed.valid) {
    res.status(400).json({ error: 'Invalid Algerian phone number' });
    return;
  }
  if (!isValidEmailFormat(email, true)) {
    res.status(400).json({ error: 'Invalid email address' });
    return;
  }
  if (source === 'inscription' && (!str(b.course, 180) || !str(b.mode, 80) || !str(b.profile, 80) || !str(b.wilaya, 100))) {
    res.status(400).json({ error: 'Course, mode, profile, and wilaya are required' });
    return;
  }
  if (source === 'contact' && !str(b.message, 2000)) {
    res.status(400).json({ error: 'Message is required' });
    return;
  }

  const courseName = str(b.course, 180);
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');

    /* Prevent accidental duplicate course applications within 24h while active */
    if (source === 'inscription' && sessionStudent) {
      const dup = await client.query(
        `SELECT ref FROM requests
         WHERE student_id = $1 AND course = $2 AND source = 'inscription'
           AND status IN ('nouveau','contacte') AND created_at > NOW() - INTERVAL '24 hours'
         LIMIT 1`,
        [sessionStudent.id, courseName]
      );
      if (dup.rows.length) {
        await client.query('ROLLBACK');
        res.status(409).json({
          error: `You already submitted a recent application for this course (${dup.rows[0].ref})`,
          code: 'DUPLICATE_APPLICATION',
          existingRef: dup.rows[0].ref
        });
        return;
      }
    }

    const ref = await generateNextRefTx(client);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const fullName = `${firstName} ${lastName}`.trim();
    const history = [{ status: 'nouveau', at: now }];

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
        JSON.stringify(history), sessionStudent ? sessionStudent.id : null
      ]
    );

    /* Optionally hydrate student phone/wilaya/commune if still blank */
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

    await client.query('COMMIT');
    res.status(201).json(rowToApplicationStudent(inserted.rows[0]));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[API] POST /api/requests error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Unable to save request' });
  } finally {
    client.release();
  }
});

/* ----------------------------------------------------------------------------
   ADMIN AUTHENTICATION & MANAGEMENT ROUTES (/api/admin/*)
   - Preserves all existing functionality & adds read/manage access to students
   - Completely isolated from student accounts and cookies
   ---------------------------------------------------------------------------- */
app.get('/api/admin/auth/status', async (req, res) => {
  if (pool && !dbReady) await initDatabase();
  const envPasswordActive = Boolean(ENV_ADMIN_PASS);
  let hasStoredAdmin = false;
  let authenticated = false;
  let username = '';

  if (pool && dbReady) {
    try {
      const cred = await pool.query(`SELECT username FROM admin_credentials WHERE id = 1`);
      hasStoredAdmin = cred.rows.length > 0;
      const { token } = extractAdminToken(req);
      if (token.length >= 32) {
        const sess = await pool.query(
          `SELECT username FROM admin_sessions WHERE token_hash = $1 AND expires_at > NOW()`,
          [hashToken(token)]
        );
        if (sess.rows.length) {
          authenticated = true;
          username = sess.rows[0].username;
        }
      }
    } catch { /* ignore transient */ }
  }

  res.json({
    runtime: 'node-express',
    dbConfigured: Boolean(pool),
    dbConnected: dbReady,
    dbError: dbReady ? '' : (pool ? 'CONNECTION_FAILED' : 'MISSING_DATABASE_URL'),
    envPasswordActive,
    setupRequired: Boolean(pool && dbReady && !envPasswordActive && !hasStoredAdmin),
    authenticated,
    username
  });
});

app.post('/api/admin/setup', requireDb, async (req, res) => {
  if (!limitAdminAuth(req.ip || 'unknown')) {
    res.status(429).json({ error: 'Too many attempts. Try again later.' });
    return;
  }
  if (ENV_ADMIN_PASS) {
    res.status(409).json({ error: 'Admin password is managed by environment secrets' });
    return;
  }
  const username = str(req.body?.username, 60) || 'admin';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (password.length < 8) {
    res.status(400).json({ error: 'Password must be at least 8 characters' });
    return;
  }
  const pwHash = hashAdminPassword(password);
  try {
    const inserted = await pool!.query(
      `INSERT INTO admin_credentials (id, username, password_hash, updated_at)
       VALUES (1, $1, $2, NOW())
       ON CONFLICT (id) DO NOTHING
       RETURNING username`,
      [username, pwHash]
    );
    if (!inserted.rows.length) {
      res.status(409).json({ error: 'Admin account already configured' });
      return;
    }
    const session = await createAdminSession(inserted.rows[0].username);
    setSessionCookie(req, res, ADMIN_COOKIE_NAME, session.token, DAY_MS / 1000, '/api/admin');
    res.status(201).json(session);
  } catch {
    res.status(500).json({ error: 'Failed to initialize admin account' });
  }
});

app.post('/api/admin/login', requireDb, async (req, res) => {
  if (!limitAdminAuth(req.ip || 'unknown')) {
    res.status(429).json({ error: 'Too many login attempts. Please wait.' });
    return;
  }
  const username = str(req.body?.username, 60);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!username || !password) {
    res.status(400).json({ error: 'Username and password are required' });
    return;
  }

  try {
    let valid = false;
    let resolvedUser = username;

    if (ENV_ADMIN_PASS) {
      valid = safeEqualStrings(username, ENV_ADMIN_USER) && safeEqualStrings(password, ENV_ADMIN_PASS);
      resolvedUser = ENV_ADMIN_USER;
    } else {
      const cred = await pool!.query(`SELECT username, password_hash FROM admin_credentials WHERE id = 1`);
      if (!cred.rows.length) {
        res.status(409).json({ error: 'Admin setup required', setupRequired: true });
        return;
      }
      const row = cred.rows[0];
      if (safeEqualStrings(username, row.username) && verifyAdminPasswordHash(password, row.password_hash)) {
        valid = true;
        resolvedUser = row.username;
      }
    }

    if (!valid) {
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }

    const session = await createAdminSession(resolvedUser);
    setSessionCookie(req, res, ADMIN_COOKIE_NAME, session.token, DAY_MS / 1000, '/api/admin');
    res.json(session);
  } catch {
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/admin/logout', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  try {
    await pool!.query(`DELETE FROM admin_sessions WHERE token_hash = $1`, [req.adminTokenHash]);
    clearSessionCookie(req, res, ADMIN_COOKIE_NAME, '/api/admin');
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Logout failed' });
  }
});

/* List All Requests (with linked student safe metadata) */
app.get('/api/admin/requests', requireDb, requireAdmin, async (_req, res) => {
  try {
    const result = await pool!.query(`
      SELECT r.*,
             s.full_name AS student_name,
             s.email AS student_email,
             s.email_verified AS student_email_verified,
             s.status AS student_status
      FROM requests r
      LEFT JOIN students s ON s.id = r.student_id
      ORDER BY r.created_at DESC
    `);
    res.json(result.rows.map(rowToRecordAdmin));
  } catch {
    res.status(500).json({ error: 'Failed to load requests' });
  }
});

/* Storage & Student Stats */
app.get('/api/admin/stats', requireDb, requireAdmin, async (_req, res) => {
  try {
    const [reqStat, stuStat] = await Promise.all([
      pool!.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE is_demo = TRUE)::int AS demo,
          COUNT(*) FILTER (WHERE is_demo = FALSE)::int AS real,
          COALESCE(pg_total_relation_size('requests'), 0)::bigint AS bytes
        FROM requests
      `),
      pool!.query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE email_verified = TRUE)::int AS verified,
          COUNT(*) FILTER (WHERE status = 'disabled')::int AS disabled,
          COUNT(*) FILTER (WHERE status = 'deletion_requested')::int AS deletion_requested
        FROM students
      `)
    ]);
    const rr = reqStat.rows[0];
    const sr = stuStat.rows[0];
    res.json({
      total: rr.total,
      demo: rr.demo,
      real: rr.real,
      bytes: Number(rr.bytes),
      studentsTotal: sr.total,
      studentsVerified: sr.verified,
      studentsDisabled: sr.disabled,
      studentsDeletionRequested: sr.deletion_requested
    });
  } catch {
    res.status(500).json({ error: 'Failed to load stats' });
  }
});

/* Admin Student Accounts Management */
app.get('/api/admin/students', requireDb, requireAdmin, async (req, res) => {
  const q = str(req.query?.q, 120).toLowerCase();
  try {
    const queryBase = `
      SELECT s.id, s.full_name, s.email, s.email_verified, s.status, s.phone, s.wilaya, s.commune,
             s.created_at, s.updated_at, s.last_login_at,
             (SELECT COUNT(*)::int FROM requests r WHERE r.student_id = s.id) AS application_count,
             (SELECT COUNT(*)::int FROM course_enrollments ce WHERE ce.student_id = s.id AND ce.status = 'active'
                AND (ce.expires_at IS NULL OR ce.expires_at > NOW())) AS active_course_count,
             (SELECT COUNT(*)::int FROM course_orders co WHERE co.student_id = s.id) AS order_count
      FROM students s`;
    const result = q
      ? await pool!.query(
          `${queryBase}
           WHERE LOWER(s.full_name) LIKE $1 OR LOWER(s.email) LIKE $1 OR s.phone LIKE $1
           ORDER BY s.created_at DESC`,
          [`%${q}%`]
        )
      : await pool!.query(`${queryBase} ORDER BY s.created_at DESC`);
    res.json(result.rows.map(r => ({
      ...rowToStudentSafe(r),
      activeCourseCount: Number(r.active_course_count || 0),
      orderCount: Number(r.order_count || 0)
    })));
  } catch {
    res.status(500).json({ error: 'Failed to load students' });
  }
});

app.get('/api/admin/students/:id', requireDb, requireAdmin, async (req, res) => {
  const sid = str(req.params.id, 120);
  if (!/^[0-9a-f-]{36}$/i.test(sid)) {
    res.status(400).json({ error: 'Invalid student id' });
    return;
  }
  try {
    const [stuRes, appsRes, enrollRes, ordersRes] = await Promise.all([
      pool!.query(
        `SELECT id, full_name, email, email_verified, status, phone, wilaya, commune, created_at, updated_at, last_login_at
         FROM students WHERE id = $1`,
        [sid]
      ),
      pool!.query(
        `SELECT * FROM requests WHERE student_id = $1 ORDER BY created_at DESC`,
        [sid]
      ),
      pool!.query(
        `SELECT e.*, c.slug, c.title_fr, c.title_ar, c.price_dzd,
                (SELECT COUNT(*)::int FROM course_lessons cl WHERE cl.course_id = c.id) AS total_lessons,
                (SELECT COUNT(*)::int FROM lesson_progress lp WHERE lp.student_id = e.student_id AND lp.course_id = c.id AND lp.completed = TRUE) AS completed_count
         FROM course_enrollments e
         JOIN courses c ON c.id = e.course_id
         WHERE e.student_id = $1
         ORDER BY e.enrolled_at DESC`,
        [sid]
      ),
      pool!.query(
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
        [sid]
      )
    ]);
    if (!stuRes.rows.length) {
      res.status(404).json({ error: 'Student not found' });
      return;
    }
    const enrollments = enrollRes.rows.map(e => {
      const total = Number(e.total_lessons || 0);
      const done = Number(e.completed_count || 0);
      return {
        id: e.id,
        courseId: e.course_id,
        courseSlug: e.slug,
        courseTitleFr: e.title_fr,
        courseTitleAr: e.title_ar || '',
        status: e.status,
        grantType: e.grant_type || 'purchased',
        grantedBy: e.granted_by || '',
        startsAt: e.starts_at instanceof Date ? e.starts_at.toISOString() : (e.starts_at ? String(e.starts_at) : null),
        expiresAt: e.expires_at instanceof Date ? e.expires_at.toISOString() : (e.expires_at ? String(e.expires_at) : null),
        approvedAt: e.approved_at instanceof Date ? e.approved_at.toISOString() : (e.approved_at ? String(e.approved_at) : null),
        enrolledAt: e.enrolled_at instanceof Date ? e.enrolled_at.toISOString() : String(e.enrolled_at),
        notes: e.notes || '',
        completedCount: done,
        totalLessons: total,
        progressPercent: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
      };
    });
    const orders = ordersRes.rows.map(o => ({
      id: o.id,
      orderRef: o.order_ref,
      offerType: o.offer_type,
      offerLabelFr: o.offer_label_fr,
      offerLabelAr: o.offer_label_ar,
      totalDzd: Number(o.total_dzd || 0),
      currency: o.currency || 'DZD',
      paymentMethod: o.payment_method,
      status: o.status,
      accessGranted: Boolean(o.access_granted),
      createdAt: o.created_at instanceof Date ? o.created_at.toISOString() : String(o.created_at),
      items: Array.isArray(o.items) ? o.items : []
    }));
    res.json({
      student: rowToStudentSafe(stuRes.rows[0]),
      applications: appsRes.rows.map(rowToRecordAdmin),
      enrollments,
      orders
    });
  } catch {
    res.status(500).json({ error: 'Failed to load student profile' });
  }
});

app.patch('/api/admin/students/:id/status', requireDb, requireAdmin, async (req, res) => {
  const sid = str(req.params.id, 120);
  const newStatus = str(req.body?.status, 30);
  if (!/^[0-9a-f-]{36}$/i.test(sid) || !VALID_STUDENT_STATUSES.has(newStatus)) {
    res.status(400).json({ error: 'Valid student id and status (active/disabled) are required' });
    return;
  }
  try {
    const updated = await pool!.query(
      `UPDATE students SET status = $1, updated_at = NOW() WHERE id = $2
       RETURNING id, full_name, email, email_verified, status, phone, wilaya, commune, created_at, updated_at, last_login_at`,
      [newStatus, sid]
    );
    if (!updated.rows.length) {
      res.status(404).json({ error: 'Student not found' });
      return;
    }
    if (newStatus === 'disabled') {
      await pool!.query(`DELETE FROM student_sessions WHERE student_id = $1`, [sid]);
    }
    res.json(rowToStudentSafe(updated.rows[0]));
  } catch {
    res.status(500).json({ error: 'Failed to update student status' });
  }
});

/* Single Request Status Update */
app.patch('/api/admin/requests/:id/status', requireDb, requireAdmin, async (req, res) => {
  const id = str(req.params.id, 120);
  const status = str(req.body?.status, 30);
  if (!VALID_STATUSES.has(status)) {
    res.status(400).json({ error: 'Invalid status value' });
    return;
  }
  try {
    const entry = JSON.stringify([{ status, at: new Date().toISOString() }]);
    const updated = await pool!.query(
      `UPDATE requests
       SET status = $1, history = COALESCE(history, '[]'::jsonb) || $2::jsonb
       WHERE id = $3
       RETURNING *`,
      [status, entry, id]
    );
    if (!updated.rows.length) {
      res.status(404).json({ error: 'Request not found' });
      return;
    }
    res.json(rowToRecordAdmin(updated.rows[0]));
  } catch {
    res.status(500).json({ error: 'Failed to update status' });
  }
});

/* Bulk Status Update */
app.post('/api/admin/requests/bulk-status', requireDb, requireAdmin, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((x: unknown) => str(x, 120)).filter(Boolean) : [];
  const status = str(req.body?.status, 30);
  if (!ids.length || !VALID_STATUSES.has(status)) {
    res.status(400).json({ error: 'Valid ids and status are required' });
    return;
  }
  try {
    const entry = JSON.stringify([{ status, at: new Date().toISOString() }]);
    const updated = await pool!.query(
      `UPDATE requests
       SET status = $1, history = COALESCE(history, '[]'::jsonb) || $2::jsonb
       WHERE id = ANY($3::text[])
       RETURNING *`,
      [status, entry, ids]
    );
    res.json({ updatedCount: updated.rows.length, records: updated.rows.map(rowToRecordAdmin) });
  } catch {
    res.status(500).json({ error: 'Bulk status update failed' });
  }
});

/* Add Internal Note */
app.post('/api/admin/requests/:id/notes', requireDb, requireAdmin, async (req, res) => {
  const id = str(req.params.id, 120);
  const content = str(req.body?.content, 2000);
  if (!content) {
    res.status(400).json({ error: 'Note content is required' });
    return;
  }
  const note = { id: crypto.randomUUID(), content, createdAt: new Date().toISOString() };
  try {
    const updated = await pool!.query(
      `UPDATE requests
       SET notes = COALESCE(notes, '[]'::jsonb) || $1::jsonb
       WHERE id = $2
       RETURNING *`,
      [JSON.stringify([note]), id]
    );
    if (!updated.rows.length) {
      res.status(404).json({ error: 'Request not found' });
      return;
    }
    res.status(201).json(rowToRecordAdmin(updated.rows[0]));
  } catch {
    res.status(500).json({ error: 'Failed to add note' });
  }
});

/* Delete Single Request */
app.delete('/api/admin/requests/:id', requireDb, requireAdmin, async (req, res) => {
  const id = str(req.params.id, 120);
  try {
    const deleted = await pool!.query(`DELETE FROM requests WHERE id = $1 RETURNING *`, [id]);
    if (!deleted.rows.length) {
      res.status(404).json({ error: 'Request not found' });
      return;
    }
    res.json({ deleted: rowToRecordAdmin(deleted.rows[0]) });
  } catch {
    res.status(500).json({ error: 'Failed to delete request' });
  }
});

/* Bulk Delete Requests */
app.post('/api/admin/requests/bulk-delete', requireDb, requireAdmin, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((x: unknown) => str(x, 120)).filter(Boolean) : [];
  if (!ids.length) {
    res.status(400).json({ error: 'ids array is required' });
    return;
  }
  try {
    const deleted = await pool!.query(`DELETE FROM requests WHERE id = ANY($1::text[]) RETURNING *`, [ids]);
    res.json({ deletedCount: deleted.rows.length, deleted: deleted.rows.map(rowToRecordAdmin) });
  } catch {
    res.status(500).json({ error: 'Bulk delete failed' });
  }
});

/* Restore Deleted Record(s) Verbatim (Undo) */
app.post('/api/admin/requests/restore', requireDb, requireAdmin, async (req, res) => {
  const list = Array.isArray(req.body?.records) ? req.body.records : [];
  if (!list.length) {
    res.status(400).json({ error: 'records array is required' });
    return;
  }
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    let restored = 0;
    for (const r of list) {
      if (!r || typeof r !== 'object' || !r.id || !r.ref) continue;
      const extra: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (!KNOWN_FIELDS.has(k)) extra[k] = v;
      }
      const studentId = typeof r.studentId === 'string' && /^[0-9a-f-]{36}$/i.test(r.studentId) ? r.studentId : null;
      await client.query(
        `INSERT INTO requests (
          id, ref, created_at, full_name, first_name, last_name, phone, email,
          course, mode, profile, company, wilaya, commune, education, situation,
          availability, heard_from, message, status, source, is_demo, notes, history, extra, student_id
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23::jsonb,$24::jsonb,$25::jsonb,$26
        ) ON CONFLICT DO NOTHING`,
        [
          str(r.id, 120),
          str(r.ref, 60),
          isValidDate(r.createdAt) ? new Date(r.createdAt).toISOString() : new Date().toISOString(),
          str(r.fullName, 240),
          str(r.firstName, 120),
          str(r.lastName, 120),
          str(r.phone, 40),
          str(r.email, 180),
          str(r.course, 180),
          str(r.mode, 80),
          str(r.profile, 80),
          str(r.company, 180),
          str(r.wilaya, 100),
          str(r.commune, 120),
          str(r.education, 100),
          str(r.situation, 100),
          str(r.availability, 100),
          str(r.heardFrom, 100),
          str(r.message, 2000),
          VALID_STATUSES.has(r.status) ? r.status : 'nouveau',
          VALID_SOURCES.has(r.source) ? r.source : 'inscription',
          Boolean(r.isDemo),
          JSON.stringify(Array.isArray(r.notes) ? r.notes : []),
          JSON.stringify(Array.isArray(r.history) ? r.history : []),
          JSON.stringify(extra),
          studentId
        ]
      );
      restored += 1;
    }
    await client.query('COMMIT');
    res.json({ restored });
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'Restore failed' });
  } finally {
    client.release();
  }
});

/* Load 24 Demo Records (Idempotent) */
app.post('/api/admin/demo/load', requireDb, requireAdmin, async (_req, res) => {
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    const existingDemo = await client.query(`SELECT COUNT(*)::int AS c FROM requests WHERE is_demo = TRUE`);
    if (existingDemo.rows[0].c >= 24) {
      await client.query('COMMIT');
      res.json({ added: 0, alreadyLoaded: true, totalDemo: existingDemo.rows[0].c });
      return;
    }
    const year = new Date().getFullYear();
    let added = 0;
    for (let i = 0; i < DEMO_SEED_SPEC.length; i++) {
      const s = DEMO_SEED_SPEC[i];
      const id = `demo_rp_${i + 1}`;
      const ref = `DEMO-${year}-${String(i + 1).padStart(3, '0')}`;
      const createdAt = new Date(Date.now() - s.daysAgo * DAY_MS - (i % 6) * 3600_000).toISOString();
      const history: Array<{ status: string; at: string }> = [{ status: 'nouveau', at: createdAt }];
      if (s.status !== 'nouveau') {
        history.push({ status: s.status === 'inscrit' ? 'contacte' : s.status, at: new Date(Date.parse(createdAt) + 4 * 3600_000).toISOString() });
        if (s.status === 'inscrit') {
          history.push({ status: 'inscrit', at: new Date(Date.parse(createdAt) + 18 * 3600_000).toISOString() });
        }
      }
      const phone = `+21355000${String(1000 + i).slice(-4)}`;
      const email = `${s.fn.toLowerCase()}.${s.ln.toLowerCase()}@example.invalid`;
      const resIns = await client.query(
        `INSERT INTO requests (
          id, ref, created_at, full_name, first_name, last_name, phone, email,
          course, mode, profile, company, wilaya, commune, education, situation,
          availability, heard_from, message, status, source, is_demo, notes, history, extra
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,TRUE,'[]'::jsonb,$22::jsonb,'{}'::jsonb
        ) ON CONFLICT DO NOTHING`,
        [
          id, ref, createdAt, `${s.fn} ${s.ln}`, s.fn, s.ln, phone, email,
          s.course, s.mode, s.profile, s.company || '', s.wilaya, s.commune, s.edu, s.sit,
          s.avail, s.heard, s.msg || '', s.status, s.source, JSON.stringify(history)
        ]
      );
      if ((resIns.rowCount || 0) > 0) added += 1;
    }
    await client.query('COMMIT');
    res.json({ added, alreadyLoaded: added === 0 });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[API] demo load error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to load demo data' });
  } finally {
    client.release();
  }
});

/* Remove Only Demo Records */
app.delete('/api/admin/demo', requireDb, requireAdmin, async (_req, res) => {
  try {
    const r = await pool!.query(`DELETE FROM requests WHERE is_demo = TRUE`);
    res.json({ removed: r.rowCount || 0 });
  } catch {
    res.status(500).json({ error: 'Failed to remove demo data' });
  }
});

/* Clear ALL Requests (Requires explicit double confirmation token) */
app.delete('/api/admin/requests', requireDb, requireAdmin, async (req, res) => {
  if (req.body?.confirm !== 'DELETE_ALL') {
    res.status(400).json({ error: 'Explicit confirmation required' });
    return;
  }
  try {
    const r = await pool!.query(`DELETE FROM requests`);
    res.json({ removed: r.rowCount || 0 });
  } catch {
    res.status(500).json({ error: 'Failed to clear requests' });
  }
});

/* Data Cleanup Scan & Safe Repair */
app.post('/api/admin/cleanup/scan', requireDb, requireAdmin, async (_req, res) => {
  try {
    const result = await pool!.query(`SELECT * FROM requests`);
    const issues: Array<{ id: string; ref: string; type: string; detail: string; recoverable: boolean }> = [];
    const seenRefs = new Map<string, number>();

    for (const row of result.rows) {
      seenRefs.set(row.ref, (seenRefs.get(row.ref) || 0) + 1);
      if (!row.full_name?.trim() && (row.first_name?.trim() || row.last_name?.trim())) {
        issues.push({ id: row.id, ref: row.ref, type: 'missing_full_name', detail: 'fullName empty while first/last present', recoverable: true });
      }
      if (!Array.isArray(row.history) || row.history.length === 0) {
        issues.push({ id: row.id, ref: row.ref, type: 'missing_history', detail: 'Status history missing or empty', recoverable: true });
      }
      if (!Array.isArray(row.notes)) {
        issues.push({ id: row.id, ref: row.ref, type: 'malformed_notes', detail: 'Notes field is not an array', recoverable: true });
      }
      if (!VALID_STATUSES.has(row.status)) {
        issues.push({ id: row.id, ref: row.ref, type: 'invalid_status', detail: `Status "${row.status}" invalid`, recoverable: true });
      }
      if (!row.phone?.trim()) {
        issues.push({ id: row.id, ref: row.ref, type: 'missing_phone', detail: 'Phone number missing', recoverable: false });
      }
      if (!isValidDate(row.created_at)) {
        issues.push({ id: row.id, ref: row.ref, type: 'invalid_date', detail: 'Malformed creation date', recoverable: false });
      }
    }
    for (const [ref, count] of seenRefs.entries()) {
      if (count > 1) {
        issues.push({ id: ref, ref, type: 'duplicate_ref', detail: `Reference appears ${count} times`, recoverable: false });
      }
    }
    res.json({ totalScanned: result.rows.length, issues });
  } catch {
    res.status(500).json({ error: 'Scan failed' });
  }
});

app.post('/api/admin/cleanup/repair', requireDb, requireAdmin, async (_req, res) => {
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(`SELECT * FROM requests`);
    const report: Array<{ id: string; ref: string; fix: string }> = [];

    for (const row of result.rows) {
      const fixes: string[] = [];
      let fullName = row.full_name || '';
      let status = row.status;
      let notes = Array.isArray(row.notes) ? row.notes : [];
      let history = Array.isArray(row.history) ? row.history : [];

      if (!fullName.trim() && (row.first_name?.trim() || row.last_name?.trim())) {
        fullName = `${row.first_name || ''} ${row.last_name || ''}`.trim();
        fixes.push('rebuilt fullName');
      }
      if (!VALID_STATUSES.has(status)) {
        status = 'nouveau';
        fixes.push('normalized invalid status to nouveau');
      }
      if (!Array.isArray(row.notes)) {
        notes = [];
        fixes.push('initialized empty notes array');
      }
      if (!history.length) {
        const at = isValidDate(row.created_at) ? new Date(row.created_at).toISOString() : new Date().toISOString();
        history = [{ status, at }];
        fixes.push('initialized status history');
      }
      if (fixes.length) {
        await client.query(
          `UPDATE requests SET full_name=$1, status=$2, notes=$3::jsonb, history=$4::jsonb WHERE id=$5`,
          [fullName, status, JSON.stringify(notes), JSON.stringify(history), row.id]
        );
        report.push({ id: row.id, ref: row.ref, fix: fixes.join(', ') });
      }
    }
    await client.query('COMMIT');
    res.json({ repairedCount: report.length, report });
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'Repair failed' });
  } finally {
    client.release();
  }
});

/* JSON Backup Import */
app.post('/api/admin/backup/import', requireDb, requireAdmin, async (req, res) => {
  const records = Array.isArray(req.body?.records) ? req.body.records : null;
  const mode = req.body?.mode === 'overwrite' ? 'overwrite' : 'merge';
  const dryRun = Boolean(req.body?.dryRun);

  if (!records) {
    res.status(400).json({ error: 'Invalid backup format: records array required' });
    return;
  }

  try {
    const existingRes = await pool!.query(`SELECT id, ref FROM requests`);
    const existingIds = new Set(existingRes.rows.map(r => r.id));
    const existingRefs = new Set(existingRes.rows.map(r => r.ref));

    const validRecords: any[] = [];
    let idConflicts = 0;
    let refConflicts = 0;
    let invalidCount = 0;

    for (const r of records) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) { invalidCount++; continue; }
      const id = str(r.id, 120) || crypto.randomUUID();
      const ref = str(r.ref, 60);
      if (existingIds.has(id)) idConflicts++;
      if (ref && existingRefs.has(ref)) refConflicts++;
      validRecords.push({ ...r, id, ref });
    }

    if (dryRun) {
      res.json({
        totalInFile: records.length,
        validCount: validRecords.length,
        invalidCount,
        idConflicts,
        refConflicts
      });
      return;
    }

    const client = await pool!.connect();
    try {
      await client.query('BEGIN');
      if (mode === 'overwrite') {
        if (req.body?.confirmOverwrite !== true) {
          await client.query('ROLLBACK');
          res.status(400).json({ error: 'Explicit overwrite confirmation required' });
          return;
        }
        await client.query(`DELETE FROM requests`);
      }

      let imported = 0;
      let skipped = 0;
      for (const r of validRecords) {
        const ref = r.ref || await generateNextRefTx(client);
        const createdAt = isValidDate(r.createdAt) ? new Date(r.createdAt).toISOString() : new Date().toISOString();
        const status = VALID_STATUSES.has(r.status) ? r.status : 'nouveau';
        const source = VALID_SOURCES.has(r.source) ? r.source : 'inscription';
        const notes = Array.isArray(r.notes) ? r.notes : [];
        const history = Array.isArray(r.history) && r.history.length ? r.history : [{ status, at: createdAt }];
        const firstName = str(r.firstName, 120);
        const lastName = str(r.lastName, 120);
        const fullName = str(r.fullName, 240) || `${firstName} ${lastName}`.trim();
        const extra: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(r)) {
          if (!KNOWN_FIELDS.has(k)) extra[k] = v;
        }
        const studentId = typeof r.studentId === 'string' && /^[0-9a-f-]{36}$/i.test(r.studentId) ? r.studentId : null;

        const ins = await client.query(
          `INSERT INTO requests (
            id, ref, created_at, full_name, first_name, last_name, phone, email,
            course, mode, profile, company, wilaya, commune, education, situation,
            availability, heard_from, message, status, source, is_demo, notes, history, extra, student_id
          ) VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23::jsonb,$24::jsonb,$25::jsonb,$26
          ) ON CONFLICT DO NOTHING`,
          [
            r.id, ref, createdAt, fullName, firstName, lastName, str(r.phone, 40), str(r.email, 180),
            str(r.course, 180), str(r.mode, 80), str(r.profile, 80), str(r.company, 180),
            str(r.wilaya, 100), str(r.commune, 120), str(r.education, 100), str(r.situation, 100),
            str(r.availability, 100), str(r.heardFrom, 100), str(r.message, 2000), status, source,
            Boolean(r.isDemo), JSON.stringify(notes), JSON.stringify(history), JSON.stringify(extra), studentId
          ]
        );
        if ((ins.rowCount || 0) > 0) imported++;
        else skipped++;
      }

      await client.query('COMMIT');
      res.json({ imported, skipped, invalidCount });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[API] import error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Import failed' });
    } finally {
      client.release();
    }
  } catch {
    res.status(500).json({ error: 'Failed to inspect backup conflicts' });
  }
});

/* ----------------------------------------------------------------------------
   ONLINE COURSES, STORAGE, MEDIA STREAMING & PURCHASE ENGINE
   Strictly separated from vocational Formations (/api/admin/requests)
   ---------------------------------------------------------------------------- */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_ENROLL_STATUSES = new Set(['pending', 'active', 'revoked']);
const VALID_ORDER_STATUSES = new Set([
  'pending', 'contacted', 'awaiting_payment', 'payment_review', 'paid', 'approved', 'rejected', 'cancelled'
]);
const VALID_GRANT_TYPES = new Set(['purchased', 'manual', 'free']);
const VALID_PAYMENT_METHODS = new Set(['baridimob_ccp', 'cib_edahabia']);

function sanitizeSlug(raw: unknown): string {
  return str(raw, 120)
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

function isSafeMediaUrl(raw: unknown): boolean {
  const v = str(raw, 1000);
  if (!v) return true;
  if (v.startsWith('/') && !v.startsWith('//')) return true;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function isS3Configured(): boolean {
  const live = resolveNeonStorageConfig(process.env);
  if (live.configured) Object.assign(neonStorageCfg, live);
  return live.configured;
}

function getMissingNeonStorageVars(): string[] {
  const live = resolveNeonStorageConfig(process.env);
  const missing: string[] = [];
  if (!live.endpoint) missing.push('AWS_ENDPOINT_URL_S3');
  if (!live.bucket) missing.push('NEON_STORAGE_BUCKET');
  if (!live.accessKeyId) missing.push('AWS_ACCESS_KEY_ID');
  if (!live.secretAccessKey) missing.push('AWS_SECRET_ACCESS_KEY');
  return missing;
}

function mapMediaAssetRow(m: Record<string, any>) {
  const accessUrl = m.public_url && /^(\/|https?:\/\/)/.test(String(m.public_url))
    ? String(m.public_url)
    : `/api/media/asset/${m.id}`;
  return {
    id: m.id,
    kind: m.kind,
    driver: m.driver,
    storageKey: m.storage_key,
    originalFilename: m.original_filename || '',
    mimeType: m.mime_type || 'application/octet-stream',
    byteSize: Number(m.byte_size || 0),
    isPublic: Boolean(m.is_public),
    accessUrl,
    entityType: m.entity_type || '',
    entityId: m.entity_id || '',
    titleFr: m.title_fr || '',
    titleAr: m.title_ar || '',
    createdBy: m.created_by || '',
    replacedById: m.replaced_by_id || null,
    createdAt: m.created_at instanceof Date ? m.created_at.toISOString() : String(m.created_at || ''),
    updatedAt: m.updated_at instanceof Date ? m.updated_at.toISOString() : (m.updated_at ? String(m.updated_at) : '')
  };
}

function signHmac(data: string): string {
  return crypto.createHmac('sha256', MEDIA_SIGNING_SECRET).update(data).digest('base64url');
}

function signToken(payload: Record<string, unknown>, ttlSeconds = 7200): string {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds })).toString('base64url');
  return `${body}.${signHmac(body)}`;
}

function verifyToken(token: string): Record<string, any> | null {
  if (!token || typeof token !== 'string') return null;
  const idx = token.indexOf('.');
  if (idx <= 0) return null;
  const body = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expected = signHmac(body);
  const bufA = Buffer.from(sig);
  const bufB = Buffer.from(expected);
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.exp !== 'number' || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function safeResolveStoragePath(baseDir: string, relKey: string): string | null {
  const cleaned = path.basename(String(relKey || '').trim());
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;
  const resolved = path.resolve(baseDir, cleaned);
  if (!resolved.startsWith(baseDir + path.sep)) return null;
  return resolved;
}

function getPrivateDirForKind(kind: string): string {
  if (kind === 'video') return PRIVATE_VIDEOS_DIR;
  if (kind === 'proof') return PRIVATE_PROOFS_DIR;
  return PRIVATE_ATTACH_DIR;
}

function detectMagicMime(buf: Buffer, extRaw: string): { mime: string; ext: string } | null {
  const ext = (extRaw || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
  if (!buf || buf.length < 4) return null;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: '.png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', ext: '.webp' };
  }
  if (buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { mime: 'application/pdf', ext: '.pdf' };
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { mime: ext === '.mov' ? 'video/quicktime' : 'video/mp4', ext: ext === '.mov' ? '.mov' : '.mp4' };
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mime: 'video/webm', ext: ext === '.mkv' ? '.mkv' : '.webm' };
  }
  if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) {
    const mapZip: Record<string, string> = {
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.zip': 'application/zip'
    };
    return { mime: mapZip[ext] || 'application/zip', ext: mapZip[ext] ? ext : '.zip' };
  }
  return null;
}

function hmacSha256Raw(key: Buffer | string, msg: string): Buffer {
  return crypto.createHmac('sha256', key).update(msg).digest();
}

function s3UriEncode(p: string): string {
  return p.split('/').map(seg => encodeURIComponent(seg)).join('/');
}

async function uploadFileToS3(localPath: string, key: string, contentType: string): Promise<boolean> {
  if (!isS3Configured()) return false;
  try {
    const body = fs.readFileSync(localPath);
    const res = await neonPutObject(neonStorageCfg, key, body, contentType);
    return res.ok;
  } catch (err) {
    console.error('[Neon Storage] Upload error:', err instanceof Error ? err.message : err);
    return false;
  }
}

function presignS3GetUrl(key: string, expiresSec = 900): string {
  return presignNeonGetUrl(neonStorageCfg, key, expiresSec);
}

async function getOptionalAdminUsername(req: Request): Promise<string | null> {
  const { token } = extractAdminToken(req);
  if (!token || token.length < 32 || !pool || !dbReady) return null;
  try {
    const r = await pool.query(
      `SELECT username FROM admin_sessions WHERE token_hash = $1 AND expires_at > NOW()`,
      [hashToken(token)]
    );
    return r.rows.length ? r.rows[0].username : null;
  } catch {
    return null;
  }
}

function isEnrollmentActive(row: Record<string, any> | null | undefined): boolean {
  if (!row || row.status !== 'active') return false;
  const now = Date.now();
  if (row.starts_at && new Date(row.starts_at).getTime() > now) return false;
  if (row.expires_at && new Date(row.expires_at).getTime() <= now) return false;
  return true;
}

function isEnrollmentExpired(row: Record<string, any> | null | undefined): boolean {
  if (!row || row.status !== 'active') return false;
  return Boolean(row.expires_at && new Date(row.expires_at).getTime() <= Date.now());
}

async function logAdminActivity(
  adminUsername: string,
  action: string,
  targetType = '',
  targetId = '',
  detail = '',
  dbClient?: pg.PoolClient
): Promise<void> {
  const q = dbClient || pool;
  if (!q) return;
  try {
    await q.query(
      `INSERT INTO admin_activity_logs (id, admin_username, action, target_type, target_id, detail)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [crypto.randomUUID(), str(adminUsername, 80) || 'admin', str(action, 100), str(targetType, 60), str(targetId, 120), str(detail, 1000)]
    );
  } catch { /* non-blocking audit log */ }
}

async function createNotification(opts: {
  recipientType: 'admin' | 'student';
  studentId?: string | null;
  type?: string;
  titleFr: string;
  titleAr?: string;
  bodyFr?: string;
  bodyAr?: string;
  linkHash?: string;
}, dbClient?: pg.PoolClient): Promise<void> {
  const q = dbClient || pool;
  if (!q) return;
  try {
    await q.query(
      `INSERT INTO notifications (
        id, recipient_type, student_id, type, title_fr, title_ar, body_fr, body_ar, link_hash
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        crypto.randomUUID(), opts.recipientType, opts.studentId || null,
        str(opts.type || 'info', 40), str(opts.titleFr, 240), str(opts.titleAr || '', 240),
        str(opts.bodyFr || '', 1000), str(opts.bodyAr || '', 1000), str(opts.linkHash || '', 200)
      ]
    );
  } catch { /* non-blocking notification */ }
}

async function generateNextOrderRefTx(client: pg.PoolClient): Promise<string> {
  await client.query('SELECT pg_advisory_xact_lock(98451238)');
  const yr = new Date().getFullYear();
  const prefix = `CMD-${yr}-`;
  const res = await client.query(`SELECT order_ref FROM course_orders WHERE order_ref LIKE $1`, [`${prefix}%`]);
  let maxSeq = 0;
  for (const r of res.rows) {
    if (typeof r.order_ref === 'string' && r.order_ref.startsWith(prefix)) {
      const n = parseInt(r.order_ref.slice(prefix.length), 10);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  return `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
}

async function getPurchaseSettingsRow(): Promise<Record<string, any> | null> {
  if (!pool) return null;
  const r = await pool.query(`SELECT * FROM course_purchase_settings WHERE id = 1`);
  return r.rows[0] || null;
}

function mapPurchaseSettings(row: Record<string, any>) {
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

function mapCourseSummary(row: Record<string, any>) {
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

function sanitizeAttachments(raw: unknown): Array<{ id: string; titleFr: string; titleAr: string; type: 'file' | 'link'; mediaId?: string; url?: string; fileSize?: number }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ id: string; titleFr: string; titleAr: string; type: 'file' | 'link'; mediaId?: string; url?: string; fileSize?: number }> = [];
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue;
    const type = item.type === 'file' ? 'file' : 'link';
    const id = str(item.id, 80) || crypto.randomUUID();
    const titleFr = str(item.titleFr, 200);
    const titleAr = str(item.titleAr, 200);
    if (!titleFr && !titleAr) continue;
    if (type === 'file' && UUID_RE.test(str(item.mediaId, 80))) {
      out.push({ id, titleFr, titleAr, type: 'file', mediaId: str(item.mediaId, 80), fileSize: Number(item.fileSize || 0) || 0 });
    } else if (type === 'link' && isSafeMediaUrl(item.url) && str(item.url, 1000)) {
      out.push({ id, titleFr, titleAr, type: 'link', url: str(item.url, 1000) });
    }
  }
  return out;
}

/* Idempotent Atomic Order Approval + Course Access Activation */
async function approveOrderAndGrantAccessTx(
  client: pg.PoolClient,
  orderId: string,
  adminUsername: string
): Promise<{ order: Record<string, any>; grantedCourseIds: string[]; newlyApproved: boolean }> {
  const ordRes = await client.query(`SELECT * FROM course_orders WHERE id = $1 FOR UPDATE`, [orderId]);
  if (!ordRes.rows.length) throw Object.assign(new Error('Order not found'), { status: 404 });
  const order = ordRes.rows[0];
  const wasGranted = Boolean(order.access_granted) && order.status === 'approved';
  const nowIso = new Date().toISOString();
  const prevHist = Array.isArray(order.history) ? order.history : [];
  const nextHist = wasGranted ? prevHist : [...prevHist, { status: 'approved', by: adminUsername, at: nowIso }];

  const updOrd = await client.query(
    `UPDATE course_orders
     SET status = 'approved',
         access_granted = TRUE,
         approved_by = CASE WHEN approved_by = '' THEN $2 ELSE approved_by END,
         approved_at = COALESCE(approved_at, NOW()),
         history = $3::jsonb,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [orderId, adminUsername, JSON.stringify(nextHist)]
  );

  const itemsRes = await client.query(`SELECT * FROM course_order_items WHERE order_id = $1`, [orderId]);
  const grantedCourseIds: string[] = [];

  if (order.student_id) {
    for (const item of itemsRes.rows) {
      await client.query(
        `INSERT INTO course_enrollments (
          id, student_id, course_id, status, granted_by, grant_type, approved_at, order_id
        ) VALUES ($1,$2,$3,'active',$4,'purchased',NOW(),$5)
        ON CONFLICT (student_id, course_id)
        DO UPDATE SET
          status = 'active',
          granted_by = EXCLUDED.granted_by,
          grant_type = 'purchased',
          approved_at = COALESCE(course_enrollments.approved_at, NOW()),
          order_id = EXCLUDED.order_id`,
        [crypto.randomUUID(), order.student_id, item.course_id, adminUsername, orderId]
      );
      grantedCourseIds.push(item.course_id);
    }
  }

  if (!wasGranted) {
    const courseNamesFr = itemsRes.rows.map(i => i.course_title_fr).join(', ');
    const courseNamesAr = itemsRes.rows.map(i => i.course_title_ar || i.course_title_fr).join('، ');
    if (order.student_id) {
      await createNotification({
        recipientType: 'student',
        studentId: order.student_id,
        type: 'order_approved',
        titleFr: `Accès activé · Commande ${order.order_ref}`,
        titleAr: `تم تفعيل الوصول · الطلب ${order.order_ref}`,
        bodyFr: `Votre accès aux cours (${courseNamesFr}) est désormais actif.`,
        bodyAr: `تم تفعيل وصولك إلى الدورات (${courseNamesAr}) بنجاح.`,
        linkHash: '#/mon-compte'
      }, client);
    }
    await logAdminActivity(
      adminUsername,
      'approve_order',
      'course_order',
      orderId,
      `Approved ${order.order_ref} (${grantedCourseIds.length} course(s) activated)`,
      client
    );
  }

  return { order: updOrd.rows[0], grantedCourseIds, newlyApproved: !wasGranted };
}

/* ----------------------------------------------------------------------------
   PROTECTED MEDIA STREAMING, ATTACHMENTS & PAYMENT PROOFS
   ---------------------------------------------------------------------------- */
app.get('/api/media/stream/:mediaId', requireDb, async (req, res) => {
  const mediaId = str(req.params.mediaId, 80);
  const pt = str(req.query?.pt, 800);
  if (!UUID_RE.test(mediaId) || !pt) {
    res.status(401).json({ error: 'Valid playback token required' });
    return;
  }
  const payload = verifyToken(pt);
  if (!payload || payload.purpose !== 'stream' || payload.mediaId !== mediaId) {
    res.status(403).json({ error: 'Invalid or expired playback token' });
    return;
  }

  try {
    /* Live DB authorization check: Admin session OR active non-expired enrollment OR free preview lesson */
    let authorized = false;
    const adminUser = payload.isAdmin ? await getOptionalAdminUsername(req) : null;
    if (adminUser) authorized = true;

    if (!authorized && UUID_RE.test(str(payload.lessonId, 80))) {
      const partCheck = await pool!.query(
        `SELECT l.is_free_preview, l.is_hidden, m.is_hidden AS module_hidden, c.is_published, c.id AS course_id
         FROM lesson_video_parts p
         JOIN course_lessons l ON l.id = p.lesson_id
         JOIN course_modules m ON m.id = l.module_id
         JOIN courses c ON c.id = l.course_id
         WHERE p.media_id = $1 AND l.id = $2
         LIMIT 1`,
        [mediaId, payload.lessonId]
      );
      if (partCheck.rows.length) {
        const row = partCheck.rows[0];
        if (row.is_published && !row.is_hidden && !row.module_hidden) {
          if (row.is_free_preview) {
            authorized = true;
          } else if (UUID_RE.test(str(payload.studentId, 80))) {
            const enRes = await pool!.query(
              `SELECT ce.* FROM course_enrollments ce
               JOIN students s ON s.id = ce.student_id
               WHERE ce.student_id = $1 AND ce.course_id = $2 AND s.status = 'active'`,
              [payload.studentId, row.course_id]
            );
            if (enRes.rows.length && isEnrollmentActive(enRes.rows[0])) {
              authorized = true;
            }
          }
        }
      }
    }

    if (!authorized) {
      res.status(403).json({ error: 'Access denied or subscription expired' });
      return;
    }

    const mRes = await pool!.query(`SELECT * FROM media_assets WHERE id = $1 AND kind = 'video'`, [mediaId]);
    if (!mRes.rows.length) { res.status(404).json({ error: 'Video asset not found' }); return; }
    const asset = mRes.rows[0];

    if (asset.driver === 's3' && isS3Configured()) {
      res.redirect(302, presignS3GetUrl(asset.storage_key, 900));
      return;
    }

    const filePath = safeResolveStoragePath(PRIVATE_VIDEOS_DIR, asset.storage_key);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Video file missing on server' });
      return;
    }

    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const rangeHdr = req.headers.range;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', asset.mime_type || 'video/mp4');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (rangeHdr) {
      const m = rangeHdr.match(/^bytes=(\d*)-(\d*)$/);
      if (!m || (!m[1] && !m[2])) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }
      let start = m[1] ? parseInt(m[1], 10) : Math.max(0, fileSize - parseInt(m[2], 10));
      let end = m[1] && m[2] ? parseInt(m[2], 10) : fileSize - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start >= fileSize || start < 0 || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }
      end = Math.min(end, fileSize - 1);
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', String(end - start + 1));
      const stream = fs.createReadStream(filePath, { start, end });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    } else {
      res.status(200);
      res.setHeader('Content-Length', String(fileSize));
      const stream = fs.createReadStream(filePath);
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    }
  } catch (err) {
    console.error('[Media] Stream error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Media streaming failed' });
  }
});

app.get('/api/media/attachment/:mediaId', requireDb, async (req, res) => {
  const mediaId = str(req.params.mediaId, 80);
  const lessonId = str(req.query?.lessonId, 80);
  if (!UUID_RE.test(mediaId)) { res.status(400).json({ error: 'Invalid media id' }); return; }

  try {
    const adminUser = await getOptionalAdminUsername(req);
    let authorized = Boolean(adminUser);

    if (!authorized && UUID_RE.test(lessonId)) {
      const lRes = await pool!.query(
        `SELECT l.course_id, l.is_free_preview, l.is_hidden, l.attachments, m.is_hidden AS module_hidden, c.is_published
         FROM course_lessons l
         JOIN course_modules m ON m.id = l.module_id
         JOIN courses c ON c.id = l.course_id
         WHERE l.id = $1`,
        [lessonId]
      );
      if (lRes.rows.length) {
        const l = lRes.rows[0];
        const atts = Array.isArray(l.attachments) ? l.attachments : [];
        const hasAtt = atts.some((a: any) => a && a.type === 'file' && a.mediaId === mediaId);
        if (hasAtt && l.is_published && !l.is_hidden && !l.module_hidden) {
          if (l.is_free_preview) {
            authorized = true;
          } else {
            const stu = await getOptionalStudent(req);
            if (stu) {
              const enRes = await pool!.query(
                `SELECT * FROM course_enrollments WHERE student_id = $1 AND course_id = $2`,
                [stu.id, l.course_id]
              );
              if (enRes.rows.length && isEnrollmentActive(enRes.rows[0])) authorized = true;
            }
          }
        }
      }
    }

    if (!authorized) { res.status(403).json({ error: 'Access denied' }); return; }

    const mRes = await pool!.query(`SELECT * FROM media_assets WHERE id = $1 AND kind = 'attachment'`, [mediaId]);
    if (!mRes.rows.length) { res.status(404).json({ error: 'Attachment not found' }); return; }
    const asset = mRes.rows[0];
    if (asset.driver === 's3' && isS3Configured()) {
      res.redirect(302, presignS3GetUrl(asset.storage_key, 300));
      return;
    }
    const filePath = safeResolveStoragePath(PRIVATE_ATTACH_DIR, asset.storage_key);
    if (!filePath || !fs.existsSync(filePath)) { res.status(404).json({ error: 'File not found' }); return; }
    const safeName = (asset.original_filename || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
    res.setHeader('Content-Type', asset.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(filePath).pipe(res);
  } catch {
    res.status(500).json({ error: 'Failed to download attachment' });
  }
});

app.get('/api/media/proof/:mediaId', requireDb, async (req, res) => {
  const mediaId = str(req.params.mediaId, 80);
  if (!UUID_RE.test(mediaId)) { res.status(400).json({ error: 'Invalid proof id' }); return; }
  try {
    const adminUser = await getOptionalAdminUsername(req);
    let authorized = Boolean(adminUser);
    if (!authorized) {
      const stu = await getOptionalStudent(req);
      if (stu) {
        const own = await pool!.query(
          `SELECT id FROM course_orders WHERE proof_media_id = $1 AND student_id = $2 LIMIT 1`,
          [mediaId, stu.id]
        );
        if (own.rows.length) authorized = true;
      }
    }
    if (!authorized) { res.status(403).json({ error: 'Access denied' }); return; }

    const mRes = await pool!.query(`SELECT * FROM media_assets WHERE id = $1 AND kind = 'proof'`, [mediaId]);
    if (!mRes.rows.length) { res.status(404).json({ error: 'Proof not found' }); return; }
    const asset = mRes.rows[0];
    if (asset.driver === 's3' && isS3Configured()) {
      res.redirect(302, presignS3GetUrl(asset.storage_key, 300));
      return;
    }
    const filePath = safeResolveStoragePath(PRIVATE_PROOFS_DIR, asset.storage_key);
    if (!filePath || !fs.existsSync(filePath)) { res.status(404).json({ error: 'Proof file missing' }); return; }
    res.setHeader('Content-Type', asset.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(filePath).pipe(res);
  } catch {
    res.status(500).json({ error: 'Failed to load proof' });
  }
});

/* Permanent Non-Expiring Media Asset Redirector / Server (Neon Object Storage + Legacy Disk Fallback) */
app.get('/api/media/asset/:mediaId', requireDb, async (req, res) => {
  const mediaId = str(req.params.mediaId, 80);
  if (!UUID_RE.test(mediaId)) { res.status(400).json({ error: 'Invalid media id' }); return; }
  try {
    const mRes = await pool!.query(`SELECT * FROM media_assets WHERE id = $1`, [mediaId]);
    if (!mRes.rows.length) { res.status(404).json({ error: 'Media asset not found' }); return; }
    const asset = mRes.rows[0];
    const isPublicImage = Boolean(asset.is_public) && (asset.kind === 'cover' || asset.kind === 'thumbnail');

    if (!isPublicImage) {
      const adminUser = await getOptionalAdminUsername(req);
      let authorized = Boolean(adminUser);
      if (!authorized && asset.kind === 'proof') {
        const stu = await getOptionalStudent(req);
        if (stu) {
          const own = await pool!.query(
            `SELECT id FROM course_orders WHERE proof_media_id = $1 AND student_id = $2 LIMIT 1`,
            [mediaId, stu.id]
          );
          if (own.rows.length) authorized = true;
        }
      } else if (!authorized && asset.kind === 'video') {
        const stu = await getOptionalStudent(req);
        const partRes = await pool!.query(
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
              const enRes = await pool!.query(
                `SELECT * FROM course_enrollments WHERE student_id = $1 AND course_id = $2 AND status = 'active' LIMIT 1`,
                [stu.id, pr.course_id]
              );
              if (enRes.rows.length && isEnrollmentActive(enRes.rows[0])) authorized = true;
            }
          }
        }
      }
      if (!authorized) {
        res.status(403).json({ error: 'Access denied' });
        return;
      }
    }

    if (asset.driver === 's3') {
      if (!isS3Configured()) {
        res.status(503).json({ error: 'Neon Object Storage is not configured', code: 'NEON_STORAGE_UNCONFIGURED' });
        return;
      }
      const disp = asset.kind === 'attachment' && asset.original_filename
        ? `inline; filename="${sanitizeUploadFilename(asset.original_filename).replace(/"/g, '')}"`
        : undefined;
      const ttl = isPublicImage ? 3600 : 900;
      const signedUrl = presignNeonGetUrl(neonStorageCfg, asset.storage_key, ttl, disp);
      res.setHeader('Cache-Control', isPublicImage ? 'public, max-age=300' : 'private, no-store');
      res.redirect(302, signedUrl);
      return;
    }

    const baseDir = asset.driver === 'local_public' ? PUBLIC_COVERS_DIR : getPrivateDirForKind(asset.kind);
    const filePath = safeResolveStoragePath(baseDir, asset.storage_key);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Media file missing' });
      return;
    }
    res.setHeader('Content-Type', asset.mime_type || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', isPublicImage ? 'public, max-age=86400' : 'private, no-store');
    fs.createReadStream(filePath).pipe(res);
  } catch {
    res.status(500).json({ error: 'Failed to serve media asset' });
  }
});

/* ----------------------------------------------------------------------------
   PUBLIC PURCHASE FLOW (/api/purchase/*)
   - Server-side pricing calculation ONLY
   - Never grants instant course access on submission
   ---------------------------------------------------------------------------- */
app.get('/api/purchase/config', requireDb, async (req, res) => {
  try {
    const [settingsRow, catRes, coursesRes, student] = await Promise.all([
      getPurchaseSettingsRow(),
      pool!.query(`SELECT id, name_fr, name_ar, sort_order FROM course_categories ORDER BY sort_order ASC, name_fr ASC`),
      pool!.query(`
        SELECT c.*,
          (SELECT COUNT(*)::int FROM course_lessons cl WHERE cl.course_id = c.id AND cl.is_hidden = FALSE) AS lesson_count,
          (SELECT COUNT(*)::int FROM course_modules cm WHERE cm.course_id = c.id AND cm.is_hidden = FALSE) AS module_count,
          (SELECT COUNT(*)::int FROM course_lessons cl WHERE cl.course_id = c.id AND cl.is_hidden = FALSE AND cl.is_free_preview = TRUE) AS free_preview_count
        FROM courses c
        WHERE c.is_published = TRUE
        ORDER BY c.sort_order ASC, c.created_at ASC
      `),
      getOptionalStudent(req)
    ]);

    const settings = settingsRow ? mapPurchaseSettings(settingsRow) : null;
    res.json({
      settings,
      categories: catRes.rows.map(r => ({ id: r.id, nameFr: r.name_fr, nameAr: r.name_ar || '', sortOrder: r.sort_order })),
      courses: coursesRes.rows.map(mapCourseSummary),
      student: student ? rowToStudentSafe(student) : null
    });
  } catch {
    res.status(500).json({ error: 'Failed to load purchase configuration' });
  }
});

app.post('/api/purchase/proof', requireDb, express.raw({ type: '*/*', limit: '6mb' }), async (req, res) => {
  if (!limitProofUpload(req.ip || 'unknown')) {
    res.status(429).json({ error: 'Too many proof uploads. Please wait.' });
    return;
  }
  try {
    const settingsRow = await getPurchaseSettingsRow();
    if (!settingsRow?.proof_upload_enabled) {
      res.status(403).json({ error: 'Payment proof upload is currently disabled' });
      return;
    }
    const bodyBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!bodyBuf.length || bodyBuf.length > 5 * 1024 * 1024) {
      res.status(400).json({ error: 'File must be between 1 byte and 5 MB' });
      return;
    }
    const rawName = decodeURIComponent(str(req.headers['x-filename'], 200) || 'proof');
    const ext = path.extname(rawName).toLowerCase();
    const detected = detectMagicMime(bodyBuf, ext);
    if (!detected || !['image/png', 'image/jpeg', 'image/webp', 'application/pdf'].includes(detected.mime)) {
      res.status(400).json({ error: 'Only PNG, JPG, WebP, or PDF payment proofs are accepted' });
      return;
    }

    const mediaId = crypto.randomUUID();
    const storageKey = `${mediaId}${detected.ext}`;
    let driver = 'local_private';
    let finalKey = storageKey;
    if (isS3Configured()) {
      const neonKey = buildNeonObjectKey('proof', mediaId, detected.ext);
      const up = await neonPutObject(neonStorageCfg, neonKey, bodyBuf, detected.mime, 'private, no-store');
      if (up.ok) {
        driver = 's3';
        finalKey = neonKey;
      }
    }
    if (driver === 'local_private') {
      const destPath = safeResolveStoragePath(PRIVATE_PROOFS_DIR, storageKey);
      if (!destPath) { res.status(400).json({ error: 'Invalid filename' }); return; }
      fs.writeFileSync(destPath, bodyBuf);
    }

    await pool!.query(
      `INSERT INTO media_assets (id, kind, driver, storage_key, original_filename, mime_type, byte_size, is_public, created_by)
       VALUES ($1,'proof',$2,$3,$4,$5,$6,FALSE,'purchase_checkout')`,
      [mediaId, driver, finalKey, rawName.slice(0, 180), detected.mime, bodyBuf.length]
    );

    const proofToken = signToken({ purpose: 'proof_attach', mediaId }, 3600);
    res.status(201).json({
      mediaId,
      proofToken,
      originalFilename: rawName.slice(0, 180),
      mimeType: detected.mime,
      byteSize: bodyBuf.length
    });
  } catch (err) {
    console.error('[Purchase] Proof upload error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to store payment proof' });
  }
});

app.post('/api/purchase/orders', requireDb, async (req, res) => {
  if (!verifyCsrf(req, res)) return;
  if (!limitPurchaseOrder(req.ip || 'unknown')) {
    res.status(429).json({ error: 'Too many order submissions. Please wait.' });
    return;
  }

  const b = req.body || {};
  const offerType = str(b.offerType, 80);
  const paymentMethod = str(b.paymentMethod, 40);
  const paymentReference = str(b.paymentReference, 140);
  const rawCourseIds = Array.isArray(b.courseIds) ? b.courseIds.map((x: unknown) => str(x, 80)).filter(Boolean) : [];
  const proofMediaId = str(b.proofMediaId, 80);
  const proofToken = str(b.proofToken, 500);

  if (!VALID_PAYMENT_METHODS.has(paymentMethod)) {
    res.status(400).json({ error: 'Invalid payment method', code: 'INVALID_PAYMENT_METHOD' });
    return;
  }
  if (!rawCourseIds.length) {
    res.status(400).json({ error: 'Please select at least one course', code: 'NO_COURSES_SELECTED' });
    return;
  }
  if (new Set(rawCourseIds).size !== rawCourseIds.length) {
    res.status(400).json({ error: 'Duplicate course selection is not allowed in a pack', code: 'DUPLICATE_COURSES' });
    return;
  }
  for (const cid of rawCourseIds) {
    if (!UUID_RE.test(cid)) {
      res.status(400).json({ error: 'Invalid course identifier' });
      return;
    }
  }

  const client = await pool!.connect();
  try {
    await client.query('BEGIN');

    const settingsRes = await client.query(`SELECT * FROM course_purchase_settings WHERE id = 1`);
    if (!settingsRes.rows.length) {
      await client.query('ROLLBACK');
      res.status(500).json({ error: 'Purchase settings unavailable' });
      return;
    }
    const cfg = settingsRes.rows[0];
    if (paymentMethod === 'baridimob_ccp' && !cfg.baridimob_enabled) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'BaridiMob / CCP is currently unavailable' });
      return;
    }
    if (paymentMethod === 'cib_edahabia' && !cfg.cib_enabled) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'CIB / Edahabia is currently unavailable' });
      return;
    }

    const coursesRes = await client.query(
      `SELECT id, slug, title_fr, title_ar, price_dzd FROM courses WHERE id = ANY($1::uuid[]) AND is_published = TRUE`,
      [rawCourseIds]
    );
    if (coursesRes.rows.length !== rawCourseIds.length) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'One or more selected courses are unavailable' });
      return;
    }
    const courseById = new Map<string, any>(coursesRes.rows.map(r => [r.id, r]));
    const selectedCourses = rawCourseIds.map((cid: string) => courseById.get(cid));

    /* STRICT SERVER-SIDE PRICING ENGINE */
    let unitPriceDzd = 0;
    let totalDzd = 0;
    let compareAtDzd = 0;
    let offerLabelFr = '';
    let offerLabelAr = '';

    if (offerType === 'single') {
      if (selectedCourses.length !== 1) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Single course option requires exactly 1 course', code: 'INVALID_COURSE_COUNT' });
        return;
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
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Bundle option requires exactly 2 distinct courses', code: 'INVALID_COURSE_COUNT' });
        return;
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
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Selected offer is unavailable' });
        return;
      }
      const reqCount = Math.max(1, Number(found.courseCount || 1));
      if (selectedCourses.length !== reqCount) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: `This offer requires ${reqCount} distinct course(s)` });
        return;
      }
      totalDzd = Math.max(0, Math.round(Number(found.priceDzd || 0)));
      unitPriceDzd = Math.round(totalDzd / reqCount);
      compareAtDzd = Math.max(totalDzd, Math.round(Number(found.compareAtDzd || totalDzd)));
      offerLabelFr = str(found.titleFr, 200);
      offerLabelAr = str(found.titleAr, 200);
    } else {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Invalid offer type' });
      return;
    }

    /* Validate optional proof attachment token */
    let verifiedProofId: string | null = null;
    if (proofMediaId) {
      const pPayload = verifyToken(proofToken);
      if (!pPayload || pPayload.purpose !== 'proof_attach' || pPayload.mediaId !== proofMediaId) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Invalid payment proof reference' });
        return;
      }
      const mRes = await client.query(`SELECT id FROM media_assets WHERE id = $1 AND kind = 'proof'`, [proofMediaId]);
      if (!mRes.rows.length) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Uploaded payment proof not found' });
        return;
      }
      verifiedProofId = proofMediaId;
    }

    /* Resolve Authenticated Student OR Create New Student Account */
    let studentRow: any = await getOptionalStudent(req);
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
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Valid Algerian phone number is required', code: 'MISSING_CONTACT_INFO' });
        return;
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
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Full name is required', code: 'INVALID_NAME' });
        return;
      }
      if (!isValidEmailFormat(email, false)) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Invalid email address', code: 'INVALID_EMAIL' });
        return;
      }
      if (!phoneParsed.valid) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Invalid Algerian phone number', code: 'INVALID_PHONE' });
        return;
      }

      const existingStu = await client.query(`SELECT * FROM students WHERE email = $1`, [email]);
      if (existingStu.rows.length) {
        studentRow = existingStu.rows[0];
        const finalName = customerNameInput.length >= 2 ? customerNameInput : (studentRow.full_name || '');
        const finalPhone = phoneParsed.valid ? phoneParsed.normalized : (studentRow.phone || '');
        await client.query(
          `UPDATE students
           SET full_name = CASE WHEN $1 <> '' THEN $1 ELSE full_name END,
               phone = CASE WHEN $2 <> '' THEN $2 ELSE phone END,
               updated_at = NOW()
           WHERE id = $3`,
          [finalName, finalPhone, studentRow.id]
        );
        studentRow = { ...studentRow, full_name: finalName, phone: finalPhone };
      } else {
        const newStudentId = crypto.randomUUID();
        const rawPw = (typeof b.password === 'string' && b.password.length >= 8) ? b.password : crypto.randomBytes(16).toString('hex');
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

        verificationTokenRaw = crypto.randomBytes(32).toString('hex');
        await client.query(
          `INSERT INTO email_verification_tokens (token_hash, student_id, expires_at) VALUES ($1,$2,$3)`,
          [hashToken(verificationTokenRaw), newStudentId, new Date(Date.now() + DAY_MS).toISOString()]
        );
      }
    }

    const orderId = crypto.randomUUID();
    const orderRef = await generateNextOrderRefTx(client);
    const nowIso = new Date().toISOString();
    const initialHistory = [{ status: 'pending', at: nowIso }];

    const insOrder = await client.query(
      `INSERT INTO course_orders (
        id, order_ref, student_id, customer_name, customer_email, customer_phone, customer_wilaya,
        offer_type, offer_label_fr, offer_label_ar, currency, unit_price_dzd, total_dzd, compare_at_dzd,
        payment_method, payment_reference, proof_media_id, status, access_granted, history
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'pending',FALSE,$18::jsonb)
      RETURNING *`,
      [
        orderId, orderRef, studentRow.id, studentRow.full_name, studentRow.email,
        studentRow.phone, studentRow.wilaya, offerType, offerLabelFr, offerLabelAr,
        cfg.currency || 'DZD', unitPriceDzd, totalDzd, compareAtDzd,
        paymentMethod, paymentReference, verifiedProofId, JSON.stringify(initialHistory)
      ]
    );

    const orderItemsOut: any[] = [];
    for (const c of selectedCourses) {
      const itemId = crypto.randomUUID();
      await client.query(
        `INSERT INTO course_order_items (
          id, order_id, course_id, course_slug, course_title_fr, course_title_ar, historical_price_dzd
        ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [itemId, orderId, c.id, c.slug, c.title_fr, c.title_ar || '', Number(c.price_dzd || 0)]
      );
      orderItemsOut.push({
        id: itemId,
        courseId: c.id,
        courseSlug: c.slug,
        courseTitleFr: c.title_fr,
        courseTitleAr: c.title_ar || '',
        historicalPriceDzd: Number(c.price_dzd || 0)
      });
    }

    const titlesFr = selectedCourses.map((c: any) => c.title_fr).join(', ');
    const titlesAr = selectedCourses.map((c: any) => c.title_ar || c.title_fr).join('، ');
    await createNotification({
      recipientType: 'admin',
      type: 'new_order',
      titleFr: `Nouvelle commande ${orderRef} · ${studentRow.full_name}`,
      titleAr: `طلب شراء جديد ${orderRef} · ${studentRow.full_name}`,
      bodyFr: `${titlesFr} — ${totalDzd.toLocaleString('fr-FR')} ${cfg.currency || 'DZD'} (${paymentMethod})`,
      bodyAr: `${titlesAr} — ${totalDzd.toLocaleString('fr-FR')} ${cfg.currency || 'DZD'}`,
      linkHash: `#/admin/commandes?id=${orderId}`
    }, client);

    await createNotification({
      recipientType: 'student',
      studentId: studentRow.id,
      type: 'order_created',
      titleFr: `Commande ${orderRef} enregistrée`,
      titleAr: `تم استلام طلبك ${orderRef}`,
      bodyFr: `Votre demande pour (${titlesFr}) est en attente de validation par notre équipe.`,
      bodyAr: `طلبك للدورات (${titlesAr}) قيد المراجعة وسيتم التواصل معك قريباً.`,
      linkHash: '#/mon-compte'
    }, client);

    await client.query('COMMIT');

    if (createdNewAccount) {
      const sess = await createStudentSession(studentRow.id, false);
      setSessionCookie(req, res, STUDENT_COOKIE_NAME, sess.token, sess.maxAgeSec, '/');
      if (verificationTokenRaw) {
        const verifyUrl = `${getBaseAppUrl(req)}/#/verify-email?token=${encodeURIComponent(verificationTokenRaw)}`;
        sendResendEmail({
          to: studentRow.email,
          subject: `Commande ${orderRef} & Vérification email — Rochd Pro`,
          html: buildActionEmailHtml({
            titleFr: `Commande ${orderRef} bien reçue`,
            bodyFr: `Votre demande d'inscription (${titlesFr}) pour ${totalDzd.toLocaleString('fr-FR')} ${cfg.currency || 'DZD'} a été enregistrée. Vérifiez également votre adresse email ci-dessous.`,
            ctaFr: 'Vérifier mon email',
            expiryNoteFr: 'Notre équipe vous contactera dans les plus brefs délais.',
            titleAr: `تم استلام طلبك ${orderRef}`,
            bodyAr: `تم تسجيل طلبك للدورات (${titlesAr}) بمبلغ ${totalDzd.toLocaleString('fr-FR')} ${cfg.currency || 'DZD'}. يمكنك تأكيد بريدك الإلكتروني عبر الزر أدناه.`,
            ctaAr: 'تأكيد البريد الإلكتروني',
            expiryNoteAr: 'سيتواصل معك فريقنا في أقرب وقت لتأكيد التسجيل.',
            name: studentRow.full_name,
            link: verifyUrl
          }),
          text: `Commande ${orderRef} enregistrée. Vérifiez votre email : ${verifyUrl}`
        }).catch(() => {});
      }
    } else {
      sendResendEmail({
        to: studentRow.email,
        subject: `Commande ${orderRef} enregistrée — Rochd Pro`,
        html: buildActionEmailHtml({
          titleFr: `Commande ${orderRef} bien reçue`,
          bodyFr: `Votre demande (${titlesFr}) d'un montant de ${totalDzd.toLocaleString('fr-FR')} ${cfg.currency || 'DZD'} est en attente de validation. Accédez à votre espace pour suivre son statut.`,
          ctaFr: 'Suivre ma commande',
          expiryNoteFr: cfg.confirmation_msg_fr || '',
          titleAr: `تم استلام طلبك ${orderRef}`,
          bodyAr: `تم تسجيل طلبك للدورات (${titlesAr}) بمبلغ ${totalDzd.toLocaleString('fr-FR')} ${cfg.currency || 'DZD'} وهو قيد المراجعة.`,
          ctaAr: 'متابعة طلبي',
          expiryNoteAr: cfg.confirmation_msg_ar || '',
          name: studentRow.full_name,
          link: `${getBaseAppUrl(req)}/#/mon-compte`
        }),
        text: `Commande ${orderRef} reçue — Rochd Pro`
      }).catch(() => {});
    }

    const row = insOrder.rows[0];
    res.status(201).json({
      ok: true,
      createdNewAccount,
      student: rowToStudentSafe(studentRow),
      confirmationMessageFr: cfg.confirmation_msg_fr,
      confirmationMessageAr: cfg.confirmation_msg_ar,
      order: {
        id: row.id,
        orderRef: row.order_ref,
        offerType: row.offer_type,
        offerLabelFr: row.offer_label_fr,
        offerLabelAr: row.offer_label_ar,
        currency: row.currency,
        totalDzd: Number(row.total_dzd),
        compareAtDzd: Number(row.compare_at_dzd),
        paymentMethod: row.payment_method,
        paymentReference: row.payment_reference,
        status: row.status,
        accessGranted: false,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        items: orderItemsOut
      }
    });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Purchase] POST /api/purchase/orders error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Unable to submit purchase order' });
  } finally {
    client.release();
  }
});

/* Student Orders & Notifications (NEVER exposes admin_notes) */
app.get('/api/student/orders', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  try {
    const r = await pool!.query(
      `SELECT o.id, o.order_ref, o.offer_type, o.offer_label_fr, o.offer_label_ar, o.currency,
              o.unit_price_dzd, o.total_dzd, o.compare_at_dzd, o.payment_method, o.payment_reference,
              o.proof_media_id, o.status, o.access_granted, o.approved_at, o.history, o.created_at, o.updated_at,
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
      [req.student!.id]
    );
    res.json({
      orders: r.rows.map(o => ({
        id: o.id,
        orderRef: o.order_ref,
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
        approvedAt: o.approved_at instanceof Date ? o.approved_at.toISOString() : (o.approved_at ? String(o.approved_at) : null),
        history: Array.isArray(o.history) ? o.history : [],
        createdAt: o.created_at instanceof Date ? o.created_at.toISOString() : String(o.created_at),
        items: Array.isArray(o.items) ? o.items : []
      }))
    });
  } catch {
    res.status(500).json({ error: 'Failed to load orders' });
  }
});

app.get('/api/student/notifications', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  try {
    const r = await pool!.query(
      `SELECT id, type, title_fr, title_ar, body_fr, body_ar, link_hash, is_read, created_at
       FROM notifications
       WHERE recipient_type = 'student' AND student_id = $1
       ORDER BY created_at DESC LIMIT 30`,
      [req.student!.id]
    );
    const unreadCount = r.rows.filter(x => !x.is_read).length;
    res.json({
      unreadCount,
      notifications: r.rows.map(n => ({
        id: n.id,
        type: n.type,
        titleFr: n.title_fr,
        titleAr: n.title_ar || '',
        bodyFr: n.body_fr || '',
        bodyAr: n.body_ar || '',
        linkHash: n.link_hash || '',
        isRead: Boolean(n.is_read),
        createdAt: n.created_at instanceof Date ? n.created_at.toISOString() : String(n.created_at)
      }))
    });
  } catch {
    res.status(500).json({ error: 'Failed to load notifications' });
  }
});

app.post('/api/student/notifications/read', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  const id = str(req.body?.id, 80);
  try {
    if (id && UUID_RE.test(id)) {
      await pool!.query(
        `UPDATE notifications SET is_read = TRUE WHERE id = $1 AND recipient_type = 'student' AND student_id = $2`,
        [id, req.student!.id]
      );
    } else {
      await pool!.query(
        `UPDATE notifications SET is_read = TRUE WHERE recipient_type = 'student' AND student_id = $1 AND is_read = FALSE`,
        [req.student!.id]
      );
    }
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to mark notifications read' });
  }
});

/* ----------------------------------------------------------------------------
   PUBLIC CATALOG, COURSE DETAIL & MULTI-PART LESSON PLAYER
   ---------------------------------------------------------------------------- */
app.get('/api/courses', requireDb, async (req, res) => {
  try {
    const student = await getOptionalStudent(req);
    const [result, catRes] = await Promise.all([
      pool!.query(`
        SELECT c.*,
          (SELECT COUNT(*)::int FROM course_lessons cl
           JOIN course_modules cm ON cm.id = cl.module_id
           WHERE cl.course_id = c.id AND cl.is_hidden = FALSE AND cm.is_hidden = FALSE) AS lesson_count,
          (SELECT COUNT(*)::int FROM course_modules cm WHERE cm.course_id = c.id AND cm.is_hidden = FALSE) AS module_count,
          (SELECT COUNT(*)::int FROM course_lessons cl
           JOIN course_modules cm ON cm.id = cl.module_id
           WHERE cl.course_id = c.id AND cl.is_hidden = FALSE AND cm.is_hidden = FALSE AND cl.is_free_preview = TRUE) AS free_preview_count
        FROM courses c
        WHERE c.is_published = TRUE
        ORDER BY c.sort_order ASC, c.created_at ASC
      `),
      pool!.query(`SELECT id, name_fr, name_ar, sort_order FROM course_categories ORDER BY sort_order ASC, name_fr ASC`)
    ]);

    const enrollMap = new Map<string, any>();
    const progMap = new Map<string, number>();
    if (student) {
      const [enRes, prRes] = await Promise.all([
        pool!.query(`SELECT * FROM course_enrollments WHERE student_id = $1`, [student.id]),
        pool!.query(`SELECT course_id, COUNT(*)::int AS cnt FROM lesson_progress WHERE student_id = $1 AND completed = TRUE GROUP BY course_id`, [student.id])
      ]);
      for (const r of enRes.rows) enrollMap.set(r.course_id, r);
      for (const r of prRes.rows) progMap.set(r.course_id, Number(r.cnt || 0));
    }

    const courses = result.rows.map(row => {
      const c = mapCourseSummary(row);
      const en = enrollMap.get(c.id);
      const active = isEnrollmentActive(en);
      const expired = isEnrollmentExpired(en);
      const completedCount = progMap.get(c.id) || 0;
      const progressPercent = c.lessonCount > 0 ? Math.min(100, Math.round((completedCount / c.lessonCount) * 100)) : 0;
      return {
        ...c,
        enrollmentStatus: en ? (expired ? 'expired' : en.status) : 'none',
        hasAccess: active,
        isExpired: expired,
        expiresAt: en?.expires_at instanceof Date ? en.expires_at.toISOString() : (en?.expires_at ? String(en.expires_at) : null),
        lastLessonId: en?.last_lesson_id || null,
        lastPartId: en?.last_part_id || null,
        completedCount,
        progressPercent
      };
    });
    res.json({
      courses,
      categories: catRes.rows.map(r => ({ id: r.id, nameFr: r.name_fr, nameAr: r.name_ar || '', sortOrder: r.sort_order })),
      authenticated: Boolean(student)
    });
  } catch (err) {
    console.error('[API] GET /api/courses error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to load courses' });
  }
});

/* Public Course Detail: NEVER leaks private mediaIds/URLs/attachments for locked lessons */
app.get('/api/courses/:slug', requireDb, async (req, res) => {
  const slug = sanitizeSlug(req.params.slug);
  if (!slug) { res.status(400).json({ error: 'Invalid course slug' }); return; }
  try {
    const student = await getOptionalStudent(req);
    const cRes = await pool!.query(
      `SELECT c.*,
        (SELECT COUNT(*)::int FROM course_lessons cl
         JOIN course_modules cm ON cm.id = cl.module_id
         WHERE cl.course_id = c.id AND cl.is_hidden = FALSE AND cm.is_hidden = FALSE) AS lesson_count,
        (SELECT COUNT(*)::int FROM course_modules cm WHERE cm.course_id = c.id AND cm.is_hidden = FALSE) AS module_count,
        (SELECT COUNT(*)::int FROM course_lessons cl
         JOIN course_modules cm ON cm.id = cl.module_id
         WHERE cl.course_id = c.id AND cl.is_hidden = FALSE AND cm.is_hidden = FALSE AND cl.is_free_preview = TRUE) AS free_preview_count
       FROM courses c WHERE c.slug = $1 AND c.is_published = TRUE`,
      [slug]
    );
    if (!cRes.rows.length) { res.status(404).json({ error: 'Course not found', code: 'COURSE_NOT_FOUND' }); return; }
    const course = mapCourseSummary(cRes.rows[0]);

    let enrollRow: any = null;
    const completedIds = new Set<string>();
    if (student) {
      const enRes = await pool!.query(
        `SELECT * FROM course_enrollments WHERE student_id = $1 AND course_id = $2`,
        [student.id, course.id]
      );
      if (enRes.rows.length) enrollRow = enRes.rows[0];
      if (isEnrollmentActive(enrollRow)) {
        const prRes = await pool!.query(
          `SELECT lesson_id FROM lesson_progress WHERE student_id = $1 AND course_id = $2 AND completed = TRUE`,
          [student.id, course.id]
        );
        for (const r of prRes.rows) completedIds.add(r.lesson_id);
      }
    }
    const hasAccess = isEnrollmentActive(enrollRow);
    const isExpired = isEnrollmentExpired(enrollRow);
    const enrollmentStatus = enrollRow ? (isExpired ? 'expired' : enrollRow.status) : 'none';

    const [modRes, lesRes, partsCountRes] = await Promise.all([
      pool!.query(`SELECT * FROM course_modules WHERE course_id = $1 AND is_hidden = FALSE ORDER BY sort_order ASC, created_at ASC`, [course.id]),
      pool!.query(`SELECT * FROM course_lessons WHERE course_id = $1 AND is_hidden = FALSE ORDER BY sort_order ASC, created_at ASC`, [course.id]),
      pool!.query(`SELECT lesson_id, COUNT(*)::int AS cnt FROM lesson_video_parts WHERE course_id = $1 GROUP BY lesson_id`, [course.id])
    ]);
    const partsCountMap = new Map<string, number>(partsCountRes.rows.map(r => [r.lesson_id, Number(r.cnt || 0)]));

    const lessonsByMod = new Map<string, any[]>();
    for (const l of lesRes.rows) {
      const unlocked = Boolean(l.is_free_preview) || hasAccess;
      const partCount = partsCountMap.get(l.id) || 0;
      const item = {
        id: l.id,
        moduleId: l.module_id,
        titleFr: l.title_fr,
        titleAr: l.title_ar || '',
        durationMinutes: l.duration_minutes != null ? Number(l.duration_minutes) : null,
        isFreePreview: Boolean(l.is_free_preview),
        unlocked,
        partCount,
        hasVideo: partCount > 0 || Boolean(l.video_url && l.video_url.trim()),
        completed: completedIds.has(l.id),
        sortOrder: Number(l.sort_order || 0)
      };
      if (!lessonsByMod.has(l.module_id)) lessonsByMod.set(l.module_id, []);
      lessonsByMod.get(l.module_id)!.push(item);
    }

    const modules = modRes.rows.map(m => ({
      id: m.id,
      titleFr: m.title_fr,
      titleAr: m.title_ar || '',
      sortOrder: Number(m.sort_order || 0),
      lessons: lessonsByMod.get(m.id) || []
    }));

    const completedCount = completedIds.size;
    const progressPercent = course.lessonCount > 0 ? Math.min(100, Math.round((completedCount / course.lessonCount) * 100)) : 0;

    res.json({
      course: {
        ...course,
        enrollmentStatus,
        hasAccess,
        isExpired,
        expiresAt: enrollRow?.expires_at instanceof Date ? enrollRow.expires_at.toISOString() : (enrollRow?.expires_at ? String(enrollRow.expires_at) : null),
        lastLessonId: enrollRow?.last_lesson_id || null,
        lastPartId: enrollRow?.last_part_id || null,
        completedCount,
        progressPercent
      },
      modules,
      authenticated: Boolean(student)
    });
  } catch (err) {
    console.error('[API] GET /api/courses/:slug error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to load course details' });
  }
});

/* Multi-Part Lesson Content Endpoint — STRICT SERVER-SIDE ACCESS GATE */
app.get('/api/courses/:slug/lessons/:lessonId', requireDb, async (req, res) => {
  const slug = sanitizeSlug(req.params.slug);
  const lessonId = str(req.params.lessonId, 80);
  if (!slug || !UUID_RE.test(lessonId)) {
    res.status(400).json({ error: 'Invalid course or lesson identifier' });
    return;
  }
  try {
    const cRes = await pool!.query(`SELECT id, slug, title_fr, title_ar, price_dzd, is_published FROM courses WHERE slug = $1 AND is_published = TRUE`, [slug]);
    if (!cRes.rows.length) { res.status(404).json({ error: 'Course not found', code: 'COURSE_NOT_FOUND' }); return; }
    const courseRow = cRes.rows[0];

    const lRes = await pool!.query(
      `SELECT l.*, m.title_fr AS module_title_fr, m.title_ar AS module_title_ar, m.is_hidden AS module_hidden
       FROM course_lessons l
       JOIN course_modules m ON m.id = l.module_id
       WHERE l.id = $1 AND l.course_id = $2`,
      [lessonId, courseRow.id]
    );
    if (!lRes.rows.length) { res.status(404).json({ error: 'Lesson not found', code: 'LESSON_NOT_FOUND' }); return; }
    const lesson = lRes.rows[0];

    const adminUser = await getOptionalAdminUsername(req);
    const student = await getOptionalStudent(req);

    if ((lesson.is_hidden || lesson.module_hidden) && !adminUser) {
      res.status(404).json({ error: 'Lesson unavailable', code: 'LESSON_NOT_FOUND' });
      return;
    }

    let enrollRow: any = null;
    if (student) {
      const enRes = await pool!.query(
        `SELECT * FROM course_enrollments WHERE student_id = $1 AND course_id = $2`,
        [student.id, courseRow.id]
      );
      if (enRes.rows.length) enrollRow = enRes.rows[0];
    }
    const hasAccess = Boolean(adminUser) || isEnrollmentActive(enrollRow);
    const isExpired = isEnrollmentExpired(enrollRow);
    const enrollmentStatus = enrollRow ? (isExpired ? 'expired' : enrollRow.status) : 'none';

    if (!lesson.is_free_preview && !hasAccess) {
      if (!student) {
        res.status(401).json({ error: 'Sign in required to access this lesson', code: 'STUDENT_AUTH_REQUIRED' });
        return;
      }
      res.status(403).json({
        error: isExpired ? 'Your course access has expired' : 'Course enrollment required to access this lesson',
        code: isExpired ? 'COURSE_ACCESS_EXPIRED' : 'COURSE_ACCESS_REQUIRED',
        enrollmentStatus
      });
      return;
    }

    if (student && isEnrollmentActive(enrollRow)) {
      pool!.query(
        `UPDATE course_enrollments SET last_lesson_id = $1 WHERE student_id = $2 AND course_id = $3`,
        [lesson.id, student.id, courseRow.id]
      ).catch(() => {});
    }

    const [partsRes, lessonProgRes, partProgRes, orderedRes] = await Promise.all([
      pool!.query(
        `SELECT p.*, m.original_filename, m.mime_type, m.byte_size
         FROM lesson_video_parts p
         LEFT JOIN media_assets m ON m.id = p.media_id
         WHERE p.lesson_id = $1
         ORDER BY p.sort_order ASC, p.created_at ASC`,
        [lesson.id]
      ),
      student && isEnrollmentActive(enrollRow)
        ? pool!.query(`SELECT completed FROM lesson_progress WHERE student_id = $1 AND lesson_id = $2`, [student.id, lesson.id])
        : Promise.resolve({ rows: [] as any[] }),
      student && isEnrollmentActive(enrollRow)
        ? pool!.query(`SELECT part_id, position_seconds, completed FROM lesson_part_progress WHERE student_id = $1 AND lesson_id = $2`, [student.id, lesson.id])
        : Promise.resolve({ rows: [] as any[] }),
      pool!.query(
        `SELECT l.id, l.title_fr, l.title_ar, l.is_free_preview, l.module_id
         FROM course_lessons l
         JOIN course_modules m ON m.id = l.module_id
         WHERE l.course_id = $1 AND l.is_hidden = FALSE AND m.is_hidden = FALSE
         ORDER BY m.sort_order ASC, l.sort_order ASC, l.created_at ASC`,
        [courseRow.id]
      )
    ]);

    const partProgMap = new Map<string, { positionSeconds: number; completed: boolean }>(
      partProgRes.rows.map(r => [r.part_id, { positionSeconds: Number(r.position_seconds || 0), completed: Boolean(r.completed) }])
    );

    let parts = partsRes.rows.map(p => {
      const prog = partProgMap.get(p.id) || { positionSeconds: 0, completed: false };
      let streamUrl = '';
      if (p.source_type === 'upload' && p.media_id) {
        const pt = signToken({
          purpose: 'stream',
          mediaId: p.media_id,
          lessonId: lesson.id,
          studentId: student?.id || '',
          isAdmin: Boolean(adminUser)
        }, 7200);
        streamUrl = `/api/media/stream/${p.media_id}?pt=${encodeURIComponent(pt)}`;
      } else if (isSafeMediaUrl(p.external_url)) {
        streamUrl = p.external_url || '';
      }
      return {
        id: p.id,
        titleFr: p.title_fr || 'Partie 1',
        titleAr: p.title_ar || 'الجزء 1',
        sourceType: p.source_type,
        streamUrl,
        thumbnailUrl: isSafeMediaUrl(p.thumbnail_url) ? (p.thumbnail_url || '') : '',
        durationSeconds: p.duration_seconds != null ? Number(p.duration_seconds) : null,
        sortOrder: Number(p.sort_order || 1),
        positionSeconds: prog.positionSeconds,
        completed: prog.completed
      };
    });

    /* Backward compatibility fallback if lesson only has legacy video_url and no parts row */
    if (!parts.length && lesson.video_url && isSafeMediaUrl(lesson.video_url)) {
      parts = [{
        id: '',
        titleFr: 'Vidéo principale',
        titleAr: 'الفيديو الرئيسي',
        sourceType: 'url',
        streamUrl: lesson.video_url,
        thumbnailUrl: '',
        durationSeconds: null,
        sortOrder: 1,
        positionSeconds: 0,
        completed: Boolean(lessonProgRes.rows[0]?.completed)
      }];
    }

    const attachments = sanitizeAttachments(lesson.attachments).map(att => ({
      ...att,
      downloadUrl: att.type === 'file' && att.mediaId
        ? `/api/media/attachment/${att.mediaId}?lessonId=${encodeURIComponent(lesson.id)}`
        : (att.url || '')
    }));

    const idx = orderedRes.rows.findIndex(r => r.id === lesson.id);
    const prev = idx > 0 ? orderedRes.rows[idx - 1] : null;
    const next = idx >= 0 && idx < orderedRes.rows.length - 1 ? orderedRes.rows[idx + 1] : null;

    res.json({
      lesson: {
        id: lesson.id,
        courseId: lesson.course_id,
        moduleId: lesson.module_id,
        moduleTitleFr: lesson.module_title_fr || '',
        moduleTitleAr: lesson.module_title_ar || '',
        titleFr: lesson.title_fr,
        titleAr: lesson.title_ar || '',
        descriptionFr: lesson.description_fr || '',
        descriptionAr: lesson.description_ar || '',
        videoUrl: isSafeMediaUrl(lesson.video_url) ? (lesson.video_url || '') : '',
        durationMinutes: lesson.duration_minutes != null ? Number(lesson.duration_minutes) : null,
        isFreePreview: Boolean(lesson.is_free_preview),
        completed: Boolean(lessonProgRes.rows[0]?.completed),
        lastPartId: enrollRow?.last_lesson_id === lesson.id ? (enrollRow?.last_part_id || null) : null,
        parts,
        attachments
      },
      prevLessonId: prev ? prev.id : null,
      nextLessonId: next ? next.id : null,
      hasAccess,
      isExpired,
      enrollmentStatus,
      authenticated: Boolean(student)
    });
  } catch (err) {
    console.error('[API] GET lesson error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to load lesson' });
  }
});

/* Student: Enroll Request for Free/Legacy Course Flow (NEVER bypasses payment for paid courses!) */
app.post('/api/courses/:slug/enroll', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  const slug = sanitizeSlug(req.params.slug);
  if (!slug) { res.status(400).json({ error: 'Invalid course slug' }); return; }
  try {
    const cRes = await pool!.query(`SELECT id, slug, price_dzd, is_published FROM courses WHERE slug = $1 AND is_published = TRUE`, [slug]);
    if (!cRes.rows.length) { res.status(404).json({ error: 'Course not found' }); return; }
    const course = cRes.rows[0];
    const studentId = req.student!.id;

    const existing = await pool!.query(
      `SELECT id, status FROM course_enrollments WHERE student_id = $1 AND course_id = $2`,
      [studentId, course.id]
    );
    if (existing.rows.length) {
      res.json({ ok: true, status: existing.rows[0].status, alreadyExists: true });
      return;
    }

    const isFree = Number(course.price_dzd || 0) === 0;
    const initialStatus = isFree ? 'active' : 'pending';
    await pool!.query(
      `INSERT INTO course_enrollments (id, student_id, course_id, status, grant_type, approved_at)
       VALUES ($1,$2,$3,$4,$5, CASE WHEN $4 = 'active' THEN NOW() ELSE NULL END)`,
      [crypto.randomUUID(), studentId, course.id, initialStatus, isFree ? 'free' : 'purchased']
    );
    res.status(201).json({ ok: true, status: initialStatus, requiresApproval: initialStatus === 'pending' });
  } catch (err) {
    console.error('[API] enroll error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to submit enrollment request' });
  }
});

/* Student: Save Lesson Completion */
app.post('/api/courses/:slug/lessons/:lessonId/progress', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  const slug = sanitizeSlug(req.params.slug);
  const lessonId = str(req.params.lessonId, 80);
  const completed = req.body?.completed !== false;
  if (!slug || !UUID_RE.test(lessonId)) {
    res.status(400).json({ error: 'Invalid course or lesson identifier' });
    return;
  }
  try {
    const studentId = req.student!.id;
    const cRes = await pool!.query(
      `SELECT c.id FROM courses c
       JOIN course_lessons l ON l.course_id = c.id
       WHERE c.slug = $1 AND l.id = $2 AND c.is_published = TRUE`,
      [slug, lessonId]
    );
    if (!cRes.rows.length) { res.status(404).json({ error: 'Course or lesson not found' }); return; }
    const courseId = cRes.rows[0].id;

    const enRes = await pool!.query(`SELECT * FROM course_enrollments WHERE student_id = $1 AND course_id = $2`, [studentId, courseId]);
    if (!enRes.rows.length || !isEnrollmentActive(enRes.rows[0])) {
      res.status(403).json({ error: 'Active course enrollment required', code: 'COURSE_ACCESS_REQUIRED' });
      return;
    }

    await pool!.query(
      `INSERT INTO lesson_progress (student_id, course_id, lesson_id, completed, completed_at, updated_at)
       VALUES ($1,$2,$3,$4, CASE WHEN $4 THEN NOW() ELSE NULL END, NOW())
       ON CONFLICT (student_id, lesson_id)
       DO UPDATE SET completed = EXCLUDED.completed,
                     completed_at = CASE WHEN EXCLUDED.completed THEN NOW() ELSE NULL END,
                     updated_at = NOW()`,
      [studentId, courseId, lessonId, completed]
    );
    await pool!.query(
      `UPDATE course_enrollments SET last_lesson_id = $1 WHERE student_id = $2 AND course_id = $3`,
      [lessonId, studentId, courseId]
    );

    const [totalRes, doneRes] = await Promise.all([
      pool!.query(
        `SELECT COUNT(*)::int AS total FROM course_lessons l JOIN course_modules m ON m.id = l.module_id
         WHERE l.course_id = $1 AND l.is_hidden = FALSE AND m.is_hidden = FALSE`,
        [courseId]
      ),
      pool!.query(`SELECT lesson_id FROM lesson_progress WHERE student_id = $1 AND course_id = $2 AND completed = TRUE`, [studentId, courseId])
    ]);
    const total = Number(totalRes.rows[0]?.total || 0);
    const completedLessonIds = doneRes.rows.map(r => r.lesson_id);
    const progressPercent = total > 0 ? Math.min(100, Math.round((completedLessonIds.length / total) * 100)) : 0;

    res.json({ ok: true, completed, completedCount: completedLessonIds.length, totalLessons: total, progressPercent, completedLessonIds });
  } catch (err) {
    console.error('[API] progress error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to save progress' });
  }
});

/* Student: Save Part Playback Resume Position & Optional Auto-Completion */
app.post('/api/courses/:slug/lessons/:lessonId/parts/:partId/progress', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  const slug = sanitizeSlug(req.params.slug);
  const lessonId = str(req.params.lessonId, 80);
  const partId = str(req.params.partId, 80);
  const positionSeconds = Math.max(0, Math.round(Number(req.body?.positionSeconds || 0) || 0));
  const completed = req.body?.completed === true;
  if (!slug || !UUID_RE.test(lessonId) || !UUID_RE.test(partId)) {
    res.status(400).json({ error: 'Invalid course, lesson, or part identifier' });
    return;
  }
  try {
    const studentId = req.student!.id;
    const pRes = await pool!.query(
      `SELECT c.id AS course_id
       FROM lesson_video_parts p
       JOIN course_lessons l ON l.id = p.lesson_id
       JOIN courses c ON c.id = l.course_id
       WHERE c.slug = $1 AND l.id = $2 AND p.id = $3 AND c.is_published = TRUE`,
      [slug, lessonId, partId]
    );
    if (!pRes.rows.length) { res.status(404).json({ error: 'Video part not found' }); return; }
    const courseId = pRes.rows[0].course_id;

    const enRes = await pool!.query(`SELECT * FROM course_enrollments WHERE student_id = $1 AND course_id = $2`, [studentId, courseId]);
    if (!enRes.rows.length || !isEnrollmentActive(enRes.rows[0])) {
      res.status(403).json({ error: 'Active course enrollment required', code: 'COURSE_ACCESS_REQUIRED' });
      return;
    }

    await pool!.query(
      `INSERT INTO lesson_part_progress (student_id, course_id, lesson_id, part_id, position_seconds, completed, completed_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $6 THEN NOW() ELSE NULL END, NOW())
       ON CONFLICT (student_id, part_id)
       DO UPDATE SET position_seconds = EXCLUDED.position_seconds,
                     completed = (lesson_part_progress.completed OR EXCLUDED.completed),
                     completed_at = COALESCE(lesson_part_progress.completed_at, CASE WHEN EXCLUDED.completed THEN NOW() ELSE NULL END),
                     updated_at = NOW()`,
      [studentId, courseId, lessonId, partId, positionSeconds, completed]
    );
    await pool!.query(
      `UPDATE course_enrollments SET last_lesson_id = $1, last_part_id = $2 WHERE student_id = $3 AND course_id = $4`,
      [lessonId, partId, studentId, courseId]
    );

    if (completed) {
      const partsLeft = await pool!.query(
        `SELECT COUNT(*)::int AS incomplete
         FROM lesson_video_parts p
         LEFT JOIN lesson_part_progress pp ON pp.part_id = p.id AND pp.student_id = $1
         WHERE p.lesson_id = $2 AND COALESCE(pp.completed, FALSE) = FALSE`,
        [studentId, lessonId]
      );
      if (Number(partsLeft.rows[0]?.incomplete || 0) === 0) {
        await pool!.query(
          `INSERT INTO lesson_progress (student_id, course_id, lesson_id, completed, completed_at, updated_at)
           VALUES ($1,$2,$3,TRUE,NOW(),NOW())
           ON CONFLICT (student_id, lesson_id)
           DO UPDATE SET completed = TRUE, completed_at = COALESCE(lesson_progress.completed_at, NOW()), updated_at = NOW()`,
          [studentId, courseId, lessonId]
        );
      }
    }

    res.json({ ok: true, positionSeconds, completed });
  } catch (err) {
    console.error('[API] part progress error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to save playback progress' });
  }
});

/* Student Portal: My Enrolled / Pending / Expired Courses */
app.get('/api/student/courses', requireDb, requireStudent, async (req: StudentAuthedRequest, res) => {
  try {
    const studentId = req.student!.id;
    const result = await pool!.query(
      `SELECT c.*, e.status AS enrollment_status, e.grant_type, e.starts_at, e.expires_at, e.enrolled_at,
              e.last_lesson_id, e.last_part_id,
              ll.title_fr AS last_lesson_title_fr, ll.title_ar AS last_lesson_title_ar,
        (SELECT COUNT(*)::int FROM course_lessons cl JOIN course_modules cm ON cm.id = cl.module_id
         WHERE cl.course_id = c.id AND cl.is_hidden = FALSE AND cm.is_hidden = FALSE) AS lesson_count,
        (SELECT COUNT(*)::int FROM course_modules cm WHERE cm.course_id = c.id AND cm.is_hidden = FALSE) AS module_count,
        (SELECT COUNT(*)::int FROM course_lessons cl JOIN course_modules cm ON cm.id = cl.module_id
         WHERE cl.course_id = c.id AND cl.is_hidden = FALSE AND cm.is_hidden = FALSE AND cl.is_free_preview = TRUE) AS free_preview_count,
        (SELECT COUNT(*)::int FROM lesson_progress lp WHERE lp.student_id = $1 AND lp.course_id = c.id AND lp.completed = TRUE) AS completed_count
       FROM course_enrollments e
       JOIN courses c ON c.id = e.course_id
       LEFT JOIN course_lessons ll ON ll.id = e.last_lesson_id
       WHERE e.student_id = $1
       ORDER BY e.enrolled_at DESC`,
      [studentId]
    );
    const courses = result.rows.map(row => {
      const base = mapCourseSummary(row);
      const completedCount = Number(row.completed_count || 0);
      const progressPercent = base.lessonCount > 0 ? Math.min(100, Math.round((completedCount / base.lessonCount) * 100)) : 0;
      const expired = isEnrollmentExpired({ status: row.enrollment_status, expires_at: row.expires_at });
      const active = isEnrollmentActive({ status: row.enrollment_status, starts_at: row.starts_at, expires_at: row.expires_at });
      return {
        ...base,
        enrollmentStatus: expired ? 'expired' : row.enrollment_status,
        hasAccess: active,
        isExpired: expired,
        grantType: row.grant_type || 'purchased',
        startsAt: row.starts_at instanceof Date ? row.starts_at.toISOString() : (row.starts_at ? String(row.starts_at) : null),
        expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : (row.expires_at ? String(row.expires_at) : null),
        enrolledAt: row.enrolled_at instanceof Date ? row.enrolled_at.toISOString() : String(row.enrolled_at),
        lastLessonId: row.last_lesson_id || null,
        lastPartId: row.last_part_id || null,
        lastLessonTitleFr: row.last_lesson_title_fr || '',
        lastLessonTitleAr: row.last_lesson_title_ar || '',
        completedCount,
        progressPercent
      };
    });
    res.json({ courses });
  } catch (err) {
    console.error('[API] GET /api/student/courses error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to load enrolled courses' });
  }
});

/* ----------------------------------------------------------------------------
   ADMIN COURSES MANAGEMENT (/api/admin/courses*, modules, lessons, enrollments)
   Strictly protected by requireAdmin (student cookies rejected!)
   ---------------------------------------------------------------------------- */
app.get('/api/admin/courses', requireDb, requireAdmin, async (_req, res) => {
  try {
    const result = await pool!.query(`
      SELECT c.*,
        (SELECT COUNT(*)::int FROM course_lessons cl WHERE cl.course_id = c.id) AS lesson_count,
        (SELECT COUNT(*)::int FROM course_modules cm WHERE cm.course_id = c.id) AS module_count,
        (SELECT COUNT(*)::int FROM course_lessons cl WHERE cl.course_id = c.id AND cl.is_free_preview = TRUE) AS free_preview_count,
        (SELECT COUNT(*)::int FROM course_enrollments ce WHERE ce.course_id = c.id AND ce.status = 'active') AS active_enrollments,
        (SELECT COUNT(*)::int FROM course_enrollments ce WHERE ce.course_id = c.id AND ce.status = 'pending') AS pending_enrollments
      FROM courses c
      ORDER BY c.sort_order ASC, c.created_at DESC
    `);
    res.json(result.rows.map(mapCourseSummary));
  } catch {
    res.status(500).json({ error: 'Failed to load courses' });
  }
});

app.post('/api/admin/courses', requireDb, requireAdmin, async (req, res) => {
  const titleFr = str(req.body?.titleFr, 200);
  const slug = sanitizeSlug(req.body?.slug || titleFr);
  const priceDzd = Math.max(0, Math.round(Number(req.body?.priceDzd || 0) || 0));
  const coverUrl = str(req.body?.coverUrl, 1000);
  if (titleFr.length < 3 || !slug) {
    res.status(400).json({ error: 'Valid title and slug are required' });
    return;
  }
  if (!isSafeMediaUrl(coverUrl)) {
    res.status(400).json({ error: 'Invalid cover URL scheme' });
    return;
  }
  try {
    const learnPoints = Array.isArray(req.body?.learnPoints)
      ? req.body.learnPoints.slice(0, 20).map((p: any) => ({ fr: str(p?.fr, 240), ar: str(p?.ar, 240) })).filter((p: any) => p.fr || p.ar)
      : [];
    const id = crypto.randomUUID();
    const r = await pool!.query(
      `INSERT INTO courses (
        id, slug, title_fr, title_ar, short_desc_fr, short_desc_ar, full_desc_fr, full_desc_ar,
        learn_points, category, cover_url, price_dzd, duration_label, pricing_note_fr, pricing_note_ar, is_published, sort_order
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17)
      RETURNING *`,
      [
        id, slug, titleFr, str(req.body?.titleAr, 200),
        str(req.body?.shortDescFr, 600), str(req.body?.shortDescAr, 600),
        str(req.body?.fullDescFr, 4000), str(req.body?.fullDescAr, 4000),
        JSON.stringify(learnPoints), str(req.body?.category, 80), coverUrl, priceDzd,
        str(req.body?.durationLabel, 80), str(req.body?.pricingNoteFr, 600), str(req.body?.pricingNoteAr, 600),
        req.body?.isPublished !== false, Math.round(Number(req.body?.sortOrder || 0) || 0)
      ]
    );
    res.status(201).json(mapCourseSummary(r.rows[0]));
  } catch (err: any) {
    if (err && err.code === '23505') { res.status(409).json({ error: 'A course with this slug already exists' }); return; }
    res.status(500).json({ error: 'Failed to create course' });
  }
});

app.get('/api/admin/courses/:id/detail', requireDb, requireAdmin, async (req, res) => {
  const id = str(req.params.id, 80);
  if (!UUID_RE.test(id)) { res.status(400).json({ error: 'Invalid course id' }); return; }
  try {
    const [cRes, mRes, lRes, eRes] = await Promise.all([
      pool!.query(`SELECT * FROM courses WHERE id = $1`, [id]),
      pool!.query(`SELECT * FROM course_modules WHERE course_id = $1 ORDER BY sort_order ASC, created_at ASC`, [id]),
      pool!.query(`SELECT * FROM course_lessons WHERE course_id = $1 ORDER BY sort_order ASC, created_at ASC`, [id]),
      pool!.query(
        `SELECT e.id, e.student_id, e.status, e.enrolled_at, e.last_lesson_id,
                s.full_name, s.email, s.phone,
                (SELECT COUNT(*)::int FROM lesson_progress lp WHERE lp.student_id = e.student_id AND lp.course_id = $1 AND lp.completed = TRUE) AS completed_count
         FROM course_enrollments e
         JOIN students s ON s.id = e.student_id
         WHERE e.course_id = $1
         ORDER BY e.enrolled_at DESC`,
        [id]
      )
    ]);
    if (!cRes.rows.length) { res.status(404).json({ error: 'Course not found' }); return; }
    const totalLessons = lRes.rows.length;
    const byMod = new Map<string, any[]>();
    for (const l of lRes.rows) {
      const item = {
        id: l.id, moduleId: l.module_id, titleFr: l.title_fr, titleAr: l.title_ar || '',
        descriptionFr: l.description_fr || '', descriptionAr: l.description_ar || '',
        videoUrl: l.video_url || '', durationMinutes: l.duration_minutes != null ? Number(l.duration_minutes) : null,
        isFreePreview: Boolean(l.is_free_preview), sortOrder: Number(l.sort_order || 0)
      };
      if (!byMod.has(l.module_id)) byMod.set(l.module_id, []);
      byMod.get(l.module_id)!.push(item);
    }
    const modules = mRes.rows.map(m => ({
      id: m.id, titleFr: m.title_fr, titleAr: m.title_ar || '', sortOrder: Number(m.sort_order || 0),
      lessons: byMod.get(m.id) || []
    }));
    const enrollments = eRes.rows.map(e => ({
      id: e.id, studentId: e.student_id, fullName: e.full_name, email: e.email, phone: e.phone || '',
      status: e.status,
      enrolledAt: e.enrolled_at instanceof Date ? e.enrolled_at.toISOString() : String(e.enrolled_at),
      completedCount: Number(e.completed_count || 0),
      totalLessons,
      progressPercent: totalLessons > 0 ? Math.min(100, Math.round((Number(e.completed_count || 0) / totalLessons) * 100)) : 0
    }));
    res.json({
      course: mapCourseSummary({ ...cRes.rows[0], lesson_count: totalLessons, module_count: mRes.rows.length }),
      modules,
      enrollments
    });
  } catch {
    res.status(500).json({ error: 'Failed to load course details' });
  }
});

app.patch('/api/admin/courses/:id', requireDb, requireAdmin, async (req, res) => {
  const id = str(req.params.id, 80);
  if (!UUID_RE.test(id)) { res.status(400).json({ error: 'Invalid course id' }); return; }
  const b = req.body || {};
  if (b.coverUrl !== undefined && !isSafeMediaUrl(b.coverUrl)) {
    res.status(400).json({ error: 'Invalid cover URL scheme' }); return;
  }
  try {
    const cur = await pool!.query(`SELECT * FROM courses WHERE id = $1`, [id]);
    if (!cur.rows.length) { res.status(404).json({ error: 'Course not found' }); return; }
    const row = cur.rows[0];
    const learnPoints = Array.isArray(b.learnPoints)
      ? b.learnPoints.slice(0, 20).map((p: any) => ({ fr: str(p?.fr, 240), ar: str(p?.ar, 240) })).filter((p: any) => p.fr || p.ar)
      : row.learn_points;
    const upd = await pool!.query(
      `UPDATE courses SET
        title_fr=$1, title_ar=$2, short_desc_fr=$3, short_desc_ar=$4, full_desc_fr=$5, full_desc_ar=$6,
        learn_points=$7::jsonb, category=$8, cover_url=$9, price_dzd=$10, duration_label=$11,
        pricing_note_fr=$12, pricing_note_ar=$13, is_published=$14, sort_order=$15, updated_at=NOW()
       WHERE id=$16 RETURNING *`,
      [
        b.titleFr !== undefined ? str(b.titleFr, 200) : row.title_fr,
        b.titleAr !== undefined ? str(b.titleAr, 200) : row.title_ar,
        b.shortDescFr !== undefined ? str(b.shortDescFr, 600) : row.short_desc_fr,
        b.shortDescAr !== undefined ? str(b.shortDescAr, 600) : row.short_desc_ar,
        b.fullDescFr !== undefined ? str(b.fullDescFr, 4000) : row.full_desc_fr,
        b.fullDescAr !== undefined ? str(b.fullDescAr, 4000) : row.full_desc_ar,
        JSON.stringify(learnPoints),
        b.category !== undefined ? str(b.category, 80) : row.category,
        b.coverUrl !== undefined ? str(b.coverUrl, 1000) : row.cover_url,
        b.priceDzd !== undefined ? Math.max(0, Math.round(Number(b.priceDzd) || 0)) : row.price_dzd,
        b.durationLabel !== undefined ? str(b.durationLabel, 80) : row.duration_label,
        b.pricingNoteFr !== undefined ? str(b.pricingNoteFr, 600) : row.pricing_note_fr,
        b.pricingNoteAr !== undefined ? str(b.pricingNoteAr, 600) : row.pricing_note_ar,
        b.isPublished !== undefined ? Boolean(b.isPublished) : row.is_published,
        b.sortOrder !== undefined ? Math.round(Number(b.sortOrder) || 0) : row.sort_order,
        id
      ]
    );
    res.json(mapCourseSummary(upd.rows[0]));
  } catch {
    res.status(500).json({ error: 'Failed to update course' });
  }
});

app.delete('/api/admin/courses/:id', requireDb, requireAdmin, async (req, res) => {
  const id = str(req.params.id, 80);
  if (!UUID_RE.test(id)) { res.status(400).json({ error: 'Invalid course id' }); return; }
  try {
    const r = await pool!.query(`DELETE FROM courses WHERE id = $1 RETURNING id`, [id]);
    if (!r.rows.length) { res.status(404).json({ error: 'Course not found' }); return; }
    res.json({ ok: true, id });
  } catch {
    res.status(500).json({ error: 'Failed to delete course' });
  }
});

app.post('/api/admin/courses/:id/modules', requireDb, requireAdmin, async (req, res) => {
  const courseId = str(req.params.id, 80);
  const titleFr = str(req.body?.titleFr, 200);
  if (!UUID_RE.test(courseId) || titleFr.length < 2) { res.status(400).json({ error: 'Valid course id and module title required' }); return; }
  try {
    const maxR = await pool!.query(`SELECT COALESCE(MAX(sort_order), 0)::int AS m FROM course_modules WHERE course_id = $1`, [courseId]);
    const modId = crypto.randomUUID();
    const r = await pool!.query(
      `INSERT INTO course_modules (id, course_id, title_fr, title_ar, sort_order) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [modId, courseId, titleFr, str(req.body?.titleAr, 200), req.body?.sortOrder != null ? Math.round(Number(req.body.sortOrder) || 0) : maxR.rows[0].m + 1]
    );
    res.status(201).json({ id: r.rows[0].id, titleFr: r.rows[0].title_fr, titleAr: r.rows[0].title_ar, sortOrder: r.rows[0].sort_order, lessons: [] });
  } catch {
    res.status(500).json({ error: 'Failed to create module' });
  }
});

app.patch('/api/admin/modules/:moduleId', requireDb, requireAdmin, async (req, res) => {
  const moduleId = str(req.params.moduleId, 80);
  if (!UUID_RE.test(moduleId)) { res.status(400).json({ error: 'Invalid module id' }); return; }
  const b = req.body || {};
  try {
    const cur = await pool!.query(`SELECT * FROM course_modules WHERE id = $1`, [moduleId]);
    if (!cur.rows.length) { res.status(404).json({ error: 'Module not found' }); return; }
    const row = cur.rows[0];
    const r = await pool!.query(
      `UPDATE course_modules SET title_fr=$1, title_ar=$2, sort_order=$3 WHERE id=$4 RETURNING *`,
      [
        b.titleFr !== undefined ? str(b.titleFr, 200) : row.title_fr,
        b.titleAr !== undefined ? str(b.titleAr, 200) : row.title_ar,
        b.sortOrder !== undefined ? Math.round(Number(b.sortOrder) || 0) : row.sort_order,
        moduleId
      ]
    );
    res.json(r.rows[0]);
  } catch {
    res.status(500).json({ error: 'Failed to update module' });
  }
});

app.delete('/api/admin/modules/:moduleId', requireDb, requireAdmin, async (req, res) => {
  const moduleId = str(req.params.moduleId, 80);
  if (!UUID_RE.test(moduleId)) { res.status(400).json({ error: 'Invalid module id' }); return; }
  try {
    await pool!.query(`DELETE FROM course_modules WHERE id = $1`, [moduleId]);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to delete module' });
  }
});

app.post('/api/admin/modules/:moduleId/lessons', requireDb, requireAdmin, async (req, res) => {
  const moduleId = str(req.params.moduleId, 80);
  const titleFr = str(req.body?.titleFr, 240);
  const videoUrl = str(req.body?.videoUrl, 1000);
  if (!UUID_RE.test(moduleId) || titleFr.length < 2) { res.status(400).json({ error: 'Valid module id and lesson title required' }); return; }
  if (!isSafeMediaUrl(videoUrl)) { res.status(400).json({ error: 'Invalid video URL scheme' }); return; }
  try {
    const mRes = await pool!.query(`SELECT course_id FROM course_modules WHERE id = $1`, [moduleId]);
    if (!mRes.rows.length) { res.status(404).json({ error: 'Module not found' }); return; }
    const courseId = mRes.rows[0].course_id;
    const maxR = await pool!.query(`SELECT COALESCE(MAX(sort_order), 0)::int AS m FROM course_lessons WHERE course_id = $1`, [courseId]);
    const dur = req.body?.durationMinutes === '' || req.body?.durationMinutes == null ? null : Math.max(0, Math.round(Number(req.body.durationMinutes) || 0));
    const r = await pool!.query(
      `INSERT INTO course_lessons (
        id, course_id, module_id, title_fr, title_ar, description_fr, description_ar,
        video_url, duration_minutes, is_free_preview, sort_order
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        crypto.randomUUID(), courseId, moduleId, titleFr, str(req.body?.titleAr, 240),
        str(req.body?.descriptionFr, 3000), str(req.body?.descriptionAr, 3000),
        videoUrl, dur, Boolean(req.body?.isFreePreview),
        req.body?.sortOrder != null ? Math.round(Number(req.body.sortOrder) || 0) : maxR.rows[0].m + 1
      ]
    );
    const l = r.rows[0];
    res.status(201).json({
      id: l.id, moduleId: l.module_id, titleFr: l.title_fr, titleAr: l.title_ar,
      descriptionFr: l.description_fr, descriptionAr: l.description_ar, videoUrl: l.video_url,
      durationMinutes: l.duration_minutes, isFreePreview: Boolean(l.is_free_preview), sortOrder: l.sort_order
    });
  } catch {
    res.status(500).json({ error: 'Failed to create lesson' });
  }
});

app.patch('/api/admin/lessons/:lessonId', requireDb, requireAdmin, async (req, res) => {
  const lessonId = str(req.params.lessonId, 80);
  if (!UUID_RE.test(lessonId)) { res.status(400).json({ error: 'Invalid lesson id' }); return; }
  const b = req.body || {};
  if (b.videoUrl !== undefined && !isSafeMediaUrl(b.videoUrl)) {
    res.status(400).json({ error: 'Invalid video URL scheme' }); return;
  }
  try {
    const cur = await pool!.query(`SELECT * FROM course_lessons WHERE id = $1`, [lessonId]);
    if (!cur.rows.length) { res.status(404).json({ error: 'Lesson not found' }); return; }
    const row = cur.rows[0];
    const dur = b.durationMinutes !== undefined
      ? (b.durationMinutes === '' || b.durationMinutes == null ? null : Math.max(0, Math.round(Number(b.durationMinutes) || 0)))
      : row.duration_minutes;
    const r = await pool!.query(
      `UPDATE course_lessons SET
        title_fr=$1, title_ar=$2, description_fr=$3, description_ar=$4,
        video_url=$5, duration_minutes=$6, is_free_preview=$7, sort_order=$8
       WHERE id=$9 RETURNING *`,
      [
        b.titleFr !== undefined ? str(b.titleFr, 240) : row.title_fr,
        b.titleAr !== undefined ? str(b.titleAr, 240) : row.title_ar,
        b.descriptionFr !== undefined ? str(b.descriptionFr, 3000) : row.description_fr,
        b.descriptionAr !== undefined ? str(b.descriptionAr, 3000) : row.description_ar,
        b.videoUrl !== undefined ? str(b.videoUrl, 1000) : row.video_url,
        dur,
        b.isFreePreview !== undefined ? Boolean(b.isFreePreview) : row.is_free_preview,
        b.sortOrder !== undefined ? Math.round(Number(b.sortOrder) || 0) : row.sort_order,
        lessonId
      ]
    );
    res.json(r.rows[0]);
  } catch {
    res.status(500).json({ error: 'Failed to update lesson' });
  }
});

app.delete('/api/admin/lessons/:lessonId', requireDb, requireAdmin, async (req, res) => {
  const lessonId = str(req.params.lessonId, 80);
  if (!UUID_RE.test(lessonId)) { res.status(400).json({ error: 'Invalid lesson id' }); return; }
  try {
    await pool!.query(`DELETE FROM course_lessons WHERE id = $1`, [lessonId]);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to delete lesson' });
  }
});

app.post('/api/admin/courses/:id/enrollments', requireDb, requireAdmin, async (req, res) => {
  const courseId = str(req.params.id, 80);
  const email = normalizeEmail(req.body?.email);
  const status = VALID_ENROLL_STATUSES.has(req.body?.status) ? req.body.status : 'active';
  if (!UUID_RE.test(courseId) || !isValidEmailFormat(email, false)) {
    res.status(400).json({ error: 'Valid course id and student email required' }); return;
  }
  try {
    const sRes = await pool!.query(`SELECT id, full_name, email FROM students WHERE email = $1`, [email]);
    if (!sRes.rows.length) { res.status(404).json({ error: 'No student account found with this email', code: 'STUDENT_NOT_FOUND' }); return; }
    const stu = sRes.rows[0];
    const up = await pool!.query(
      `INSERT INTO course_enrollments (id, student_id, course_id, status)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (student_id, course_id)
       DO UPDATE SET status = EXCLUDED.status
       RETURNING *`,
      [crypto.randomUUID(), stu.id, courseId, status]
    );
    res.status(201).json({ ok: true, enrollment: up.rows[0], student: stu });
  } catch {
    res.status(500).json({ error: 'Failed to enroll student' });
  }
});

app.patch('/api/admin/enrollments/:enrollmentId', requireDb, requireAdmin, async (req, res) => {
  const enrollmentId = str(req.params.enrollmentId, 80);
  const status = str(req.body?.status, 20);
  if (!UUID_RE.test(enrollmentId) || !VALID_ENROLL_STATUSES.has(status)) {
    res.status(400).json({ error: 'Valid enrollment id and status required' }); return;
  }
  try {
    const r = await pool!.query(
      `UPDATE course_enrollments SET status = $1 WHERE id = $2 RETURNING *`,
      [status, enrollmentId]
    );
    if (!r.rows.length) { res.status(404).json({ error: 'Enrollment not found' }); return; }
    res.json({ ok: true, enrollment: r.rows[0] });
  } catch {
    res.status(500).json({ error: 'Failed to update enrollment status' });
  }
});

app.delete('/api/admin/enrollments/:enrollmentId', requireDb, requireAdmin, async (req, res) => {
  const enrollmentId = str(req.params.enrollmentId, 80);
  if (!UUID_RE.test(enrollmentId)) { res.status(400).json({ error: 'Invalid enrollment id' }); return; }
  try {
    await pool!.query(`DELETE FROM course_enrollments WHERE id = $1`, [enrollmentId]);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to remove enrollment' });
  }
});

/* ----------------------------------------------------------------------------
   ADMIN LMS, CHUNKED UPLOADS, ORDERS, SETTINGS & ACTIVITY LOGS
   ---------------------------------------------------------------------------- */
app.get('/api/admin/course-categories', requireDb, requireAdmin, async (_req, res) => {
  try {
    const r = await pool!.query(`SELECT * FROM course_categories ORDER BY sort_order ASC, name_fr ASC`);
    res.json(r.rows.map(row => ({
      id: row.id,
      nameFr: row.name_fr,
      nameAr: row.name_ar || '',
      sortOrder: Number(row.sort_order || 0),
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
    })));
  } catch {
    res.status(500).json({ error: 'Failed to load categories' });
  }
});

app.post('/api/admin/course-categories', requireDb, requireAdmin, async (req, res) => {
  const nameFr = str(req.body?.nameFr, 100);
  const nameAr = str(req.body?.nameAr, 100);
  const sortOrder = Math.round(Number(req.body?.sortOrder || 0) || 0);
  if (!nameFr) { res.status(400).json({ error: 'Category name (French) is required' }); return; }
  try {
    const id = crypto.randomUUID();
    const r = await pool!.query(
      `INSERT INTO course_categories (id, name_fr, name_ar, sort_order) VALUES ($1,$2,$3,$4) RETURNING *`,
      [id, nameFr, nameAr, sortOrder]
    );
    const row = r.rows[0];
    res.status(201).json({ id: row.id, nameFr: row.name_fr, nameAr: row.name_ar, sortOrder: row.sort_order });
  } catch (err: any) {
    if (err && err.code === '23505') { res.status(409).json({ error: 'Category name already exists' }); return; }
    res.status(500).json({ error: 'Failed to create category' });
  }
});

app.delete('/api/admin/course-categories/:id', requireDb, requireAdmin, async (req, res) => {
  const id = str(req.params.id, 80);
  if (!UUID_RE.test(id)) { res.status(400).json({ error: 'Invalid category id' }); return; }
  try {
    await pool!.query(`DELETE FROM course_categories WHERE id = $1`, [id]);
    res.json({ ok: true, id });
  } catch {
    res.status(500).json({ error: 'Failed to delete category' });
  }
});

/* Resumable Chunked Uploads & Media Management */
app.get('/api/admin/storage/status', requireDb, requireAdmin, async (_req, res) => {
  try {
    const s3Active = isS3Configured();
    const [imgStat, vidStat, attStat, prfStat, probe] = await Promise.all([
      pool!.query(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM(byte_size), 0)::bigint AS bytes FROM media_assets WHERE kind IN ('cover','thumbnail')`),
      pool!.query(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM(byte_size), 0)::bigint AS bytes FROM media_assets WHERE kind = 'video'`),
      pool!.query(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM(byte_size), 0)::bigint AS bytes FROM media_assets WHERE kind = 'attachment'`),
      pool!.query(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM(byte_size), 0)::bigint AS bytes FROM media_assets WHERE kind = 'proof'`),
      s3Active ? neonProbeBucket(neonStorageCfg) : Promise.resolve({ reachable: false, status: 0, errorCode: 'MISSING_NEON_STORAGE_CONFIG' })
    ]);
    res.json({
      provider: s3Active ? 'neon_object_storage' : 'local_private',
      driver: s3Active ? 's3' : 'local_private',
      runtime: 'node-express',
      neonStorageConfigured: s3Active,
      s3Configured: s3Active,
      bucketReachable: probe.reachable,
      bucketError: probe.errorCode,
      missingEnvVars: getMissingNeonStorageVars(),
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
  } catch {
    res.status(500).json({ error: 'Failed to load storage status' });
  }
});

/* Media Library: List, Presign Direct Upload, Complete w/ Safe Replace, Multipart Video Upload, Patch & Delete */
app.get('/api/admin/media', requireDb, requireAdmin, async (req, res) => {
  const kind = str(req.query?.kind, 30);
  const entityType = str(req.query?.entityType, 40);
  const q = str(req.query?.q, 120).toLowerCase();
  const limit = Math.max(1, Math.min(200, Number(req.query?.limit || 100) || 100));
  const conds: string[] = [];
  const params: unknown[] = [];

  if (kind === 'image') {
    conds.push(`kind IN ('cover','thumbnail')`);
  } else if (['cover', 'thumbnail', 'attachment', 'video', 'proof'].includes(kind)) {
    params.push(kind);
    conds.push(`kind = $${params.length}`);
  }
  if (entityType) {
    params.push(entityType);
    conds.push(`entity_type = $${params.length}`);
  }
  if (q) {
    params.push(`%${q}%`);
    conds.push(`(LOWER(original_filename) LIKE $${params.length} OR LOWER(title_fr) LIKE $${params.length} OR LOWER(title_ar) LIKE $${params.length})`);
  }
  params.push(limit);
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  try {
    const r = await pool!.query(`SELECT * FROM media_assets ${where} ORDER BY created_at DESC LIMIT $${params.length}`, params);
    res.json({ success: true, items: r.rows.map(mapMediaAssetRow) });
  } catch {
    res.status(500).json({ error: 'Failed to load media library' });
  }
});

app.post('/api/admin/media/presign', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  if (!isS3Configured()) {
    res.status(503).json({
      error: 'Neon Object Storage is not configured on the server',
      code: 'NEON_STORAGE_UNCONFIGURED',
      missingEnvVars: getMissingNeonStorageVars()
    });
    return;
  }
  const b = req.body || {};
  const check = validateUploadMeta(str(b.kind, 30), str(b.mimeType, 120), Number(b.byteSize || 0));
  if (!check.ok) {
    res.status(400).json({ error: check.error });
    return;
  }
  const mediaId = crypto.randomUUID();
  const storageKey = buildNeonObjectKey(check.kind, mediaId, check.ext);
  const uploadUrl = presignNeonPutUrl(neonStorageCfg, storageKey, 900);
  res.json({
    ok: true,
    mediaId,
    kind: check.kind,
    mimeType: check.mime,
    storageKey,
    uploadUrl,
    accessUrl: `/api/media/asset/${mediaId}`,
    expiresIn: 900,
    method: 'PUT',
    requiredHeaders: { 'Content-Type': check.mime }
  });
});

app.post('/api/admin/media/complete', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  if (!isS3Configured()) {
    res.status(503).json({ error: 'Neon Object Storage is not configured', code: 'NEON_STORAGE_UNCONFIGURED' });
    return;
  }
  const b = req.body || {};
  const mediaId = str(b.mediaId, 80);
  const storageKey = str(b.storageKey, 500);
  const replaceMediaId = str(b.replaceMediaId, 80);
  const check = validateUploadMeta(str(b.kind, 30), str(b.mimeType, 120), Number(b.byteSize || 0));
  if (!UUID_RE.test(mediaId) || !isValidStorageKey(storageKey) || !check.ok) {
    res.status(400).json({ error: check.ok ? 'Invalid media identifier or key' : check.error });
    return;
  }
  try {
    const head = await neonHeadObject(neonStorageCfg, storageKey);
    if (!head.exists) {
      res.status(400).json({ error: 'Uploaded file was not found in Neon Object Storage. Please retry.' });
      return;
    }
    const isPublic = b.isPublic !== undefined ? Boolean(b.isPublic) : (check.kind === 'cover' || check.kind === 'thumbnail');
    const accessUrl = `/api/media/asset/${mediaId}`;
    const originalFilename = sanitizeUploadFilename(b.originalFilename || 'file');
    const entityType = str(b.entityType, 40);
    const entityId = str(b.entityId, 120);
    const titleFr = str(b.titleFr, 240);
    const titleAr = str(b.titleAr, 240);
    const realSize = head.contentLength > 0 ? head.contentLength : Number(b.byteSize || 0);

    const ins = await pool!.query(
      `INSERT INTO media_assets (
        id, kind, driver, storage_key, original_filename, mime_type, byte_size,
        is_public, public_url, created_by, entity_type, entity_id, title_fr, title_ar
      ) VALUES ($1,$2,'s3',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      RETURNING *`,
      [mediaId, check.kind, storageKey, originalFilename, check.mime, realSize, isPublic, accessUrl, req.adminUser || 'admin', entityType, entityId, titleFr, titleAr]
    );

    if (replaceMediaId && UUID_RE.test(replaceMediaId) && replaceMediaId !== mediaId) {
      const oldRes = await pool!.query(`SELECT * FROM media_assets WHERE id = $1`, [replaceMediaId]);
      if (oldRes.rows.length) {
        const old = oldRes.rows[0];
        const oldUrl = `/api/media/asset/${old.id}`;
        await pool!.query(`UPDATE formations SET img = $1, updated_at = NOW() WHERE img = $2`, [accessUrl, oldUrl]);
        await pool!.query(`UPDATE courses SET cover_url = $1, updated_at = NOW() WHERE cover_url = $2`, [accessUrl, oldUrl]);
        await pool!.query(`UPDATE course_lessons SET video_url = $1 WHERE video_url = $2`, [accessUrl, oldUrl]);
        await pool!.query(`UPDATE lesson_video_parts SET media_id = $1, updated_at = NOW() WHERE media_id = $2`, [mediaId, old.id]);
        await pool!.query(`UPDATE media_assets SET replaced_by_id = $1, updated_at = NOW() WHERE id = $2`, [mediaId, old.id]);
        if (old.driver === 's3') {
          await neonDeleteObject(neonStorageCfg, old.storage_key);
        }
        await pool!.query(`DELETE FROM media_assets WHERE id = $1`, [old.id]);
        await logAdminActivity(req.adminUser || 'admin', 'replace_media', 'media_asset', mediaId, `Replaced ${old.original_filename} with ${originalFilename}`);
      }
    } else {
      await logAdminActivity(req.adminUser || 'admin', 'upload_media', 'media_asset', mediaId, `${check.kind}: ${originalFilename}`);
    }

    res.status(201).json({ success: true, item: mapMediaAssetRow(ins.rows[0]), url: accessUrl, mediaId });
  } catch (err) {
    console.error('[Neon Storage] Complete media error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to finalize uploaded media' });
  }
});

app.post('/api/admin/media/multipart/init', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  if (!isS3Configured()) {
    res.status(503).json({ error: 'Neon Object Storage is not configured', code: 'NEON_STORAGE_UNCONFIGURED', missingEnvVars: getMissingNeonStorageVars() });
    return;
  }
  const b = req.body || {};
  const check = validateUploadMeta(str(b.kind, 30), str(b.mimeType, 120), Number(b.byteSize || 0));
  if (!check.ok) {
    res.status(400).json({ error: check.error });
    return;
  }
  const mediaId = crypto.randomUUID();
  const storageKey = buildNeonObjectKey(check.kind, mediaId, check.ext);
  const init = await neonCreateMultipartUpload(
    neonStorageCfg,
    storageKey,
    check.mime,
    check.kind === 'cover' || check.kind === 'thumbnail' ? 'public, max-age=31536000, immutable' : 'private, max-age=31536000, immutable'
  );
  if (!init.ok) {
    res.status(502).json({ error: init.error });
    return;
  }
  const chunkSize = Math.max(5 * 1024 * 1024, Math.min(20 * 1024 * 1024, Number(b.chunkSize || 5 * 1024 * 1024)));
  const totalParts = Math.ceil(Number(b.byteSize) / chunkSize);
  res.status(201).json({
    ok: true,
    mediaId,
    storageKey,
    uploadId: init.uploadId,
    kind: check.kind,
    mimeType: check.mime,
    chunkSize,
    totalParts
  });
});

app.post('/api/admin/media/multipart/sign-part', requireDb, requireAdmin, async (req, res) => {
  if (!isS3Configured()) {
    res.status(503).json({ error: 'Neon Object Storage is not configured', code: 'NEON_STORAGE_UNCONFIGURED' });
    return;
  }
  const storageKey = str(req.body?.storageKey, 500);
  const uploadId = str(req.body?.uploadId, 300);
  const partNumber = Math.floor(Number(req.body?.partNumber || 0));
  if (!isValidStorageKey(storageKey) || !uploadId || partNumber < 1 || partNumber > 10000) {
    res.status(400).json({ error: 'Invalid multipart parameters' });
    return;
  }
  const uploadUrl = neonPresignUploadPartUrl(neonStorageCfg, storageKey, uploadId, partNumber, 3600);
  res.json({ ok: true, partNumber, uploadUrl });
});

app.post('/api/admin/media/multipart/complete', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  if (!isS3Configured()) {
    res.status(503).json({ error: 'Neon Object Storage is not configured', code: 'NEON_STORAGE_UNCONFIGURED' });
    return;
  }
  const b = req.body || {};
  const mediaId = str(b.mediaId, 80);
  const storageKey = str(b.storageKey, 500);
  const uploadId = str(b.uploadId, 300);
  const replaceMediaId = str(b.replaceMediaId, 80);
  const parts = Array.isArray(b.parts)
    ? b.parts.map((p: any) => ({ partNumber: Math.floor(Number(p?.partNumber || 0)), etag: str(p?.etag, 120) })).filter((p: any) => p.partNumber >= 1 && p.etag)
    : [];
  const check = validateUploadMeta(str(b.kind, 30), str(b.mimeType, 120), Number(b.byteSize || 0));
  if (!UUID_RE.test(mediaId) || !isValidStorageKey(storageKey) || !uploadId || !parts.length || !check.ok) {
    res.status(400).json({ error: 'Invalid multipart completion payload' });
    return;
  }
  try {
    const comp = await neonCompleteMultipartUpload(neonStorageCfg, storageKey, uploadId, parts);
    if (!comp.ok) {
      res.status(502).json({ error: `Failed to assemble multipart upload (HTTP ${comp.status})` });
      return;
    }
    const head = await neonHeadObject(neonStorageCfg, storageKey);
    if (!head.exists) {
      res.status(502).json({ error: 'Assembled object missing from Neon Object Storage' });
      return;
    }
    const isPublic = b.isPublic !== undefined ? Boolean(b.isPublic) : (check.kind === 'cover' || check.kind === 'thumbnail');
    const accessUrl = `/api/media/asset/${mediaId}`;
    const originalFilename = sanitizeUploadFilename(b.originalFilename || 'video.mp4');
    const ins = await pool!.query(
      `INSERT INTO media_assets (
        id, kind, driver, storage_key, original_filename, mime_type, byte_size,
        is_public, public_url, created_by, entity_type, entity_id, title_fr, title_ar
      ) VALUES ($1,$2,'s3',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      RETURNING *`,
      [mediaId, check.kind, storageKey, originalFilename, check.mime, head.contentLength || Number(b.byteSize), isPublic, accessUrl, req.adminUser || 'admin', str(b.entityType, 40), str(b.entityId, 120), str(b.titleFr, 240), str(b.titleAr, 240)]
    );
    if (replaceMediaId && UUID_RE.test(replaceMediaId) && replaceMediaId !== mediaId) {
      const oldRes = await pool!.query(`SELECT * FROM media_assets WHERE id = $1`, [replaceMediaId]);
      if (oldRes.rows.length) {
        const old = oldRes.rows[0];
        const oldUrl = `/api/media/asset/${old.id}`;
        await pool!.query(`UPDATE formations SET img = $1, updated_at = NOW() WHERE img = $2`, [accessUrl, oldUrl]);
        await pool!.query(`UPDATE courses SET cover_url = $1, updated_at = NOW() WHERE cover_url = $2`, [accessUrl, oldUrl]);
        await pool!.query(`UPDATE course_lessons SET video_url = $1 WHERE video_url = $2`, [accessUrl, oldUrl]);
        await pool!.query(`UPDATE lesson_video_parts SET media_id = $1, updated_at = NOW() WHERE media_id = $2`, [mediaId, old.id]);
        await pool!.query(`UPDATE media_assets SET replaced_by_id = $1, updated_at = NOW() WHERE id = $2`, [mediaId, old.id]);
        if (old.driver === 's3') await neonDeleteObject(neonStorageCfg, old.storage_key);
        await pool!.query(`DELETE FROM media_assets WHERE id = $1`, [old.id]);
      }
    }
    await logAdminActivity(req.adminUser || 'admin', 'upload_media_multipart', 'media_asset', mediaId, originalFilename);
    res.status(201).json({ success: true, item: mapMediaAssetRow(ins.rows[0]), url: accessUrl, mediaId });
  } catch {
    res.status(500).json({ error: 'Failed to finalize multipart upload' });
  }
});

app.post('/api/admin/media/multipart/abort', requireDb, requireAdmin, async (req, res) => {
  if (!isS3Configured()) { res.json({ ok: true }); return; }
  const storageKey = str(req.body?.storageKey, 500);
  const uploadId = str(req.body?.uploadId, 300);
  if (isValidStorageKey(storageKey) && uploadId) {
    await neonAbortMultipartUpload(neonStorageCfg, storageKey, uploadId).catch(() => {});
  }
  res.json({ ok: true });
});

app.patch('/api/admin/media/:mediaId', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const mediaId = str(req.params.mediaId, 80);
  if (!UUID_RE.test(mediaId)) { res.status(400).json({ error: 'Invalid media id' }); return; }
  const b = req.body || {};
  try {
    const curRes = await pool!.query(`SELECT * FROM media_assets WHERE id = $1`, [mediaId]);
    if (!curRes.rows.length) { res.status(404).json({ error: 'Media asset not found' }); return; }
    const cur = curRes.rows[0];
    const upd = await pool!.query(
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
    res.json({ success: true, item: mapMediaAssetRow(upd.rows[0]) });
  } catch {
    res.status(500).json({ error: 'Failed to update media metadata' });
  }
});

app.post('/api/admin/uploads/init', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const kind = str(req.body?.kind, 30);
  const originalFilename = str(req.body?.originalFilename, 200) || 'upload';
  const totalBytes = Math.max(1, Number(req.body?.totalBytes || 0));
  const chunkSize = Math.max(256 * 1024, Math.min(10 * 1024 * 1024, Number(req.body?.chunkSize || 1024 * 1024)));

  if (!['video', 'attachment', 'cover', 'thumbnail'].includes(kind)) {
    res.status(400).json({ error: 'Invalid upload kind' });
    return;
  }
  try {
    const uploadId = crypto.randomUUID();
    const totalChunks = Math.ceil(totalBytes / chunkSize);
    const tempFileName = `${uploadId}.tmp`;
    const tempPath = path.join(PRIVATE_TMP_DIR, tempFileName);
    fs.writeFileSync(tempPath, Buffer.alloc(0));

    const expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();
    await pool!.query(
      `INSERT INTO upload_sessions (id, kind, original_filename, total_bytes, chunk_size, total_chunks, temp_path, created_by, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [uploadId, kind, originalFilename, totalBytes, chunkSize, totalChunks, tempPath, req.adminUser || 'admin', expiresAt]
    );
    res.status(201).json({ uploadId, chunkSize, totalChunks });
  } catch {
    res.status(500).json({ error: 'Failed to initialize upload session' });
  }
});

app.put('/api/admin/uploads/:uploadId/chunk/:index', requireDb, requireAdmin, express.raw({ type: '*/*', limit: '12mb' }), async (req, res) => {
  const uploadId = str(req.params.uploadId, 80);
  const chunkIndex = parseInt(req.params.index, 10);
  if (!UUID_RE.test(uploadId) || Number.isNaN(chunkIndex) || chunkIndex < 0) {
    res.status(400).json({ error: 'Invalid upload session or chunk index' });
    return;
  }
  try {
    const sRes = await pool!.query(`SELECT * FROM upload_sessions WHERE id = $1 AND status = 'uploading'`, [uploadId]);
    if (!sRes.rows.length) { res.status(404).json({ error: 'Upload session not found or completed' }); return; }
    const session = sRes.rows[0];
    const chunkBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!chunkBuf.length) { res.status(400).json({ error: 'Empty chunk body' }); return; }

    const uploadedChunks: number[] = Array.isArray(session.uploaded_chunks) ? session.uploaded_chunks : [];
    if (!uploadedChunks.includes(chunkIndex)) {
      uploadedChunks.push(chunkIndex);
      uploadedChunks.sort((a, b) => a - b);
    }

    const offset = chunkIndex * Number(session.chunk_size);
    const fd = fs.openSync(session.temp_path, 'r+');
    fs.writeSync(fd, chunkBuf, 0, chunkBuf.length, offset);
    fs.closeSync(fd);

    await pool!.query(
      `UPDATE upload_sessions SET uploaded_chunks = $1::jsonb WHERE id = $2`,
      [JSON.stringify(uploadedChunks), uploadId]
    );
    res.json({ ok: true, chunkIndex, uploadedCount: uploadedChunks.length, totalChunks: session.total_chunks });
  } catch {
    res.status(500).json({ error: 'Failed to write chunk' });
  }
});

app.post('/api/admin/uploads/:uploadId/complete', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const uploadId = str(req.params.uploadId, 80);
  if (!UUID_RE.test(uploadId)) { res.status(400).json({ error: 'Invalid upload session id' }); return; }
  try {
    const sRes = await pool!.query(`SELECT * FROM upload_sessions WHERE id = $1 AND status = 'uploading'`, [uploadId]);
    if (!sRes.rows.length) { res.status(404).json({ error: 'Upload session not found' }); return; }
    const s = sRes.rows[0];
    if (!fs.existsSync(s.temp_path)) { res.status(400).json({ error: 'Temporary file missing' }); return; }

    const fileBuf = fs.readFileSync(s.temp_path);
    const ext = path.extname(s.original_filename);
    const detected = detectMagicMime(fileBuf, ext);
    const mime = detected ? detected.mime : s.mime_type;
    const finalExt = detected ? detected.ext : ext;

    const mediaId = crypto.randomUUID();
    const baseDir = getPrivateDirForKind(s.kind);
    const storageKey = `${mediaId}${finalExt}`;
    const destPath = safeResolveStoragePath(baseDir, storageKey);
    if (!destPath) { res.status(400).json({ error: 'Invalid storage path' }); return; }
    fs.copyFileSync(s.temp_path, destPath);
    try { fs.unlinkSync(s.temp_path); } catch { /* ignore */ }

    let driver = 'local_private';
    if (isS3Configured()) {
      const okS3 = await uploadFileToS3(destPath, `${s.kind}s/${storageKey}`, mime);
      if (okS3) {
        driver = 's3';
        try { fs.unlinkSync(destPath); } catch { /* ignore */ }
      }
    }

    await pool!.query(
      `INSERT INTO media_assets (id, kind, driver, storage_key, original_filename, mime_type, byte_size, is_public, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,FALSE,$8)`,
      [mediaId, s.kind, driver, driver === 's3' ? `${s.kind}s/${storageKey}` : storageKey, s.original_filename, mime, fileBuf.length, req.adminUser || 'admin']
    );
    await pool!.query(`UPDATE upload_sessions SET status = 'completed' WHERE id = $1`, [uploadId]);

    res.status(201).json({
      mediaId,
      kind: s.kind,
      originalFilename: s.original_filename,
      mimeType: mime,
      byteSize: fileBuf.length
    });
  } catch (err) {
    console.error('[Upload] Complete error:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to complete upload session' });
  }
});

app.delete('/api/admin/media/:mediaId', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const mediaId = str(req.params.mediaId, 80);
  if (!UUID_RE.test(mediaId)) { res.status(400).json({ error: 'Invalid media id' }); return; }
  try {
    const mRes = await pool!.query(`SELECT * FROM media_assets WHERE id = $1`, [mediaId]);
    if (!mRes.rows.length) { res.status(404).json({ error: 'Media asset not found' }); return; }
    const m = mRes.rows[0];
    if (m.driver === 's3' && isS3Configured()) {
      await neonDeleteObject(neonStorageCfg, m.storage_key);
    } else if (m.driver === 'local_private') {
      const baseDir = getPrivateDirForKind(m.kind);
      const filePath = safeResolveStoragePath(baseDir, m.storage_key);
      if (filePath && fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
    } else if (m.driver === 'local_public') {
      const filePath = safeResolveStoragePath(PUBLIC_COVERS_DIR, m.storage_key);
      if (filePath && fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
    }
    await pool!.query(`DELETE FROM media_assets WHERE id = $1`, [mediaId]);
    await logAdminActivity(req.adminUser || 'admin', 'delete_media', 'media_asset', mediaId, m.original_filename);
    res.json({ ok: true, mediaId });
  } catch {
    res.status(500).json({ error: 'Failed to delete media asset' });
  }
});

/* Admin Module, Lesson, Multi-Part Video & Reordering Endpoints */
app.post('/api/admin/courses/:id/reorder-modules', requireDb, requireAdmin, async (req, res) => {
  const courseId = str(req.params.id, 80);
  const moduleIds = Array.isArray(req.body?.moduleIds) ? req.body.moduleIds.map((x: unknown) => str(x, 80)).filter(Boolean) : [];
  if (!UUID_RE.test(courseId) || !moduleIds.length) { res.status(400).json({ error: 'Valid course id and moduleIds array required' }); return; }
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < moduleIds.length; i++) {
      await client.query(`UPDATE course_modules SET sort_order = $1 WHERE id = $2 AND course_id = $3`, [i + 1, moduleIds[i], courseId]);
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'Failed to reorder modules' });
  } finally {
    client.release();
  }
});

app.post('/api/admin/modules/:moduleId/reorder-lessons', requireDb, requireAdmin, async (req, res) => {
  const moduleId = str(req.params.moduleId, 80);
  const lessonIds = Array.isArray(req.body?.lessonIds) ? req.body.lessonIds.map((x: unknown) => str(x, 80)).filter(Boolean) : [];
  if (!UUID_RE.test(moduleId) || !lessonIds.length) { res.status(400).json({ error: 'Valid module id and lessonIds array required' }); return; }
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < lessonIds.length; i++) {
      await client.query(`UPDATE course_lessons SET sort_order = $1 WHERE id = $2 AND module_id = $3`, [i + 1, lessonIds[i], moduleId]);
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'Failed to reorder lessons' });
  } finally {
    client.release();
  }
});

/* Multi-Part Video Parts Management */
app.post('/api/admin/lessons/:lessonId/parts', requireDb, requireAdmin, async (req, res) => {
  const lessonId = str(req.params.lessonId, 80);
  const titleFr = str(req.body?.titleFr, 200) || 'Partie';
  const titleAr = str(req.body?.titleAr, 200) || 'جزء';
  const sourceType = ['upload', 'url', 'embed'].includes(req.body?.sourceType) ? req.body.sourceType : 'upload';
  const mediaId = UUID_RE.test(str(req.body?.mediaId, 80)) ? str(req.body.mediaId, 80) : null;
  const externalUrl = isSafeMediaUrl(req.body?.externalUrl) ? str(req.body.externalUrl, 1000) : '';
  const thumbnailUrl = isSafeMediaUrl(req.body?.thumbnailUrl) ? str(req.body.thumbnailUrl, 1000) : '';
  const durationSeconds = req.body?.durationSeconds != null ? Math.max(0, Math.round(Number(req.body.durationSeconds) || 0)) : null;

  if (!UUID_RE.test(lessonId)) { res.status(400).json({ error: 'Invalid lesson id' }); return; }
  try {
    const lRes = await pool!.query(`SELECT course_id FROM course_lessons WHERE id = $1`, [lessonId]);
    if (!lRes.rows.length) { res.status(404).json({ error: 'Lesson not found' }); return; }
    const courseId = lRes.rows[0].course_id;

    const maxR = await pool!.query(`SELECT COALESCE(MAX(sort_order), 0)::int AS m FROM lesson_video_parts WHERE lesson_id = $1`, [lessonId]);
    const partId = crypto.randomUUID();
    const r = await pool!.query(
      `INSERT INTO lesson_video_parts (
        id, lesson_id, course_id, title_fr, title_ar, source_type, media_id, external_url, thumbnail_url, duration_seconds, sort_order
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [partId, lessonId, courseId, titleFr, titleAr, sourceType, mediaId, externalUrl, thumbnailUrl, durationSeconds, maxR.rows[0].m + 1]
    );
    res.status(201).json(r.rows[0]);
  } catch {
    res.status(500).json({ error: 'Failed to create video part' });
  }
});

app.patch('/api/admin/parts/:partId', requireDb, requireAdmin, async (req, res) => {
  const partId = str(req.params.partId, 80);
  if (!UUID_RE.test(partId)) { res.status(400).json({ error: 'Invalid part id' }); return; }
  const b = req.body || {};
  try {
    const cur = await pool!.query(`SELECT * FROM lesson_video_parts WHERE id = $1`, [partId]);
    if (!cur.rows.length) { res.status(404).json({ error: 'Video part not found' }); return; }
    const row = cur.rows[0];
    const r = await pool!.query(
      `UPDATE lesson_video_parts SET
        title_fr=$1, title_ar=$2, source_type=$3, media_id=$4, external_url=$5, thumbnail_url=$6, duration_seconds=$7, sort_order=$8, updated_at=NOW()
       WHERE id=$9 RETURNING *`,
      [
        b.titleFr !== undefined ? str(b.titleFr, 200) : row.title_fr,
        b.titleAr !== undefined ? str(b.titleAr, 200) : row.title_ar,
        b.sourceType !== undefined && ['upload', 'url', 'embed'].includes(b.sourceType) ? b.sourceType : row.source_type,
        b.mediaId !== undefined ? (UUID_RE.test(b.mediaId) ? b.mediaId : null) : row.media_id,
        b.externalUrl !== undefined ? str(b.externalUrl, 1000) : row.external_url,
        b.thumbnailUrl !== undefined ? str(b.thumbnailUrl, 1000) : row.thumbnail_url,
        b.durationSeconds !== undefined ? (b.durationSeconds == null ? null : Math.max(0, Math.round(Number(b.durationSeconds) || 0))) : row.duration_seconds,
        b.sortOrder !== undefined ? Math.round(Number(b.sortOrder) || 0) : row.sort_order,
        partId
      ]
    );
    res.json(r.rows[0]);
  } catch {
    res.status(500).json({ error: 'Failed to update video part' });
  }
});

app.delete('/api/admin/parts/:partId', requireDb, requireAdmin, async (req, res) => {
  const partId = str(req.params.partId, 80);
  if (!UUID_RE.test(partId)) { res.status(400).json({ error: 'Invalid part id' }); return; }
  try {
    await pool!.query(`DELETE FROM lesson_video_parts WHERE id = $1`, [partId]);
    res.json({ ok: true, partId });
  } catch {
    res.status(500).json({ error: 'Failed to delete video part' });
  }
});

app.post('/api/admin/lessons/:lessonId/reorder-parts', requireDb, requireAdmin, async (req, res) => {
  const lessonId = str(req.params.lessonId, 80);
  const partIds = Array.isArray(req.body?.partIds) ? req.body.partIds.map((x: unknown) => str(x, 80)).filter(Boolean) : [];
  if (!UUID_RE.test(lessonId) || !partIds.length) { res.status(400).json({ error: 'Valid lesson id and partIds array required' }); return; }
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < partIds.length; i++) {
      await client.query(`UPDATE lesson_video_parts SET sort_order = $1 WHERE id = $2 AND lesson_id = $3`, [i + 1, partIds[i], lessonId]);
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'Failed to reorder parts' });
  } finally {
    client.release();
  }
});

/* Enhanced Lesson PATCH (Supports moving module, hiding, attachments) */
app.patch('/api/admin/lessons/:lessonId', requireDb, requireAdmin, async (req, res) => {
  const lessonId = str(req.params.lessonId, 80);
  if (!UUID_RE.test(lessonId)) { res.status(400).json({ error: 'Invalid lesson id' }); return; }
  const b = req.body || {};
  try {
    const cur = await pool!.query(`SELECT * FROM course_lessons WHERE id = $1`, [lessonId]);
    if (!cur.rows.length) { res.status(404).json({ error: 'Lesson not found' }); return; }
    const row = cur.rows[0];
    const dur = b.durationMinutes !== undefined
      ? (b.durationMinutes === '' || b.durationMinutes == null ? null : Math.max(0, Math.round(Number(b.durationMinutes) || 0)))
      : row.duration_minutes;
    const moduleId = b.moduleId !== undefined && UUID_RE.test(b.moduleId) ? b.moduleId : row.module_id;
    const attachments = b.attachments !== undefined ? JSON.stringify(sanitizeAttachments(b.attachments)) : JSON.stringify(row.attachments);

    const r = await pool!.query(
      `UPDATE course_lessons SET
        module_id=$1, title_fr=$2, title_ar=$3, description_fr=$4, description_ar=$5,
        video_url=$6, duration_minutes=$7, is_free_preview=$8, is_hidden=$9, attachments=$10::jsonb, sort_order=$11
       WHERE id=$12 RETURNING *`,
      [
        moduleId,
        b.titleFr !== undefined ? str(b.titleFr, 240) : row.title_fr,
        b.titleAr !== undefined ? str(b.titleAr, 240) : row.title_ar,
        b.descriptionFr !== undefined ? str(b.descriptionFr, 3000) : row.description_fr,
        b.descriptionAr !== undefined ? str(b.descriptionAr, 3000) : row.description_ar,
        b.videoUrl !== undefined ? str(b.videoUrl, 1000) : row.video_url,
        dur,
        b.isFreePreview !== undefined ? Boolean(b.isFreePreview) : row.is_free_preview,
        b.isHidden !== undefined ? Boolean(b.isHidden) : row.is_hidden,
        attachments,
        b.sortOrder !== undefined ? Math.round(Number(b.sortOrder) || 0) : row.sort_order,
        lessonId
      ]
    );
    res.json(r.rows[0]);
  } catch {
    res.status(500).json({ error: 'Failed to update lesson' });
  }
});

/* Admin Orders Management */
app.get('/api/admin/orders', requireDb, requireAdmin, async (req, res) => {
  const status = str(req.query?.status, 40);
  const q = str(req.query?.q, 120).toLowerCase();
  try {
    let query = `
      SELECT o.*,
             COALESCE(json_agg(json_build_object(
               'id', oi.id, 'courseId', oi.course_id, 'courseSlug', oi.course_slug,
               'courseTitleFr', oi.course_title_fr, 'courseTitleAr', oi.course_title_ar,
               'historicalPriceDzd', oi.historical_price_dzd
             )) FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
      FROM course_orders o
      LEFT JOIN course_order_items oi ON oi.order_id = o.id
    `;
    const conditions: string[] = [];
    const params: any[] = [];
    if (VALID_ORDER_STATUSES.has(status)) {
      params.push(status);
      conditions.push(`o.status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      conditions.push(`(LOWER(o.customer_name) LIKE $${params.length} OR LOWER(o.customer_email) LIKE $${params.length} OR LOWER(o.order_ref) LIKE $${params.length} OR o.customer_phone LIKE $${params.length})`);
    }
    if (conditions.length) {
      query += ` WHERE ` + conditions.join(' AND ');
    }
    query += ` GROUP BY o.id ORDER BY o.created_at DESC`;

    const r = await pool!.query(query, params);
    res.json({
      orders: r.rows.map(o => ({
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
        createdAt: o.created_at instanceof Date ? o.created_at.toISOString() : String(o.created_at),
        items: Array.isArray(o.items) ? o.items : []
      }))
    });
  } catch {
    res.status(500).json({ error: 'Failed to load orders' });
  }
});

app.get('/api/admin/orders/:id', requireDb, requireAdmin, async (req, res) => {
  const id = str(req.params.id, 80);
  if (!UUID_RE.test(id)) { res.status(400).json({ error: 'Invalid order id' }); return; }
  try {
    const r = await pool!.query(
      `SELECT o.*,
              COALESCE(json_agg(json_build_object(
                'id', oi.id, 'courseId', oi.course_id, 'courseSlug', oi.course_slug,
                'courseTitleFr', oi.course_title_fr, 'courseTitleAr', oi.course_title_ar,
                'historicalPriceDzd', oi.historical_price_dzd
              )) FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
       FROM course_orders o
       LEFT JOIN course_order_items oi ON oi.order_id = o.id
       WHERE o.id = $1
       GROUP BY o.id`,
      [id]
    );
    if (!r.rows.length) { res.status(404).json({ error: 'Order not found' }); return; }
    const o = r.rows[0];
    res.json({
      order: {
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
        createdAt: o.created_at instanceof Date ? o.created_at.toISOString() : String(o.created_at),
        items: Array.isArray(o.items) ? o.items : []
      }
    });
  } catch {
    res.status(500).json({ error: 'Failed to load order details' });
  }
});

app.patch('/api/admin/orders/:id/status', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const id = str(req.params.id, 80);
  const status = str(req.body?.status, 40);
  const adminUser = req.adminUser || 'admin';
  if (!UUID_RE.test(id) || !VALID_ORDER_STATUSES.has(status)) {
    res.status(400).json({ error: 'Valid order id and status required' });
    return;
  }

  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    if (status === 'approved') {
      const resApprove = await approveOrderAndGrantAccessTx(client, id, adminUser);
      await client.query('COMMIT');
      res.json({ ok: true, order: resApprove.order });
      return;
    }

    const ordRes = await client.query(`SELECT * FROM course_orders WHERE id = $1 FOR UPDATE`, [id]);
    if (!ordRes.rows.length) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const order = ordRes.rows[0];
    const nowIso = new Date().toISOString();
    const prevHist = Array.isArray(order.history) ? order.history : [];
    const nextHist = [...prevHist, { status, by: adminUser, at: nowIso }];

    const upd = await client.query(
      `UPDATE course_orders SET status = $1, history = $2::jsonb, updated_at = NOW() WHERE id = $3 RETURNING *`,
      [status, JSON.stringify(nextHist), id]
    );

    if (order.student_id) {
      await createNotification({
        recipientType: 'student',
        studentId: order.student_id,
        type: 'order_status_update',
        titleFr: `Mise à jour commande ${order.order_ref}`,
        titleAr: `تحديث طلب الشراء ${order.order_ref}`,
        bodyFr: `Le statut de votre commande est désormais : ${status}.`,
        bodyAr: `تم تحديث حالة طلبك إلى: ${status}.`,
        linkHash: '#/mon-compte'
      }, client);
    }
    await logAdminActivity(adminUser, 'update_order_status', 'course_order', id, `Status set to ${status}`, client);
    await client.query('COMMIT');
    res.json({ ok: true, order: upd.rows[0] });
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(err.status || 500).json({ error: err.message || 'Failed to update order status' });
  } finally {
    client.release();
  }
});

app.post('/api/admin/orders/:id/notes', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const id = str(req.params.id, 80);
  const content = str(req.body?.content, 2000);
  if (!UUID_RE.test(id) || !content) { res.status(400).json({ error: 'Valid order id and note content required' }); return; }
  try {
    const note = { id: crypto.randomUUID(), author: req.adminUser || 'admin', content, createdAt: new Date().toISOString() };
    const r = await pool!.query(
      `UPDATE course_orders SET admin_notes = COALESCE(admin_notes, '[]'::jsonb) || $1::jsonb, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [JSON.stringify([note]), id]
    );
    if (!r.rows.length) { res.status(404).json({ error: 'Order not found' }); return; }
    res.status(201).json({ ok: true, adminNotes: r.rows[0].admin_notes });
  } catch {
    res.status(500).json({ error: 'Failed to add admin note' });
  }
});

/* Admin Purchase Settings Endpoints */
app.get('/api/admin/purchase-settings', requireDb, requireAdmin, async (_req, res) => {
  try {
    const row = await getPurchaseSettingsRow();
    if (!row) { res.status(404).json({ error: 'Purchase settings not found' }); return; }
    res.json(mapPurchaseSettings(row));
  } catch {
    res.status(500).json({ error: 'Failed to load purchase settings' });
  }
});

app.patch('/api/admin/purchase-settings', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const b = req.body || {};
  try {
    const cur = await getPurchaseSettingsRow();
    if (!cur) { res.status(404).json({ error: 'Purchase settings not found' }); return; }

    const singlePriceDzd = b.singlePriceDzd !== undefined ? Math.max(0, Math.round(Number(b.singlePriceDzd) || 0)) : cur.single_price_dzd;
    const singlePriceMode = b.singlePriceMode === 'course_price' ? 'course_price' : 'offer_price';
    const bundleTwoPriceDzd = b.bundleTwoPriceDzd !== undefined ? Math.max(0, Math.round(Number(b.bundleTwoPriceDzd) || 0)) : cur.bundle_two_price_dzd;
    const bundleTwoCompareDzd = b.bundleTwoCompareDzd !== undefined ? Math.max(0, Math.round(Number(b.bundleTwoCompareDzd) || 0)) : cur.bundle_two_compare_dzd;

    const r = await pool!.query(
      `UPDATE course_purchase_settings SET
        single_price_dzd=$1, single_price_mode=$2, bundle_two_price_dzd=$3, bundle_two_compare_dzd=$4,
        greeting_template_fr=$5, greeting_template_ar=$6,
        option1_title_fr=$7, option1_title_ar=$8, option1_desc_fr=$9, option1_desc_ar=$10,
        option2_title_fr=$11, option2_title_ar=$12, option2_desc_fr=$13, option2_desc_ar=$14,
        future_offers=$15::jsonb,
        baridimob_enabled=$16, baridimob_account_info=$17, baridimob_instructions_fr=$18, baridimob_instructions_ar=$19,
        cib_enabled=$20, cib_account_info=$21, cib_instructions_fr=$22, cib_instructions_ar=$23,
        proof_upload_enabled=$24, confirmation_msg_fr=$25, confirmation_msg_ar=$26,
        support_phone=$27, support_whatsapp=$28, support_email=$29, updated_at=NOW()
       WHERE id = 1 RETURNING *`,
      [
        singlePriceDzd, singlePriceMode, bundleTwoPriceDzd, bundleTwoCompareDzd,
        b.greetingTemplateFr !== undefined ? str(b.greetingTemplateFr, 500) : cur.greeting_template_fr,
        b.greetingTemplateAr !== undefined ? str(b.greetingTemplateAr, 500) : cur.greeting_template_ar,
        b.option1TitleFr !== undefined ? str(b.option1TitleFr, 200) : cur.option1_title_fr,
        b.option1TitleAr !== undefined ? str(b.option1TitleAr, 200) : cur.option1_title_ar,
        b.option1DescFr !== undefined ? str(b.option1DescFr, 500) : cur.option1_desc_fr,
        b.option1DescAr !== undefined ? str(b.option1DescAr, 500) : cur.option1_desc_ar,
        b.option2TitleFr !== undefined ? str(b.option2TitleFr, 200) : cur.option2_title_fr,
        b.option2TitleAr !== undefined ? str(b.option2TitleAr, 200) : cur.option2_title_ar,
        b.option2DescFr !== undefined ? str(b.option2DescFr, 500) : cur.option2_desc_fr,
        b.option2DescAr !== undefined ? str(b.option2DescAr, 500) : cur.option2_desc_ar,
        b.futureOffers !== undefined ? JSON.stringify(Array.isArray(b.futureOffers) ? b.futureOffers : []) : JSON.stringify(cur.future_offers),
        b.baridimobEnabled !== undefined ? Boolean(b.baridimobEnabled) : cur.baridimob_enabled,
        b.baridimobAccountInfo !== undefined ? str(b.baridimobAccountInfo, 500) : cur.baridimob_account_info,
        b.baridimobInstructionsFr !== undefined ? str(b.baridimobInstructionsFr, 1000) : cur.baridimob_instructions_fr,
        b.baridimobInstructionsAr !== undefined ? str(b.baridimobInstructionsAr, 1000) : cur.baridimob_instructions_ar,
        b.cibEnabled !== undefined ? Boolean(b.cibEnabled) : cur.cib_enabled,
        b.cibAccountInfo !== undefined ? str(b.cibAccountInfo, 500) : cur.cib_account_info,
        b.cibInstructionsFr !== undefined ? str(b.cibInstructionsFr, 1000) : cur.cib_instructions_fr,
        b.cibInstructionsAr !== undefined ? str(b.cibInstructionsAr, 1000) : cur.cib_instructions_ar,
        b.proofUploadEnabled !== undefined ? Boolean(b.proofUploadEnabled) : cur.proof_upload_enabled,
        b.confirmationMsgFr !== undefined ? str(b.confirmationMsgFr, 1000) : cur.confirmation_msg_fr,
        b.confirmationMsgAr !== undefined ? str(b.confirmationMsgAr, 1000) : cur.confirmation_msg_ar,
        b.supportPhone !== undefined ? str(b.supportPhone, 60) : cur.support_phone,
        b.supportWhatsapp !== undefined ? str(b.supportWhatsapp, 60) : cur.support_whatsapp,
        b.supportEmail !== undefined ? str(b.supportEmail, 180) : cur.support_email
      ]
    );
    await logAdminActivity(req.adminUser || 'admin', 'update_purchase_settings', 'course_purchase_settings', '1', 'Updated pricing & payment options');
    res.json(mapPurchaseSettings(r.rows[0]));
  } catch {
    res.status(500).json({ error: 'Failed to update purchase settings' });
  }
});

/* Admin Student Creation & Enhanced Enrollment Management */
app.post('/api/admin/students', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const fullName = str(req.body?.fullName, 140);
  const email = normalizeEmail(req.body?.email);
  const phone = parseAlgerianPhone(req.body?.phone).normalized;
  const wilaya = str(req.body?.wilaya, 100);
  const tempPassword = typeof req.body?.password === 'string' && req.body.password.length >= 8
    ? req.body.password
    : crypto.randomBytes(6).toString('hex') + 'A1!';

  if (fullName.length < 2 || !isValidEmailFormat(email, false)) {
    res.status(400).json({ error: 'Valid full name and email are required' });
    return;
  }
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(`SELECT id FROM students WHERE email = $1`, [email]);
    if (existing.rows.length) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'Student account with this email already exists' });
      return;
    }
    const studentId = crypto.randomUUID();
    const pwHash = await bcrypt.hash(tempPassword, BCRYPT_COST);
    const ins = await client.query(
      `INSERT INTO students (id, full_name, email, password_hash, email_verified, status, phone, wilaya, terms_accepted_at)
       VALUES ($1,$2,$3,$4,TRUE,'active',$5,$6,NOW()) RETURNING *`,
      [studentId, fullName, email, pwHash, phone, wilaya]
    );

    const initialCourseIds = Array.isArray(req.body?.initialCourseIds) ? req.body.initialCourseIds.map((x: unknown) => str(x, 80)).filter(Boolean) : [];
    for (const cid of initialCourseIds) {
      if (UUID_RE.test(cid)) {
        await client.query(
          `INSERT INTO course_enrollments (id, student_id, course_id, status, granted_by, grant_type, approved_at)
           VALUES ($1,$2,$3,'active',$4,'manual',NOW())
           ON CONFLICT (student_id, course_id) DO UPDATE SET status = 'active', grant_type = 'manual'`,
          [crypto.randomUUID(), studentId, cid, req.adminUser || 'admin']
        );
      }
    }

    await logAdminActivity(req.adminUser || 'admin', 'create_student', 'student', studentId, `Created student ${fullName} (${email})`, client);
    await client.query('COMMIT');
    res.status(201).json({ ok: true, student: rowToStudentSafe(ins.rows[0]), temporaryPassword: tempPassword });
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'Failed to create student account' });
  } finally {
    client.release();
  }
});

app.post('/api/admin/students/:id/resend-invite', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const sid = str(req.params.id, 80);
  if (!UUID_RE.test(sid)) { res.status(400).json({ error: 'Invalid student id' }); return; }
  try {
    const sRes = await pool!.query(`SELECT * FROM students WHERE id = $1`, [sid]);
    if (!sRes.rows.length) { res.status(404).json({ error: 'Student not found' }); return; }
    const s = sRes.rows[0];

    await pool!.query(`DELETE FROM password_reset_tokens WHERE student_id = $1 AND used_at IS NULL`, [sid]);
    const rawToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * DAY_MS); /* 7 days invite */
    await pool!.query(
      `INSERT INTO password_reset_tokens (token_hash, student_id, expires_at) VALUES ($1,$2,$3)`,
      [hashToken(rawToken), sid, expiresAt.toISOString()]
    );
    const resetUrl = `${getBaseAppUrl(req)}/#/reset-password?token=${encodeURIComponent(rawToken)}`;
    const mail = await sendResendEmail({
      to: s.email,
      subject: 'Invitation espace étudiant · حسابك الطلابي — Rochd Pro',
      html: buildActionEmailHtml({
        titleFr: 'Accédez à votre espace étudiant Rochd Pro',
        bodyFr: 'Un compte étudiant a été configuré pour vous. Cliquez sur le bouton ci-dessous pour définir votre mot de passe.',
        ctaFr: 'Configurer mon mot de passe',
        expiryNoteFr: 'Ce lien d’invitation est valide pendant 7 jours.',
        titleAr: 'مرحباً بك في منصة رشد برو التعليمية',
        bodyAr: 'تم إعداد حساب طلابي لك. اضغط على الزر أدناه لتعيين كلمة المرور الخاصة بك.',
        ctaAr: 'تعيين كلمة المرور',
        expiryNoteAr: 'هذا الرابط صالح لمدة 7 أيام.',
        name: s.full_name,
        link: resetUrl
      }),
      text: `Définissez votre mot de passe Rochd Pro : ${resetUrl}`
    });
    res.json({ ok: true, emailSent: mail.sent });
  } catch {
    res.status(500).json({ error: 'Failed to send invite email' });
  }
});

app.post('/api/admin/students/:id/enrollments', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const studentId = str(req.params.id, 80);
  const courseId = str(req.body?.courseId, 80);
  const grantType = VALID_GRANT_TYPES.has(req.body?.grantType) ? req.body.grantType : 'manual';
  const startsAt = isValidDate(req.body?.startsAt) ? new Date(req.body.startsAt).toISOString() : null;
  const expiresAt = isValidDate(req.body?.expiresAt) ? new Date(req.body.expiresAt).toISOString() : null;
  const notes = str(req.body?.notes, 500);

  if (!UUID_RE.test(studentId) || !UUID_RE.test(courseId)) {
    res.status(400).json({ error: 'Valid student id and course id required' });
    return;
  }
  try {
    const r = await pool!.query(
      `INSERT INTO course_enrollments (
        id, student_id, course_id, status, granted_by, grant_type, starts_at, expires_at, approved_at, notes
      ) VALUES ($1,$2,$3,'active',$4,$5,$6::timestamptz,$7::timestamptz,NOW(),$8)
      ON CONFLICT (student_id, course_id)
      DO UPDATE SET
        status = 'active',
        granted_by = EXCLUDED.granted_by,
        grant_type = EXCLUDED.grant_type,
        starts_at = EXCLUDED.starts_at,
        expires_at = EXCLUDED.expires_at,
        approved_at = COALESCE(course_enrollments.approved_at, NOW()),
        notes = CASE WHEN EXCLUDED.notes <> '' THEN EXCLUDED.notes ELSE course_enrollments.notes END
      RETURNING *`,
      [crypto.randomUUID(), studentId, courseId, req.adminUser || 'admin', grantType, startsAt, expiresAt, notes]
    );
    await logAdminActivity(req.adminUser || 'admin', 'grant_enrollment', 'course_enrollment', r.rows[0].id, `Granted access to course ${courseId} (type: ${grantType})`);
    res.status(201).json({ ok: true, enrollment: r.rows[0] });
  } catch {
    res.status(500).json({ error: 'Failed to grant course enrollment' });
  }
});

app.patch('/api/admin/enrollments/:enrollmentId', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const enrollmentId = str(req.params.enrollmentId, 80);
  const status = VALID_ENROLL_STATUSES.has(req.body?.status) ? req.body.status : undefined;
  const startsAt = req.body?.startsAt !== undefined ? (isValidDate(req.body.startsAt) ? new Date(req.body.startsAt).toISOString() : null) : undefined;
  const expiresAt = req.body?.expiresAt !== undefined ? (isValidDate(req.body.expiresAt) ? new Date(req.body.expiresAt).toISOString() : null) : undefined;
  const notes = req.body?.notes !== undefined ? str(req.body.notes, 500) : undefined;

  if (!UUID_RE.test(enrollmentId)) { res.status(400).json({ error: 'Invalid enrollment id' }); return; }
  try {
    const cur = await pool!.query(`SELECT * FROM course_enrollments WHERE id = $1`, [enrollmentId]);
    if (!cur.rows.length) { res.status(404).json({ error: 'Enrollment not found' }); return; }
    const row = cur.rows[0];

    const r = await pool!.query(
      `UPDATE course_enrollments SET
        status = COALESCE($1, status),
        starts_at = COALESCE($2::timestamptz, starts_at),
        expires_at = COALESCE($3::timestamptz, expires_at),
        notes = COALESCE($4, notes)
       WHERE id = $5 RETURNING *`,
      [status, startsAt, expiresAt, notes, enrollmentId]
    );
    res.json({ ok: true, enrollment: r.rows[0] });
  } catch {
    res.status(500).json({ error: 'Failed to update enrollment' });
  }
});

/* Admin Notifications & Activity Logs */
app.get('/api/admin/notifications', requireDb, requireAdmin, async (_req, res) => {
  try {
    const r = await pool!.query(
      `SELECT id, type, title_fr, title_ar, body_fr, body_ar, link_hash, is_read, created_at
       FROM notifications
       WHERE recipient_type = 'admin'
       ORDER BY created_at DESC LIMIT 50`
    );
    const unreadCount = r.rows.filter(x => !x.is_read).length;
    res.json({
      unreadCount,
      notifications: r.rows.map(n => ({
        id: n.id,
        type: n.type,
        titleFr: n.title_fr,
        titleAr: n.title_ar || '',
        bodyFr: n.body_fr || '',
        bodyAr: n.body_ar || '',
        linkHash: n.link_hash || '',
        isRead: Boolean(n.is_read),
        createdAt: n.created_at instanceof Date ? n.created_at.toISOString() : String(n.created_at)
      }))
    });
  } catch {
    res.status(500).json({ error: 'Failed to load notifications' });
  }
});

app.post('/api/admin/notifications/read', requireDb, requireAdmin, async (_req, res) => {
  try {
    await pool!.query(`UPDATE notifications SET is_read = TRUE WHERE recipient_type = 'admin' AND is_read = FALSE`);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to mark notifications read' });
  }
});

app.get('/api/admin/activity-logs', requireDb, requireAdmin, async (_req, res) => {
  try {
    const r = await pool!.query(
      `SELECT * FROM admin_activity_logs ORDER BY created_at DESC LIMIT 100`
    );
    res.json({
      logs: r.rows.map(l => ({
        id: l.id,
        adminUsername: l.admin_username,
        action: l.action,
        targetType: l.target_type || '',
        targetId: l.target_id || '',
        detail: l.detail || '',
        createdAt: l.created_at instanceof Date ? l.created_at.toISOString() : String(l.created_at)
      }))
    });
  } catch {
    res.status(500).json({ error: 'Failed to load activity logs' });
  }
});

/* ----------------------------------------------------------------------------
   VOCATIONAL FORMATIONS & CATEGORIES APIs (/api/formations, /api/admin/formations)
   Full dynamic CRUD, image upload, visibility toggles, reordering, and category management
   ---------------------------------------------------------------------------- */

/* Public Formations & Categories (Homepage Grid, Filters, Registration Wizard, Details Modal) */
app.get('/api/formations', requireDb, async (_req, res) => {
  try {
    const [formationsRes, catsRes] = await Promise.all([
      pool!.query(`
        SELECT f.id, f.slug, f.category_slug, f.name_fr, f.name_ar,
               f.tools, f.img, f.desc_fr, f.desc_ar, f.pts_fr, f.pts_ar,
               f.price_dzd, f.duration_label, f.modes, f.is_published, f.show_on_home, f.sort_order,
               fc.name_fr AS category_name_fr, fc.name_ar AS category_name_ar
        FROM formations f
        LEFT JOIN formation_categories fc ON fc.slug = f.category_slug
        WHERE f.is_published = TRUE
        ORDER BY f.sort_order ASC, f.created_at ASC
      `),
      pool!.query(`
        SELECT id, slug, name_fr, name_ar, sort_order
        FROM formation_categories
        ORDER BY sort_order ASC, created_at ASC
      `)
    ]);

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      formations: formationsRes.rows.map(r => ({
        id: r.slug,
        dbId: r.id,
        cat: r.category_slug,
        categoryNameFr: r.category_name_fr || r.category_slug,
        categoryNameAr: r.category_name_ar || r.category_slug,
        nameFr: r.name_fr,
        nameAr: r.name_ar || r.name_fr,
        tools: r.tools || '',
        img: r.img || '',
        descFr: r.desc_fr || '',
        descAr: r.desc_ar || r.desc_fr,
        ptsFr: Array.isArray(r.pts_fr) ? r.pts_fr : [],
        ptsAr: Array.isArray(r.pts_ar) ? r.pts_ar : [],
        price: Number(r.price_dzd || 0),
        duration: r.duration_label || '',
        modes: r.modes || 'Présentiel / En ligne',
        sortOrder: Number(r.sort_order || 0),
        isPublished: Boolean(r.is_published),
        showOnHome: r.show_on_home !== false
      })),
      categories: catsRes.rows.map(c => ({
        id: c.id,
        slug: c.slug,
        nameFr: c.name_fr,
        nameAr: c.name_ar || c.name_fr,
        sortOrder: Number(c.sort_order || 0)
      }))
    });
  } catch (err) {
    console.error('[API] /api/formations error:', err);
    res.status(500).json({ error: 'Failed to load formations' });
  }
});

/* Admin List Formations (All formations + stats) */
app.get('/api/admin/formations', requireDb, requireAdmin, async (_req, res) => {
  try {
    const [formationsRes, catsRes] = await Promise.all([
      pool!.query(`
        SELECT f.*,
               fc.name_fr AS category_name_fr, fc.name_ar AS category_name_ar,
               (SELECT COUNT(*)::int FROM requests r WHERE r.course = f.name_fr) AS total_requests,
               (SELECT COUNT(*)::int FROM requests r WHERE r.course = f.name_fr AND r.status = 'nouveau') AS new_requests
        FROM formations f
        LEFT JOIN formation_categories fc ON fc.slug = f.category_slug
        ORDER BY f.sort_order ASC, f.created_at ASC
      `),
      pool!.query(`
        SELECT fc.*,
               (SELECT COUNT(*)::int FROM formations f WHERE f.category_slug = fc.slug) AS formation_count
        FROM formation_categories fc
        ORDER BY fc.sort_order ASC, fc.created_at ASC
      `)
    ]);

    res.json({
      success: true,
      formations: formationsRes.rows.map(r => ({
        id: r.slug,
        dbId: r.id,
        cat: r.category_slug,
        categoryNameFr: r.category_name_fr || r.category_slug,
        categoryNameAr: r.category_name_ar || r.category_slug,
        nameFr: r.name_fr,
        nameAr: r.name_ar || '',
        tools: r.tools || '',
        img: r.img || '',
        descFr: r.desc_fr || '',
        descAr: r.desc_ar || '',
        ptsFr: Array.isArray(r.pts_fr) ? r.pts_fr : [],
        ptsAr: Array.isArray(r.pts_ar) ? r.pts_ar : [],
        price: Number(r.price_dzd || 0),
        duration: r.duration_label || '',
        modes: r.modes || 'Présentiel / En ligne',
        sortOrder: Number(r.sort_order || 0),
        isPublished: Boolean(r.is_published),
        showOnHome: r.show_on_home !== false,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        totalRequests: Number(r.total_requests || 0),
        newRequests: Number(r.new_requests || 0)
      })),
      categories: catsRes.rows.map(c => ({
        id: c.id,
        slug: c.slug,
        nameFr: c.name_fr,
        nameAr: c.name_ar || '',
        sortOrder: Number(c.sort_order || 0),
        formationCount: Number(c.formation_count || 0)
      }))
    });
  } catch (err) {
    console.error('[API] /api/admin/formations error:', err);
    res.status(500).json({ error: 'Failed to load admin formations' });
  }
});

/* Admin Create Formation */
app.post('/api/admin/formations', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  try {
    const nameFr = str(req.body?.nameFr, 240);
    const nameAr = str(req.body?.nameAr, 240);
    let slug = sanitizeSlug(req.body?.slug || nameFr);
    const categorySlug = str(req.body?.cat || req.body?.categorySlug, 80);
    const tools = str(req.body?.tools, 300);
    const img = str(req.body?.img, 1000);
    const descFr = str(req.body?.descFr, 2000);
    const descAr = str(req.body?.descAr, 2000);
    const priceDzd = Math.max(0, Math.round(Number(req.body?.priceDzd ?? req.body?.price ?? 0) || 0));
    const durationLabel = str(req.body?.duration || req.body?.durationLabel, 100);
    const modes = str(req.body?.modes, 120) || 'Présentiel / En ligne';
    const isPublished = req.body?.isPublished !== false;
    const showOnHome = req.body?.showOnHome !== false;

    if (!nameFr) {
      res.status(400).json({ error: 'Le nom en français est requis' });
      return;
    }
    if (!isSafeMediaUrl(img)) {
      res.status(400).json({ error: 'URL d\'image invalide (utilisez https:// ou un chemin local /uploads/...)' });
      return;
    }
    if (!slug) {
      slug = `formation-${Date.now()}`;
    }

    const ptsFr = Array.isArray(req.body?.ptsFr)
      ? req.body.ptsFr.map((p: any) => str(p, 300)).filter(Boolean)
      : [];
    const ptsAr = Array.isArray(req.body?.ptsAr)
      ? req.body.ptsAr.map((p: any) => str(p, 300)).filter(Boolean)
      : [];

    let sortOrder = Number(req.body?.sortOrder);
    if (!Number.isFinite(sortOrder) || sortOrder <= 0) {
      const maxOrderRes = await pool!.query(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM formations`);
      sortOrder = Number(maxOrderRes.rows[0]?.next_order || 1);
    }

    const id = crypto.randomUUID();
    const result = await pool!.query(
      `INSERT INTO formations (
        id, slug, category_slug, name_fr, name_ar, tools, img,
        desc_fr, desc_ar, pts_fr, pts_ar, price_dzd, duration_label, modes,
        is_published, show_on_home, sort_order
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14, $15, $16, $17)
      RETURNING *`,
      [
        id, slug, categorySlug, nameFr, nameAr, tools, img,
        descFr, descAr, JSON.stringify(ptsFr), JSON.stringify(ptsAr),
        priceDzd, durationLabel, modes, isPublished, showOnHome, sortOrder
      ]
    );

    await logAdminActivity(req.adminUser || 'admin', 'create_formation', 'formation', id, `Created formation: ${nameFr}`);

    res.status(201).json({
      success: true,
      formation: {
        id: result.rows[0].slug,
        dbId: result.rows[0].id,
        cat: result.rows[0].category_slug,
        nameFr: result.rows[0].name_fr,
        nameAr: result.rows[0].name_ar,
        tools: result.rows[0].tools,
        img: result.rows[0].img,
        descFr: result.rows[0].desc_fr,
        descAr: result.rows[0].desc_ar,
        ptsFr, ptsAr,
        price: Number(result.rows[0].price_dzd),
        duration: result.rows[0].duration_label,
        modes: result.rows[0].modes,
        sortOrder: Number(result.rows[0].sort_order),
        isPublished: Boolean(result.rows[0].is_published),
        showOnHome: result.rows[0].show_on_home !== false
      }
    });
  } catch (err: any) {
    if (err && err.code === '23505') {
      res.status(409).json({ error: 'Un identifiant (slug) identique existe déjà. Veuillez en choisir un autre.' });
      return;
    }
    console.error('[API] create formation error:', err);
    res.status(500).json({ error: 'Échec de la création de la formation' });
  }
});

/* Admin Update Formation */
app.patch('/api/admin/formations/:id', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const targetId = str(req.params.id, 100);
  try {
    const curRes = await pool!.query(
      `SELECT * FROM formations WHERE id::text = $1 OR slug = $1`,
      [targetId]
    );
    if (!curRes.rows.length) {
      res.status(404).json({ error: 'Formation introuvable' });
      return;
    }
    const current = curRes.rows[0];

    const nameFr = req.body?.nameFr !== undefined ? str(req.body.nameFr, 240) : current.name_fr;
    const nameAr = req.body?.nameAr !== undefined ? str(req.body.nameAr, 240) : current.name_ar;
    const rawSlug = req.body?.slug !== undefined ? sanitizeSlug(req.body.slug) : current.slug;
    const slug = rawSlug || current.slug;
    const categorySlug = req.body?.cat !== undefined ? str(req.body.cat, 80) : (req.body?.categorySlug !== undefined ? str(req.body.categorySlug, 80) : current.category_slug);
    const tools = req.body?.tools !== undefined ? str(req.body.tools, 300) : current.tools;
    const img = req.body?.img !== undefined ? str(req.body.img, 1000) : current.img;
    const descFr = req.body?.descFr !== undefined ? str(req.body.descFr, 2000) : current.desc_fr;
    const descAr = req.body?.descAr !== undefined ? str(req.body.descAr, 2000) : current.desc_ar;
    const priceDzd = req.body?.priceDzd !== undefined ? Math.max(0, Math.round(Number(req.body.priceDzd) || 0)) : (req.body?.price !== undefined ? Math.max(0, Math.round(Number(req.body.price) || 0)) : current.price_dzd);
    const durationLabel = req.body?.duration !== undefined ? str(req.body.duration, 100) : (req.body?.durationLabel !== undefined ? str(req.body.durationLabel, 100) : current.duration_label);
    const modes = req.body?.modes !== undefined ? str(req.body.modes, 120) : current.modes;
    const isPublished = req.body?.isPublished !== undefined ? Boolean(req.body.isPublished) : current.is_published;
    const showOnHome = req.body?.showOnHome !== undefined ? Boolean(req.body.showOnHome) : (current.show_on_home !== false);
    const sortOrder = req.body?.sortOrder !== undefined ? Math.round(Number(req.body.sortOrder) || 0) : current.sort_order;

    if (!nameFr) {
      res.status(400).json({ error: 'Le nom en français est requis' });
      return;
    }
    if (!isSafeMediaUrl(img)) {
      res.status(400).json({ error: 'URL d\'image invalide (utilisez https:// ou un chemin local /uploads/...)' });
      return;
    }

    const ptsFr = Array.isArray(req.body?.ptsFr)
      ? req.body.ptsFr.map((p: any) => str(p, 300)).filter(Boolean)
      : (current.pts_fr || []);
    const ptsAr = Array.isArray(req.body?.ptsAr)
      ? req.body.ptsAr.map((p: any) => str(p, 300)).filter(Boolean)
      : (current.pts_ar || []);

    const updated = await pool!.query(
      `UPDATE formations SET
        slug = $1, category_slug = $2, name_fr = $3, name_ar = $4,
        tools = $5, img = $6, desc_fr = $7, desc_ar = $8,
        pts_fr = $9::jsonb, pts_ar = $10::jsonb, price_dzd = $11,
        duration_label = $12, modes = $13, is_published = $14,
        show_on_home = $15, sort_order = $16, updated_at = NOW()
       WHERE id = $17
       RETURNING *`,
      [
        slug, categorySlug, nameFr, nameAr,
        tools, img, descFr, descAr,
        JSON.stringify(ptsFr), JSON.stringify(ptsAr), priceDzd,
        durationLabel, modes, isPublished,
        showOnHome, sortOrder, current.id
      ]
    );

    await logAdminActivity(req.adminUser || 'admin', 'update_formation', 'formation', current.id, `Updated formation: ${nameFr}`);

    res.json({
      success: true,
      formation: {
        id: updated.rows[0].slug,
        dbId: updated.rows[0].id,
        cat: updated.rows[0].category_slug,
        nameFr: updated.rows[0].name_fr,
        nameAr: updated.rows[0].name_ar,
        tools: updated.rows[0].tools,
        img: updated.rows[0].img,
        descFr: updated.rows[0].desc_fr,
        descAr: updated.rows[0].desc_ar,
        ptsFr, ptsAr,
        price: Number(updated.rows[0].price_dzd),
        duration: updated.rows[0].duration_label,
        modes: updated.rows[0].modes,
        sortOrder: Number(updated.rows[0].sort_order),
        isPublished: Boolean(updated.rows[0].is_published),
        showOnHome: updated.rows[0].show_on_home !== false
      }
    });
  } catch (err: any) {
    if (err && err.code === '23505') {
      res.status(409).json({ error: 'Un identifiant (slug) identique existe déjà. Veuillez en choisir un autre.' });
      return;
    }
    console.error('[API] update formation error:', err);
    res.status(500).json({ error: 'Échec de la mise à jour de la formation' });
  }
});

/* Admin Delete Formation */
app.delete('/api/admin/formations/:id', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const targetId = str(req.params.id, 100);
  try {
    const curRes = await pool!.query(`SELECT * FROM formations WHERE id::text = $1 OR slug = $1`, [targetId]);
    if (!curRes.rows.length) {
      res.status(404).json({ error: 'Formation introuvable' });
      return;
    }
    const current = curRes.rows[0];

    await pool!.query(`DELETE FROM formations WHERE id = $1`, [current.id]);
    await logAdminActivity(req.adminUser || 'admin', 'delete_formation', 'formation', current.id, `Deleted formation: ${current.name_fr}`);

    res.json({ success: true, message: 'Formation supprimée avec succès' });
  } catch (err) {
    console.error('[API] delete formation error:', err);
    res.status(500).json({ error: 'Échec de la suppression de la formation' });
  }
});

/* Admin Toggle Formation Visibility (Hide / Show) */
app.post('/api/admin/formations/:id/toggle-visibility', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const targetId = str(req.params.id, 100);
  try {
    const result = await pool!.query(
      `UPDATE formations
       SET is_published = NOT is_published, updated_at = NOW()
       WHERE id::text = $1 OR slug = $1
       RETURNING id, slug, name_fr, is_published`,
      [targetId]
    );
    if (!result.rows.length) {
      res.status(404).json({ error: 'Formation introuvable' });
      return;
    }
    const row = result.rows[0];
    await logAdminActivity(
      req.adminUser || 'admin',
      'toggle_visibility_formation',
      'formation',
      row.id,
      `${row.is_published ? 'Showed' : 'Hidden'} formation: ${row.name_fr}`
    );

    res.json({
      success: true,
      id: row.slug,
      dbId: row.id,
      isPublished: Boolean(row.is_published)
    });
  } catch (err) {
    console.error('[API] toggle visibility error:', err);
    res.status(500).json({ error: 'Échec du changement de visibilité' });
  }
});

/* Admin Toggle Formation Homepage Visibility */
app.post('/api/admin/formations/:id/toggle-home', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const targetId = str(req.params.id, 100);
  try {
    const result = await pool!.query(
      `UPDATE formations
       SET show_on_home = NOT show_on_home, updated_at = NOW()
       WHERE id::text = $1 OR slug = $1
       RETURNING id, slug, name_fr, show_on_home`,
      [targetId]
    );
    if (!result.rows.length) {
      res.status(404).json({ error: 'Formation introuvable' });
      return;
    }
    const row = result.rows[0];
    await logAdminActivity(
      req.adminUser || 'admin',
      'toggle_home_formation',
      'formation',
      row.id,
      `${row.show_on_home ? 'Displayed on home' : 'Hidden from home'} formation: ${row.name_fr}`
    );

    res.json({
      success: true,
      id: row.slug,
      dbId: row.id,
      showOnHome: Boolean(row.show_on_home)
    });
  } catch (err) {
    console.error('[API] toggle home error:', err);
    res.status(500).json({ error: 'Échec du changement d\'affichage accueil' });
  }
});

/* Admin Reorder Formations */
app.post('/api/admin/formations/reorder', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const orderedIds: string[] = Array.isArray(req.body?.orderedIds) ? req.body.orderedIds : [];
  if (!orderedIds.length) {
    res.status(400).json({ error: 'Liste d’identifiants requise' });
    return;
  }
  try {
    for (let i = 0; i < orderedIds.length; i++) {
      const itm = str(orderedIds[i], 100);
      await pool!.query(
        `UPDATE formations SET sort_order = $1, updated_at = NOW() WHERE id::text = $2 OR slug = $2`,
        [i + 1, itm]
      );
    }
    await logAdminActivity(req.adminUser || 'admin', 'reorder_formations', 'formation', '', `Reordered ${orderedIds.length} formations`);
    res.json({ success: true });
  } catch (err) {
    console.error('[API] reorder formations error:', err);
    res.status(500).json({ error: 'Échec de la réorganisation' });
  }
});

/* Admin Formation Categories (List, Add, Edit, Delete) */
app.get('/api/admin/formation-categories', requireDb, requireAdmin, async (_req, res) => {
  try {
    const r = await pool!.query(`
      SELECT fc.*,
             (SELECT COUNT(*)::int FROM formations f WHERE f.category_slug = fc.slug) AS formation_count
      FROM formation_categories fc
      ORDER BY fc.sort_order ASC, fc.created_at ASC
    `);
    res.json({
      success: true,
      categories: r.rows.map(c => ({
        id: c.id,
        slug: c.slug,
        nameFr: c.name_fr,
        nameAr: c.name_ar || '',
        sortOrder: Number(c.sort_order || 0),
        formationCount: Number(c.formation_count || 0)
      }))
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load categories' });
  }
});

app.post('/api/admin/formation-categories', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const nameFr = str(req.body?.nameFr, 100);
  const nameAr = str(req.body?.nameAr, 100);
  let slug = sanitizeSlug(req.body?.slug || nameFr);
  let sortOrder = Number(req.body?.sortOrder);

  if (!nameFr) {
    res.status(400).json({ error: 'Le nom en français est requis' });
    return;
  }
  if (!slug) {
    slug = `cat-${Date.now()}`;
  }
  if (!Number.isFinite(sortOrder) || sortOrder <= 0) {
    const maxOrderRes = await pool!.query(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM formation_categories`);
    sortOrder = Number(maxOrderRes.rows[0]?.next_order || 1);
  }

  try {
    const id = crypto.randomUUID();
    const r = await pool!.query(
      `INSERT INTO formation_categories (id, slug, name_fr, name_ar, sort_order)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [id, slug, nameFr, nameAr, sortOrder]
    );
    await logAdminActivity(req.adminUser || 'admin', 'create_formation_category', 'category', id, `Created category: ${nameFr}`);
    res.status(201).json({
      success: true,
      category: {
        id: r.rows[0].id,
        slug: r.rows[0].slug,
        nameFr: r.rows[0].name_fr,
        nameAr: r.rows[0].name_ar,
        sortOrder: Number(r.rows[0].sort_order),
        formationCount: 0
      }
    });
  } catch (err: any) {
    if (err && err.code === '23505') {
      res.status(409).json({ error: 'Une catégorie avec cet identifiant existe déjà.' });
      return;
    }
    res.status(500).json({ error: 'Échec de la création de la catégorie' });
  }
});

app.patch('/api/admin/formation-categories/:id', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const targetId = str(req.params.id, 100);
  const nameFr = req.body?.nameFr !== undefined ? str(req.body.nameFr, 100) : null;
  const nameAr = req.body?.nameAr !== undefined ? str(req.body.nameAr, 100) : null;
  const sortOrder = req.body?.sortOrder !== undefined ? Math.round(Number(req.body.sortOrder) || 0) : null;

  try {
    const curRes = await pool!.query(`SELECT * FROM formation_categories WHERE id::text = $1 OR slug = $1`, [targetId]);
    if (!curRes.rows.length) {
      res.status(404).json({ error: 'Catégorie introuvable' });
      return;
    }
    const current = curRes.rows[0];

    const nameFrClean = nameFr !== null ? nameFr.trim() : null;
    if (nameFr !== null && !nameFrClean) {
      res.status(400).json({ error: 'Le nom en français est requis' });
      return;
    }

    const r = await pool!.query(
      `UPDATE formation_categories SET
        name_fr = COALESCE($1, name_fr),
        name_ar = COALESCE($2, name_ar),
        sort_order = COALESCE($3, sort_order),
        updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [nameFrClean, nameAr, sortOrder, current.id]
    );

    await logAdminActivity(req.adminUser || 'admin', 'update_formation_category', 'category', current.id, `Updated category: ${r.rows[0].name_fr}`);

    res.json({
      success: true,
      category: {
        id: r.rows[0].id,
        slug: r.rows[0].slug,
        nameFr: r.rows[0].name_fr,
        nameAr: r.rows[0].name_ar,
        sortOrder: Number(r.rows[0].sort_order)
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Échec de la modification de la catégorie' });
  }
});

app.post('/api/admin/formation-categories/reorder', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const orderedIds: string[] = Array.isArray(req.body?.orderedIds) ? req.body.orderedIds : [];
  if (!orderedIds.length) {
    res.status(400).json({ error: 'Liste d\'identifiants requise' });
    return;
  }
  try {
    for (let i = 0; i < orderedIds.length; i++) {
      const itm = str(orderedIds[i], 100);
      await pool!.query(
        `UPDATE formation_categories SET sort_order = $1, updated_at = NOW() WHERE id::text = $2 OR slug = $2`,
        [i + 1, itm]
      );
    }
    await logAdminActivity(req.adminUser || 'admin', 'reorder_formation_categories', 'category', '', `Reordered ${orderedIds.length} categories`);
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Échec de la réorganisation des catégories' });
  }
});

app.delete('/api/admin/formation-categories/:id', requireDb, requireAdmin, async (req: AdminAuthedRequest, res) => {
  const targetId = str(req.params.id, 100);
  const reassignTo = str(req.body?.reassignTo || req.query?.reassignTo, 80);
  try {
    const curRes = await pool!.query(`SELECT * FROM formation_categories WHERE id::text = $1 OR slug = $1`, [targetId]);
    if (!curRes.rows.length) {
      res.status(404).json({ error: 'Catégorie introuvable' });
      return;
    }
    const current = curRes.rows[0];

    const countRes = await pool!.query(`SELECT COUNT(*)::int AS count FROM formations WHERE category_slug = $1`, [current.slug]);
    const count = Number(countRes.rows[0]?.count || 0);
    if (count > 0) {
      if (reassignTo && reassignTo !== current.slug) {
        const destRes = await pool!.query(`SELECT slug FROM formation_categories WHERE slug = $1`, [reassignTo]);
        if (!destRes.rows.length) {
          res.status(400).json({ error: 'La catégorie de destination est introuvable.' });
          return;
        }
        await pool!.query(
          `UPDATE formations SET category_slug = $1, updated_at = NOW() WHERE category_slug = $2`,
          [reassignTo, current.slug]
        );
      } else {
        res.status(400).json({
          error: `Impossible de supprimer cette catégorie car elle contient ${count} formation(s) associée(s). Veuillez réassigner ou supprimer ces formations d'abord.`,
          formationCount: count
        });
        return;
      }
    }

    await pool!.query(`DELETE FROM formation_categories WHERE id = $1`, [current.id]);
    await logAdminActivity(req.adminUser || 'admin', 'delete_formation_category', 'category', current.id, `Deleted category: ${current.name_fr}`);

    res.json({ success: true, message: 'Catégorie supprimée avec succès' });
  } catch (err) {
    res.status(500).json({ error: 'Échec de la suppression de la catégorie' });
  }
});

/* Admin Formation Image Direct Upload (route-scoped larger JSON limit, safe raster formats only) */
app.post(
  '/api/admin/formations/upload-image',
  requireDb,
  requireAdmin,
  express.json({ limit: '12mb' }),
  async (req: AdminAuthedRequest, res) => {
    try {
      const dataUrl = req.body?.dataUrl || req.body?.image;
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
        res.status(400).json({ error: 'Format d\'image base64 requis (PNG, JPG, WEBP ou GIF)' });
        return;
      }
      const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i);
      if (!match) {
        res.status(400).json({ error: 'Format d\'image non autorisé (utilisez PNG, JPG, WEBP ou GIF)' });
        return;
      }
      const rawExt = match[1].toLowerCase();
      const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
      const mimeType = `image/${rawExt === 'jpg' ? 'jpeg' : rawExt}`;
      const buffer = Buffer.from(match[2], 'base64');
      if (!buffer.length) {
        res.status(400).json({ error: 'Fichier image vide' });
        return;
      }
      if (buffer.length > 8 * 1024 * 1024) {
        res.status(400).json({ error: 'Taille d\'image maximale : 8 Mo' });
        return;
      }
      if (isS3Configured()) {
        const mediaId = crypto.randomUUID();
        const storageKey = buildNeonObjectKey('cover', mediaId, `.${ext}`);
        const up = await neonPutObject(neonStorageCfg, storageKey, buffer, mimeType, 'public, max-age=31536000, immutable');
        if (!up.ok) {
          res.status(502).json({ error: `Échec de l'envoi vers Neon Object Storage (HTTP ${up.status})` });
          return;
        }
        const accessUrl = `/api/media/asset/${mediaId}`;
        await pool!.query(
          `INSERT INTO media_assets (id, kind, driver, storage_key, original_filename, mime_type, byte_size, is_public, public_url, created_by, entity_type)
           VALUES ($1,'cover','s3',$2,$3,$4,$5,TRUE,$6,$7,'formation')`,
          [mediaId, storageKey, `formation_${mediaId.slice(0, 8)}.${ext}`, mimeType, buffer.length, accessUrl, req.adminUser || 'admin']
        );
        await logAdminActivity(req.adminUser || 'admin', 'upload_formation_image', 'formation', mediaId, `Uploaded to Neon Object Storage: ${storageKey}`);
        res.json({ success: true, mediaId, url: accessUrl, driver: 's3' });
        return;
      }
      const mediaId = crypto.randomUUID();
      const filename = `formation_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
      const filePath = path.join(PUBLIC_COVERS_DIR, filename);
      fs.writeFileSync(filePath, buffer);
      const localUrl = `/uploads/covers/${filename}`;
      await pool!.query(
        `INSERT INTO media_assets (id, kind, driver, storage_key, original_filename, mime_type, byte_size, is_public, public_url, created_by, entity_type)
         VALUES ($1,'cover','local_public',$2,$3,$4,$5,TRUE,$6,$7,'formation')`,
        [mediaId, filename, filename, mimeType, buffer.length, localUrl, req.adminUser || 'admin']
      ).catch(() => {});
      await logAdminActivity(req.adminUser || 'admin', 'upload_formation_image', 'formation', mediaId, `Uploaded image (local dev): ${filename}`);
      res.json({
        success: true,
        mediaId,
        url: localUrl,
        driver: 'local_public',
        missingEnvVars: getMissingNeonStorageVars()
      });
    } catch (err) {
      console.error('Image upload failed:', err);
      res.status(500).json({ error: 'Échec de l\'enregistrement de l\'image' });
    }
  }
);

/* ----------------------------------------------------------------------------
   Frontend Serving (Vite Middleware in Dev, Static dist/ in Production)
   ---------------------------------------------------------------------------- */
async function startServer() {
  await initDatabase();

  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: null
      },
      appType: 'custom'
    });
    app.use(vite.middlewares);
    app.get('*', (req, res, next) => {
      if (path.extname(req.path)) return next();
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.resolve(__dirname, 'index.html'));
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Rochd Pro server running on http://0.0.0.0:${PORT} (dbConfigured=${Boolean(pool)}, dbReady=${dbReady}, resendConfigured=${Boolean(RESEND_API_KEY)})`);
  });
}

startServer().catch(err => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
