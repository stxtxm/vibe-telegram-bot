import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { InlineKeyboard } from 'grammy';
import { listDirectory, formatFileSize } from '../utils/fs.js';
import type { SessionManager } from '../acp/session.js';

const ITEMS_PER_PAGE = 10;

export interface FileAction {
  action: string;
  path: string;
  sessionId?: string;
  page?: number;
}

// Maps callback index -> path for file menu navigation
// Reset on each buildFileMenu call
let pathIndex = 0;
const pathMap = new Map<number, string>();

export function isFileAction(data: string): boolean {
  return data.startsWith('f:');
}

export function parseFileAction(data: string): FileAction | null {
  const parts = data.split(':');
  if (parts.length < 2) return null;

  const action = parts[1];

  if (action === 'd' || action === 'p') {
    const idx = parseInt(parts[2], 10);
    const path = pathMap.get(idx);
    if (!path) return null;
    return { action: action === 'd' ? 'dir' : 'parent', path };
  }

  if (action === 'n' || action === 'v') {
    const idx = parseInt(parts[2], 10);
    const path = pathMap.get(idx);
    if (!path) return null;
    return { action: action === 'n' ? 'view' : 'dir', path };
  }

  if (action === 's') {
    const sessionId = parts[2];
    const idx = parseInt(parts[3], 10);
    const path = pathMap.get(idx);
    if (!path) return null;
    return { action: 'set_cwd', path, sessionId };
  }

  if (action === 'c') {
    const sessionId = parts[2];
    const idx = parseInt(parts[3], 10);
    const path = pathMap.get(idx);
    if (!path) return null;
    return { action: 'new_session_here', path, sessionId };
  }

  if (action === 'g') {
    const page = parseInt(parts[2], 10);
    const idx = parseInt(parts[3], 10);
    const path = pathMap.get(idx);
    if (!path) return null;
    return { action: 'page', path, page };
  }

  if (action === 'x') {
    return { action: 'cancel', path: '' };
  }

  return null;
}

function storePath(p: string): number {
  const idx = pathIndex++;
  pathMap.set(idx, p);
  return idx;
}

export async function buildFileMenu(
  currentPath: string,
  page: number = 0,
  sessionId?: string
): Promise<{ text: string; keyboard: InlineKeyboard }> {
  // Reset path map
  pathIndex = 0;
  pathMap.clear();

  const kb = new InlineKeyboard();
  const items = await listDirectory(currentPath);
  const start = page * ITEMS_PER_PAGE;
  const pageItems = items.slice(start, start + ITEMS_PER_PAGE);
  const totalPages = Math.ceil(items.length / ITEMS_PER_PAGE);

  // Parent directory button (unless at root)
  if (currentPath !== '/') {
    const parentPath = dirname(currentPath);
    kb.text('📁 ..', `f:p:${storePath(parentPath)}`).row();
  }

  // Directory items
  for (const item of pageItems) {
    const icon = item.isDirectory ? '📁' : '📄';
    const displayName = item.name.length > 25
      ? item.name.slice(0, 22) + '...'
      : item.name;
    const sizeInfo = item.isFile && item.size ? ` (${formatFileSize(item.size)})` : '';
    const label = `${icon} ${displayName}${sizeInfo}`;
    const action = item.isDirectory ? 'd' : 'n';
    kb.text(label, `f:${action}:${storePath(item.path)}`).row();
  }

  // Pagination
  if (totalPages > 1) {
    const navButtons: { text: string; callback: string }[] = [];
    if (page > 0) {
      navButtons.push({
        text: '⬅️ Précédente',
        callback: `f:g:${page - 1}:${storePath(currentPath)}`
      });
    }
    if (start + ITEMS_PER_PAGE < items.length) {
      navButtons.push({
        text: 'Suivante ➡️',
        callback: `f:g:${page + 1}:${storePath(currentPath)}`
      });
    }

    if (navButtons.length === 1) {
      kb.text(navButtons[0].text, navButtons[0].callback).row();
    } else if (navButtons.length === 2) {
      kb.text(navButtons[0].text, navButtons[0].callback)
        .text(navButtons[1].text, navButtons[1].callback)
        .row();
    }
  }

  // Session directory actions
  if (sessionId) {
    kb.text('🆕 Nouvelle session ici', `f:c:${sessionId}:${storePath(currentPath)}`).row();
    kb.text('🗂️ Utiliser ce dossier (session conservée)', `f:s:${sessionId}:${storePath(currentPath)}`).row();
  }
  kb.text('❌ Fermer', 'f:x').row();

  const header = `📂 **Fichiers** (${start + 1}-${start + pageItems.length} sur ${items.length})`;
  const pathInfo = `Dossier : \`${currentPath}\``;

  return {
    text: `${header}\n${pathInfo}`,
    keyboard: kb,
  };
}

export async function getFileContent(filePath: string, maxLength: number = 3000): Promise<string> {
  const content = await fs.readFile(filePath, 'utf-8');
  if (content.length <= maxLength) return content;
  return content.slice(0, maxLength) + '\n\n... (fichier tronqué)';
}

export async function changeDirectory(
  sessionManager: SessionManager,
  sessionId: string,
  newPath: string
): Promise<string> {
  const session = sessionManager.getSession(sessionId);
  if (!session) throw new Error("Session introuvable");

  let expanded = newPath;
  if (expanded === '~' || expanded.startsWith('~/') || expanded.startsWith('~')) {
    expanded = join(homedir(), expanded.slice(1));
  }
  const base = session.cwd || '/';
  // resolve() treats an absolute second arg as absolute; join() would not.
  const resolvedPath = resolve(base, expanded);

  const stats = await fs.stat(resolvedPath);
  if (!stats.isDirectory()) {
    throw new Error(`\`${resolvedPath}\` n'est pas un dossier`);
  }

  session.cwd = resolvedPath;
  await sessionManager.updateCwd(sessionId, resolvedPath);
  return resolvedPath;
}
