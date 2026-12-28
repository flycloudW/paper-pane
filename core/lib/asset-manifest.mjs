import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const UI_STATIC_FILES = Object.freeze({
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/onboarding.css': { file: 'onboarding.css', type: 'text/css; charset=utf-8' },
  '/onboarding.js': { file: 'onboarding.js', type: 'application/javascript; charset=utf-8' },
  '/outline-rail.css': { file: 'outline-rail.css', type: 'text/css; charset=utf-8' },
  '/outline-rail.js': { file: 'outline-rail.js', type: 'application/javascript; charset=utf-8' },
  '/tex-parser.js': { file: 'tex-parser.js', type: 'application/javascript; charset=utf-8' },
  '/paper-blocks.js': { file: 'paper-blocks.js', type: 'application/javascript; charset=utf-8' },
  '/paper-editor-ui.js': { file: 'paper-editor-ui.js', type: 'application/javascript; charset=utf-8' },
  '/cross-refs.js': { file: 'cross-refs.js', type: 'application/javascript; charset=utf-8' },
  '/paper-editor.js': { file: 'paper-editor.js', type: 'application/javascript; charset=utf-8' },
  '/image-lightbox.js': { file: 'image-lightbox.js', type: 'application/javascript; charset=utf-8' },
  '/history-panel.js': { file: 'history-panel.js', type: 'application/javascript; charset=utf-8' },
  '/review-queue.js': { file: 'review-queue.js', type: 'application/javascript; charset=utf-8' },
  '/wysiwyg-block.js': { file: 'wysiwyg-block.js', type: 'application/javascript; charset=utf-8' },
  '/format-checker.js': { file: 'format-checker.js', type: 'application/javascript; charset=utf-8' },
  '/integrity-panel.css': { file: 'integrity-panel.css', type: 'text/css; charset=utf-8' },
  '/integrity-panel.js': { file: 'integrity-panel.js', type: 'application/javascript; charset=utf-8' },
  '/session-state.js': { file: 'session-state.js', type: 'application/javascript; charset=utf-8' },
  '/agent-models-ui.js': { file: 'agent-models-ui.js', type: 'application/javascript; charset=utf-8' },
  '/host-context.js': { file: 'host-context.js', type: 'application/javascript; charset=utf-8' },
  '/python-env-ui.js': { file: 'python-env-ui.js', type: 'application/javascript; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
});

export const UI_WATCH_FILES = Object.freeze(
  [...new Set(Object.values(UI_STATIC_FILES).map((entry) => entry.file))],
);

export function listCoreLibFiles(coreDir) {
  const raw = String(coreDir || '').trim();
  if (!raw) return [];
  try {
    const libDir = join(resolve(raw), 'lib');
    return readdirSync(libDir, { withFileTypes: true })
      .filter((ent) => (ent.isFile() || ent.isSymbolicLink()) && ent.name.endsWith('.mjs'))
      .map((ent) => ent.name)
      .sort()
      .map((name) => join(libDir, name));
  } catch {
    return [];
  }
}

export function listEnginePyFiles(engineDir) {
  const raw = String(engineDir || '').trim();
  if (!raw) return [];
  try {
    const dir = resolve(raw);
    return readdirSync(dir, { withFileTypes: true })
      .filter((ent) => (ent.isFile() || ent.isSymbolicLink()) && ent.name.endsWith('.py'))
      .map((ent) => ent.name)
      .sort()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

export function listPublicWatchFiles(publicDir) {
  const raw = String(publicDir || '').trim();
  if (!raw) return [];
  const dir = resolve(raw);
  return UI_WATCH_FILES.map((file) => join(dir, file));
}
