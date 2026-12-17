import test from 'node:test';
import assert from 'node:assert/strict';
import { runRangeDownload } from '../src/offscreen/range-engine.js';

const payload = Buffer.from('abcdefgh');
const baseTask = { id: 'a', url: 'https://example.test/file.bin', filename: 'file.bin', opfsFileName: 'a.bin', chunkSize: 4, concurrency: 2 };
const baseHeaders = { 'content-type': 'application/octet-stream', etag: '"file-v1"' };
const make206 = (body, range, extra = {}) => new Response(body, { status: 206, headers: { ...baseHeaders, 'content-range': range, ...extra } });

async function withDownload(t, route, options = {}) {
  let bytes = Buffer.from(options.existing || '');
  const seen = [];
  const metadata = [];
  let closed = 0;
  t.mock.method(globalThis, 'fetch', async (_url, {headers}) => {
    seen.push(headers.Range ?? null);
    return route(headers.Range);
  });
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => ({getFileHandle: async () => ({
      createSyncAccessHandle: async () => ({
        getSize: () => bytes.length,
        truncate: (size) => { const b = Buffer.alloc(size); bytes.copy(b); bytes = b; },
        write: (data, {at}) => {
          if (bytes.length < at + data.length) bytes = Buffer.concat([bytes, Buffer.alloc(at + data.length - bytes.length)]);
          Buffer.from(data).copy(bytes, at); return data.length;
        },
        flush: () => {},
        close: () => { closed++; },
      }),
    })}) },
  });
  try {
    const task = { ...baseTask, ...options.task };
    const run = runRangeDownload(task, { onResolvedMeta: m => metadata.push(m), onProgress() {} });
    if (options.error) await assert.rejects(run, options.error);
    else await run;
    return { bytes, seen, metadata, closed };
  } finally {
    delete navigator.storage;
  }
}

function server(range) {
  if (range === 'bytes=0-0') return make206(payload.subarray(0, 1), 'bytes 0-0/8');
  const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
  return make206(payload.subarray(start, end + 1), 'bytes ' + start + '-' + end + '/8');
}

test('plain HTTP 200 reuses the open response and truncates a stale staging file', async (t) => {
  const result = await withDownload(t, () => new Response(payload, { headers: { ...baseHeaders, 'content-length': '8' } }), {existing:'obsolete bytes'});
  assert.deepEqual(result.bytes, payload);
  assert.deepEqual(result.seen, ['bytes=0-0']);
  assert.equal(result.metadata[0].singleStream, true);
  assert.equal(result.metadata[0].resetChunks, true);
  assert.equal(result.closed, 1);
});

test('valid ranged responses reconstruct bytes correctly', async (t) => {
  const result = await withDownload(t, server);
  assert.deepEqual(result.bytes, payload);
  assert.equal(result.closed, 1);
});

test('resuming skips an existing verified chunk', async (t) => {
  const result = await withDownload(t, server, {existing:'abcd',task:{completedChunks:[0],totalSize:8,etag:'"file-v1"'}});
  assert.deepEqual(result.bytes, payload);
  assert.deepEqual(result.seen, ['bytes=0-0','bytes=4-7']);
});

test('wrong range does not write to staging', async (t) => {
  const result = await withDownload(t, range => range === 'bytes=0-0' ? server(range) : make206(payload, 'bytes 1-7/8'),
    {task:{concurrency:1}, error:/RANGE_RESPONSE_MISMATCH/});
  assert.equal(result.bytes.length, 0);
});

test('too-long response does not write past a chunk', async (t) => {
  const result = await withDownload(t, range => range === 'bytes=0-0' ? server(range) : make206(payload, 'bytes 0-3/8'),
    {task:{concurrency:1,effectiveConcurrency:1,completedChunks:[1]}, existing:'0000efgh', error:/RANGE_BODY_TOO_LONG/});
  assert.equal(result.bytes.toString(), '0000efgh');
});

test('expired URL produces a pause signal without writing', async (t) => {
  const result = await withDownload(t, () => new Response(null,{status:403}),{error:{name:'TokenExpiredError'}});
  assert.equal(result.bytes.length, 0);
});
