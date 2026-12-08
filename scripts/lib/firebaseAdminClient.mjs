import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Resolves firebase-admin via standard package resolution (root first, then functions/).
 */
export function loadFirebaseAdmin() {
  const require = createRequire(import.meta.url);
  try {
    return require('firebase-admin');
  } catch {
    const functionsDir = path.join(PROJECT_ROOT, 'functions');
    const resolved = require.resolve('firebase-admin', { paths: [functionsDir] });
    return require(resolved);
  }
}

function readServiceAccountFromEnvFile() {
  const envPath = path.join(PROJECT_ROOT, '.env.local');
  if (!fs.existsSync(envPath)) return null;
  const match = fs.readFileSync(envPath, 'utf8').match(/^FIREBASE_SERVICE_ACCOUNT=(.*)$/m);
  if (!match) return null;
  let raw = match[1].trim();
  if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) {
    raw = raw.slice(1, -1);
  }
  return JSON.parse(raw.replace(/\\n/g, '\n'));
}

function loadServiceAccount() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  }
  const candidateFiles = ['serviceAccountKey.json', 'service-account.json'];
  for (const fileName of candidateFiles) {
    const fullPath = path.join(PROJECT_ROOT, fileName);
    if (fs.existsSync(fullPath)) {
      return JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    }
  }
  const fromEnvFile = readServiceAccountFromEnvFile();
  if (fromEnvFile) return fromEnvFile;

  throw new Error(
    'Missing Firebase Admin credentials. Set FIREBASE_SERVICE_ACCOUNT or place serviceAccountKey.json in the project root.'
  );
}

/**
 * Initializes Firebase Admin SDK once for local CLI maintenance scripts.
 */
export function initFirebaseAdmin(options = {}) {
  const admin = loadFirebaseAdmin();
  if (!admin.apps.length) {
    const serviceAccount = loadServiceAccount();
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      ...(options.storageBucket ? { storageBucket: options.storageBucket } : {})
    });
  }
  return {
    admin,
    db: admin.firestore(),
    storage: admin.storage()
  };
}
