import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { Writable } from 'node:stream';
import handler from '../../api/[...path].js';
import { onRequest } from '../../functions/api/[[catchall]].js';
import { fetchStreamChunked } from '../../src/js/muxer.js';
import { ApiClient } from '../../src/js/api.js';

// This suite exercises the built-in Vercel routes, independent of local deployment settings.
delete process.env.BACKEND_URL;

function mockSource(t, fetch) {
  t.mock.method(globalThis, 'fetch', fetch);
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
}

async function requestApi(path, { body, headers = {} } = {}) {
  const chunks = [];
  const response = new Writable({
    write(chunk, encoding, done) { chunks.push(chunk); done(); },
  });
  response.headers = new Headers();
  response.setHeader = (name, header) => response.headers.set(name, header);
  response.status = code => { response.statusCode = code; return response; };
  response.json = payload => { response.payload = payload; response.end(); };
  response.send = bytes => response.end(bytes);
  const req = { url: path, method: body ? 'POST' : 'GET', headers, body };
  await handler(req, response);
  response.bytes = Buffer.concat(chunks);
  return response;
}

test('Open Graph pages resolve relative media, decode entities and serve a byte range', async t => {
  const url = 'https://example.org/articles/post';
  mockSource(t, async (address, options) => {
    if (address === url) {
      const html = '<meta content="A &amp; B" property="og:title">' +
        '<meta property="og:video:secure_url" content="../clip.mp4?a=1&amp;b=2">';
      return new Response(options.method === 'HEAD' ? null : html, { headers: { 'Content-Type': 'text/html' } });
    }
    if (address === 'https://example.org/clip.mp4?a=1&b=2' && options.headers.Range === 'bytes=1-3') {
      return new Response('bcd', { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 1-3/6' } });
    }
    return new Response(null, { status: 404 });
  });
  const media = await requestApi('/api/extract', { body: { url } });
  assert.equal(media.statusCode, 200);
  assert.equal(media.payload.title, 'A & B');
  const formatId = media.payload.formats.video[0].formatId;
  const download = new ApiClient().buildDownloadUrl({ url, formatId, inline: true });
  const response = await requestApi(download, { headers: { range: 'bytes=1-3' } });
  assert.equal(response.statusCode, 206);
  assert.equal(response.headers.get('content-range'), 'bytes 1-3/6');
  assert.equal(response.bytes.toString(), 'bcd');
});

test('TikTok photo selection uses the requested index and refuses missing images', async t => {
  mockSource(t, async address => {
    if (address.startsWith('https://www.tikwm.com/api/')) {
      return Response.json({ code: 0, data: { images: ['/one.jpg', '/two.jpg'] } });
    }
    return new Response(new URL(address).pathname, { headers: { 'Content-Type': 'image/jpeg' } });
  });
  const url = 'https://www.tiktok.com/@demo/photo/123';
  const photo = itemIndex => new ApiClient().buildDownloadUrl({ url, mediaType: 'photo', itemIndex });
  assert.equal((await requestApi(photo(1))).bytes.toString(), '/two.jpg');
  assert.equal((await requestApi(photo(2))).statusCode, 404);
});

test('a dropped media connection is retried once before the download starts', async t => {
  const url = 'https://example.org/drop.png';
  let downloading = false;
  let attempts = 0;
  mockSource(t, async () => {
    if (downloading && ++attempts === 1) throw new TypeError('Connection dropped');
    return new Response('image', { headers: { 'Content-Type': 'image/png' } });
  });
  assert.equal((await requestApi('/api/extract', { body: { url } })).statusCode, 200);
  downloading = true;
  const path = new ApiClient().buildDownloadUrl({ url, mediaType: 'photo' });
  const response = await requestApi(path);
  assert.equal(response.statusCode, 200);
  assert.equal(response.bytes.toString(), 'image');
  assert.equal(attempts, 2);
});

test('album failures never return a partial ZIP or a saved HTML page', async t => {
  mockSource(t, async address => address.endsWith('one.jpg')
    ? new Response('image', { headers: { 'Content-Type': 'image/jpeg' } })
    : new Response('sign in', { headers: { 'Content-Type': 'text/html' } }));
  const items = ['one.jpg', 'two.jpg'].map(name => ({ url: 'https://example.org/' + name }));
  const response = await requestApi('/api/download/zip', { body: { items } });
  assert.equal(response.statusCode, 502);
  assert.equal(response.bytes.length, 0);
});

test('oversized parsed requests are rejected before extraction', async () => {
  const response = await requestApi('/api/extract', { body: { url: 'x'.repeat(65536) } });
  assert.equal(response.statusCode, 413);
});

test('an unconfigured Pages deployment does not send URLs to a third-party tunnel', async () => {
  const request = new Request('https://example.org/api/extract', { method: 'POST' });
  const response = await onRequest({ request, env: {} });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).status, 'backend_required');
});

test('chunk downloads retry a truncated body and assemble the complete stream in order', async t => {
  const first = Buffer.alloc(4 * 1024 * 1024, 1);
  const total = first.length + 3;
  let firstTail = true;
  mockSource(t, async (url, options) => {
    const start = Number(options.headers.Range.match(/\d+/)[0]);
    const bytes = start ? (firstTail ? 'x' : 'end') : first;
    if (start) firstTail = false;
    const last = start ? total - 1 : first.length - 1;
    return new Response(bytes, { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes ' + start + '-' + last + '/' + total } });
  });
  const stream = await fetchStreamChunked('https://example.org/large');
  assert.equal(stream.length, total);
  assert.equal(Buffer.from(stream.subarray(-4)).toString(), '\x01end');
});

test('a mismatched Content-Range cannot produce an apparently complete file', async t => {
  mockSource(t, async () => new Response('123', { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 1-3/4' } }));
  await assert.rejects(fetchStreamChunked('https://example.org/broken'), /range/);
});
