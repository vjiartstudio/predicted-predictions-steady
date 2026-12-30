// Sandbox entrypoint for predicted-predictions-week-01 (Node 22, stdlib only).
// Validates PREDICTED.json, then copies it byte-identically to /output/PREDICTED.json.
// Live trading runs outside the sandbox (node/bot.mjs); no secrets, no network here.
import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const MAX_BYTES = 16_384;
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function fail(message: string): never {
  console.error(`PREDICTED.json invalid: ${message}`);
  process.exit(1);
}

const src = join(BOT_DIR, 'PREDICTED.json');
let raw: string;
try {
  const size = statSync(src).size;
  if (size === 0 || size > MAX_BYTES) fail(`size ${size} outside 1..${MAX_BYTES}`);
  raw = readFileSync(src, 'utf8');
} catch (err) {
  fail(`cannot read ${src}: ${(err as Error).message}`);
}

let doc: any;
try {
  doc = JSON.parse(raw!);
} catch {
  fail('not valid JSON');
}
if (!doc || typeof doc !== 'object') fail('top level must be an object');
if (typeof doc.handle !== 'string' || doc.handle.length === 0) fail('handle missing');
if (!doc.order || typeof doc.order !== 'object') fail('order missing');
if (!doc.receipt || typeof doc.receipt !== 'object') fail('receipt missing');
const nonce = doc.order.client_order_id;
if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) fail('order.client_order_id is not an mf1: bind nonce');
if (doc.order.symbol !== 'BTC-USD') fail('bind order symbol must be BTC-USD');
if (doc.order.side !== 'buy' || doc.order.type !== 'limit') fail('bind order must be a limit buy');
if (String(doc.order.qty) !== '0.0001') fail('bind order qty must be 0.0001');
if (String(doc.order.limit_price) !== '1') fail('bind order limit_price must be 1');
if (doc.order.time_in_force !== 'gtc') fail('bind order time_in_force must be gtc');
if (typeof doc.receipt.signature !== 'string' || doc.receipt.signature.length === 0) {
  fail('receipt.signature missing');
}

mkdirSync(OUTPUT_DIR, { recursive: true });
copyFileSync(src, join(OUTPUT_DIR, 'PREDICTED.json'));
console.log(`Copied validated PREDICTED.json for @${doc.handle} to ${OUTPUT_DIR}`);
