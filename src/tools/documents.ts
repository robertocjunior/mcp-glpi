/**
 * glpi_download_document: read the file behind a GLPI Document.
 *
 * One document (`document_id`) or every document linked to a ticket, problem
 * or change (`ticket_id` + `itemtype`; GLPI links pasted images and timeline
 * attachments to the ITIL object itself). Images come back as MCP image
 * content so the model can see them; small text files come back as text.
 * With GLPI_DOWNLOAD_DIR set, every file is also written there and its path
 * returned, which is the only way to get other binaries (PDF, zip, office...).
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { GlpiClient } from '../glpi-client.js';
import { ArgumentError } from '../errors.js';
import { defineTool } from './registry.js';
import { itilItemtype, optBool, optId } from './common.js';

/** Files above this are not downloaded at all. */
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
/** Images above this are saved but not returned inline (API image limit ~5 MB base64). */
export const MAX_INLINE_IMAGE_BYTES = 3_500_000;
/** Text files up to this size are returned inline. */
export const MAX_INLINE_TEXT_BYTES = 200_000;
/** At most this many images inline per call (context size). */
export const MAX_INLINE_IMAGES = 10;

const INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function isTextMime(mime: string): boolean {
  return /^text\//.test(mime) || /(json|xml|csv|javascript|x-sh|sql)/.test(mime);
}

/** File-system safe version of a GLPI file name (no directories, no odd characters). */
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = [...base]
    .map((c) => (c.charCodeAt(0) < 32 || '<>:"|?*'.includes(c) ? '_' : c))
    .join('')
    .replace(/^\.+/, '')
    .trim();
  return cleaned.slice(0, 180) || 'file';
}

interface DownloadEntry {
  document_id: number;
  filename?: string;
  mime?: string;
  size?: number;
  path?: string;
  returned?: 'image' | 'text';
  note?: string;
  error?: string;
}

async function linkedDocumentIds(client: GlpiClient, itemtype: 'Ticket' | 'Change' | 'Problem', id: number) {
  // expand_dropdowns would turn documents_id into the document name.
  const rows = (await client.getSubItems(`${itemtype}/${id}/Document_Item`, { expand_dropdowns: false })) as Array<
    Record<string, unknown>
  >;
  const ids = rows.map((r) => Number(r.documents_id)).filter((n) => Number.isInteger(n) && n > 0);
  return [...new Set(ids)];
}

export const downloadDocument = defineTool({
  name: 'glpi_download_document',
  title: 'Download document',
  toolset: 'tickets',
  description:
    'Download the file of a Document, or all Documents of a ticket/problem/change. Images and small text inline; saved in GLPI_DOWNLOAD_DIR if set.',
  inputSchema: {
    document_id: optId('Document id (docid=N in content)'),
    ticket_id: optId('All documents of this ITIL object'),
    itemtype: itilItemtype,
    inline: optBool('Default true'),
    save: optBool('Default: GLPI_DOWNLOAD_DIR set'),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async ({ client }, a) => {
    if (!a.document_id === !a.ticket_id) throw new ArgumentError('pass exactly one of document_id or ticket_id');
    const itemtype = a.itemtype ?? 'Ticket';
    const downloadDir = process.env.GLPI_DOWNLOAD_DIR;
    if (a.save === true && !downloadDir) {
      throw new ArgumentError('save=true needs GLPI_DOWNLOAD_DIR on the server');
    }
    const save = a.save ?? Boolean(downloadDir);
    const inline = a.inline ?? true;

    const ids = a.document_id ? [a.document_id] : await linkedDocumentIds(client, itemtype, a.ticket_id!);
    const targetDir = save
      ? resolve(downloadDir!, a.ticket_id ? `${itemtype.toLowerCase()}_${a.ticket_id}` : '.')
      : undefined;
    if (targetDir) await mkdir(targetDir, { recursive: true });

    const entries: DownloadEntry[] = [];
    const blocks: CallToolResult['content'] = [];
    let images = 0;

    for (const docId of ids) {
      const entry: DownloadEntry = { document_id: docId };
      entries.push(entry);
      try {
        const doc = await client.downloadDocument(docId);
        entry.filename = doc.filename;
        entry.mime = doc.mime;
        entry.size = doc.data.length;
        if (doc.data.length > MAX_DOWNLOAD_BYTES) {
          entry.note = `larger than ${MAX_DOWNLOAD_BYTES} bytes, not kept`;
          continue;
        }
        if (targetDir) {
          entry.path = join(targetDir, `${docId}_${safeFilename(doc.filename)}`);
          await writeFile(entry.path, doc.data);
        }
        if (!inline) continue;
        if (INLINE_IMAGE_MIMES.has(doc.mime)) {
          if (doc.data.length > MAX_INLINE_IMAGE_BYTES) entry.note = 'image too large to return inline';
          else if (images >= MAX_INLINE_IMAGES) entry.note = `more than ${MAX_INLINE_IMAGES} images: not returned inline`;
          else {
            images++;
            entry.returned = 'image';
            blocks.push({ type: 'text', text: `Document ${docId}: ${doc.filename}` });
            blocks.push({ type: 'image', data: Buffer.from(doc.data).toString('base64'), mimeType: doc.mime });
          }
        } else if (isTextMime(doc.mime) && doc.data.length <= MAX_INLINE_TEXT_BYTES) {
          entry.returned = 'text';
          blocks.push({
            type: 'text',
            text: `Document ${docId}: ${doc.filename}\n${new TextDecoder().decode(doc.data)}`,
          });
        } else if (!entry.path) {
          entry.note = 'binary file: set GLPI_DOWNLOAD_DIR to save it';
        }
      } catch (err) {
        entry.error = err instanceof Error ? err.message : String(err);
      }
    }

    const summary = {
      ...(a.ticket_id ? { itemtype, items_id: a.ticket_id } : {}),
      count: entries.length,
      ...(targetDir ? { directory: targetDir } : {}),
      documents: entries,
    };
    return { content: [{ type: 'text', text: JSON.stringify(summary) }, ...blocks] };
  },
});
