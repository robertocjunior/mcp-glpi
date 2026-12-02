/**
 * Tests for document download (GET /Document/:id as application/octet-stream).
 *
 * Run with: npm test
 */

import { strict as assert } from 'node:assert';
import { test, mock } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlpiClient } from '../src/glpi-client.js';
import { downloadDocument, safeFilename } from '../src/tools/documents.js';

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response>;

function installFetch(handler: FetchHandler) {
  // @ts-expect-error overriding global fetch
  global.fetch = mock.fn(handler);
}

// Bytes that are not valid UTF-8: a text round trip would corrupt them.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);

function glpiMock(acceptSeen: string[]): FetchHandler {
  return async (url, init) => {
    if (url.endsWith('/initSession')) return new Response(JSON.stringify({ session_token: 's' }), { status: 200 });
    const path = new URL(url).pathname.replace(/^.*apirest\.php\//, '');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (path === 'Ticket/5/Document_Item') {
      // GLPI swaps ids for names when dropdowns are expanded.
      if (url.includes('expand_dropdowns=true')) {
        return new Response(JSON.stringify([{ documents_id: 'shot' }]), { status: 200 });
      }
      return new Response(JSON.stringify([{ documents_id: 7 }, { documents_id: 8 }, { documents_id: 7 }]), { status: 200 });
    }
    const m = /^Document\/(\d+)$/.exec(path);
    if (m && headers['Accept'] === 'application/octet-stream') {
      acceptSeen.push(m[1]);
      if (m[1] === '9') {
        return new Response(JSON.stringify(['ERROR_RIGHT_MISSING', 'no']), { status: 403 });
      }
      return new Response(m[1] === '8' ? new TextEncoder().encode('hello') : PNG, { status: 200 });
    }
    if (m) {
      const meta: Record<string, Record<string, string>> = {
        '7': { filename: 'shot.png', mime: 'image/png', name: 'shot' },
        '8': { filename: '../x/notes.txt', mime: 'text/plain', name: 'notes' },
        '9': { filename: 'secret.pdf', mime: 'application/pdf', name: 'secret' },
      };
      return new Response(JSON.stringify({ id: Number(m[1]), ...meta[m[1]] }), { status: 200 });
    }
    return new Response(JSON.stringify(['ERROR', path]), { status: 400 });
  };
}

test('downloadDocument returns the raw bytes and asks for octet-stream', async () => {
  const seen: string[] = [];
  installFetch(glpiMock(seen));
  const client = new GlpiClient({ url: 'https://glpi.test', userToken: 'u' });
  const doc = await client.downloadDocument(7);
  assert.deepEqual([...doc.data], [...PNG]);
  assert.equal(doc.filename, 'shot.png');
  assert.equal(doc.mime, 'image/png');
  assert.deepEqual(seen, ['7']);
});

test('binary request still decodes GLPI error bodies', async () => {
  installFetch(glpiMock([]));
  const client = new GlpiClient({ url: 'https://glpi.test', userToken: 'u', maxRetries: 0 });
  await assert.rejects(client.downloadDocument(9), /ERROR_RIGHT_MISSING/);
});

test('glpi_download_document: ticket mode saves, dedupes and returns image + text', async () => {
  installFetch(glpiMock([]));
  const dir = await mkdtemp(join(tmpdir(), 'glpi-dl-'));
  process.env.GLPI_DOWNLOAD_DIR = dir;
  try {
    const client = new GlpiClient({ url: 'https://glpi.test', userToken: 'u' });
    const res = await downloadDocument.handler({ client, options: {} }, { ticket_id: 5 });
    const summary = JSON.parse((res.content[0] as { text: string }).text);
    assert.equal(summary.count, 2);
    const [img, txt] = summary.documents;
    assert.equal(img.returned, 'image');
    assert.equal(txt.returned, 'text');
    assert.equal(txt.path, join(dir, 'ticket_5', '8_notes.txt'));
    assert.deepEqual([...(await readFile(img.path))], [...PNG]);
    const image = res.content.find((c) => c.type === 'image') as { data: string; mimeType: string };
    assert.equal(image.mimeType, 'image/png');
    assert.deepEqual([...Buffer.from(image.data, 'base64')], [...PNG]);
  } finally {
    delete process.env.GLPI_DOWNLOAD_DIR;
    await rm(dir, { recursive: true, force: true });
  }
});

test('glpi_download_document: needs exactly one of document_id / ticket_id', async () => {
  const client = new GlpiClient({ url: 'https://glpi.test', userToken: 'u' });
  await assert.rejects(downloadDocument.handler({ client, options: {} }, {}), /exactly one/);
  await assert.rejects(downloadDocument.handler({ client, options: {} }, { document_id: 1, ticket_id: 2 }), /exactly one/);
});

test('safeFilename strips directories and unsafe characters', () => {
  assert.equal(safeFilename('../../etc/passwd'), 'passwd');
  assert.equal(safeFilename('a<b>:c?.png'), 'a_b__c_.png');
  assert.equal(safeFilename('..'), 'file');
  assert.equal(safeFilename('C:\\x\\y.pdf'), 'y.pdf');
});
