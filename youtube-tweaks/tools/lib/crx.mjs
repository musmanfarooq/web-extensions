// CRX3 packer: wraps a ZIP in Chrome's signed CRX3 container using an RSA key.
// Format: "Cr24" | version=3 | header length | CrxFileHeader (protobuf) | zip
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

function varint(n) {
  const bytes = [];
  while (n > 0x7f) {
    bytes.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  bytes.push(n);
  return Buffer.from(bytes);
}

// Protobuf length-delimited field (wire type 2).
function field(number, payload) {
  return Buffer.concat([varint(number * 8 + 2), varint(payload.length), payload]);
}

function uint32le(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

/** Load the signing key, creating one on first use. Keep this file: it fixes the extension ID. */
export function loadOrCreateKey(pemPath) {
  if (!existsSync(pemPath)) {
    mkdirSync(dirname(pemPath), { recursive: true });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(pemPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  }
  return createPrivateKey(readFileSync(pemPath));
}

/** Chrome extension ID: first 16 bytes of sha256(public key), hex digits mapped to a–p. */
export function extensionId(privateKey) {
  const der = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const hex = createHash('sha256').update(der).digest('hex').slice(0, 32);
  return [...hex].map((ch) => String.fromCharCode(97 + parseInt(ch, 16))).join('');
}

export function createCrx(zip, privateKey) {
  const publicDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const crxId = createHash('sha256').update(publicDer).digest().subarray(0, 16);

  const signedHeaderData = field(1, crxId); // SignedData { bytes crx_id = 1; }
  const signedPayload = Buffer.concat([
    Buffer.from('CRX3 SignedData\x00', 'binary'),
    uint32le(signedHeaderData.length),
    signedHeaderData,
    zip
  ]);
  const signature = sign('sha256', signedPayload, privateKey); // RSA PKCS#1 v1.5

  const proof = Buffer.concat([field(1, publicDer), field(2, signature)]); // AsymmetricKeyProof
  const header = Buffer.concat([
    field(2, proof),                  // sha256_with_rsa
    field(10000, signedHeaderData)    // signed_header_data
  ]);

  return Buffer.concat([Buffer.from('Cr24'), uint32le(3), uint32le(header.length), header, zip]);
}
