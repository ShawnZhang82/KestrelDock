import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

test('sidebar has no visible scrollbar and long titles never push or cover the more button', () => {
  const css = fs.readFileSync(path.resolve(process.cwd(), 'web/src/styles/shell.css'), 'utf8');
  const threadsRule = css.match(/\.rail-threads\s*\{([^}]+)\}/)?.[1] ?? '';
  const railRule = css.match(/\.kdk-rail\s*\{([^}]+)\}/)?.[1] ?? '';
  const itemRule = css.match(/\.thread-item\s*\{([^}]+)\}/)?.[1] ?? '';
  const moreBtnRule = css.match(/\.thread-more-btn\s*\{([^}]+)\}/)?.[1] ?? '';

  assert.ok(!/overflow-y\s*:\s*(auto|scroll)/.test(threadsRule), '.rail-threads must NOT have its own vertical scrollbar');
  assert.ok(!/scrollbar-gutter\s*:/.test(threadsRule), '.rail-threads must not reserve scrollbar gutter');

  assert.ok(/scrollbar-width\s*:\s*none/.test(railRule), '.kdk-rail must hide Firefox scrollbar chrome');
  assert.ok(css.includes('.kdk-rail::-webkit-scrollbar'), '.kdk-rail must include ::-webkit-scrollbar hide rule');
  const webkitRule = css.match(/\.kdk-rail::-webkit-scrollbar\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.ok(/display\s*:\s*none/.test(webkitRule), '.kdk-rail::-webkit-scrollbar must set display: none');

  assert.ok(!/inline-size\s*:\s*100%/.test(itemRule) && !/[^-]width\s*:\s*100%/.test(itemRule), '.thread-item must not force 100% width next to sibling button');
  assert.ok(/min-width\s*:\s*0|min-inline-size\s*:\s*0/.test(itemRule), '.thread-item must have min-width: 0 so it can shrink');
  assert.ok(/flex-shrink\s*:\s*0/.test(moreBtnRule), 'more button must never shrink');
});

test('sidebar removes rail inbox button and tab categories while keeping a minimal archive/unarchive link', () => {
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/src/App.tsx'), 'utf8');
  assert.ok(!/rail-nav-item[\s\S]{0,250}?onClick=\{openInboxDrawer\}/.test(appSrc), 'left rail must not render the inbox (待我审批) button');
  assert.ok(!appSrc.includes('class="thread-view-tabs"') && !appSrc.includes('data-thread-view='), 'sidebar must not render Chats/Archived tab categories');
  assert.ok(appSrc.includes('data-archived-toggle'), 'minimal archive toggle link must exist to access archived chats and return');
  assert.ok(appSrc.includes('onOpenInbox={openInboxDrawer}'), 'conversation stage inbox banner handler should remain intact');
});
