import crypto from 'node:crypto';

const VERSION = 'v1';
const IV_BYTES = 12;
const KEY_BYTES = 32;

export function parseMasterKey(rawKey) {
  if (!rawKey || typeof rawKey !== 'string') {
    throw new Error('MASTER_KEY is required (set a 32-byte hex or base64 key in .env)');
  }
  const trimmed = rawKey.trim();

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  const b64 = Buffer.from(trimmed, 'base64');
  if (b64.length === KEY_BYTES && b64.toString('base64').replace(/=+$/, '') === trimmed.replace(/=+$/, '')) {
    return b64;
  }

  throw new Error('MASTER_KEY must be a 32-byte key encoded as 64 hex chars or base64');
}

export function encrypt(plaintext, rawKey) {
  const key = Buffer.isBuffer(rawKey) ? rawKey : parseMasterKey(rawKey);
  if (key.length !== KEY_BYTES) {
    throw new Error('Encryption key must be 32 bytes');
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(String(plaintext), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${VERSION}:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decrypt(payload, rawKey) {
  if (!payload || typeof payload !== 'string') {
    throw new Error('Encrypted payload must be a non-empty string');
  }
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('Invalid encrypted payload format');
  }

  const key = Buffer.isBuffer(rawKey) ? rawKey : parseMasterKey(rawKey);
  if (key.length !== KEY_BYTES) {
    throw new Error('Decryption key must be 32 bytes');
  }

  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export function encryptJson(obj, rawKey) {
  return encrypt(JSON.stringify(obj), rawKey);
}

export function decryptJson(payload, rawKey) {
  return JSON.parse(decrypt(payload, rawKey));
}
