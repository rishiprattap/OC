/**
 * Offstage Creators — Persistent Media & Payment Proof Storage Service
 *
 * Supports:
 * 1. Vercel Blob (when BLOB_READ_WRITE_TOKEN is configured) — private access for screenshots, public for event QR
 * 2. Cloudinary (when CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET are configured)
 * 3. Local private disk (storage/private-proofs/) in non-serverless dev/test environments
 * 4. PostgreSQL BYTEA table (ticket_media_files) fallback on Vercel if external blob storage is not yet configured
 *
 * Payment screenshots are NEVER written to public/ or static /uploads/ directories
 * and are NEVER stored as large base64 strings inside ticket_bookings records.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool, ensureSchema } = require('../db');

const isVercel = Boolean(process.env.VERCEL || process.env.NOW_REGION);
const PRIVATE_PROOFS_DIR = path.join(__dirname, '..', '..', 'storage', 'private-proofs');
const PUBLIC_ASSETS_DIR = path.join(__dirname, '..', '..', 'uploads', 'event-assets');

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const ALLOWED_PROOF_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf']);
const MAX_PROOF_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * Inspect file magic bytes to ensure uploaded buffer is genuinely JPEG, PNG, or WebP.
 */
function detectImageSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  // WebP: "RIFF" .... "WEBP"
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

/**
 * Inspect file magic bytes for payment proof uploads (JPG, JPEG, PNG, WebP, or PDF).
 */
function detectProofSignature(buffer) {
  const imgSig = detectImageSignature(buffer);
  if (imgSig) return imgSig;
  if (Buffer.isBuffer(buffer) && buffer.length >= 5 && buffer.slice(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  return null;
}

function validateImageUpload(file) {
  if (!file || !file.buffer || file.buffer.length === 0) {
    return { valid: false, error: 'Image file is required.' };
  }
  if (file.size > MAX_PROOF_BYTES || file.buffer.length > MAX_PROOF_BYTES) {
    return { valid: false, error: 'Image file size exceeds 5 MB limit.' };
  }
  const declaredMime = String(file.mimetype || '').toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(declaredMime)) {
    return { valid: false, error: 'Invalid file type. Only JPG, JPEG, PNG, and WebP images are allowed.' };
  }
  const sigMime = detectImageSignature(file.buffer);
  if (!sigMime) {
    return { valid: false, error: 'Uploaded file is not a valid JPG, PNG, or WebP image.' };
  }
  const ext = sigMime === 'image/png' ? '.png' : (sigMime === 'image/webp' ? '.webp' : '.jpg');
  return { valid: true, mimeType: sigMime, ext };
}

function validateProofUpload(file) {
  if (!file || !file.buffer || file.buffer.length === 0) {
    return { valid: false, error: 'Payment screenshot file is required.' };
  }
  if (file.size > MAX_PROOF_BYTES || file.buffer.length > MAX_PROOF_BYTES) {
    return { valid: false, error: 'Payment proof file size exceeds 5 MB limit.' };
  }
  const declaredMime = String(file.mimetype || '').toLowerCase();
  if (!ALLOWED_PROOF_MIMES.has(declaredMime)) {
    return { valid: false, error: 'Invalid file type. Only JPG, JPEG, PNG, WebP, and PDF files are allowed.' };
  }
  const sigMime = detectProofSignature(file.buffer);
  if (!sigMime) {
    return { valid: false, error: 'Uploaded file is not a valid JPG, PNG, WebP image or PDF document.' };
  }
  const ext = sigMime === 'application/pdf'
    ? '.pdf'
    : (sigMime === 'image/png' ? '.png' : (sigMime === 'image/webp' ? '.webp' : '.jpg'));
  return { valid: true, mimeType: sigMime, ext };
}

function getVercelBlobConfig() {
  const token = (process.env.BLOB_READ_WRITE_TOKEN || '').trim();
  if (!token) return null;
  // Token format: vercel_blob_rw_<storeId>_<secret>
  const parts = token.split('_');
  const storeId = parts.length >= 4 ? parts[3] : '';
  const accessMode = (process.env.VERCEL_BLOB_ACCESS || 'private').trim().toLowerCase() === 'public' ? 'public' : 'private';
  return { token, storeId, accessMode };
}

function getCloudinaryConfig() {
  const cloudName = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const apiKey = (process.env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = (process.env.CLOUDINARY_API_SECRET || '').trim();
  if (!cloudName || !apiKey || !apiSecret) return null;
  return { cloudName, apiKey, apiSecret };
}

async function uploadToVercelBlob({ buffer, objectPath, mimeType, isPublic = false }) {
  const cfg = getVercelBlobConfig();
  if (!cfg) return null;

  const usePrivate = !isPublic && cfg.accessMode === 'private' && cfg.storeId;
  const endpoint = usePrivate
    ? `https://${cfg.storeId}.private.blob.vercel-storage.com/${objectPath}`
    : `https://blob.vercel-storage.com/${objectPath}`;

  const res = await fetch(endpoint, {
    method: 'PUT',
    headers: {
      'Authorization': `Bearer ${cfg.token}`,
      'Content-Type': mimeType,
      'x-api-version': '7',
      'x-add-random-suffix': '1'
    },
    body: buffer
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Vercel Blob upload failed (${res.status}): ${errText}`);
  }
  const data = await res.json();
  return {
    url: data.url,
    pathname: data.pathname || objectPath,
    isPrivate: usePrivate
  };
}

async function uploadToCloudinary({ buffer, folder, publicId, mimeType, isPublic = false }) {
  const cfg = getCloudinaryConfig();
  if (!cfg) return null;

  const timestamp = Math.floor(Date.now() / 1000);
  const uploadType = isPublic ? 'upload' : 'authenticated';
  const paramsToSign = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}&type=${uploadType}${cfg.apiSecret}`;
  const signature = crypto.createHash('sha1').update(paramsToSign).digest('hex');

  const form = new FormData();
  const blob = new Blob([buffer], { type: mimeType });
  form.append('file', blob, `${publicId}`);
  form.append('api_key', cfg.apiKey);
  form.append('timestamp', String(timestamp));
  form.append('folder', folder);
  form.append('public_id', publicId);
  form.append('type', uploadType);
  form.append('signature', signature);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${cfg.cloudName}/auto/upload`, {
    method: 'POST',
    body: form
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Cloudinary upload failed (${res.status}): ${txt}`);
  }
  const data = await res.json();
  return {
    secureUrl: data.secure_url,
    publicId: data.public_id,
    version: data.version,
    type: uploadType
  };
}

/**
 * Store a customer payment screenshot in secure private persistent storage.
 * Returns { ref, mimeType, originalName, size }.
 */
async function savePrivatePaymentProof(file, contextKey = 'booking') {
  const check = validateProofUpload(file);
  if (!check.valid) {
    const err = new Error(check.error);
    err.status = 400;
    throw err;
  }

  const safePrefix = String(contextKey || 'proof').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'proof';
  const uniqueName = `${safePrefix}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}${check.ext}`;

  // 1. Vercel Blob (preferred on Vercel)
  if (getVercelBlobConfig()) {
    const uploaded = await uploadToVercelBlob({
      buffer: file.buffer,
      objectPath: `private-ticket-proofs/${uniqueName}`,
      mimeType: check.mimeType,
      isPublic: false
    });
    return {
      ref: `vblob:${uploaded.url}`,
      mimeType: check.mimeType,
      originalName: file.originalname || uniqueName,
      size: file.buffer.length
    };
  }

  // 2. Cloudinary authenticated upload (alternative cloud storage)
  if (getCloudinaryConfig()) {
    const baseId = uniqueName.replace(/\.[^.]+$/, '');
    const uploaded = await uploadToCloudinary({
      buffer: file.buffer,
      folder: 'offstage-private-proofs',
      publicId: baseId,
      mimeType: check.mimeType,
      isPublic: false
    });
    return {
      ref: `cloudinary:${uploaded.secureUrl}`,
      mimeType: check.mimeType,
      originalName: file.originalname || uniqueName,
      size: file.buffer.length
    };
  }

  // 3. Local private filesystem (dev & test environments — NOT in public/ or /uploads/)
  if (!isVercel) {
    if (!fs.existsSync(PRIVATE_PROOFS_DIR)) {
      fs.mkdirSync(PRIVATE_PROOFS_DIR, { recursive: true });
    }
    const targetPath = path.join(PRIVATE_PROOFS_DIR, uniqueName);
    fs.writeFileSync(targetPath, file.buffer);
    return {
      ref: `local:${uniqueName}`,
      mimeType: check.mimeType,
      originalName: file.originalname || uniqueName,
      size: file.buffer.length
    };
  }

  // 4. Vercel PostgreSQL BYTEA binary fallback (only if neither Vercel Blob nor Cloudinary is configured)
  await ensureSchema();
  if (pool) {
    const storageKey = `proof_${uniqueName}`;
    await pool.query(
      `INSERT INTO ticket_media_files (storage_key, is_public, mime_type, original_name, size_bytes, data, created_at)
       VALUES ($1, 0, $2, $3, $4, $5, $6)`,
      [storageKey, check.mimeType, file.originalname || uniqueName, file.buffer.length, file.buffer, new Date().toISOString()]
    );
    return {
      ref: `pgmedia:${storageKey}`,
      mimeType: check.mimeType,
      originalName: file.originalname || uniqueName,
      size: file.buffer.length
    };
  }

  throw new Error('No persistent storage provider configured for production uploads.');
}

/**
 * Store a public event asset (e.g. event-specific payment QR image).
 * Returns a persistent URL reachable by booking customers.
 */
async function savePublicEventQr(file, eventSlug = 'event') {
  const check = validateImageUpload(file);
  if (!check.valid) {
    const err = new Error(check.error);
    err.status = 400;
    throw err;
  }

  const safeSlug = String(eventSlug || 'event').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'event';
  const uniqueName = `ticket-qr-${safeSlug}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${check.ext}`;

  if (getVercelBlobConfig()) {
    const uploaded = await uploadToVercelBlob({
      buffer: file.buffer,
      objectPath: `event-ticket-qrs/${uniqueName}`,
      mimeType: check.mimeType,
      isPublic: true
    });
    return { url: uploaded.url, mimeType: check.mimeType, size: file.buffer.length, filename: uniqueName };
  }

  if (getCloudinaryConfig()) {
    const baseId = uniqueName.replace(/\.[^.]+$/, '');
    const uploaded = await uploadToCloudinary({
      buffer: file.buffer,
      folder: 'offstage-event-qrs',
      publicId: baseId,
      mimeType: check.mimeType,
      isPublic: true
    });
    return { url: uploaded.secureUrl, mimeType: check.mimeType, size: file.buffer.length, filename: uniqueName };
  }

  if (!isVercel) {
    if (!fs.existsSync(PUBLIC_ASSETS_DIR)) {
      fs.mkdirSync(PUBLIC_ASSETS_DIR, { recursive: true });
    }
    fs.writeFileSync(path.join(PUBLIC_ASSETS_DIR, uniqueName), file.buffer);
    return { url: `/uploads/event-assets/${uniqueName}`, mimeType: check.mimeType, size: file.buffer.length, filename: uniqueName };
  }

  await ensureSchema();
  if (pool) {
    const storageKey = `qr_${uniqueName}`;
    await pool.query(
      `INSERT INTO ticket_media_files (storage_key, is_public, mime_type, original_name, size_bytes, data, created_at)
       VALUES ($1, 1, $2, $3, $4, $5, $6)`,
      [storageKey, check.mimeType, file.originalname || uniqueName, file.buffer.length, file.buffer, new Date().toISOString()]
    );
    return { url: `/api/tickets/assets/${encodeURIComponent(storageKey)}`, mimeType: check.mimeType, size: file.buffer.length, filename: uniqueName };
  }

  throw new Error('No persistent storage provider configured for QR upload.');
}

/**
 * Retrieve a private payment screenshot buffer + MIME type for admin-authenticated viewing.
 */
async function readPrivatePaymentProof(ref, fallbackMime = 'image/jpeg') {
  if (!ref || typeof ref !== 'string') return null;

  if (ref.startsWith('local:')) {
    const fileName = path.basename(ref.slice('local:'.length));
    const filePath = path.join(PRIVATE_PROOFS_DIR, fileName);
    if (!fs.existsSync(filePath)) return null;
    return {
      buffer: fs.readFileSync(filePath),
      mimeType: fallbackMime || 'image/jpeg'
    };
  }

  if (ref.startsWith('vblob:')) {
    const url = ref.slice('vblob:'.length);
    const cfg = getVercelBlobConfig();
    const headers = cfg ? { Authorization: `Bearer ${cfg.token}` } : {};
    const res = await fetch(url, { headers });
    if (!res.ok) return null;
    const arrBuf = await res.arrayBuffer();
    return {
      buffer: Buffer.from(arrBuf),
      mimeType: res.headers.get('content-type') || fallbackMime || 'image/jpeg'
    };
  }

  if (ref.startsWith('cloudinary:')) {
    const url = ref.slice('cloudinary:'.length);
    const res = await fetch(url);
    if (!res.ok) return null;
    const arrBuf = await res.arrayBuffer();
    return {
      buffer: Buffer.from(arrBuf),
      mimeType: res.headers.get('content-type') || fallbackMime || 'image/jpeg'
    };
  }

  if (ref.startsWith('pgmedia:')) {
    const key = ref.slice('pgmedia:'.length);
    if (!pool) return null;
    const r = await pool.query(`SELECT mime_type, data FROM ticket_media_files WHERE storage_key = $1 LIMIT 1`, [key]);
    if (!r.rows[0]) return null;
    return {
      buffer: r.rows[0].data,
      mimeType: r.rows[0].mime_type || fallbackMime || 'image/jpeg'
    };
  }

  return null;
}

async function readPublicAsset(storageKey) {
  if (!pool || !storageKey) return null;
  await ensureSchema();
  const r = await pool.query(
    `SELECT mime_type, data FROM ticket_media_files WHERE storage_key = $1 AND is_public = 1 LIMIT 1`,
    [String(storageKey)]
  );
  if (!r.rows[0]) return null;
  return {
    buffer: r.rows[0].data,
    mimeType: r.rows[0].mime_type || 'image/png'
  };
}

module.exports = {
  MAX_PROOF_BYTES,
  ALLOWED_IMAGE_MIMES,
  ALLOWED_PROOF_MIMES,
  detectImageSignature,
  detectProofSignature,
  validateImageUpload,
  validateProofUpload,
  savePrivatePaymentProof,
  savePublicEventQr,
  readPrivatePaymentProof,
  readPublicAsset
};
