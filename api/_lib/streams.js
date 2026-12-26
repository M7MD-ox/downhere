import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { safeFetch } from './security.js';

export async function openStream(url, headers, timeout = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await safeFetch(url, { headers, signal: controller.signal });
  } finally {
    // The connection deadline must not truncate a long media transfer.
    clearTimeout(timer);
  }
}

export async function pipeResponse(upstream, res) {
  if (!upstream.body) return res.end();
  await pipeline(Readable.fromWeb(upstream.body), res);
}

export async function readLimited(response, maxBytes) {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Source exceeds the allowed size.');
  }
  const chunks = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('Source exceeds the allowed size.');
      chunks.push(chunk);
    }
  }
  if (!size) throw new Error('Source returned an empty response.');
  return Buffer.concat(chunks, size);
}
