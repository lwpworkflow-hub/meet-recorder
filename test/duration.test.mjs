import { fixWebmDuration } from '../lib/webm-duration.js';

/* ---- tiny EBML writer, just enough to fake MediaRecorder output ---- */

function sizeVint(n) {
  if (n < 0x7f) return [0x80 | n];
  if (n < 0x3ffe) return [0x40 | (n >> 8), n & 0xff];
  if (n < 0x1ffffe) return [0x20 | (n >> 16), (n >> 8) & 0xff, n & 0xff];
  return [0x10 | (n >> 24), (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}
function elem(id, payload) {
  return [...id, ...sizeVint(payload.length), ...payload];
}
function uintPayload(n, width) {
  const out = [];
  for (let i = width - 1; i >= 0; i--) out.push((n >> (i * 8)) & 0xff);
  return out;
}
function f64(n) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, n, false);
  return [...b];
}

const ID_EBML = [0x1a, 0x45, 0xdf, 0xa3];
const ID_SEGMENT = [0x18, 0x53, 0x80, 0x67];
const ID_INFO = [0x15, 0x49, 0xa9, 0x66];
const ID_TIMESCALE = [0x2a, 0xd7, 0xb1];
const ID_DURATION = [0x44, 0x89];
const ID_CLUSTER = [0x1f, 0x43, 0xb6, 0x75];
const ID_MUXAPP = [0x4d, 0x80];

function build({ unknownSegmentSize = true, withDuration = false, timescale = 1_000_000, clusterBytes = 4096 } = {}) {
  const header = elem(ID_EBML, [...elem([0x42, 0x86], uintPayload(1, 1))]);

  const infoChildren = [
    ...elem(ID_TIMESCALE, uintPayload(timescale, 3)),
    ...elem(ID_MUXAPP, [...new TextEncoder().encode('Chrome')])
  ];
  if (withDuration) infoChildren.push(...elem(ID_DURATION, f64(1)));
  const info = elem(ID_INFO, infoChildren);

  const cluster = elem(ID_CLUSTER, Array.from({ length: clusterBytes }, (_, i) => i % 251));
  const segPayload = [...info, ...cluster];

  const segHeader = unknownSegmentSize
    ? [...ID_SEGMENT, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]
    : [...ID_SEGMENT, ...sizeVint(segPayload.length)];

  const clusterPayload = cluster.slice(cluster.length - clusterBytes);
  return { bytes: new Uint8Array([...header, ...segHeader, ...segPayload]), cluster: new Uint8Array(clusterPayload) };
}

/* ---- reader used only by the test, to verify what we wrote ---- */

function vintLength(b) { for (let i = 0; i < 8; i++) if (b & (0x80 >> i)) return i + 1; throw new Error('bad vint'); }
function readSize(buf, pos) {
  const len = vintLength(buf[pos]);
  const mask = 0xff >> len;
  let v = buf[pos] & mask, unknown = v === mask;
  for (let i = 1; i < len; i++) { v = v * 256 + buf[pos + i]; if (buf[pos + i] !== 0xff) unknown = false; }
  return { value: v, len, unknown };
}
function find(buf, start, end, id) {
  let pos = start;
  while (pos < end - 1) {
    const il = vintLength(buf[pos]);
    const s = readSize(buf, pos + il);
    const cs = pos + il + s.len;
    const ce = s.unknown ? end : Math.min(end, cs + s.value);
    let match = il === id.length;
    for (let i = 0; match && i < id.length; i++) if (buf[pos + i] !== id[i]) match = false;
    if (match) return { contentStart: cs, contentEnd: ce, unknown: s.unknown };
    if (ce <= pos) return null;
    pos = ce;
  }
  return null;
}
function readDuration(buf) {
  const seg = find(buf, 0, buf.length, ID_SEGMENT);
  if (!seg) return null;
  const info = find(buf, seg.contentStart, seg.contentEnd, ID_INFO);
  if (!info) return null;
  const dur = find(buf, info.contentStart, info.contentEnd, ID_DURATION);
  if (!dur) return null;
  const w = dur.contentEnd - dur.contentStart;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return w === 8 ? dv.getFloat64(dur.contentStart, false) : dv.getFloat32(dur.contentStart, false);
}
function findCluster(buf) {
  const seg = find(buf, 0, buf.length, ID_SEGMENT);
  const c = find(buf, seg.contentStart, seg.contentEnd, ID_CLUSTER);
  return buf.subarray(c.contentStart, c.contentEnd);
}

/* ------------------------------ cases ------------------------------ */

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  pass  ${name}`);
  else { console.log(`  FAIL  ${name} ${detail}`); failures++; }
}

async function run(name, opts, durationMs, expect) {
  console.log(`\n${name}`);
  const { bytes, cluster } = build(opts);
  const out = new Uint8Array(await (await fixWebmDuration(new Blob([bytes], { type: 'video/webm' }), durationMs)).arrayBuffer());
  const got = readDuration(out);
  check('duration written', got !== null && Math.abs(got - expect) < 0.001, `got ${got}, expected ${expect}`);

  const clusterAfter = findCluster(out);
  const same = clusterAfter.length === cluster.length &&
    Buffer.compare(Buffer.from(clusterAfter), Buffer.from(cluster)) === 0;
  check('cluster payload byte-identical', same, `${clusterAfter.length} vs ${cluster.length}`);
  check('file grew or stayed equal', out.length >= bytes.length);
}

await run('Chrome-style: unknown segment size, no Duration', {}, 125_500, 125_500);
await run('Duration already present (in-place overwrite)', { withDuration: true }, 61_000, 61_000);
await run('Known segment size (must be rewritten)', { unknownSegmentSize: false }, 3_600_000, 3_600_000);
await run('Non-default timecode scale (100us units)', { timescale: 100_000 }, 90_000, 900_000);
await run('Large file, 2MB of clusters', { clusterBytes: 2 * 1024 * 1024 }, 7_200_000, 7_200_000);

console.log('\nrobustness');
const junk = new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'video/webm' });
const jr = await fixWebmDuration(junk, 1000);
check('garbage input returns original untouched', (await jr.arrayBuffer()).byteLength === 5);
const noDur = await fixWebmDuration(new Blob([build().bytes], { type: 'video/webm' }), 0);
check('zero duration is a no-op', (await noDur.arrayBuffer()).byteLength === build().bytes.length);

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
