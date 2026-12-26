const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const indexSrc = path.join(rootDir, 'index.html');
const indexDest = path.join(publicDir, 'index.html');
const imagesSrc = path.join(rootDir, 'images');
const imagesDest = path.join(publicDir, 'images');

function escapeHtmlAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getValidatedBackendOrigin() {
  const raw = (process.env.BACKEND_URL || process.env.SOCKET_SERVER_URL || '').trim();
  if (!raw) return '';

  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`BACKEND_URL must use http:// or https:// (received ${parsed.protocol})`);
  }
  return parsed.origin;
}

fs.rmSync(publicDir, { recursive: true, force: true });
fs.mkdirSync(publicDir, { recursive: true });

let html = fs.readFileSync(indexSrc, 'utf8');
const backendOrigin = getValidatedBackendOrigin();
if (backendOrigin) {
  const metaPattern = /<meta\s+name="socket-server-url"\s+content="[^"]*"\s*>/;
  if (!metaPattern.test(html)) {
    throw new Error('Could not find <meta name="socket-server-url"> placeholder in index.html');
  }
  html = html.replace(
    metaPattern,
    `<meta name="socket-server-url" content="${escapeHtmlAttr(backendOrigin)}">`
  );
  console.log(`Configured socket-server-url: ${backendOrigin}`);
} else {
  console.log('No BACKEND_URL set; building in static preview mode.');
}

fs.writeFileSync(indexDest, html, 'utf8');
fs.cpSync(imagesSrc, imagesDest, { recursive: true });

console.log('Static bundle created in public/ (index.html + images/).');
