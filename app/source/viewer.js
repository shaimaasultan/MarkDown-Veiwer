// ReadSafe Viewer — page logic (kept out of viewer.html so the page can forbid inline scripts).
"use strict";

document.getElementById('year').textContent = new Date().getFullYear();

const picker = document.getElementById('picker');
const filePicker = document.getElementById('filePicker');
const output = document.getElementById('output');
const content = document.getElementById('content');
const dropHint = document.getElementById('drop');
const sidebar = document.getElementById('sidebar');
const fileList = document.getElementById('fileList');
const filter = document.getElementById('filter');

const MD_RE = /\.(md|markdown|mdown|mkd)$/i;
const SKIP_DIRS = /(^|\/)(node_modules|\.git|\.venv|venv|__pycache__)\//i;

const fileMap = new Map();   // lowercase path -> { path, file }
const urlCache = new Map();  // lowercase path -> blob URL
let mdPaths = [];
let currentPath = null;
let folderSearchPaths = new Set();
let folderSearchOnly = false;
let folderSearchComplete = false;
let folderSearchQueryKey = null;

// App mode: shown by ReadSafeViewer.exe at its private address, which hands out files from disk
// at <token>/fs/<path>.
const APP = location.hostname === 'mdviewer.example' && /\/app\/[^/]*$/.test(location.pathname);
const apiBase = APP ? location.pathname.replace(/app\/[^/]*$/, '') : '';
let source = 'local';        // 'local' = files picked/dropped in the page, 'app' = files on disk via the exe
let repoRoot = '';           // app mode: folder that "/x" links resolve against
let listBase = '';           // app mode: folder the sidebar paths are shown relative to
const fsURL = p => apiBase + 'fs/' + p.split('/').map(encodeURIComponent).join('/');
// The program answers its own requests (settings, file checks, status) only when they carry this header. A
// document's pictures, styles and links cannot add headers, so a relative address such as "../pref?…" in a
// document can never change a setting or start a check.
const apiFetch = (path, init = {}) => fetch(apiBase + path, { ...init, headers: { ...init.headers, 'X-Markdown-Viewer': 'page' } });

// ---------------------------------------------------------------- paths
const norm = p => p.replace(/\\/g, '/').replace(/\/+/g, '/');
const key = p => norm(p).toLowerCase();
const dirOf = p => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i + 1); };
const rootOf = p => {
  if (source === 'app') return repoRoot;
  const i = p.indexOf('/'); return i < 0 ? '' : p.slice(0, i + 1);
};

function isExternal(href) {
  return !href || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href);
}

// Resolve a relative (or repo-root "/x") reference against the current document's folder.
function resolve(baseDir, href) {
  let p = href.split('#')[0].split('?')[0];
  try { p = decodeURIComponent(p); } catch {}
  p = norm(p);
  const start = p.startsWith('/') ? rootOf(baseDir) : baseDir;
  const out = [];
  for (const seg of (start + p.replace(/^\//, '')).split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop(); else out.push(seg);
  }
  return out.join('/');
}

function localEntry(baseDir, href) {
  if (isExternal(href)) return null;
  if (source === 'app') return { path: resolve(baseDir, href) };  // existence is checked when it loads
  return fileMap.get(resolve(baseDir, href).toLowerCase()) || null;
}

function blobURL(entry) {
  if (source === 'app') return fsURL(entry.path);
  const k = key(entry.path);
  if (!urlCache.has(k)) urlCache.set(k, URL.createObjectURL(entry.file));
  return urlCache.get(k);
}

// Document previews never fetch pictures or media from web addresses.
const isWeb = href => /^(?:https?:)?\/\//i.test((href || '').trim());

function markWeb(el, src) {
  el.removeAttribute('src');
  el.dataset.webSrc = src;
  if (el.tagName === 'IMG') {
    el.classList.remove('zoomable');
    el.classList.add('web');
    el.dataset.origAlt = el.getAttribute('alt') || '';
    el.alt = `🌐 Web picture not loaded (external pictures are disabled): ${src}`;
  }
  el.title = `Not loaded — external pictures are disabled: ${src}`;
}

// ---------------------------------------------------------------- sanitizer
// Preview only: nothing in a Markdown file may run. Rendered HTML is parsed into an inert document
// (scripts never execute, images never load there), filtered against an allowlist, and only then
// moved into the page. The page's Content-Security-Policy blocks anything that would slip through.

const ALLOWED_TAGS = new Set((
  // HTML
  'a abbr address article aside audio b bdi bdo blockquote br caption center cite code col colgroup ' +
  'dd del details dfn div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i img input ' +
  'ins kbd li main mark nav ol p picture pre q rp rt ruby s samp section small source span strike strong ' +
  'sub summary sup table tbody td tfoot th thead time tr track tt u ul var video wbr ' +
  // SVG (inline figures; no script, animation or foreignObject)
  'svg g path circle ellipse line polygon polyline rect text tspan textpath defs lineargradient ' +
  'radialgradient stop clippath mask use symbol marker pattern image title desc ' +
  // MathML (KaTeX output)
  'math semantics annotation mrow mi mo mn ms mtext mspace msup msub msubsup mfrac msqrt mroot mtable ' +
  'mtr mtd mlabeledtr mstyle mpadded mphantom menclose munder mover munderover mmultiscripts mprescripts none merror'
).split(/\s+/));

// Removed together with everything inside them.
const DROP_TAGS = new Set((
  'script noscript style template iframe frame frameset object embed applet param form button select ' +
  'option optgroup textarea datalist output meta link base noembed noframes xmp plaintext portal ' +
  'foreignobject annotation-xml animate animatemotion animatetransform set discard handler listener'
).split(/\s+/));

const DROP_ATTRS = new Set(['srcdoc', 'action', 'formaction', 'ping', 'background', 'dynsrc', 'lowsrc',
  'longdesc', 'target', 'is', 'contenteditable', 'autofocus', 'autoplay', 'data', 'codebase', 'attributename',
  'http-equiv', 'xmlns:xlink', 'popover', 'popovertarget', 'popovertargetaction', 'nonce', 'download']);

const scheme = v => {
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(v.replace(/[\u0000- \u007f-\u009f]/g, ''));
  return m ? m[1].toLowerCase() : '';
};
const SAFE_IMG_DATA = /^data:image\/(png|gif|jpe?g|webp|bmp|avif|svg\+xml)[;,]/i;
const safeLink = v => ['', 'http', 'https', 'mailto'].includes(scheme(v));
const safeSrc = v => ['', 'http', 'https'].includes(scheme(v)) || SAFE_IMG_DATA.test(v.trim());

// CSS can fetch too: url(), image-set() and friends in a style attribute or an SVG attribute (fill, mask,
// marker-end, …) would load from the viewer's own address, where "../pref?…" reaches the program and
// "../fs/…" skips Pictures off. Only references inside the document (url(#id)) and inline pictures are kept.
const CSS_FETCH = /image-set\s*\(|cross-fade\s*\(|element\s*\(|paint\s*\(|src\s*\(|@import|expression\s*\(|-moz-binding|behavior\s*:|javascript:|vbscript:/i;
function cssRefsSafe(value) {
  if (CSS_FETCH.test(value)) return false;
  const at = /url\(/gi;
  const re = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^"'()\s]*))\s*\)/yi;
  for (let found; (found = at.exec(value));) {
    re.lastIndex = found.index;
    const m = re.exec(value);
    if (!m) return false;                                     // a url( we cannot read: refuse it
    const target = (m[1] ?? m[2] ?? m[3]).trim();
    if (!target.startsWith('#') && !SAFE_IMG_DATA.test(target)) return false;
  }
  return true;
}
// A style attribute, as the browser reads it (escapes such as u\72l( resolved): declarations that fetch are
// dropped. Returns the value unchanged when nothing had to go.
function safeStyle(value) {
  const style = document.createElement('div').style;
  style.cssText = value;
  let dropped = false;
  for (let i = style.length - 1; i >= 0; i--) {
    const name = style[i];
    if (!cssRefsSafe(style.getPropertyValue(name))) { style.removeProperty(name); dropped = true; }
  }
  return dropped ? style.cssText : value;
}
const SVG_NS = 'http://www.w3.org/2000/svg';

// baseDir: the document's folder, for its pictures, media and links (see fixResources). Without it they are
// left out. Either way this happens here, while the document is still inert: a picture starts loading the moment
// it joins the page, and an address not yet pointed at the folder would be read against the viewer's own address.
function sanitize(html, { diagram = false, baseDir = null } = {}) {
  const doc = new DOMParser().parseFromString(`<!DOCTYPE html><body>${html}`, 'text/html');
  cleanChildren(doc.head, diagram);
  cleanChildren(doc.body, diagram);
  if (baseDir !== null) fixResources(doc.body, baseDir); else stripResources(doc.body);
  const frag = document.createDocumentFragment();
  while (doc.body.firstChild) frag.appendChild(document.adoptNode(doc.body.firstChild));
  return frag;
}

function cleanChildren(node, diagram) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) continue;
    if (child.nodeType !== Node.ELEMENT_NODE) { child.remove(); continue; }  // comments, PIs, …
    const tag = child.localName.toLowerCase();
    // Mermaid's own diagram output needs its <style> sheet and HTML labels; both are still filtered.
    const diagramExtra = diagram && (tag === 'style' || tag === 'foreignobject');
    if (DROP_TAGS.has(tag) && !diagramExtra) { child.remove(); continue; }
    // The diagram's sheet keeps its ordinary rules; imports, fonts and anything that fetches are left out.
    if (diagramExtra && tag === 'style') { child.textContent = previewCssText(child.textContent); continue; }
    cleanChildren(child, diagram);
    if (!ALLOWED_TAGS.has(tag) && !diagramExtra) { child.replaceWith(...child.childNodes); continue; }
    cleanAttributes(child, tag, diagram);
  }
}

function cleanAttributes(el, tag, diagram) {
  for (const attr of [...el.attributes]) {
    const name = attr.name.toLowerCase();
    const value = attr.value;
    let ok = !name.startsWith('on') && !DROP_ATTRS.has(name) && !name.startsWith('data-');
    if (ok && (name === 'href' || name === 'xlink:href')) {
      if (tag === 'use') ok = value.trim().startsWith('#');     // same-document references only
      else if (tag === 'image') ok = safeSrc(value);
      else ok = safeLink(value);
    } else if (ok && (name === 'src' || name === 'poster')) {
      ok = safeSrc(value);
    } else if (ok && name === 'srcset') {
      ok = value.split(',').every(part => safeSrc(part.trim().split(/\s+/)[0] || ''));
    } else if (ok && name === 'style') {
      ok = !el.closest('pre, code');          // nothing hidden inside code: what you copy is what you see
      const kept = ok ? safeStyle(value) : '';
      if (kept) { if (kept !== value) el.setAttribute(attr.name, kept); continue; }
      ok = false;
    } else if (ok && el.namespaceURI === SVG_NS && name !== 'id' && name !== 'class' && name !== 'title') {
      // SVG presentation attributes are CSS values; an escaped "url(" needs a backslash and a bracket.
      ok = cssRefsSafe(value) && !(value.includes('\\') && value.includes('('));
    } else if (ok && name === 'hidden') {
      ok = !el.closest('pre, code');
    } else if (ok && (name === 'id' || name === 'name') && !diagram) {
      // Like GitHub: keep document ids from clashing with the viewer's own.
      el.setAttribute(attr.name, 'user-content-' + value);
      continue;
    }
    if (!ok) el.removeAttribute(attr.name);
  }
  if (tag === 'input') {               // only GFM task-list checkboxes, read-only
    if ((el.getAttribute('type') || '').toLowerCase() !== 'checkbox') { el.remove(); return; }
    el.setAttribute('disabled', '');
  }
  if (tag === 'a' && el.hasAttribute('href')) el.setAttribute('rel', 'noopener noreferrer');
}

// ---------------------------------------------------------------- math
const esc = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KATEX_OPTIONS = { throwOnError: false, strict: 'ignore', trust: false, maxExpand: 1000, maxSize: 50 };

function renderMath(tex, display) {
  let html;
  if (typeof window.katex?.renderToString === 'function') {
    try {
      html = katex.renderToString(tex, { ...KATEX_OPTIONS, displayMode: display });
    } catch (e) { /* fall through to raw */ }
  }
  if (!html) html = `<code class="math-raw" title="Math renderer unavailable">${esc(display ? `$$${tex}$$` : `$${tex}$`)}</code>`;
  return display ? `<div class="math-display">${html}</div>` : html;
}

const mathBlock = {
  name: 'mathBlock',
  level: 'block',
  start(src) {
    const m = /(^|\n) {0,3}(\$\$|\\\[)/.exec(src);
    return m ? m.index + m[1].length : undefined;
  },
  tokenizer(src) {
    const m = /^ {0,3}\$\$([\s\S]+?)\$\$[ \t]*(?:\n|$)/.exec(src)
           || /^ {0,3}\\\[([\s\S]+?)\\\][ \t]*(?:\n|$)/.exec(src);
    if (m) return { type: 'mathBlock', raw: m[0], text: m[1].trim() };
  },
  renderer(t) { return renderMath(t.text, true); }
};

const mathInline = {
  name: 'mathInline',
  level: 'inline',
  start(src) {
    const i = src.search(/(?<!\\)\$|\\\(/);
    return i < 0 ? undefined : i;
  },
  tokenizer(src) {
    let m;
    if ((m = /^\$`([^`]+?)`\$/.exec(src)))              // GitHub: $`x^2`$
      return { type: 'mathInline', raw: m[0], text: m[1], display: false };
    if ((m = /^\$\$([\s\S]+?)\$\$/.exec(src)))           // $$ … $$ inside a paragraph
      return { type: 'mathInline', raw: m[0], text: m[1].trim(), display: true };
    if ((m = /^\\\(([\s\S]+?)\\\)/.exec(src)))           // \( … \)
      return { type: 'mathInline', raw: m[0], text: m[1], display: false };
    // $ … $ — no space just inside the dollars, no digit right after (avoids "$5 and $10")
    if ((m = /^\$(?![\s$])((?:\\[\s\S]|[^\\$\n]|\n(?!\n))+?)(?<!\s)\$(?!\d)/.exec(src)))
      return { type: 'mathInline', raw: m[0], text: m[1], display: false };
  },
  renderer(t) { return renderMath(t.text, t.display); }
};

// ---------------------------------------------------------------- markdown
let slugCounts = new Map();
function slugify(text) {
  let s = text.toLowerCase().trim()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
  const n = slugCounts.get(s) || 0;
  slugCounts.set(s, n + 1);
  return n ? `${s}-${n}` : s;
}

// ---------------------------------------------------------------- footnotes
// [^label] in the text and "[^label]: note" anywhere in the file: numbered in order of first use and listed
// at the end with links both ways, as on GitHub. Notes nobody refers to are not shown; a [^label] without
// a note stays as plain text.
const footnoteStore = { defs: new Map(), html: new Map(), order: new Map(), uses: new Map() };
let lastFootnoteOrder = new Map();      // numbering of the last rendered document (for the Breakdown)
const fnId = label => label.replace(/[^\p{L}\p{N}_-]/gu, c => '_' + c.codePointAt(0).toString(16));

const footnoteDef = {
  name: 'footnoteDef',
  level: 'block',
  start(src) {
    const m = /(^|\n) {0,3}\[\^[^\]\s]+\]:/.exec(src);
    return m ? m.index + m[1].length : undefined;
  },
  tokenizer(src) {
    // The note: the rest of the line, plus following lines indented by 2+ spaces or a tab.
    const m = /^ {0,3}\[\^([^\]\s]+)\]:[ \t]*([^\n]*(?:\n(?:[ \t]{2,}|\t)[^\n]*)*)(?:\n|$)/.exec(src);
    if (!m) return;
    const label = m[1].toLowerCase();
    const token = { type: 'footnoteDef', raw: m[0], label, text: m[2].replace(/\n[ \t]+/g, '\n').trim(), tokens: [] };
    this.lexer.inline(token.text, token.tokens);
    if (!footnoteStore.defs.has(label)) footnoteStore.defs.set(label, token);
    return token;
  },
  renderer(t) {
    if (!footnoteStore.html.has(t.label)) footnoteStore.html.set(t.label, this.parser.parseInline(t.tokens));
    return '';
  }
};

const footnoteRef = {
  name: 'footnoteRef',
  level: 'inline',
  start(src) {
    const i = src.indexOf('[^');
    return i < 0 ? undefined : i;
  },
  tokenizer(src) {
    const m = /^\[\^([^\]\s]+)\]/.exec(src);
    if (!m || !footnoteStore.defs.has(m[1].toLowerCase())) return;
    return { type: 'footnoteRef', raw: m[0], label: m[1].toLowerCase() };
  },
  renderer(t) {
    if (!footnoteStore.order.has(t.label)) footnoteStore.order.set(t.label, footnoteStore.order.size + 1);
    const k = (footnoteStore.uses.get(t.label) || 0) + 1;
    footnoteStore.uses.set(t.label, k);
    const id = fnId(t.label);
    return `<sup class="fn-ref"><a class="fn-link" href="#fn-${id}" id="fnref-${id}${k > 1 ? '-' + k : ''}">${footnoteStore.order.get(t.label)}</a></sup>`;
  }
};

function footnotesHtml() {
  lastFootnoteOrder = new Map(footnoteStore.order);
  if (!footnoteStore.order.size) return '';
  const items = [...footnoteStore.order.keys()].map(label => {
    const id = fnId(label);
    return `<li id="fn-${id}">${footnoteStore.html.get(label) || ''}<a class="fn-link fn-back" href="#fnref-${id}" aria-label="Back to the text"></a></li>`;
  }).join('');
  return `\n<section class="footnotes"><ol>${items}</ol></section>\n`;
}

const footnoteHooks = {
  preprocess(src) {
    footnoteStore.defs.clear(); footnoteStore.html.clear(); footnoteStore.order.clear(); footnoteStore.uses.clear();
    return src;
  },
  postprocess(html) { return html + footnotesHtml(); }
};

const md = new marked.Marked({ gfm: true });
md.use({ hooks: footnoteHooks });
md.use({
  extensions: [mathBlock, mathInline, footnoteDef, footnoteRef],
  renderer: {
    heading({ tokens, depth, text }) {
      const inner = this.parser.parseInline(tokens);
      return `<h${depth} id="${esc(slugify(text))}">${inner}</h${depth}>\n`;
    },
    code({ text, lang }) {
      const l = (lang || '').trim().split(/\s+/)[0].toLowerCase();
      if (l === 'math') return renderMath(text, true);
      if (l === 'mermaid') return `<pre class="mermaid">${esc(text)}</pre>\n`;
      return false; // default renderer
    }
  }
});

// ---------------------------------------------------------------- loading
function loadEntries(entries) {
  for (const u of urlCache.values()) URL.revokeObjectURL(u);
  urlCache.clear();
  fileMap.clear();
  folderSearchPaths.clear();
  folderSearchOnly = false;
  folderSearchComplete = false;
  folderSearchQueryKey = null;

  for (const e of entries) fileMap.set(key(e.path), { path: norm(e.path), file: e.file });
  source = 'local';
  listBase = '';

  mdPaths = [...fileMap.values()]
    .map(e => e.path)
    .filter(p => DOC_RE.test(p) && !SKIP_DIRS.test(p))
    .sort((a, b) => depth(a) - depth(b) || isReadme(b) - isReadme(a) || a.localeCompare(b));

  buildList();
  updateSidebarAvailability();
  if (!mdPaths.length) {
    currentPath = null;
    pdfBtn.disabled = true;
    dropHint.hidden = true;
    output.innerHTML = '<p>No supported file found in the selected folder.</p>';
    document.getElementById('docPath').textContent = '';
    document.getElementById('stats').replaceChildren();
    buildToc();
    return;
  }
  openDoc(mdPaths.find(isReadme) || mdPaths[0]);
}

const depth = p => p.split('/').length;
const isReadme = p => /(^|\/)readme\.[^/]+$/i.test(p) ? 1 : 0;

function buildList() {
  const q = filter.value.trim().toLowerCase();
  const hidden = hiddenTypes();
  buildToolbarTypeToggles();
  updateFolderResultFilter();
  updateMailInboxButton();
  updateCodeMapButton();
  fileList.innerHTML = '';
  for (const p of mdPaths) {
    if (folderSearchOnly && !folderSearchPaths.has(key(p))) continue;
    const shown = listBase && key(p).startsWith(key(listBase)) ? p.slice(listBase.length) : p;
    if (q && !shown.toLowerCase().includes(q)) continue;
    const t = typeOf(p);
    if (t && hidden.has(t.id)) continue;
    const li = document.createElement('li');
    const d = dirOf(shown), name = shown.slice(d.length);
    li.innerHTML = `<span class="type-icon" title="${esc(t ? t.label : '')}">${esc(t ? t.icon : '')}</span><span class="dir">${esc(d)}</span>${esc(name)}`;
    li.title = p;
    li.dataset.path = p;
    if (currentPath && key(p) === key(currentPath)) li.className = 'active';
    li.onclick = async () => {
      if (await openDoc(p) && folderSearchComplete && folderSearchPaths.has(key(p)) && findInput.value.trim())
        highlightFolderMatchesInOpenDocument(findInput.value);
    };
    fileList.appendChild(li);
  }
}

function updateFolderResultFilter() {
  const wrap = document.getElementById('folderResultFilter');
  const allButton = document.getElementById('folderAllFiles');
  const button = document.getElementById('folderResultsOnly');
  if (!wrap || !button) return;
  wrap.hidden = !folderSearchComplete;
  allButton.classList.toggle('on', !folderSearchOnly);
  allButton.setAttribute('aria-pressed', String(!folderSearchOnly));
  button.classList.toggle('on', folderSearchOnly);
  button.setAttribute('aria-pressed', String(folderSearchOnly));
  document.getElementById('folderResultFilterCount').textContent = `${fmt(folderSearchPaths.size)} ${folderSearchPaths.size === 1 ? 'file' : 'files'}`;
}

// An Excel workbook: its bytes, unchanged (it is unpacked and read by renderXlsxDocument).
async function readBinaryDoc(path) {
  let buf;
  if (source === 'app') {
    let res;
    try { res = await fetch(fsURL(path)); }
    catch { throw new Error('The Markdown Viewer helper has closed. Open the file again from Explorer.'); }
    if (!res.ok) throw new Error(res.status === 403 ? `Can't open files outside the document's folder: ${path}`
                                 : res.status === 413 ? `File is too large to show: ${path}` : `File not found: ${path}`);
    buf = await res.arrayBuffer();
    return { path, stamp: res.headers.get('ETag'), text: '', bytes: new Uint8Array(buf),
             info: { bytes: buf.byteLength, bom: 'none', name: /\.pdf$/i.test(path) ? 'PDF document' : /\.eml$/i.test(path) ? 'Email message' : 'Excel workbook (read as values)', validUtf8: true, note: '' } };
  }
  const entry = fileMap.get(key(path));
  if (!entry) throw new Error(`File not found: ${path}`);
  buf = await entry.file.arrayBuffer();
  return { path: entry.path, text: '', bytes: new Uint8Array(buf),
           info: { bytes: buf.byteLength, bom: 'none', name: /\.pdf$/i.test(path) ? 'PDF document' : /\.eml$/i.test(path) ? 'Email message' : 'Excel workbook (read as values)', validUtf8: true, note: '' } };
}

async function readDoc(path) {
  if (source === 'app') {
    let res;
    try { res = await fetch(fsURL(path)); }
    catch { throw new Error('The Markdown Viewer helper has closed. Open the file again from Explorer.'); }
    if (!res.ok) throw new Error(res.status === 403
      ? `Can't open files outside the document's folder: ${path}`
      : res.status === 451 ? `Microsoft Defender blocked this file because it contains malware, so it was not opened. Do not open it in other programs: ${path}`
      : res.status === 413 ? `File is too large to show: ${path}`
      : `File not found: ${path}`);
    return { path, stamp: res.headers.get('ETag'), ...decodeBytes(await res.arrayBuffer()) };
  }
  const entry = fileMap.get(key(path));
  if (!entry) throw new Error(`File not found: ${path}`);
  return { path: entry.path, ...decodeBytes(await entry.file.arrayBuffer()) };
}

// Reads the file's bytes in the right encoding and describes it: byte-order mark (BOM) first,
// then UTF-16 without a BOM, then strict UTF-8, and Windows-1252 as the fallback.
function decodeBytes(buf) {
  const b = new Uint8Array(buf);
  const info = { bytes: b.length, bom: 'none', name: '', validUtf8: false, note: '' };
  const dec = (label, bytes) => new TextDecoder(label).decode(bytes);
  if (b[0] === 0xFF && b[1] === 0xFE && b[2] === 0 && b[3] === 0) {
    Object.assign(info, { name: 'UTF-32 LE', bom: 'FF FE 00 00', note: 'UTF-32 cannot be displayed properly; re-save the file as UTF-8.' });
    return { text: dec('utf-16le', b.subarray(4)), info };
  }
  if (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) {
    Object.assign(info, { name: 'UTF-8 with BOM', bom: 'EF BB BF (UTF-8)', validUtf8: true });
    return { text: dec('utf-8', b.subarray(3)), info };
  }
  if (b[0] === 0xFF && b[1] === 0xFE) { Object.assign(info, { name: 'UTF-16 LE', bom: 'FF FE (UTF-16 little-endian)' }); return { text: dec('utf-16le', b.subarray(2)), info }; }
  if (b[0] === 0xFE && b[1] === 0xFF) { Object.assign(info, { name: 'UTF-16 BE', bom: 'FE FF (UTF-16 big-endian)' }); return { text: dec('utf-16be', b.subarray(2)), info }; }
  // UTF-16 without a BOM: plain-text characters leave a zero byte in every other position.
  const n = Math.min(b.length, 4096);
  if (n >= 4) {
    let evenZero = 0, oddZero = 0;
    for (let i = 0; i < n; i++) if (b[i] === 0) { if (i % 2) oddZero++; else evenZero++; }
    if (oddZero > n / 4 && evenZero < n / 50) { info.name = 'UTF-16 LE (no BOM, detected)'; return { text: dec('utf-16le', b), info }; }
    if (evenZero > n / 4 && oddZero < n / 50) { info.name = 'UTF-16 BE (no BOM, detected)'; return { text: dec('utf-16be', b), info }; }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(b);
    info.validUtf8 = true;
    info.name = b.every(x => x < 0x80) ? 'ASCII (7-bit, also valid UTF-8)' : 'UTF-8 (no BOM)';
    return { text, info };
  } catch {
    info.name = 'Windows-1252 / ANSI (not valid UTF-8)';
    info.note = 'This file is not valid UTF-8, so it was read as Windows-1252 (Western European). If letters look wrong, re-save it as UTF-8.';
    return { text: dec('windows-1252', b), info };
  }
}

// A picture, video or audio file opened on its own ("Open with"): shown as a one-line document with its
// player or picture, so the viewer's tools (picture viewer, Images list, Save as PDF…) work on it too.
function mediaEntry(path) {
  const name = path.split('/').pop();
  const alt = name.replace(/[\\[\]]/g, '\\$&');
  return {
    path, stamp: null,
    text: `# ${alt}\n\n![${alt}](<${name.replace(/[<>]/g, encodeURIComponent)}>)\n`,
    info: { bytes: 0, bom: 'none', name: 'picture, video or audio file (shown, not read as text)', validUtf8: true, note: '' }
  };
}

// Documents visited by following links or the file list, for Back / Forward.
const navBack = [], navFwd = [];
const docTabBar = document.getElementById('docTabs');
const docTabs = [];
function renderDocTabs() {
  docTabBar.hidden = !docTabs.length;
  docTabBar.replaceChildren();
  const sorted = [...docTabs.filter(t => t.pinned), ...docTabs.filter(t => !t.pinned)];
  for (const tab of sorted) {
    const active = currentPath && key(currentPath) === key(tab.path);
    const item = document.createElement('div');
    item.className = 'doc-tab' + (active ? ' active' : '');
    const make = (label, title, action) => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
      b.title = title; b.setAttribute('aria-label', title); b.addEventListener('click', action); item.append(b); return b;
    };
    const name = make(fileName(tab.path), tab.path, () => activateDocTab(tab));
    name.className = 'tab-name'; name.setAttribute('aria-current', active ? 'true' : 'false');
    const pin = make(tab.pinned ? '📌' : '♧', tab.pinned ? 'Unpin ' + fileName(tab.path) : 'Pin ' + fileName(tab.path), () => {
      tab.pinned = !tab.pinned; renderDocTabs();
    });
    pin.setAttribute('aria-pressed', String(tab.pinned));
    make('×', 'Close ' + fileName(tab.path), () => closeDocTab(tab));
    docTabBar.append(item);
  }
}
function rememberDocTab(path, previous) {
  if (!path) return;
  if (previous) {
    const old = docTabs.find(t => key(t.path) === key(previous.path));
    if (old) old.scroll = previous.scroll;
  }
  if (!docTabs.some(t => key(t.path) === key(path))) docTabs.push({ path, pinned: false, scroll: 0 });
  renderDocTabs();
}
async function activateDocTab(tab) {
  if (currentPath && key(currentPath) === key(tab.path)) return true;
  return await openDoc(tab.path, null, { scroll: tab.scroll });
}
async function closeDocTab(tab) {
  const index = docTabs.indexOf(tab);
  if (index < 0) return;
  if (tab.pinned && !confirm('Close this pinned tab?')) return;
  if (currentPath && key(currentPath) === key(tab.path)) {
    const next = docTabs[index + 1] || docTabs[index - 1];
    if (!next) { showToast('Keep at least one document open.'); return; }
    if (!await activateDocTab(next)) return;
  }
  docTabs.splice(docTabs.indexOf(tab), 1); renderDocTabs();
}
document.addEventListener('keydown', ev => {
  if (!ev.ctrlKey || ev.altKey || ev.metaKey || document.querySelector('dialog[open]') || docTabs.length < 2) return;
  if (ev.key !== 'Tab') return;
  ev.preventDefault();
  const ordered = [...docTabs.filter(t => t.pinned), ...docTabs.filter(t => !t.pinned)];
  const index = ordered.findIndex(t => currentPath && key(t.path) === key(currentPath));
  activateDocTab(ordered[(index + (ev.shiftKey ? -1 : 1) + ordered.length) % ordered.length]);
});
let fileStamp = null;          // version of the open file on disk (auto-reload)
let srcEditMode = false;       // source editor can be opened after the initial document load

async function openDoc(path, anchor, { fromHistory = false, scroll = null } = {}) {
  const sourceDraft = srcEditMode && srcEditor.value !== currentSource;
  if ((sourceDraft || (isEdited() && key(path) !== key(currentPath || ''))) &&
      !confirm('This document has unsaved changes. Open another document and discard them?')) return false;
  if (sourceDraft) { srcEditor.value = currentSource; srcEditMode = false; updateSrcEditorUi(); }
  const from = currentPath ? { path: currentPath, scroll: content.scrollTop } : null;
  let entry;
  try { entry = MEDIA_FILE.test(path) && !MD_RE.test(path) ? mediaEntry(path) : /\.(xlsx|pdf|eml)$/i.test(path) ? await readBinaryDoc(path) : await readDoc(path); }
  catch (e) { alert(e.message); return false; }
  if (!fromHistory && from && key(from.path) !== key(entry.path)) { navBack.push(from); navFwd.length = 0; }
  stopReadAloud(true);
  currentPath = entry.path;
  if (pdfSession && !/\.pdf$/i.test(currentPath)) {
    pdfSession.cancelled = true; pdfSession.task?.destroy().catch(() => {}); pdfSession = null;
  }
  if (APP && source === 'app') historyApi('record', { path: entry.path }).catch(() => {});
  fileStamp = entry.stamp || null;
  if (source === 'app') history.replaceState(null, '', '?file=' + encodeURIComponent(entry.path));
  currentSource = entry.text;
  currentInfo = entry.info;
  currentBinary = entry.bytes || null;
  resetEdits();
  renderDoc({ anchor });
  updateSrcEditorUi();
  // Its kind is hidden in the file list (☰ Types): show that kind again, so the open file is in the list.
  const openType = typeOf(currentPath);
  if (openType) { const h = hiddenTypes(); if (h.has(openType.id)) { h.delete(openType.id); setHiddenTypes(h); buildList(); } }
  if (scroll !== null) content.scrollTop = scroll;
  rememberDocTab(currentPath, from);
  updateNavButtons();
  alertBlockedCode();
  checkOrigin(currentPath);
  return true;
}

// ---------------------------------------------------------------- where the file came from; Microsoft Defender
// App mode: the app reads the file's Mark of the Web (the tag Windows puts on a downloaded file: its zone and the
// address it came from) and asks Microsoft Defender about its contents (AMSI, on this computer - nothing goes
// online). Shown in the status line and the safety report; a file Defender knows as malware raises the red popup.
let fileOrigin = null;        // { path, zone, host, referrer, scan } for the open file
const ZONES = { 0: 'this computer', 1: 'the local network', 2: 'a trusted site', 3: 'the internet', 4: 'a restricted (untrusted) site' };
const siteOf = u => { try { return new URL(u).hostname || u; } catch { return u; } };
const originOfOpenFile = () => fileOrigin && currentPath && key(fileOrigin.path) === key(currentPath) ? fileOrigin : null;

async function checkOrigin(path) {
  if (source !== 'app' || !path) return;
  let r;
  try {
    const res = await apiFetch('check/' + path.split('/').map(encodeURIComponent).join('/'), { cache: 'no-store' });
    if (!res.ok) return;
    r = await res.json();
  } catch { return; }
  if (!currentPath || key(currentPath) !== key(path)) return;        // another file was opened meanwhile
  fileOrigin = { path: currentPath, zone: Number.isInteger(r.zone) ? r.zone : -1, host: String(r.host || ''),
                 referrer: String(r.referrer || ''), scan: String(r.scan || '') };
  applyOrigin();
}

// The status line and the popup, with what is known about where the open file came from.
function applyOrigin() {
  if (isSpecialDoc(currentPath)) { if (specialStats) specialStats(); }
  else { clearTimeout(statsTimer); updateStats(); }
  const o = originOfOpenFile();
  if (o && (o.scan === 'malware' || o.scan === 'blocked'))
    showCodeAlert(o.scan === 'malware'
        ? 'Microsoft Defender — the antivirus in Windows, asked on this computer — knows this file as harmful. Nothing in it ran here. ' +
          'Do not open it in other programs or send it on: delete it, or ask whoever looks after your computer.'
        : 'Your organisation\'s antivirus policy blocks this kind of content. Nothing in it ran here. Ask whoever looks after your computer before you use it.',
      [currentPath], false, o.scan === 'malware' ? '✗ Microsoft Defender flags this file as malware' : '✗ This file is blocked by your antivirus policy');
}

// Safety-report findings about where the file came from (none when nothing is known).
function originFindings() {
  const o = originOfOpenFile();
  if (!o) return [];
  const make = (id, level, title, why, items) =>
    ({ check: SAFETY_CHECKS[16], id, level, title, why, blocked: false, count: 1, items: items.map(what => ({ what, line: null })) });
  const out = [];
  if (o.scan === 'malware')
    out.push(make('defender', 'risk', 'Microsoft Defender recognises this file as malware',
      'Your antivirus (Microsoft Defender, asked on this computer through Windows\' AMSI) knows this file as harmful. Nothing in it ran here. Do not open it in other programs: delete it, or ask whoever looks after your computer.', [o.path]));
  else if (o.scan === 'blocked')
    out.push(make('defender', 'risk', 'Blocked by your organisation\'s antivirus policy',
      'An administrator\'s antivirus policy blocks this kind of content. Nothing in it ran here.', [o.path]));
  if (o.zone >= 3)
    out.push(make('motw', o.zone === 4 ? 'risk' : 'caution', o.zone === 4 ? 'From a restricted (untrusted) site' : 'Downloaded from the internet',
      'Windows marked this file when it was downloaded (Mark of the Web). Most harmful files arrive this way: make sure you know who sent it before you trust its links, commands or attachments.',
      [`Zone: ${ZONES[o.zone]}`, o.host && `Downloaded from: ${o.host}`, o.referrer && `Linked from: ${o.referrer}`].filter(Boolean)));
  return out;
}

// A safety result with the file-origin findings added (the content check itself is not run again).
function withOrigin(r) {
  const extra = originFindings();
  const checked = !!originOfOpenFile();
  if (!extra.length) return { ...r, origin: checked };
  const order = { risk: 0, caution: 1, note: 2 };
  const findings = [...extra, ...r.findings].sort((a, b) => order[a.level] - order[b.level]);
  const count = level => findings.filter(f => f.level === level).reduce((s, f) => s + f.count, 0);
  const counts = { risk: count('risk'), caution: count('caution'), note: count('note') };
  return { ...r, findings, counts, origin: true, level: counts.risk ? 'risk' : counts.caution ? 'caution' : 'safe' };
}

// "⚠ From the internet: site" / "✗ Microsoft Defender: malware" for the status line, or null.
function originGroup() {
  const o = originOfOpenFile();
  if (!o) return null;
  let text = null, title = '', cls = 'warn';
  if (o.scan === 'malware' || o.scan === 'blocked') {
    cls = 'bad';
    text = o.scan === 'malware' ? '✗ Microsoft Defender: malware' : '✗ Blocked by antivirus policy';
    title = 'Microsoft Defender (asked on this computer) ' + (o.scan === 'malware' ? 'knows this file as harmful' : 'blocks this content by policy') + '. Nothing in it ran here.';
  } else if (o.zone >= 3) {
    if (o.zone === 4) cls = 'bad';
    text = `⚠ From ${o.zone === 4 ? 'a restricted site' : 'the internet'}${o.host ? ': ' + siteOf(o.host) : ''}`;
    title = `Mark of the Web: Windows marked this file as downloaded from ${ZONES[o.zone]}${o.host ? ` (${o.host})` : ''}` +
            `${o.referrer ? `, linked from ${o.referrer}` : ''}. Be careful with its links, commands and attachments.`;
  }
  if (!text) return null;
  const g = document.createElement('span');
  g.className = 'group origin-' + cls;
  g.title = title;
  g.textContent = text;
  return g;
}

// ---------------------------------------------------------------- back / forward
const backBtn = document.getElementById('backBtn');
const fwdBtn = document.getElementById('fwdBtn');
const fileName = p => p.split('/').pop();

function updateNavButtons() {
  backBtn.disabled = !navBack.length;
  fwdBtn.disabled = !navFwd.length;
  backBtn.title = navBack.length ? `Back to ${fileName(navBack[navBack.length - 1].path)} (Alt+←)` : 'Back (Alt+←)';
  fwdBtn.title = navFwd.length ? `Forward to ${fileName(navFwd[navFwd.length - 1].path)} (Alt+→)` : 'Forward (Alt+→)';
}

async function goHistory(from, to) {
  if (!from.length) return;
  const target = from.pop();
  const here = currentPath ? { path: currentPath, scroll: content.scrollTop } : null;
  if (await openDoc(target.path, null, { fromHistory: true, scroll: target.scroll })) { if (here) to.push(here); }
  else from.push(target);
  updateNavButtons();
}
const goBack = () => goHistory(navBack, navFwd);
const goForward = () => goHistory(navFwd, navBack);
backBtn.addEventListener('click', goBack);
fwdBtn.addEventListener('click', goForward);
// The mouse's own back / forward buttons.
window.addEventListener('mouseup', ev => {
  if (ev.button === 3) { ev.preventDefault(); goBack(); }
  else if (ev.button === 4) { ev.preventDefault(); goForward(); }
});

// ---------------------------------------------------------------- auto-reload
// When another program saves the open file, show the new version and keep the reading position.
// Unsaved Find & Replace edits are never thrown away: the viewer only says the file changed.
let reloadBusy = false, reloadWarned = null;
setInterval(async () => {
  if (source !== 'app' || !currentPath || reloadBusy || document.hidden || !fileStamp) return;
  reloadBusy = true;
  try {
    const res = await fetch(fsURL(currentPath), { method: 'HEAD', cache: 'no-store' });
    const stamp = res.ok ? res.headers.get('ETag') : null;
    if (!stamp || stamp === fileStamp) return;
    if (isEdited()) {
      if (reloadWarned !== stamp) {
        reloadWarned = stamp;
        showToast('The file was changed on disk. Your unsaved replacements are kept — open it again to see the new version.');
      }
      return;
    }
    const entry = /\.(xlsx|pdf|eml)$/i.test(currentPath) ? await readBinaryDoc(currentPath) : await readDoc(currentPath);
    fileStamp = entry.stamp || stamp;
    currentSource = entry.text;
    currentInfo = entry.info;
    currentBinary = entry.bytes || null;
    resetEdits();
    renderDoc({ keepScroll: true });
    checkOrigin(currentPath);              // the new contents are checked again
    showToast('Updated — the file was changed on disk.');
  } catch { /* file gone or app closing: try again next time */ }
  finally { reloadBusy = false; }
}, 1500);

// Renders currentSource (the file as read, or as edited by Find & Replace).
function renderDoc({ anchor = null, keepScroll = false } = {}) {
  updateReadAloudAvailability();
  const scroll = content.scrollTop;
  if (isSpecialDoc(currentPath)) {
    // Not Markdown (a table, JSON, XML, Excel, a notebook, code or text): no source view to map; only a
    // notebook's Markdown and HTML outputs are checked for code.
    dropHint.hidden = true;
    lastSafety = null;
    renderSpecialDocument();
    if (specialStats) specialStats();
    buildToc();
    buildImageList();
    buildLinkList();
    document.getElementById('docPath').textContent = currentPath + (isEdited() ? '  •  edited (unsaved)' : '');
    document.title = `${isEdited() ? '• ' : ''}${currentPath.split('/').pop()} — ReadSafe Viewer`;
    pdfBtn.disabled = false;
    pdfBtn.title = 'Print or save the rows drawn on the page as a PDF';
    findBtn.disabled = false;
    copyBtn.disabled = !!currentBinary;
    srcBtn.disabled = true;
    cmpBtn.disabled = false;
    document.getElementById('fixErrorsBtn').disabled = typeOf(currentPath)?.id !== 'md';
    updateExportMenuForCurrentFile();
    updateDocumentMenuAvailability();
    for (const li of fileList.children) li.classList.toggle('active', key(li.dataset.path) === key(currentPath));
    if (!findBar.hidden) runFind(keepScroll);
    content.scrollTop = keepScroll ? scroll : 0;
    return;
  }
  const text = currentSource.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, ''); // strip YAML front matter

  slugCounts = new Map();
  dropHint.hidden = true;
  output.replaceChildren(sanitize(md.parse(text), { baseDir: dirOf(currentPath) }));

  markCallouts(output);
  setDirections(output);
  renderLeftoverMath(output);
  highlightCode(output);
  markHiddenChars(output);
  addCopyButtons(output);
  addTableTools(output);
  output.querySelectorAll('.katex').forEach(k => { k.title = 'Click to copy the LaTeX'; });
  markZoomable(output);
  buildToc();
  buildImageList();
  mapSourceLines();
  if (srcIsOpen()) buildSource(); else srcDirty = true;

  document.getElementById('docPath').textContent = currentPath + (isEdited() ? '  •  edited (unsaved)' : '');
  updateStats();
  buildLinkList();
  // Diagrams draw asynchronously; refresh what depends on them once they're done.
  renderDiagrams(output).then(() => {
    markZoomable(output);
    updateStats();
    if (!findBar.hidden) runFind(true);      // diagram labels are searchable once drawn
  });
  if (!findBar.hidden) runFind(keepScroll);

  document.title = `${isEdited() ? '• ' : ''}${currentPath.split('/').pop()} — ReadSafe Viewer`;
  pdfBtn.disabled = false;
  pdfBtn.title = 'Print or save this document as a PDF';
  copyBtn.disabled = false;
  findBtn.disabled = false;
  srcBtn.disabled = false;
  cmpBtn.disabled = false;
  document.getElementById('fixErrorsBtn').disabled = typeOf(currentPath)?.id !== 'md';
  updateExportMenuForCurrentFile();
  updateDocumentMenuAvailability();
  for (const li of fileList.children) li.classList.toggle('active', key(li.dataset.path) === key(currentPath));

  if (keepScroll) content.scrollTop = scroll;
  else if (anchor) scrollToAnchor(anchor);
  else content.scrollTop = 0;
}

// Local files a link may open in a new window. Anything that could run code when opened directly
// (HTML, SVG, scripts, PDFs, programs, …) is never opened that way; the link text stays but is inactive.
const OPENABLE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|mp4|webm|mp3|wav|ogg|txt)$/i;

// Video and audio files the viewer plays (the app hands these out).
const VIDEO_EXT = /\.(mp4|webm)$/i, AUDIO_EXT = /\.(mp3|wav|ogg)$/i;
const MEDIA_FILE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg|mp4|webm|mp3|wav|ogg)$/i;

// Point images/figures/links at the files inside the chosen folder.
// Every address a picture, video, audio, track or SVG <image> could load, except inline pictures, is removed
// (HTML only measured or checked, and diagrams).
function stripResources(root) {
  root.querySelectorAll('img, video, audio, source, track, image').forEach(el => {
    for (const name of ['src', 'srcset', 'poster', 'href', 'xlink:href'])
      if (el.hasAttribute(name) && !(name !== 'srcset' && SAFE_IMG_DATA.test(el.getAttribute(name).trim()))) el.removeAttribute(name);
  });
}

// Runs inside sanitize (pass baseDir), on the inert document, never on content already in the page.
function fixResources(root, baseDir) {
  // Video and audio written like a picture - ![clip](clip.mp4), as GitHub allows - play in a player.
  root.querySelectorAll('img[src]').forEach(img => {
    const src = img.getAttribute('src');
    const file = src.split(/[?#]/)[0];
    const kind = VIDEO_EXT.test(file) ? 'video' : AUDIO_EXT.test(file) ? 'audio' : null;
    if (!kind || isWeb(src)) return;
    const media = img.ownerDocument.createElement(kind);     // made in the inert document: nothing loads yet
    media.setAttribute('src', src);
    media.controls = true;
    media.preload = 'metadata';
    if (img.getAttribute('alt')) media.title = img.getAttribute('alt');
    for (const a of ['width', 'height']) if (img.getAttribute(a)) media.setAttribute(a, img.getAttribute(a));
    img.replaceWith(media);
  });
  // Pictures switched off: no picture in a document is loaded (a picture opened on its own still shows).
  const block = picturesBlocked() && !(currentPath && MEDIA_FILE.test(currentPath) && !MD_RE.test(currentPath));
  root.querySelectorAll('img[src], video[src], audio[src], source[src]').forEach(el => {
    const src = el.getAttribute('src');
    el.dataset.origSrc = src;
    if (block && (el.tagName === 'IMG' || (el.tagName === 'SOURCE' && el.parentElement?.tagName === 'PICTURE')) && !isWeb(src)) {
      markBlocked(el, src);
      return;
    }
    const entry = localEntry(baseDir, src);
    const isImg = el.tagName === 'IMG';
    if (entry) {
      if (isImg && source === 'app') el.addEventListener('error', () => markMissing(el, src, baseDir), { once: true });
      el.src = blobURL(entry);
      return;
    }
    if (isWeb(src)) { markWeb(el, src); return; }
    // Not found: the address is not left in place, where it would be read against the viewer's own address.
    if (!isExternal(src)) {
      if (isImg) markMissing(el, src, baseDir);
      el.removeAttribute('src');
    }
  });
  root.querySelectorAll('img[srcset], source[srcset]').forEach(el => {
    if (block && (el.tagName === 'IMG' || el.parentElement?.tagName === 'PICTURE')) { el.removeAttribute('srcset'); return; }
    el.srcset = el.getAttribute('srcset').split(',').map(part => {
      const [url, ...rest] = part.trim().split(/\s+/);
      if (SAFE_IMG_DATA.test(url)) return part.trim();
      const entry = isWeb(url) ? null : localEntry(baseDir, url);
      return entry ? [blobURL(entry), ...rest].join(' ') : '';
    }).filter(Boolean).join(', ');
  });
  // The other places a document can name a file - a video's poster, an SVG picture, a subtitle track - follow
  // the same rules: inline pictures stay, files in the folder are pointed at, anything else is never loaded.
  for (const [selector, names, picture] of [['video', ['poster'], true], ['image', ['href', 'xlink:href'], true], ['track', ['src'], false]]) {
    root.querySelectorAll(selector).forEach(el => {
      for (const name of names) {
        const value = el.getAttribute(name);
        if (value === null || (picture && SAFE_IMG_DATA.test(value.trim()))) continue;
        const entry = (block && picture) || isWeb(value) ? null : localEntry(baseDir, value);
        if (entry) el.setAttribute(name, blobURL(entry)); else el.removeAttribute(name);
      }
    });
  }
  root.querySelectorAll('a[href]').forEach(a => {
    const href = a.getAttribute('href');
    a.dataset.origHref = href;
    if (href.startsWith('#')) {
      a.addEventListener('click', ev => { ev.preventDefault(); scrollToAnchor(href.slice(1)); });
      return;
    }
    if (/^(https?|mailto):/i.test(href)) {
      a.target = '_blank';
      return;
    }
    const entry = isExternal(href) ? null : (localEntry(baseDir, href) || { path: resolve(baseDir, href), missing: true });
    if (entry && DOC_RE.test(entry.path)) {
      const anchor = href.includes('#') ? href.split('#')[1] : '';
      a.addEventListener('click', ev => { ev.preventDefault(); openDoc(entry.path, anchor); });
    } else if (entry && !entry.missing && OPENABLE.test(entry.path)) {
      // In the app a file opened on its own is sandboxed, and a sandboxed page cannot play video or audio:
      // those open in a new viewer window with its player instead (as "Open with" does).
      a.href = source === 'app' && (VIDEO_EXT.test(entry.path) || AUDIO_EXT.test(entry.path))
        ? new URL('viewer.html?file=' + encodeURIComponent(entry.path), location.href).href
        : blobURL(entry);
      a.target = '_blank';
    } else {
      disableLink(a, entry && !entry.missing
        ? 'Opening this type of file is disabled in preview mode'
        : 'Link target not available');
    }
  });
}

// GitHub-style callouts: a quote whose first line is [!NOTE], [!TIP], [!IMPORTANT], [!WARNING] or [!CAUTION].
// The marker is removed and the title is drawn by CSS (so it is not counted as document text).
const CALLOUT_RE = /^[ \t]*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i;
function markCallouts(root) {
  root.querySelectorAll('blockquote').forEach(bq => {
    const p = bq.firstElementChild;
    const first = p && p.tagName === 'P' ? p.firstChild : null;
    if (!first || first.nodeType !== Node.TEXT_NODE) return;
    const m = CALLOUT_RE.exec(first.data);
    if (!m) return;
    first.data = first.data.slice(m[0].length);
    if (p.firstChild && p.firstChild.nodeName === 'BR') p.firstChild.remove();
    if (!p.textContent.trim() && !p.querySelector('img, svg, .katex, input')) p.remove();
    bq.classList.add('callout', 'callout-' + m[1].toLowerCase());
  });
}

// Each block follows its own language: Arabic, Hebrew… right to left, others left to right.
function setDirections(root) {
  root.querySelectorAll('p, ul, ol, li, h1, h2, h3, h4, h5, h6, blockquote, table, th, td, dl, dt, dd, figcaption, details, summary, caption')
    .forEach(el => { if (!el.hasAttribute('dir')) el.dir = 'auto'; });
}

// A copy button on every code block.
function addCopyButtons(root) {
  root.querySelectorAll('pre > code').forEach(code => {
    const pre = code.parentElement;
    if (pre.parentElement.classList.contains('code-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'code-wrap';
    pre.replaceWith(wrap);
    wrap.append(pre);
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'code-copy';
    b.title = 'Copy the code';
    b.setAttribute('aria-label', 'Copy the code');
    b.addEventListener('click', async ev => {
      ev.stopPropagation();
      const clean = code.cloneNode(true);
      clean.querySelectorAll('.hc-badge').forEach(x => x.remove());   // ¶ Hidden labels are not part of the code
      const ok = await copyToClipboard(clean.textContent);
      b.classList.toggle('done', ok);
      if (!ok) showToast('Could not copy the code.');
      setTimeout(() => b.classList.remove('done'), 1500);
    });
    wrap.append(b);
  });
}

// Tables: click a column header to sort by it (again: reverse; a third time: the original order).
// "⧉ Copy" puts the table on the clipboard so it pastes into Excel or Word as cells; "⬇ CSV" saves it.
// (Button labels are drawn by CSS, so they are not part of the document's text.)
function tableCells(table) {
  return [...table.rows].map(row => [...row.cells].map(cell => {
    const c = cell.cloneNode(true);
    c.querySelectorAll('.hc-badge').forEach(x => x.remove());
    return c.textContent.replace(/\s+/g, ' ').trim();
  }));
}
const tableTsv = table => tableCells(table).map(r => r.join('\t')).join('\r\n');
const tableCsv = table => tableCells(table)
  .map(r => r.map(v => /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v).join(',')).join('\r\n');

function sortValue(text) {
  const n = text.replace(/[\s,%$€£]/g, '');
  return /\d/.test(n) && n !== '' && isFinite(Number(n)) ? Number(n) : null;
}

function addTableTools(root) {
  root.querySelectorAll('table').forEach((table, index) => {
    if (table.parentElement.classList.contains('table-tools')) return;
    const wrap = document.createElement('div');
    wrap.className = 'table-tools';
    table.replaceWith(wrap);
    wrap.append(table);
    const bar = document.createElement('div');
    bar.className = 'table-bar';
    const button = (cls, title, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.title = title;
      b.setAttribute('aria-label', title);
      b.addEventListener('click', onClick);
      bar.append(b);
    };
    button('table-copy', 'Copy the table — pastes into Excel or Word as cells', async () => {
      showToast(await copyToClipboard(tableTsv(table)) ? 'Table copied — paste it into Excel or Word.' : 'Could not copy the table.');
    });
    button('table-csv', 'Save the table as a CSV file', async () => {
      const base = (currentPath || 'table').split('/').pop().replace(MD_RE, '');
      const csv = String.fromCharCode(0xFEFF) + tableCsv(table);         // the mark makes Excel read it as UTF-8
      try {
        const saved = await saveFileAs(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${base}-table-${index + 1}.csv`,
          { description: 'CSV table', accept: { 'text/csv': ['.csv'] } });
        if (saved) showToast(`Saved “${saved}”.`);
      } catch (e) { showToast(`Saving failed: ${e.message}`); }
    });
    wrap.prepend(bar);

    const head = table.tHead && table.tHead.rows[0];
    const body = table.tBodies[0];
    if (!head || !body || body.rows.length < 2) return;
    const original = [...body.rows];
    [...head.cells].forEach((th, col) => {
      th.classList.add('sortable');
      th.tabIndex = 0;
      th.title = 'Click to sort by this column';
      const sort = () => {
        const next = th.dataset.sort === 'asc' ? 'desc' : th.dataset.sort === 'desc' ? '' : 'asc';
        head.querySelectorAll('th').forEach(h => { delete h.dataset.sort; });
        let rows = original;
        if (next) {
          const key = r => (r.cells[col] ? r.cells[col].textContent.trim() : '');
          rows = [...original].sort((a, b) => {
            const x = key(a), y = key(b), nx = sortValue(x), ny = sortValue(y);
            const c = nx !== null && ny !== null ? nx - ny : x.localeCompare(y, undefined, { numeric: true, sensitivity: 'base' });
            return next === 'asc' ? c : -c;
          });
          th.dataset.sort = next;
        }
        body.append(...rows);
      };
      th.addEventListener('click', sort);
      th.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); sort(); } });
    });
  });
}

// ---------------------------------------------------------------- CSV / TSV tables
// A .csv or .tsv file is shown as a table of plain text: every cell goes into the page with textContent,
// so nothing in the file can become markup, a link, a picture or code. Rows are sorted and filtered in
// memory and drawn a page at a time, so large files stay quick.
const TABLE_RE = /\.(csv|tsv)$/i;
const DOC_RE = { test: p => !!typeOf(p) };       // every kind of file in FILE_TYPES
const CSV_PAGE = 500;
const csvCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const DELIM_NAMES = { ',': 'comma', ';': 'semicolon', '\t': 'tab', '|': 'vertical bar' };
let csvState = null;

// Rows of delimited text (RFC 4180: a quoted field may hold the delimiter, line breaks and "" for a quote).
function parseDelimited(text, delim) {
  const rows = [];
  let row = [], start = 0, i = 0;
  const n = text.length;
  while (i <= n) {
    if (i < n && text[i] === '"' && i === start) {           // quoted field
      let value = '', j = i + 1;
      for (;;) {
        const q = text.indexOf('"', j);
        if (q < 0) { value += text.slice(j); j = n; break; }
        value += text.slice(j, q);
        if (text[q + 1] === '"') { value += '"'; j = q + 2; continue; }
        j = q + 1; break;
      }
      // Anything between the closing quote and the next delimiter or line break is kept as written.
      let k = j;
      while (k < n && text[k] !== delim && text[k] !== '\n' && text[k] !== '\r') k++;
      row.push(value + text.slice(j, k));
      i = k;
    } else {
      let k = i;
      while (k < n && text[k] !== delim && text[k] !== '\n' && text[k] !== '\r') k++;
      row.push(text.slice(i, k));
      i = k;
    }
    if (i >= n) { rows.push(row); break; }
    if (text[i] === delim) { i++; start = i; if (i === n) { row.push(''); rows.push(row); break; } continue; }
    i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1;      // line break
    rows.push(row); row = []; start = i;
    if (i === n) break;
  }
  while (rows.length && rows[rows.length - 1].every(c => c === '')) rows.pop();
  return rows;
}

// The separator: an Excel "sep=" first line, tab for .tsv, else the one that splits the first lines most evenly.
function detectDelimiter(text, path) {
  const sep = /^sep=([,;\t|])\r?\n/i.exec(text);
  if (sep) return { delim: sep[1], skip: sep[0].length };
  if (/\.tsv$/i.test(path)) return { delim: '\t', skip: 0 };
  const lines = text.slice(0, 50000).split(/\r\n|\n|\r/).filter(l => l.trim()).slice(0, 25);
  let best = ',', bestScore = 0;
  for (const d of [',', ';', '\t', '|']) {
    const counts = lines.map(l => l.replace(/"[^"]*"/g, '').split(d).length - 1);
    if (!counts.length || !counts[0]) continue;
    const score = counts.filter(c => c === counts[0]).length * 1000 + counts[0];
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return { delim: best, skip: 0 };
}

// A column filter: plain text matches anywhere in the cell (case does not matter); >, <, >=, <=, = and !=
// followed by a number compare numbers; = and != followed by text compare the whole cell.
function compileFilter(text) {
  const t = text.trim();
  if (!t) return null;
  const m = /^(>=|<=|!=|>|<|=)\s*(.*)$/.exec(t);
  if (m) {
    const op = m[1], arg = m[2].trim(), num = sortValue(arg);
    if (num !== null) {
      return cell => {
        const v = sortValue(cell.trim());
        if (v === null) return false;
        return op === '>' ? v > num : op === '<' ? v < num : op === '>=' ? v >= num : op === '<=' ? v <= num : op === '=' ? v === num : v !== num;
      };
    }
    if (op === '=' || op === '!=') {
      const want = arg.toLocaleLowerCase();
      return op === '=' ? cell => cell.trim().toLocaleLowerCase() === want : cell => cell.trim().toLocaleLowerCase() !== want;
    }
  }
  const want = t.toLocaleLowerCase();
  return cell => cell.toLocaleLowerCase().includes(want);
}

function renderTableDocument() {
  const text = currentSource.replace(/^﻿/, '');
  const { delim, skip } = detectDelimiter(text, currentPath);
  const rows = parseDelimited(text.slice(skip), delim);
  let width = 0;
  for (const r of rows) if (r.length > width) width = r.length;
  const keep = csvState && csvState.path === currentPath ? csvState : null;     // same file again (reload): keep the view
  csvState = { path: currentPath, delim, rows, width, header: keep ? keep.header : true,
               sortCol: keep ? keep.sortCol : -1, sortDir: keep ? keep.sortDir : '',
               filter: keep ? keep.filter : '', colFilters: keep ? keep.colFilters : [],
               hidden: keep ? keep.hidden : new Set(), shown: CSV_PAGE };
  buildCsvView();
}

let csvGraphOptions = null;

// Analyze distinct directed connections. Strongly connected components identify cycles
// without enumerating every possible cycle. Iterative traversal avoids recursion limits.
function analyzeCsvGraph(rows, from, to) {
  const nodes = new Map();
  const node = name => {
    if (!nodes.has(name)) nodes.set(name, { out: new Set(), incoming: new Set(), degree: 0 });
    return nodes.get(name);
  };
  let scanned = 0, skipped = 0, edges = 0, duplicates = 0;
  for (const row of rows) {
    if (scanned >= 20000) break;
    scanned++;
    const a = (row[from] || '').trim(), b = (row[to] || '').trim();
    if (!a && !b) { skipped++; continue; }
    const needed = Number(!!a && !nodes.has(a)) + Number(!!b && b !== a && !nodes.has(b));
    if (nodes.size + needed > 5000) { skipped++; continue; }
    if (a) node(a);
    if (b) node(b);
    if (!a || !b) { skipped++; continue; }
    const x = node(a), y = node(b);
    if (x.out.has(b)) { duplicates++; continue; }
    x.out.add(b); y.incoming.add(a); x.degree++; y.degree++; edges++;
  }
  const seen = new Set(), order = [];
  for (const name of nodes.keys()) {
    if (seen.has(name)) continue;
    seen.add(name);
    const stack = [[name, nodes.get(name).out.values()]];
    while (stack.length) {
      const top = stack[stack.length - 1], next = top[1].next();
      if (next.done) { order.push(top[0]); stack.pop(); }
      else if (!seen.has(next.value)) { seen.add(next.value); stack.push([next.value, nodes.get(next.value).out.values()]); }
    }
  }
  seen.clear();
  const cycles = [];
  for (const name of order.reverse()) {
    if (seen.has(name)) continue;
    const component = [], stack = [name]; seen.add(name);
    while (stack.length) {
      const n = stack.pop(); component.push(n);
      for (const p of nodes.get(n).incoming) if (!seen.has(p)) { seen.add(p); stack.push(p); }
    }
    if (component.length > 1 || nodes.get(name).out.has(name)) cycles.push(component);
  }
  seen.clear();
  const components = [];
  for (const name of nodes.keys()) {
    if (seen.has(name)) continue;
    const component = [], stack = [name]; seen.add(name);
    while (stack.length) {
      const n = stack.pop(), v = nodes.get(n); component.push(n);
      for (const p of [...v.out, ...v.incoming]) if (!seen.has(p)) { seen.add(p); stack.push(p); }
    }
    components.push(component);
  }
  const isolated = [...nodes.keys()].filter(n => !nodes.get(n).degree);
  const ranked = [...nodes.keys()].sort((a,b) => nodes.get(b).degree - nodes.get(a).degree);
  return { nodes, edges, duplicates, skipped, unscanned: rows.length - scanned, components, cycles, isolated, ranked };
}

// Draw a bounded, local graph directly from two columns. Labels are inserted as text.
// Filter directed edges by label and optionally traverse from a node. A visited
// distance map bounds traversal even when the graph contains cycles.
function filterCsvGraphRows(rows, options) {
  const f = options.filter || {}, from = options.from, to = options.to;
  const label = (r) => f.labelColumn >= 0 ? (r[f.labelColumn] || '').trim() : '';
  const name = (r, col) => (r[col] || '').trim();
  const query = (f.node || '').trim().toLocaleLowerCase(), relation = (f.relation || '').trim().toLocaleLowerCase();
  const valid = rows.filter(r => name(r, from) && name(r, to) && (!relation || label(r).toLocaleLowerCase().includes(relation)));
  if (!query) return valid;
  const roots = new Set();
  for (const r of valid) for (const n of [name(r, from), name(r, to)]) if (n.toLocaleLowerCase().includes(query)) roots.add(n);
  const adjacency = new Map();
  const link = (a,b) => { if (!adjacency.has(a)) adjacency.set(a, []); adjacency.get(a).push(b); };
  for (const r of valid) {
    const a = name(r, from), b = name(r, to);
    if (f.direction !== 'incoming') link(a,b);
    if (f.direction !== 'outgoing') link(b,a);
  }
  const depth = Math.max(1, Math.min(10, Number(f.depth) || 1));
  const distance = new Map([...roots].map(n => [n, 0])), queue = [...roots];
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i], d = distance.get(n);
    if (d >= depth) continue;
    for (const next of adjacency.get(n) || []) if (!distance.has(next)) { distance.set(next, d + 1); queue.push(next); }
  }
  return valid.filter(r => {
    const a = name(r, from), b = name(r, to), da = distance.get(a), db = distance.get(b);
    return (f.direction !== 'incoming' && da !== undefined && da < depth) ||
      (f.direction !== 'outgoing' && db !== undefined && db < depth);
  });
}

function csvGraphFilters(s, options, onChange) {
  const make = csvMake, panel = make('details', 'csv-analysis'), body = make('div', 'csv-analysis-body');
  panel.append(make('summary', '', 'Graph filters'), body);
  const controls = make('div', 'csv-analysis-metrics');
  const initial = () => ({ node: '', relation: '', direction: 'both', depth: 1, labelColumn: -1 });
  if (!options.filter) options.filter = initial();
  const f = options.filter;
  const field = (title, el) => { const label = make('label', 'csv-option', title + ' '); label.append(el); controls.append(label); };
  const node = make('input', 'csv-search'); node.type = 'search'; node.placeholder = 'Node name'; node.value = f.node;
  const relation = make('input', 'csv-search'); relation.type = 'search'; relation.placeholder = 'Relationship'; relation.value = f.relation;
  const column = make('select', 'csv-btn');
  const none = make('option', '', 'No label column'); none.value = '-1'; column.append(none);
  s.head.forEach((name,i) => { const o = make('option', '', name); o.value = i; column.append(o); });
  column.value = String(f.labelColumn);
  const direction = make('select', 'csv-btn');
  for (const [v,t] of [['both','Both'],['outgoing','Outgoing'],['incoming','Incoming']]) {
    const o = make('option', '', t); o.value = v; direction.append(o);
  }
  direction.value = f.direction;
  const depth = make('input', 'csv-btn'); depth.type = 'number'; depth.min = 1; depth.max = 10; depth.value = f.depth;
  field('Node', node); field('Label column', column); field('Label contains', relation); field('Direction', direction); field('Depth', depth);
  const apply = () => {
    Object.assign(f, { node: node.value, relation: relation.value, labelColumn: Number(column.value),
      direction: direction.value, depth: Math.max(1, Math.min(10, Math.floor(Number(depth.value) || 1))) });
    onChange();
  };
  const applyBtn = make('button', 'csv-btn', 'Apply'); applyBtn.type = 'button'; applyBtn.addEventListener('click', apply);
  const reset = make('button', 'csv-btn', 'Reset'); reset.type = 'button';
  reset.addEventListener('click', () => {
    Object.assign(f, initial()); node.value = relation.value = ''; column.value = '-1'; direction.value = 'both'; depth.value = 1; onChange();
  });
  controls.append(applyBtn, reset);
  body.append(controls, make('p', 'csv-info', 'Node matches are case insensitive. Depth follows the selected direction from matching nodes. Leave Node empty to include all connections.'));
  return panel;
}

// Export only generated geometry and escaped labels. No document markup is copied into the report.
function graphExportControls(s, current) {
  const bar = csvMake('div', 'csv-bar'), scope = csvMake('select', 'csv-btn');
  scope.setAttribute('aria-label', 'Graph export scope');
  for (const [value, label] of [['current', 'Current view'], ['full', 'Full filtered graph']]) {
    const o = csvMake('option', '', label); o.value = value; scope.append(o);
  }
  bar.append(csvMake('span', 'csv-info', 'Export graph'), scope);
  const escape = v => String(v).replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '')
    .replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function model() {
    const snapshot = current(scope.value);
    if (!snapshot || !snapshot.nodes.length) throw new Error('No graph nodes to export.');
    return snapshot;
  }
  function svgFor(m) {
    const width = 1400, height = Math.max(600, Math.ceil(m.nodes.length / 8) * 65);
    const positions = new Map(m.nodes.map((n, i) => [n.name, m.positions?.get(n.name) ||
      { x: 90 + (i % 8) * 170, y: 40 + Math.floor(i / 8) * 65 }]));
    const bounds = [...positions.values()];
    const minX = Math.min(...bounds.map(p => p.x)) - 90, minY = Math.min(...bounds.map(p => p.y)) - 35;
    const w = Math.max(200, Math.max(...bounds.map(p => p.x)) - minX + 90);
    const h = Math.max(120, Math.max(...bounds.map(p => p.y)) - minY + 35);
    let lines = '', nodes = '';
    for (const e of m.edges) {
      const a = positions.get(e.from), b = positions.get(e.to);
      if (!a || !b) continue;
      lines += '<line x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y + '" stroke="#7894ad" stroke-width="1.4"/>';
      if (e.label) lines += '<text x="' + ((a.x + b.x) / 2) + '" y="' + ((a.y + b.y) / 2 - 3) +
        '" font-family="Segoe UI,Arial,sans-serif" font-size="10" fill="#40566b">' + escape(e.label) + '</text>';
    }
    for (const n of m.nodes) {
      const p = positions.get(n.name);
      nodes += '<g><title>' + escape(n.name) + '</title><circle cx="' + p.x + '" cy="' + p.y +
        '" r="6" fill="#1673a5"/><text x="' + (p.x + 9) + '" y="' + (p.y + 4) +
        '" font-family="Segoe UI,Arial,sans-serif" font-size="12" fill="#19334b">' + escape(n.name) + '</text></g>';
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + Math.min(1400, height) +
      '" viewBox="' + [minX,minY,w,h].join(' ') + '"><rect x="' + minX + '" y="' + minY + '" width="' + w +
      '" height="' + h + '" fill="white"/>' + lines + nodes + '</svg>';
  }
  async function save(format) {
    try {
      const m = model(), svg = svgFor(m);
      let blob, ext = format;
      if (format === 'svg') blob = new Blob([svg], { type: 'image/svg+xml' });
      else if (format === 'png') {
        const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        try {
          const img = new Image();
          await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
          const canvas = document.createElement('canvas'); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d'); ctx.fillStyle = 'white'; ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0);
          blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
          if (!blob) throw new Error('PNG conversion failed.');
        } finally { URL.revokeObjectURL(url); }
      } else {
        const rows = m.edges.map(e => '<tr><td>' + escape(e.from) + '</td><td>' + escape(e.to) +
          '</td><td>' + escape(e.label || '') + '</td></tr>').join('');
        const html = '<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
          '<title>Graph report</title><style>body{font:15px Segoe UI,Arial;max-width:1100px;margin:2rem auto;color:#19334b}svg{width:100%;height:auto;border:1px solid #ccd7df}td,th{padding:.4rem;border-bottom:1px solid #ccd7df;text-align:left}table{border-collapse:collapse;width:100%}</style>' +
          '<h1>Graph report</h1><p>' + escape(s.path) + ' · ' + m.nodes.length + ' nodes · ' + m.edges.length +
          ' edges · ' + escape(scope.selectedOptions[0].textContent) + '</p>' + svg +
          '<h2>Connections</h2><table><thead><tr><th>From</th><th>To</th><th>Label</th></tr></thead><tbody>' + rows + '</tbody></table></html>';
        blob = new Blob([html], { type: 'text/html' });
      }
      const types = { svg: 'image/svg+xml', png: 'image/png', html: 'text/html' };
      const name = (s.path.split('/').pop().replace(/\.[^.]+$/, '') || 'graph') + '-graph.' + ext;
      await saveFileAs(blob, name, { description: format.toUpperCase(), accept: { [types[format]]: ['.' + ext] } });
    } catch (e) { showToast('Graph export failed: ' + e.message); }
  }
  for (const format of ['svg', 'png', 'html']) {
    const b = csvMake('button', 'csv-btn', format.toUpperCase()); b.type = 'button';
    b.addEventListener('click', () => save(format)); bar.append(b);
  }
  bar.append(csvMake('span', 'csv-info', 'Maximum 400 nodes / 1,500 edges'));
  return bar;
}
function graphExportModel(rows, options, positions = null) {
  const nodes = new Map(), edges = [];
  for (const row of rows) {
    const from = (row[options.from] || '').trim(), to = (row[options.to] || '').trim();
    if (!from || !to || edges.length >= 1500 || nodes.size + Number(!nodes.has(from)) + Number(!nodes.has(to) && from !== to) > 400) continue;
    nodes.set(from, { name: from }); nodes.set(to, { name: to });
    edges.push({ from, to, label: options.label < 0 ? '' : (row[options.label] || '').trim() });
  }
  return { nodes: [...nodes.values()], edges, positions };
}
function renderCsvGraph(s) {
  const make = csvMake, options = csvGraphOptions;
  if (options.layout === 'network') { renderCsvNetwork(s); return; }
  const view = make('div', 'csv-view'), bar = make('div', 'csv-bar');
  const button = (text, action, active = false) => {
    const b = make('button', 'csv-btn' + (active ? ' on' : ''), text);
    b.type = 'button'; b.addEventListener('click', action); return b;
  };
  const redraw = () => renderCsvGraph(s);
  bar.append(button('▦ Table', () => { options.graph = false; buildCsvView(); }),
    button('▤ Connections', () => {}, true),
    button('◇ Network', () => { options.layout = 'network'; redraw(); }));
  const info = make('p', 'csv-info'), list = make('div', 'csv-connections');
  const search = make('input', 'csv-search'); search.type = 'search'; search.placeholder = 'Filter connections…';
  search.setAttribute('aria-label', 'Filter connections');
  const choose = (label, field, optional) => {
    const wrap = make('label', 'csv-option', label + ' '), select = make('select', 'csv-btn');
    if (optional) { const o = make('option', '', 'None'); o.value = '-1'; select.append(o); }
    s.head.forEach((name, i) => { const o = make('option', '', (i + 1) + '. ' + name); o.value = i; select.append(o); });
    select.value = String(options[field]);
    select.addEventListener('change', () => { options[field] = Number(select.value); page = 0; draw(); });
    wrap.append(select); bar.append(wrap);
  };
  let page = 0, selectedFinding = null, analysis = null;
  let visibleRows = [];
  let graphRows = filterCsvGraphRows(s.data, options);
  const filters = csvGraphFilters(s, options, () => {
    graphRows = filterCsvGraphRows(s.data, options); page = 0; updateAnalysis(); draw();
  });
  choose('From', 'from', false); choose('To', 'to', false); choose('Edge label', 'label', true);
  bar.append(search);
  const analysisPanel = make('details', 'csv-analysis');
  const summary = make('summary', '', 'Graph analysis');
  const analysisBody = make('div', 'csv-analysis-body');
  analysisPanel.append(summary, analysisBody);
  function updateAnalysis() {
    selectedFinding = null;
    analysis = analyzeCsvGraph(graphRows, options.from, options.to);
    analysisBody.replaceChildren();
    const a = analysis;
    const metrics = make('div', 'csv-analysis-metrics');
    const finding = (label, members) => {
      const b = button(label, () => {
        selectedFinding = members ? new Set(members) : null;
        page = 0; draw();
        metrics.querySelectorAll('button').forEach(el => el.classList.toggle('on', el === b));
      });
      metrics.append(b);
    };
    finding('All nodes · ' + fmt(a.nodes.size), null);
    finding('Largest component · ' + fmt(Math.max(0, ...a.components.map(c => c.length))) + ' nodes',
      a.components.reduce((best, c) => c.length > best.length ? c : best, []));
    metrics.append(make('span', 'csv-info', fmt(a.components.length) + ' weak components'));
    finding('Cycle groups · ' + fmt(a.cycles.length), a.cycles.flat());
    finding('Isolated · ' + fmt(a.isolated.length), a.isolated);
    finding('Highest degree', a.ranked.slice(0, 10));
    analysisBody.append(metrics, make('p', 'csv-info', 'Components ignore edge direction. Cycle groups are strongly connected sets, including self-loops. Degree counts distinct incoming and outgoing edges.'));
    if (a.unscanned || a.skipped) analysisBody.append(make('p', 'csv-info', fmt(a.unscanned) + ' rows beyond the 20,000 row limit · ' + fmt(a.skipped) + ' incomplete or over the 5,000 node limit.'));
    const select = make('select', 'csv-btn');
    const all = make('option', '', 'Choose a component or cycle group'); all.value = ''; select.append(all);
    const findings = [...a.components.map((v,i) => ({ label: 'Component ' + (i+1) + ' · ' + plural(v.length, 'node'), members: v })),
      ...a.cycles.map((v,i) => ({ label: 'Cycle group ' + (i+1) + ' · ' + plural(v.length, 'node'), members: v }))];
    findings.slice(0, 500).forEach((f,i) => { const o = make('option', '', f.label); o.value = i; select.append(o); });
    select.setAttribute('aria-label', 'Select an individual graph finding');
    select.addEventListener('change', () => {
      selectedFinding = select.value === '' ? null : new Set(findings[Number(select.value)].members);
      page = 0; draw();
    });
    analysisBody.append(select);
    if (findings.length > 500) analysisBody.append(make('p', 'csv-info', 'Showing the first 500 groups in the selector.'));
    analysisBody.append(make('p', 'csv-info', 'Distinct edges · ' + fmt(a.edges) + ' · Duplicate endpoint pairs · ' + fmt(a.duplicates)));
  }
  const pager = make('div', 'csv-bar'), pageInfo = make('span', 'csv-info');
  const previous = button('← Previous', () => { page--; draw(); });
  const next = button('Next →', () => { page++; draw(); });
  pager.append(previous, pageInfo, next);
  function draw() {
    const query = search.value.trim().toLocaleLowerCase(), groups = new Map();
    let count = 0, empty = 0;
    for (const row of graphRows) {
      const from = (row[options.from] || '').trim(), to = (row[options.to] || '').trim();
      const label = options.label < 0 ? '' : (row[options.label] || '').trim();
      if (!from || !to) { empty++; continue; }
      if (selectedFinding && !selectedFinding.has(from) && !selectedFinding.has(to)) continue;
      if (query && ![from, to, label].some(v => v.toLocaleLowerCase().includes(query))) continue;
      if (!groups.has(from)) groups.set(from, new Map());
      const targets = groups.get(from), key = JSON.stringify([to, label]);
      const entry = targets.get(key) || { to, label, count: 0 }; entry.count++; targets.set(key, entry); count++;
    }
    const sources = [...groups.entries()], size = 15, pages = Math.max(1, Math.ceil(sources.length / size));
    page = Math.max(0, Math.min(page, pages - 1));
    visibleRows = [];
    for (const [from, targets] of sources.slice(page * size, (page + 1) * size))
      for (const entry of targets.values())
        for (let i = 0; i < entry.count && visibleRows.length < 1500; i++) {
          const row = []; row[options.from] = from; row[options.to] = entry.to;
          if (options.label >= 0) row[options.label] = entry.label;
          visibleRows.push(row);
        }
    info.textContent = plural(sources.length, 'source') + ' · ' + plural(count, 'connection row') + ' of ' + fmt(s.data.length) + ' total rows' +
      (empty ? ' · ' + fmt(empty) + ' rows with empty endpoints' : '');
    pageInfo.textContent = 'Page ' + (page + 1) + ' of ' + pages;
    previous.disabled = page === 0; next.disabled = page + 1 >= pages;
    list.replaceChildren();
    for (const [from, targets] of sources.slice(page * size, (page + 1) * size)) {
      const row = make('div', 'csv-connection-row');
      const source = make('div', 'csv-connection-node', from); source.title = from;
      if (selectedFinding?.has(from)) source.classList.add('csv-finding-node');
      const destinations = make('div', 'csv-connection-targets');
      const entries = [...targets.values()];
      const addTarget = entry => {
        const edge = make('div', 'csv-connection-edge');
        const arrow = make('span', 'csv-connection-arrow', entry.label ? '→ ' + entry.label + ' →' : '→');
        const target = make('div', 'csv-connection-node', entry.to + (entry.count > 1 ? ' × ' + entry.count : ''));
        if (selectedFinding?.has(entry.to)) target.classList.add('csv-finding-node');
        target.title = entry.to; edge.append(arrow, target); destinations.append(edge);
      };
      entries.slice(0, 50).forEach(addTarget);
      if (entries.length > 50) {
        const more = button('Show ' + fmt(entries.length - 50) + ' more targets', () => {
          more.remove(); entries.slice(50).forEach(addTarget);
        });
        destinations.append(more);
      }
      row.append(source, destinations); list.append(row);
    }
    if (!sources.length) list.append(make('p', 'csv-info', 'No matching connections.'));
  }
  search.addEventListener('input', () => { page = 0; draw(); });
  const refreshAnalysis = () => { updateAnalysis(); draw(); };
  bar.querySelectorAll('select').forEach(select => select.addEventListener('change', () => {
    graphRows = filterCsvGraphRows(s.data, options); refreshAnalysis();
  }));
  const exportBar = graphExportControls(s, scope => graphExportModel(scope === 'current' ? visibleRows :
    graphRows.filter(row => (!selectedFinding || selectedFinding.has((row[options.from] || '').trim()) || selectedFinding.has((row[options.to] || '').trim())) &&
      (!search.value.trim() || [row[options.from], row[options.to], row[options.label]].some(v => (v || '').toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase())))), options));
  view.append(bar, exportBar, filters, analysisPanel, info, pager, list); (s.host || output).replaceChildren(view); refreshAnalysis();
}

function renderCsvNetwork(s) {
  const make = csvMake, options = s.map?.options || csvGraphOptions;
  const view = make('div', 'csv-view'), bar = make('div', 'csv-bar');
  const button = (text, action, active = false) => {
    const b = make('button', 'csv-btn' + (active ? ' on' : ''), text);
    b.type = 'button'; b.addEventListener('click', action); return b;
  };
  if (!s.map) bar.append(button('▦ Table', () => { options.graph = false; buildCsvView(); }),
    button('▤ Connections', () => { options.layout = 'connections'; renderCsvGraph(s); }),
    button('◇ Network', () => {}, true));
  const info = make('p', 'csv-info');
  const filters = csvGraphFilters(s, options, () => load());
  const surface = make('div', 'csv-network');
  const canvas = make('canvas', 'csv-network-canvas');
  canvas.setAttribute('aria-label', 'Interactive network graph. Use the node search and controls to explore.');
  canvas.tabIndex = 0;
  const ctx = canvas.getContext('2d');
  const side = make('div', 'csv-network-detail');
  const search = make('input', 'csv-search');
  search.type = 'search'; search.placeholder = 'Find a node…'; search.setAttribute('aria-label', 'Find a node');
  const matches = make('div', 'csv-network-matches');
  const detail = make('div', 'csv-network-selection');
  side.append(search, matches, detail);
  surface.append(canvas, side);
  let nodes = [], edges = [], selected = null, width = 1, height = 1, scale = 1, tx = 0, ty = 0;
  let touched = false, frame = 0, dragging = null, pointer = null, ticks = 0;
  const choose = (label, field, optional) => {
    const wrap = make('label', 'csv-option', label + ' '), select = make('select', 'csv-btn');
    if (optional) { const o = make('option', '', 'None'); o.value = '-1'; select.append(o); }
    s.head.forEach((name, i) => { const o = make('option', '', (i + 1) + '. ' + name); o.value = i; select.append(o); });
    select.value = String(options[field]);
    select.addEventListener('change', () => { options[field] = Number(select.value); load(); });
    wrap.append(select); bar.append(wrap);
  };
  if (!s.map) {
  choose('From', 'from', false); choose('To', 'to', false); choose('Edge label', 'label', true);
  }
  const layoutLabel = make('label', 'csv-option', 'Layout ');
  const layoutSelect = make('select', 'csv-btn');
  for (const [value, label] of [['hierarchical', 'Hierarchical'], ['circular', 'Circular'], ['radial', 'Radial'], ['network', 'Network']]) {
    const option = make('option', '', label); option.value = value; layoutSelect.append(option);
  }
  layoutSelect.value = options.arrangement || 'hierarchical';
  layoutSelect.addEventListener('change', () => { options.arrangement = layoutSelect.value; arrange(); fit(); });
  layoutLabel.append(layoutSelect); bar.append(layoutLabel);
  bar.append(button('Fit', fit), button('−', () => zoomAt(.8, width / 2, height / 2)),
    button('+', () => zoomAt(1.25, width / 2, height / 2)),
    button('Rearrange', () => { arrange(); fit(); }));
  const zoomText = make('span', 'csv-info'); bar.append(zoomText);
  function seed() {
    const radius = Math.max(90, Math.sqrt(nodes.length) * 24);
    nodes.forEach((n, i) => {
      const angle = i * 2.3999632297, r = radius * Math.sqrt((i + 1) / nodes.length);
      n.x = Math.cos(angle) * r; n.y = Math.sin(angle) * r; n.vx = n.vy = 0;
    });
  }
  // Stable ordering makes the same data produce the same layout on each opening.
  function arrange() {
    cancelAnimationFrame(frame);
    if (!nodes.length) return;
    const layout = options.arrangement || 'hierarchical';
    seed();
    if (layout === 'network') { animate(); return; }
    const adjacency = new Map(nodes.map(n => [n, new Set()]));
    const outgoing = new Map(nodes.map(n => [n, new Set()]));
    const incoming = new Map(nodes.map(n => [n, new Set()]));
    for (const e of edges) {
      adjacency.get(e.a).add(e.b); adjacency.get(e.b).add(e.a);
      outgoing.get(e.a).add(e.b); incoming.get(e.b).add(e.a);
    }
    const visited = new Set(), components = [];
    for (const root of nodes) {
      if (visited.has(root)) continue;
      const group = [root]; visited.add(root);
      for (let i = 0; i < group.length; i++) for (const n of adjacency.get(group[i])) {
        if (!visited.has(n)) { visited.add(n); group.push(n); }
      }
      components.push(group);
    }
    const cellSizes = [];
    for (const group of components) {
      const root = group.reduce((best, n) => adjacency.get(n).size > adjacency.get(best).size ? n : best);
      const depth = new Map(), queue = [];
      const add = n => { if (!depth.has(n)) { depth.set(n, 0); queue.push(n); } };
      if (layout === 'hierarchical') {
        for (const n of group) if (![...incoming.get(n)].some(p => p !== n)) add(n);
        if (!queue.length) add(root);
      } else add(root);
      for (let i = 0; i < queue.length; i++) {
        const n = queue[i], next = layout === 'hierarchical' ? outgoing.get(n) : adjacency.get(n);
        for (const m of next) if (!depth.has(m)) { depth.set(m, depth.get(n) + 1); queue.push(m); }
      }
      for (const n of group) if (!depth.has(n)) depth.set(n, 0);
      const layers = [];
      for (const n of group) { const d = depth.get(n); (layers[d] || (layers[d] = [])).push(n); }
      if (layout === 'circular') {
        const radius = group.length === 1 ? 0 : Math.max(55, group.length * 9);
        group.forEach((n,i) => { const angle = 2 * Math.PI * i / group.length - Math.PI/2; n.x = radius * Math.cos(angle); n.y = radius * Math.sin(angle); });
      } else if (layout === 'radial') {
        layers.forEach((layer,d) => {
          const radius = d ? Math.max(d * 75, layer.length * 11) : 0;
          layer.forEach((n,i) => { const angle = 2 * Math.PI * i / layer.length - Math.PI/2; n.x = radius * Math.cos(angle); n.y = radius * Math.sin(angle); });
        });
      } else {
        layers.forEach((layer,d) => layer.forEach((n,i) => { n.x = (i - (layer.length-1)/2) * 85; n.y = d * 75; }));
      }
      const xs = group.map(n => n.x), ys = group.map(n => n.y);
      const minX = Math.min(...xs), minY = Math.min(...ys);
      cellSizes.push([Math.max(...xs)-minX+80, Math.max(...ys)-minY+80]);
      group.forEach(n => { n.x -= minX - 40; n.y -= minY - 40; });
    }
    const columns = Math.ceil(Math.sqrt(components.length));
    const widths = Array(columns).fill(0), heights = Array(Math.ceil(components.length / columns)).fill(0);
    cellSizes.forEach(([w,h],i) => { widths[i%columns] = Math.max(widths[i%columns], w); heights[Math.floor(i/columns)] = Math.max(heights[Math.floor(i/columns)], h); });
    components.forEach((group,i) => {
      const x = widths.slice(0,i%columns).reduce((a,b) => a+b+30,0);
      const y = heights.slice(0,Math.floor(i/columns)).reduce((a,b) => a+b+30,0);
      group.forEach(n => { n.x += x; n.y += y; });
    });
  }
  function fit() {
    if (!nodes.length) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nodes) { minX = Math.min(minX, n.x); maxX = Math.max(maxX, n.x); minY = Math.min(minY, n.y); maxY = Math.max(maxY, n.y); }
    scale = Math.min(1.5, Math.max(.08, Math.min((width - 70) / Math.max(80, maxX - minX), (height - 70) / Math.max(80, maxY - minY))));
    tx = width / 2 - (minX + maxX) / 2 * scale; ty = height / 2 - (minY + maxY) / 2 * scale;
    paint();
  }
  function zoomAt(factor, x, y) {
    touched = !!s.map;                 // the map stops refitting itself once someone moves it
    const next = Math.max(.08, Math.min(5, scale * factor));
    tx = x - (x - tx) * next / scale; ty = y - (y - ty) * next / scale; scale = next; paint();
  }
  function paint() {
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, width, height);
    ctx.translate(tx, ty); ctx.scale(scale, scale);
    const k = s.map ? 1 / scale : 1;      // the code map keeps circles, arrows and names the same size at every zoom
    const neighbors = new Set();
    if (selected) for (const e of edges) { if (e.a === selected) neighbors.add(e.b); if (e.b === selected) neighbors.add(e.a); }
    for (const e of edges) {
      const active = !selected || e.a === selected || e.b === selected;
      ctx.globalAlpha = !active ? .12 : s.map && !selected && edges.length > 60 ? .4 : .8; ctx.strokeStyle = active && selected ? '#0284c7' : '#8495aa';
      ctx.fillStyle = ctx.strokeStyle; ctx.lineWidth = (active && selected ? 2 : 1.1) * k;
      const a = e.a, b = e.b;
      if (a === b) { ctx.beginPath(); ctx.arc(a.x + 9, a.y - 9, 13, .2, Math.PI * 2); ctx.stroke(); continue; }
      const angle = Math.atan2(b.y - a.y, b.x - a.x), r = (8 + (b.size || 0)) * k;
      const x = b.x - Math.cos(angle) * r, y = b.y - Math.sin(angle) * r;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(x, y); ctx.stroke();
      if (scale > .35 || s.map) {
        ctx.beginPath(); ctx.moveTo(x, y);
        ctx.lineTo(x - 7 * k * Math.cos(angle - .45), y - 7 * k * Math.sin(angle - .45));
        ctx.lineTo(x - 7 * k * Math.cos(angle + .45), y - 7 * k * Math.sin(angle + .45)); ctx.closePath(); ctx.fill();
      }
      if (selected && active && e.label && scale > .6 && !s.map) {
        ctx.font = '11px Segoe UI'; ctx.fillText(e.label.slice(0, 40), (a.x + b.x) / 2, (a.y + b.y) / 2 - 4);
      }
    }
    for (const n of nodes) {
      const active = !selected || n === selected || neighbors.has(n);
      ctx.globalAlpha = active ? 1 : .25;
      ctx.fillStyle = n === selected ? '#ea580c' : s.map ? s.map.color(n.name) : neighbors.has(n) ? '#0d9488' : '#0284c7';
      ctx.beginPath(); ctx.arc(n.x, n.y, ((n === selected ? 9 : 6) + (n.size || 0)) * k, 0, Math.PI * 2); ctx.fill();
      if (!s.map && ((scale > .55 && nodes.length < 65) || selected === n || neighbors.has(n) || scale > 1.6)) {
        ctx.font = '12px Segoe UI'; ctx.fillStyle = getComputedStyle(canvas).color || '#334155';
        ctx.fillText(n.name.length > 35 ? n.name.slice(0, 34) + '…' : n.name, n.x + 10, n.y + 4);
      }
    }
    if (s.map) {                   // names in order of importance; one that would cover another is left out
      const placed = [], ink = getComputedStyle(canvas).color || '#334155', paper = getComputedStyle(canvas.closest('dialog') || document.body).backgroundColor;
      const rank = n => n === selected ? 1e9 : (neighbors.has(n) ? 1e6 : 0) + (n.used || 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.font = '12px Segoe UI'; ctx.lineWidth = 3; ctx.lineJoin = 'round';
      for (const n of [...nodes].sort((a, b) => rank(b) - rank(a))) {
        if (selected && n !== selected && !neighbors.has(n)) break;
        const full = s.map.short(n.name), text = full.length > 35 ? full.slice(0, 34) + '…' : full;
        const x = n.x * scale + tx + 9 + (n.size || 0), y = n.y * scale + ty, w = ctx.measureText(text).width;
        if (x > width || x + w < 0 || y < 0 || y > height || placed.some(p => x < p.x + p.w + 4 && p.x < x + w + 4 && Math.abs(y - p.y) < 14)) continue;
        placed.push({ x, y, w });
        ctx.globalAlpha = 1; ctx.strokeStyle = paper; ctx.strokeText(text, x, y + 4); ctx.fillStyle = ink; ctx.fillText(text, x, y + 4);
      }
    }
    ctx.globalAlpha = 1; zoomText.textContent = Math.round(scale * 100) + '%';
  }
  function simulate() {
    const strength = 1 - ticks / 180;
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j]; let dx = b.x - a.x, dy = b.y - a.y;
      const d2 = Math.max(25, dx * dx + dy * dy), f = (s.map ? 1500 : 950) * strength / d2;
      if (!dx && !dy) dx = 1;
      a.vx -= dx * f; a.vy -= dy * f; b.vx += dx * f; b.vy += dy * f;
    }
    for (const e of edges) {
      const a = e.a, b = e.b, dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
      const f = (d - (s.map ? 80 : 65)) * .018 * strength / d;
      a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
    }
    for (const n of nodes) {
      const pull = (s.map ? .02 : .001) * strength;
      n.vx = (n.vx - n.x * pull) * .75; n.vy = (n.vy - n.y * pull) * .75;
      if (n !== dragging) { n.x += Math.max(-12, Math.min(12, n.vx)); n.y += Math.max(-12, Math.min(12, n.vy)); }
    }
  }
  function animate() {
    cancelAnimationFrame(frame); ticks = 0; touched = false;
    const step = () => {
      if (!view.isConnected) return;
      simulate(); ticks++; if (s.map && !touched) fit(); else paint();
      if (ticks < 180) frame = requestAnimationFrame(step);
      else if (!touched) fit();
    };
    frame = requestAnimationFrame(step);
  }
  function select(n) {
    selected = n; detail.replaceChildren();
    if (!n) { detail.append(make('p', '', 'Select a node to explore its connections.')); paint(); return; }
    detail.append(make('strong', '', n.name), button('Clear selection', () => select(null)));
    if (s.map?.path(n.name)) detail.append(button('Open file', () => s.map.open(s.map.path(n.name))));
    const related = edges.filter(e => e.a === n || e.b === n);
    detail.append(make('p', '', plural(related.length, 'connection')));
    for (const e of related.slice(0, 100)) {
      const other = e.a === n ? e.b : e.a;
      detail.append(button((e.a === n ? '→ ' : '← ') + other.name + (e.label ? ' · ' + e.label : ''), () => {
        select(other); tx = width / 2 - other.x * scale; ty = height / 2 - other.y * scale; paint();
      }));
    }
    paint();
  }
  function locate(x, y) {
    let best = null, dist = Math.max(9, 10 / scale);
    const wx = (x - tx) / scale, wy = (y - ty) / scale;
    for (const n of nodes) { const d = Math.hypot(n.x - wx, n.y - wy); if (d < dist) { best = n; dist = d; } }
    return best;
  }
  const point = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  canvas.addEventListener('wheel', e => { e.preventDefault(); const [x,y] = point(e); zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, x, y); }, { passive: false });
  canvas.addEventListener('pointerdown', e => {
    touched = !!s.map; const [x,y] = point(e); pointer = { x,y, moved: false }; dragging = locate(x,y); canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', e => {
    if (!pointer) return;
    const [x,y] = point(e), dx = x - pointer.x, dy = y - pointer.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) pointer.moved = true;
    if (dragging) { dragging.x += dx / scale; dragging.y += dy / scale; dragging.vx = dragging.vy = 0; }
    else { tx += dx; ty += dy; }
    pointer.x = x; pointer.y = y; paint();
  });
  const release = () => { if (pointer && !pointer.moved) select(dragging); pointer = null; dragging = null; };
  canvas.addEventListener('pointerup', release); canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('keydown', e => {
    if (e.key === '+' || e.key === '=') zoomAt(1.25, width/2, height/2);
    else if (e.key === '-') zoomAt(.8, width/2, height/2);
    else if (e.key === '0') fit(); else return;
    e.preventDefault();
  });
  search.addEventListener('input', () => {
    matches.replaceChildren();
    const q = search.value.trim().toLocaleLowerCase(); if (!q) return;
    for (const n of nodes.filter(n => n.name.toLocaleLowerCase().includes(q)).slice(0, 20)) {
      matches.append(button(n.name, () => { touched = !!s.map; select(n); tx = width/2 - n.x*scale; ty = height/2 - n.y*scale; paint(); matches.replaceChildren(); }));
    }
    if (!matches.childNodes.length) matches.append(make('p', '', 'No matching nodes.'));
  });
  function resize() {
    const rect = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    width = Math.max(1, rect.width); height = Math.max(1, rect.height);
    canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr); fit();
  }
  function load() {
    cancelAnimationFrame(frame);
    const map = new Map(); edges = []; let omitted = 0;
    const filtered = filterCsvGraphRows(s.data, options);
    for (const row of filtered) {
      const a = (row[options.from] || '').trim(), b = (row[options.to] || '').trim();
      if (!a || !b || edges.length >= 1500 || map.size + Number(!map.has(a)) + Number(!map.has(b) && a !== b) > 400) { omitted++; continue; }
      for (const name of [a,b]) if (!map.has(name)) map.set(name, { name });
      edges.push({ a: map.get(a), b: map.get(b), label: options.label < 0 ? '' : (row[options.label] || '').trim() });
    }
    nodes = [...map.values()];
    if (s.map) {                   // files that many others use are drawn larger
      for (const e of edges) e.b.used = (e.b.used || 0) + 1;
      for (const n of nodes) n.size = Math.min(9, Math.sqrt(n.used || 0) * 1.6);
    }
    selected = null; matches.replaceChildren(); search.value = ''; arrange();
    info.textContent = plural(nodes.length, 'node') + ' · ' + plural(edges.length, 'edge') +
      (omitted ? ' · ' + fmt(omitted) + ' rows omitted (empty endpoints or limit)' : '') +
      (s.map ? '' : ' · ' + fmt(filtered.length) + ' filtered rows of ' + fmt(s.data.length)) +
      ' · Limit 400 nodes and 1,500 edges. Drag to pan or move nodes. Scroll to zoom.';
    select(null); resize();
  }
  const exportBar = graphExportControls(s, scope => {
    const positions = new Map(nodes.map(n => [n.name, { x: n.x, y: n.y }]));
    if (scope === 'full') return { nodes: nodes.map(n => ({ name: n.name })), edges: edges.map(e => ({ from: e.a.name, to: e.b.name, label: e.label })), positions };
    const visible = nodes.filter(n => n.x * scale + tx >= 0 && n.x * scale + tx <= width && n.y * scale + ty >= 0 && n.y * scale + ty <= height);
    const names = new Set(visible.map(n => n.name));
    return { nodes: visible.map(n => ({ name: n.name })), edges: edges.filter(e => names.has(e.a.name) && names.has(e.b.name))
      .map(e => ({ from: e.a.name, to: e.b.name, label: e.label })), positions };
  });
  if (s.map) view.append(bar, surface, info, filters, exportBar); else view.append(bar, exportBar, filters, info, surface); (s.host || output).replaceChildren(view);
  const observer = new ResizeObserver(() => { if (!view.isConnected) { observer.disconnect(); cancelAnimationFrame(frame); return; } resize(); });
  observer.observe(canvas); load();
}
const csvMake = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

// Profile a bounded prefix of rows and columns. Counts refer to the scanned rows.
function renderDatasetExplorer(s, host) {
  const make = csvMake, panel = make('details', 'csv-analysis');
  panel.append(make('summary', '', 'Dataset explorer'));
  const body = make('div', 'csv-analysis-body'); panel.append(body);
  let ready = false;
  panel.addEventListener('toggle', () => {
    if (!panel.open || ready) return;
    ready = true;
    const rows = Math.min(s.data.length, 10000), cols = Math.min(s.width, 100);
    const profiles = [], signatures = new Set();
    let duplicateRows = 0;
    for (let r = 0; r < rows; r++) {
      const signature = JSON.stringify(s.data[r].slice(0, cols));
      if (signatures.has(signature)) duplicateRows++; else signatures.add(signature);
    }
    for (let c = 0; c < cols; c++) {
      let missing = 0, numeric = 0, dates = 0, boolean = 0, min = Infinity, max = -Infinity;
      const counts = new Map(), bins = Array(5).fill(0);
      for (let r = 0; r < rows; r++) {
        const v = (s.data[r][c] || '').trim();
        if (!v) { missing++; continue; }
        counts.set(v, (counts.get(v) || 0) + 1);
        const n = sortValue(v);
        if (n !== null && Number.isFinite(n)) { numeric++; min = Math.min(min,n); max = Math.max(max,n); }
        if (/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(v) && !Number.isNaN(Date.parse(v))) dates++;
        if (/^(true|false|yes|no)$/i.test(v)) boolean++;
      }
      const filled = rows - missing;
      const type = !filled ? 'Empty' : numeric === filled ? 'Number' : dates === filled ? 'Date' : boolean === filled ? 'Boolean' : 'Text / mixed';
      if (type === 'Number') for (const [v, count] of counts) {
        const n = sortValue(v), bin = max === min ? 0 : Math.min(4, Math.floor((n-min)/(max-min)*5)); bins[bin] += count;
      }
      profiles.push({ name: s.head[c], type, missing, distinct: counts.size, min, max, bins,
        top: [...counts.entries()].sort((a,b) => b[1]-a[1]).slice(0, 5) });
    }
    body.append(make('p', 'csv-info', fmt(rows) + ' of ' + fmt(s.data.length) + ' rows scanned · ' +
      fmt(cols) + ' of ' + fmt(s.width) + ' columns · ' + fmt(duplicateRows) + ' duplicate rows' +
      (rows < s.data.length || cols < s.width ? ' · Sample uses the first rows and columns. Duplicates compare scanned columns only.' : '')));
    const list = make('div', 'csv-profile-list');
    const renderPage = page => {
      list.replaceChildren();
      for (const p of profiles.slice(page * 20, (page + 1) * 20)) {
        const card = make('div', 'csv-profile-card');
        card.append(make('strong', '', p.name), make('span', 'csv-info', p.type + ' · ' + fmt(p.missing) + ' missing · ' + fmt(p.distinct) + ' distinct'));
        if (p.type === 'Number') {
          card.append(make('span', 'csv-info', 'Range ' + p.min + ' to ' + p.max));
          const chart = make('div', 'csv-profile-bars');
          const peak = Math.max(1, ...p.bins);
          p.bins.forEach((n,i) => { const b = make('span'); b.style.height = (4 + 32*n/peak) + 'px'; b.title = 'Range bin ' + (i+1) + ': ' + n; chart.append(b); });
          card.append(chart);
        }
        card.append(make('span', 'csv-info', 'Most frequent'));
        for (const [v,n] of p.top) card.append(make('span', 'csv-profile-value', v.slice(0,100) + ' × ' + fmt(n)));
        list.append(card);
      }
    };
    renderPage(0); body.append(list);
    if (profiles.length > 20) {
      const pages = make('select', 'csv-btn');
      for (let i = 0; i < Math.ceil(profiles.length/20); i++) { const o = make('option', '', 'Columns ' + (i*20+1) + '–' + Math.min((i+1)*20,profiles.length)); o.value = i; pages.append(o); }
      pages.addEventListener('change', () => renderPage(Number(pages.value))); body.append(pages);
    }
  });
  host.append(panel);
}

function renderDataChart(s, host) {
  const make = csvMake, panel = make('details', 'csv-analysis');
  panel.append(make('summary', '', 'Data chart'));
  const body = make('div', 'csv-analysis-body'), controls = make('div', 'csv-analysis-metrics');
  panel.append(body);
  const field = (title, input) => { const l = make('label', 'csv-option', title + ' '); l.append(input); controls.append(l); };
  const kind = make('select', 'csv-btn');
  for (const value of ['Bar', 'Line', 'Scatter', 'Histogram']) { const o = make('option', '', value); o.value = value; kind.append(o); }
  const column = (fallback) => {
    const select = make('select', 'csv-btn');
    s.head.forEach((name,i) => { const o = make('option', '', name); o.value = i; select.append(o); });
    select.value = String(Math.min(fallback, s.width-1)); return select;
  };
  const x = column(0), y = column(1), aggregation = make('select', 'csv-btn');
  for (const v of ['None', 'Sum', 'Average', 'Count']) { const o = make('option', '', v); o.value = v; aggregation.append(o); }
  field('Chart', kind); field('X / category', x); field('Y / value', y); field('Aggregation', aggregation);
  const status = make('p', 'csv-info'), chart = make('div', 'csv-chart');
  body.append(controls, status, chart);
  const ns = 'http://www.w3.org/2000/svg';
  function draw() {
    chart.replaceChildren();
    const type = kind.value, xc = Number(x.value), yc = Number(y.value);
    if (type === 'Histogram' || type === 'Scatter') aggregation.value = 'None';
    const agg = aggregation.value;
    y.disabled = type === 'Histogram' || agg === 'Count';
    aggregation.disabled = type === 'Histogram' || type === 'Scatter';
    if (aggregation.disabled) aggregation.value = 'None';
    const limit = Math.min(s.data.length, 20000), points = [], groups = new Map();
    let invalid = 0;
    for (let i = 0; i < limit; i++) {
      const row = s.data[i], label = (row[xc] || '').trim();
      const nx = sortValue(label), raw = (row[yc] || '').trim(), ny = sortValue(raw);
      if (!label || ((type === 'Histogram' || type === 'Scatter') && nx === null) ||
          (type !== 'Histogram' && agg !== 'Count' && ny === null)) { invalid++; continue; }
      if (type === 'Histogram' || type === 'Scatter' || agg === 'None') points.push({ label, x: nx, y: type === 'Histogram' ? nx : agg === 'Count' ? 1 : ny });
      else {
        const g = groups.get(label) || { label, x: nx, y: 0, count: 0 };
        g.y += agg === 'Count' ? 1 : ny; g.count++; groups.set(label,g);
      }
    }
    if (groups.size) for (const g of groups.values()) { if (agg === 'Average') g.y /= g.count; points.push(g); }
    if (type === 'Histogram' && points.length) {
      const values = points.map(p => p.x), lo = Math.min(...values), hi = Math.max(...values), bins = Array(10).fill(0);
      for (const n of values) bins[hi === lo ? 0 : Math.min(9, Math.floor((n-lo)/(hi-lo)*10))]++;
      points.splice(0, points.length, ...bins.map((n,i) => ({ label: (lo+(hi-lo)*i/10).toPrecision(4), x: i, y: n })));
    }
    status.textContent = fmt(limit) + ' of ' + fmt(s.data.length) + ' rows scanned · ' + fmt(invalid) +
      ' rows skipped for missing or invalid values' + (limit < s.data.length ? ' · First 20,000 rows only' : '') +
      (points.length > 200 ? ' · First 200 points displayed' : '');
    const shown = points.slice(0,200);
    if (!shown.length) { chart.append(make('p', 'csv-info', 'No valid values for this selection.')); return; }
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox','0 0 800 360'); svg.setAttribute('role','img');
    svg.setAttribute('aria-label', type + ' chart of ' + s.head[xc] + (type === 'Histogram' ? '' : ' and ' + s.head[yc]));
    const add = (tag, attrs, text, parent = svg) => {
      const el = document.createElementNS(ns,tag);
      for (const [k,v] of Object.entries(attrs)) el.setAttribute(k,String(v));
      if (text !== undefined) el.textContent = text; parent.append(el); return el;
    };
    const ymin = Math.min(0, ...shown.map(p => p.y)), ymax = Math.max(0, ...shown.map(p => p.y));
    const sy = v => 300 - (v-ymin)/(ymax-ymin || 1)*270;
    const xmin = Math.min(...shown.map(p => p.x ?? 0)), xmax = Math.max(...shown.map(p => p.x ?? 0));
    const sx = (p,i) => type === 'Scatter' ? 65 + (p.x-xmin)/(xmax-xmin || 1)*710 : 65 + (i+.5)*710/shown.length;
    add('path',{ d:'M65 30 V300 H775', fill:'none', stroke:'#8495aa' });
    for (let i = 0; i <= 5; i++) {
      const v = ymin + (ymax-ymin || 1)*i/5, py = sy(v);
      add('path',{ d:'M65 '+py+' H775', stroke:'#8495aa', opacity:'.25' });
      add('text',{ x:60,y:py+4,'text-anchor':'end',fill:'currentColor','font-size':11 }, Number(v.toPrecision(4)));
    }
    if (type === 'Line') add('polyline',{ points: shown.map((p,i) => sx(p,i)+','+sy(p.y)).join(' '), fill:'none',stroke:'#0284c7','stroke-width':2 });
    shown.forEach((p,i) => {
      const px = sx(p,i), py = sy(p.y);
      const mark = type === 'Bar' || type === 'Histogram'
        ? add('rect',{ x:px-300/shown.length,y:Math.min(py,sy(0)),width:600/shown.length,height:Math.max(1,Math.abs(py-sy(0))),fill:'#0284c7' })
        : add('circle',{ x:px,y:py,cx:px,cy:py,r:3.5,fill:'#0284c7' });
      add('title',{},p.label + ': ' + p.y,mark);
      if (type !== 'Scatter' && i % Math.max(1,Math.ceil(shown.length/10)) === 0)
        add('text',{ x:px,y:318,'text-anchor':'middle',fill:'currentColor','font-size':10 },p.label.slice(0,12));
    });
    chart.append(svg);
  }
  controls.addEventListener('change', draw);
  panel.addEventListener('toggle', () => { if (panel.open) draw(); });
  host.append(panel);
}

function buildCsvView() {
  const s = csvState;
  const make = csvMake;
  const blank = Array.from({ length: s.width }, (_, i) => `Column ${i + 1}`);
  s.head = s.header && s.rows.length ? blank.map((b, i) => (s.rows[0][i] || '').trim() || b) : blank;
  s.data = s.header ? s.rows.slice(1) : s.rows;
  if (!s.kind && s.width >= 2) {
    if (!csvGraphOptions || csvGraphOptions.path !== s.path) csvGraphOptions = { path: s.path, graph: false, from: 0, to: 1, label: -1 };
    if (csvGraphOptions.graph) { renderCsvGraph(s); return; }
  }
  // Columns that hold numbers (most filled cells) sort as numbers and line up on the right.
  s.numeric = s.head.map((_, c) => {
    let filled = 0, num = 0;
    for (let r = 0; r < s.data.length && r < 2000; r++) {
      const v = (s.data[r][c] || '').trim();
      if (!v) continue;
      filled++;
      if (sortValue(v) !== null) num++;
    }
    return filled > 0 && num / filled >= 0.8;
  });
  for (const c of [...s.hidden]) if (c >= s.width) s.hidden.delete(c);
  s.cols = s.head.map((_, c) => c).filter(c => !s.hidden.has(c));

  const view = make('div', 'csv-view');
  const bar = make('div', 'csv-bar');
  const search = make('input', 'csv-search');
  search.type = 'search';
  search.placeholder = 'Filter all columns…';
  search.value = s.filter;
  search.setAttribute('aria-label', 'Filter all columns, shown or hidden');
  search.title = 'Keeps the rows with this text in any column; a hidden column where it is found is shown again';
  const headerLabel = make('label', 'csv-option');
  const headerBox = make('input');
  headerBox.type = 'checkbox';
  headerBox.checked = s.header;
  headerLabel.append(headerBox, document.createTextNode(' First row is the header'));

  // Columns: tick the ones to show. Show all / Hide all act on the columns the find box lists.
  const colsWrap = make('div', 'csv-cols');
  const colsBtn = make('button', 'csv-btn csv-cols-btn');
  colsBtn.type = 'button';
  colsBtn.title = 'Choose which columns to show';
  colsBtn.setAttribute('aria-haspopup', 'true');
  colsBtn.setAttribute('aria-expanded', 'false');
  const panel = make('div', 'csv-cols-panel');
  panel.hidden = true;
  const colsFind = make('input', 'csv-cols-find');
  colsFind.type = 'search';
  colsFind.placeholder = 'Find a column…';
  colsFind.setAttribute('aria-label', 'Find a column');
  const allBtn = make('button', 'csv-btn', 'Show all');
  allBtn.type = 'button';
  const noneBtn = make('button', 'csv-btn', 'Hide all');
  noneBtn.type = 'button';
  const tools = make('div', 'csv-cols-tools');
  tools.append(colsFind, allBtn, noneBtn);
  const list = make('div', 'csv-cols-list');
  s.head.forEach((name, c) => {
    const label = make('label', 'csv-col-choice');
    const box = make('input');
    box.type = 'checkbox';
    box.checked = !s.hidden.has(c);
    box.dataset.col = String(c);
    label.title = name;
    label.append(box, make('span', '', name));
    box.addEventListener('change', () => setCsvColumns([c], box.checked));
    list.append(label);
  });
  panel.append(tools, list);
  colsWrap.append(colsBtn, panel);
  const listed = () => [...list.querySelectorAll('label:not([hidden]) input')].map(b => Number(b.dataset.col));
  colsBtn.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    colsBtn.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) colsFind.focus();
  });
  colsFind.addEventListener('input', () => {
    const q = colsFind.value.trim().toLocaleLowerCase();
    list.querySelectorAll('label').forEach(l => { l.hidden = !!q && !l.textContent.toLocaleLowerCase().includes(q); });
  });
  allBtn.addEventListener('click', () => setCsvColumns(listed(), true));
  noneBtn.addEventListener('click', () => setCsvColumns(listed(), false));

  const clear = make('button', 'csv-btn', 'Clear filters');
  clear.type = 'button';
  const info = make('span', 'csv-info');
  const copy = make('button', 'csv-btn', '⧉ Copy');
  copy.type = 'button';
  copy.title = 'Copy the shown columns of the rows the filters keep, in this order — pastes into Excel or Word as cells';
  const save = make('button', 'csv-btn', '⬇ Save CSV');
  save.type = 'button';
  save.title = 'Save the shown columns of the rows the filters keep, in this order, as a CSV file';
  bar.append(search, colsWrap);
  if (!s.kind && s.width >= 2) {
    const graphBtn = make('button', 'csv-btn', '◇ Graph');
    graphBtn.type = 'button';
    graphBtn.addEventListener('click', () => { csvGraphOptions.graph = true; buildCsvView(); });
    bar.append(graphBtn);
  }
  if (!s.kind || s.kind === 'xlsx') bar.append(headerLabel);      // JSON and XML tables name their columns themselves
  bar.append(clear);
  const sub = make('div', 'csv-bar csv-subbar');
  sub.append(info, copy, save);

  const scroll = make('div', 'csv-scroll');
  const table = make('table', 'csv-table');
  const thead = make('thead');
  const headRow = make('tr');
  const filterRow = make('tr', 'csv-filters');
  thead.append(headRow, filterRow);
  const tbody = make('tbody');
  table.append(thead, tbody);
  scroll.append(table);
  const more = make('button', 'csv-btn csv-more');
  more.type = 'button';
  view.append(bar, sub);
  if (!s.kind) { renderDatasetExplorer(s, view); renderDataChart(s, view); }
  view.append(scroll, more);
  s.dom = { tbody, info, more, search, filterRow, headRow, colsBtn, list, panel };
  csvBuildHead(s);

  search.addEventListener('input', debounce(() => { s.filter = search.value; s.shown = CSV_PAGE; refreshCsv(); }, 150));
  headerBox.addEventListener('change', () => { s.header = headerBox.checked; s.sortCol = -1; s.sortDir = ''; s.colFilters = []; buildCsvView(); });
  clear.addEventListener('click', () => {
    s.filter = ''; s.colFilters = []; s.shown = CSV_PAGE;
    search.value = '';
    filterRow.querySelectorAll('input').forEach(i => { i.value = ''; });
    refreshCsv();
  });
  more.addEventListener('click', () => { s.shown += CSV_PAGE; refreshCsv(false); });
  copy.addEventListener('click', async () => {
    const text = csvRowsShown().map(r => r.map(c => /[\t\r\n"]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c).join('\t')).join('\r\n');
    showToast(await copyToClipboard(text) ? `Copied ${plural(s.view.length, 'row')} × ${plural(s.cols.length, 'column')} — paste them into Excel or Word.` : 'Could not copy the rows.');
  });
  save.addEventListener('click', async () => {
    const csv = String.fromCharCode(0xFEFF) + csvRowsShown().map(r => r.map(c => /[,"\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c).join(',')).join('\r\n') + '\r\n';
    const base = currentPath.split('/').pop().replace(TABLE_RE, '');
    try {
      const saved = await saveFileAs(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${base}-filtered.csv`,
        { description: 'CSV table', accept: { 'text/csv': ['.csv'] } });
      if (saved) showToast(`Saved “${saved}”.`);
    } catch (e) { showToast(`Saving failed: ${e.message}`); }
  });

  (s.host || output).replaceChildren(view);
  refreshCsv();
}

// The header row (click to sort) and the filter row, for the shown columns only.
function csvBuildHead(s) {
  const { headRow, filterRow } = s.dom;
  headRow.replaceChildren();
  filterRow.replaceChildren();
  for (const c of s.cols) {
    const name = s.head[c];
    const th = csvMake('th', 'sortable', name);
    th.tabIndex = 0;
    th.title = 'Click to sort by this column (again to reverse, a third time for the file order)';
    if (s.numeric[c]) th.classList.add('num');
    if (s.sortCol === c && s.sortDir) th.dataset.sort = s.sortDir;
    const sort = () => {
      s.sortDir = s.sortCol !== c ? 'asc' : s.sortDir === 'asc' ? 'desc' : s.sortDir === 'desc' ? '' : 'asc';
      s.sortCol = s.sortDir ? c : -1;
      headRow.querySelectorAll('th').forEach(h => { delete h.dataset.sort; });
      if (s.sortDir) th.dataset.sort = s.sortDir;
      refreshCsv();
    };
    th.addEventListener('click', sort);
    th.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); sort(); } });
    headRow.append(th);
    const fth = csvMake('th');
    const input = csvMake('input', 'csv-col-filter');
    input.type = 'search';
    input.placeholder = s.numeric[c] ? 'e.g. >100' : 'filter';
    input.title = 'Text anywhere in the cell; or >, <, >=, <=, =, != followed by a number; = or != followed by text for the whole cell';
    input.setAttribute('aria-label', `Filter ${name}`);
    input.value = s.colFilters[c] || '';
    input.addEventListener('input', debounce(() => { s.colFilters[c] = input.value; s.shown = CSV_PAGE; refreshCsv(); }, 150));
    fth.append(input);
    filterRow.append(fth);
  }
}

// Show or hide columns. A hidden column's filter and sort are cleared, so no row is left out by
// something you cannot see.
function setCsvColumns(cols, show) {
  const s = csvState;
  if (!s) return;
  for (const c of cols) {
    if (show) s.hidden.delete(c);
    else {
      s.hidden.add(c);
      s.colFilters[c] = '';
      if (s.sortCol === c) { s.sortCol = -1; s.sortDir = ''; }
    }
  }
  s.cols = s.head.map((_, c) => c).filter(c => !s.hidden.has(c));
  s.dom.list.querySelectorAll('input').forEach(b => { b.checked = !s.hidden.has(Number(b.dataset.col)); });
  csvBuildHead(s);
  refreshCsv();
}

// The column chooser closes on a click elsewhere or Escape.
document.addEventListener('click', ev => {
  const p = csvState && csvState.dom && csvState.dom.panel;
  if (p && !p.hidden && !p.parentElement.contains(ev.target)) { p.hidden = true; csvState.dom.colsBtn.setAttribute('aria-expanded', 'false'); }
});
document.addEventListener('keydown', ev => {
  const p = csvState && csvState.dom && csvState.dom.panel;
  if (ev.key === 'Escape' && p && !p.hidden) { p.hidden = true; csvState.dom.colsBtn.setAttribute('aria-expanded', 'false'); csvState.dom.colsBtn.focus(); }
});

// The header and the rows the filters keep, shown columns only, in the shown order (all rows, not just
// the drawn page).
function csvRowsShown() {
  const s = csvState;
  return [s.cols.map(c => s.head[c]), ...s.view.map(i => s.cols.map(c => s.data[i][c] || ''))];
}

// redraw: filter and sort again, then draw the first page. Without it (Show more): only draw the next rows.
function refreshCsv(redraw = true) {
  const s = csvState;
  if (redraw) {
    csvApplyView(s);
    // The filter found the text in hidden columns: show them, so the rows it kept show why.
    const found = (s.matchHidden || []).filter(c => s.hidden.has(c));
    s.matchHidden = [];
    if (found.length) {
      for (const c of found) s.hidden.delete(c);
      s.cols = s.head.map((_, c) => c).filter(c => !s.hidden.has(c));
      s.dom.list.querySelectorAll('input').forEach(b => { b.checked = !s.hidden.has(Number(b.dataset.col)); });
      csvBuildHead(s);
      const names = found.slice(0, 4).map(c => s.head[c]).join(', ') + (found.length > 4 ? ` and ${found.length - 4} more` : '');
      showToast(`Showing ${found.length === 1 ? 'hidden column' : 'hidden columns'} ${names}: the filter found the text there.`);
    }
  }
  csvDraw(s, redraw);
}

function csvApplyView(s) {
  const all = s.filter.trim().toLocaleLowerCase();
  const tests = s.head.map((_, c) => s.hidden.has(c) ? null : compileFilter(s.colFilters[c] || ''));
  // The filter box searches every column, hidden ones too; hidden columns where it matches are noted.
  const hiddenCols = s.head.map((_, c) => c).filter(c => s.hidden.has(c));
  const matchHidden = new Set();
  const view = [];
  for (let i = 0; i < s.data.length; i++) {
    const row = s.data[i];
    if (all && !row.some(c => c.toLocaleLowerCase().includes(all))) continue;
    let keep = true;
    for (let c = 0; c < tests.length; c++) if (tests[c] && !tests[c](row[c] || '')) { keep = false; break; }
    if (!keep) continue;
    view.push(i);
    if (all) for (const c of hiddenCols) if (!matchHidden.has(c) && (row[c] || '').toLocaleLowerCase().includes(all)) matchHidden.add(c);
  }
  s.matchHidden = [...matchHidden];
  if (s.sortCol >= 0 && s.sortDir) {
    const c = s.sortCol, dir = s.sortDir === 'asc' ? 1 : -1, numeric = s.numeric[c];
    const key = numeric ? view.map(i => sortValue((s.data[i][c] || '').trim())) : null;
    const order = view.map((_, k) => k);
    order.sort((a, b) => {
      let r;
      if (numeric) {
        const x = key[a], y = key[b];
        if (x === null || y === null) return x === y ? a - b : x === null ? 1 : -1;     // empty / text cells last
        r = x - y;
      } else r = csvCollator.compare(s.data[view[a]][c] || '', s.data[view[b]][c] || '');
      return r * dir || a - b;
    });
    s.view = order.map(k => view[k]);
  } else s.view = view;
}

function csvDraw(s, redraw) {
  const { tbody, info, more, colsBtn } = s.dom;
  const from = redraw ? 0 : tbody.rows.length;
  const to = s.cols.length ? Math.min(s.view.length, s.shown) : 0;
  const frag = document.createDocumentFragment();
  if (!s.cols.length && redraw) {
    const tr = csvMake('tr'), td = csvMake('td', 'csv-empty', 'No columns are shown — choose some with ☰ Columns.');
    tr.append(td);
    frag.append(tr);
  }
  for (let k = from; k < to; k++) {
    const row = s.data[s.view[k]];
    const tr = document.createElement('tr');
    for (const c of s.cols) {
      const td = document.createElement('td');
      td.textContent = row[c] || '';
      if (s.numeric[c]) td.className = 'num';
      tr.append(td);
    }
    frag.append(tr);
  }
  if (redraw) tbody.replaceChildren(frag); else tbody.append(frag);
  const filtered = s.view.length !== s.data.length;
  info.textContent = `${filtered ? `${fmt(s.view.length)} of ${fmt(s.data.length)}` : fmt(s.data.length)} row${s.data.length === 1 ? '' : 's'}` +
                     (to < s.view.length && s.cols.length ? ` · first ${fmt(to)} shown` : '') +
                     ` · ${fmt(s.cols.length)} of ${fmt(s.width)} column${s.width === 1 ? '' : 's'}`;
  colsBtn.textContent = `☰ Columns: ${fmt(s.cols.length)} of ${fmt(s.width)}`;

  more.hidden = to >= s.view.length || !s.cols.length;
  more.textContent = `Show ${fmt(Math.min(CSV_PAGE, s.view.length - to))} more`;
  updateCsvStats();
}

function updateCsvStats() {
  const s = csvState;
  const stats = document.getElementById('stats');
  if (!s || !isSpecialDoc(currentPath || '')) return;
  const group = (title, text) => { const g = document.createElement('span'); g.className = 'group'; g.title = title; g.textContent = text; return g; };
  if (!s.kind && csvGraphOptions?.path === s.path && csvGraphOptions.graph) {
    stats.replaceChildren(group('Source table', `Graph from ${plural(s.data.length, 'row')} · ${plural(s.width, 'column')}`),
      group('Graph rendering', 'Directed nodes and edges · cell values are shown as text'));
    finishStats(stats);
    return;
  }
  stats.replaceChildren(
    s.kind
      ? group('What is shown as a table', `${{ json: 'JSON', xml: 'XML', xlsx: 'Excel' }[s.kind]} table from ${s.label}: ${plural(s.data.length, 'row')} · ${plural(s.width, 'column')}`)
      : group('The table in this file', `Table: ${plural(s.data.length, 'row')} · ${plural(s.width, 'column')} · separator: ${DELIM_NAMES[s.delim] || s.delim}` +
              (s.header ? ' · first row is the header' : '')),
    group('What the filters and the column choice keep', `Shown: ${plural(s.view.length, 'row')} · ${fmt(s.cols.length)} of ${plural(s.width, 'column')}`),
    group('How this file is shown', s.kind === 'xlsx' ? 'Values only: formulas and macros are never run; nothing in a cell can run, link or load anything'
                                                    : 'Shown as plain text: nothing in a table can run, link or load anything'));
  finishStats(stats);
}

function debounce(fn, ms) {
  let t = 0;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

// ---------------------------------------------------------------- JSON
// A .json file (or .jsonl / .ndjson: one value per line) is shown three ways: as indented text, as a tree, or
// as a table of one of its arrays (the same table as CSV files). Every key and value goes into the page as
// text (textContent); nothing in a JSON file can become markup, a link or code.
const JSON_RE = /\.(json|jsonl|ndjson)$/i;
const JSON_LINES_RE = /\.(jsonl|ndjson)$/i;
const JSON_TEXT_RICH = 3e6;        // up to this many characters: colours and line numbers; above: plain text
const JSON_TREE_PAGE = 500;         // items drawn at a time in an opened array or object
let jsonState = null;
let jsonLastMode = 'text';

// A number whose usual form differs from how the file writes it (a 20-digit id, 1.50, 1e3) is kept exactly as
// written: JSON.rawJSON holds its text, and JSON.stringify writes it back unchanged.
const jsonExact = typeof JSON.rawJSON === 'function'
  ? (key, value, context) => (typeof value === 'number' && context && typeof context.source === 'string' && String(value) !== context.source
                              ? JSON.rawJSON(context.source) : value)
  : undefined;
const isRawNumber = v => typeof JSON.isRawJSON === 'function' && JSON.isRawJSON(v);
const jsonParseValue = text => JSON.parse(text, jsonExact);

function jsonParse(text, lines) {
  if (lines) {
    const out = [];
    const ls = text.split(/\r\n|\n|\r/);
    for (let i = 0; i < ls.length; i++) {
      const l = ls[i].trim();
      if (!l) continue;
      try { out.push(jsonParseValue(l)); } catch (e) { return { error: e.message, line: i + 1, col: 1 }; }
    }
    return { value: out };
  }
  try { return { value: jsonParseValue(text) }; }
  catch (e) {
    let line = null, col = null;
    const pos = /position (\d+)/.exec(e.message), lc = /line (\d+) column (\d+)/.exec(e.message);
    let at = lc ? null : pos ? +pos[1] : jsonErrorAt(text);
    if (lc) { line = +lc[1]; col = +lc[2]; }
    else if (at !== null) {
      const before = text.slice(0, at);
      line = before.split(/\r\n|\n|\r/).length;
      col = before.length - Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r'));
    }
    return { error: e.message, line, col };
  }
}

// The character where JSON text stops being valid (a small checker that follows the JSON grammar).
function jsonErrorAt(text) {
  let i = 0;
  const n = text.length;
  const fail = () => { throw i; };
  const ws = () => { while (i < n && ' \t\n\r'.includes(text[i])) i++; };
  const str = () => {
    if (text[i] !== '"') fail();
    i++;
    while (i < n && text[i] !== '"') {
      if (text[i] === '\\') { i++; if (text[i] === 'u') { if (!/^[0-9a-fA-F]{4}$/.test(text.substr(i + 1, 4))) fail(); i += 4; } else if (!'"\\/bfnrt'.includes(text[i])) fail(); }
      else if (text.charCodeAt(i) < 0x20) fail();
      i++;
    }
    if (i >= n) fail();
    i++;
  };
  const val = () => {
    ws();
    const ch = text[i];
    if (ch === '{') {
      i++; ws();
      if (text[i] === '}') { i++; return; }
      for (;;) { ws(); str(); ws(); if (text[i] !== ':') fail(); i++; val(); ws(); if (text[i] === ',') { i++; continue; } if (text[i] === '}') { i++; return; } fail(); }
    }
    if (ch === '[') {
      i++; ws();
      if (text[i] === ']') { i++; return; }
      for (;;) { val(); ws(); if (text[i] === ',') { i++; continue; } if (text[i] === ']') { i++; return; } fail(); }
    }
    if (ch === '"') { str(); return; }
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?|^(true|false|null)/.exec(text.slice(i, i + 400));
    if (!m) fail();
    i += m[0].length;
  };
  try { val(); ws(); if (i < n) fail(); return null; } catch (at) { return typeof at === 'number' ? Math.min(at, n) : null; }
}

// Re-indents JSON from its own characters (two spaces a level): strings and numbers stay exactly as written,
// so no digit of a long number is rounded away. Returns lines of [kind, text] pieces.
function jsonFormat(text) {
  const lines = [];
  let cur = null, depth = 0;
  const start = () => { if (cur && cur.some(p => p[0] !== 'pad')) lines.push(cur); cur = depth ? [['pad', '  '.repeat(depth)]] : []; };
  const add = (kind, t) => { if (!cur) start(); cur.push([kind, t]); };
  const n = text.length;
  const ws = c => c === ' ' || c === '\t' || c === '\n' || c === '\r';
  const next = k => { while (k < n && ws(text[k])) k++; return k; };
  let i = 0;
  while (i < n) {
    const ch = text[i];
    if (ws(ch)) { i++; continue; }
    if (ch === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      add(text[next(j + 1)] === ':' ? 'key' : 'str', text.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (ch === '{' || ch === '[') {
      const close = ch === '{' ? '}' : ']', k = next(i + 1);
      if (text[k] === close) { add('p', ch + close); i = k + 1; continue; }
      add('p', ch); depth++; start(); i++;
      continue;
    }
    if (ch === '}' || ch === ']') { depth = Math.max(0, depth - 1); start(); add('p', ch); i++; continue; }
    if (ch === ',') { add('p', ','); start(); i++; continue; }
    if (ch === ':') { add('p', ': '); i++; continue; }
    let j = i;
    while (j < n && !ws(text[j]) && ',:{}[]"'.indexOf(text[j]) < 0) j++;
    if (j === i) j = i + 1;
    const word = text.slice(i, j);
    add(/^(true|false|null)$/.test(word) ? 'lit' : 'num', word);
    i = j;
  }
  if (cur && cur.some(p => p[0] !== 'pad')) lines.push(cur);
  return lines;
}

const JSON_CLASS = { key: 'hljs-attr', str: 'hljs-string', num: 'hljs-number', lit: 'hljs-literal', p: 'hljs-punctuation' };

function renderJsonDocument() {
  const text = currentSource.replace(/^﻿/, '');
  const lines = JSON_LINES_RE.test(currentPath);
  const keep = jsonState && jsonState.path === currentPath ? jsonState : null;
  jsonState = { path: currentPath, text, lines, ...jsonParse(text, lines),
                mode: keep ? keep.mode : jsonLastMode, arrayPath: keep ? keep.arrayPath : null };
  if (jsonState.error) jsonState.mode = 'text';
  buildJsonView();
}

function buildJsonView() {
  const j = jsonState;
  const make = csvMake;
  const view = make('div', 'json-view');
  const bar = make('div', 'csv-bar json-bar');
  const modes = make('div', 'json-modes');
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-label', 'Show as');
  for (const [mode, label, title] of [['text', '{ } Text', 'Indented text with colours and line numbers'],
                                      ['tree', '🌳 Tree', 'Objects and arrays you can open and close'],
                                      ['table', '▦ Table', 'One of its arrays as a table: sort, filter, choose columns']]) {
    const b = make('button', 'csv-btn' + (j.mode === mode ? ' on' : ''), label);
    b.type = 'button';
    b.title = j.error && mode !== 'text' ? 'Not valid JSON — only the text can be shown' : title;
    b.setAttribute('aria-pressed', String(j.mode === mode));
    b.disabled = !!j.error && mode !== 'text';
    b.addEventListener('click', () => { j.mode = jsonLastMode = mode; buildJsonView(); });
    modes.append(b);
  }
  bar.append(modes);
  const body = make('div', 'json-body');
  view.append(bar, body);
  output.replaceChildren(view);
  if (j.mode === 'tree') jsonRenderTree(body, bar);
  else if (j.mode === 'table') jsonRenderTable(body, bar);
  else jsonRenderText(body);
  updateJsonStats();
}

function jsonRenderText(body) {
  const j = jsonState;
  const make = csvMake;
  if (j.error) {
    const box = make('div', 'json-error');
    box.append(make('strong', '', 'Not valid JSON'),
               document.createTextNode(j.line ? ` — line ${fmt(j.line)}${j.col ? `, column ${fmt(j.col)}` : ''}: ` : ': '),
               make('span', '', j.error));
    body.append(box);
  }
  // Valid JSON is re-indented; text that is not valid JSON is shown as it is.
  const pieces = j.error ? null
               : j.lines ? j.text.split(/\r\n|\n|\r/).filter(l => l.trim()).flatMap((l, k) => (k ? [[]] : []).concat(jsonFormat(l)))
               : jsonFormat(j.text);
  const plain = !pieces || j.text.length > JSON_TEXT_RICH;
  const pre = make('pre', 'json-text hljs' + (plain ? ' plain' : ''));
  if (plain) {
    pre.textContent = pieces ? pieces.map(l => l.map(p => p[1]).join('')).join('\n') : j.text;
    if (pieces) body.append(make('p', 'json-note', 'Large file: shown without colours and line numbers.'));
  } else {
    const frag = document.createDocumentFragment();
    for (const line of pieces) {
      const row = make('span', 'json-line');
      for (const [kind, t] of line) {
        if (kind === 'pad') row.append(document.createTextNode(t));
        else row.append(make('span', JSON_CLASS[kind], t));
      }
      frag.append(row, document.createTextNode('\n'));
    }
    pre.append(frag);
  }
  body.append(pre);
}

// ---- tree: branches are drawn when opened, 500 items at a time
function jsonKind(v) { return v === null ? 'null' : isRawNumber(v) ? 'number' : Array.isArray(v) ? 'array' : typeof v; }

function jsonValueText(v) {
  const k = jsonKind(v);
  return k === 'string' ? JSON.stringify(v) : k === 'null' ? 'null' : isRawNumber(v) ? v.rawJSON : String(v);
}

function jsonTreeNode(key, value, path) {
  const make = csvMake;
  const kind = jsonKind(value);
  const keyEl = key === null ? null : make('span', 'hljs-attr', typeof key === 'number' ? String(key) : JSON.stringify(key));
  const empty = kind === 'array' ? !value.length : kind === 'object' && !Object.keys(value).length;
  if ((kind !== 'object' && kind !== 'array') || empty) {
    const row = make('div', 'json-leaf');
    if (keyEl) row.append(keyEl, make('span', 'hljs-punctuation', ': '));
    if (empty) row.append(make('span', 'hljs-punctuation', kind === 'array' ? '[]' : '{}'));
    else row.append(make('span', kind === 'string' ? 'hljs-string' : kind === 'number' ? 'hljs-number' : 'hljs-literal', jsonValueText(value)));
    row.title = path;
    return row;
  }
  const entries = kind === 'array' ? value : Object.keys(value);
  const count = entries.length;
  const node = make('details', 'json-node');
  const summary = make('summary');
  if (keyEl) summary.append(keyEl, make('span', 'hljs-punctuation', ': '));
  summary.append(make('span', 'hljs-punctuation', kind === 'array' ? '[ ]' : '{ }'),
                 make('span', 'json-count', ` ${fmt(count)} ${kind === 'array' ? (count === 1 ? 'item' : 'items') : (count === 1 ? 'key' : 'keys')}`));
  summary.title = path;
  node.append(summary);
  const kids = make('div', 'json-kids');
  node.append(kids);
  let drawn = 0;
  const more = make('button', 'csv-btn json-more');
  more.type = 'button';
  const drawNext = () => {
    const end = Math.min(count, drawn + JSON_TREE_PAGE);
    const frag = document.createDocumentFragment();
    for (let i = drawn; i < end; i++) {
      if (kind === 'array') frag.append(jsonTreeNode(i, value[i], `${path}[${i}]`));
      else { const k = entries[i]; frag.append(jsonTreeNode(k, value[k], /^[A-Za-z_$][\w$]*$/.test(k) ? `${path}.${k}` : `${path}[${JSON.stringify(k)}]`)); }
    }
    kids.append(frag);
    drawn = end;
    more.hidden = drawn >= count;
    more.textContent = `Show ${fmt(Math.min(JSON_TREE_PAGE, count - drawn))} more of ${fmt(count)}`;
    if (!more.hidden) kids.append(more);
  };
  more.addEventListener('click', () => { more.remove(); drawNext(); });
  node.addEventListener('toggle', () => { if (node.open && !drawn && count) drawNext(); });
  return node;
}

function jsonRenderTree(body, bar) {
  const j = jsonState;
  const make = csvMake;
  const expand = make('button', 'csv-btn', 'Expand all');
  expand.type = 'button';
  expand.title = 'Open every object and array (the first 3,000 at most)';
  const collapse = make('button', 'csv-btn', 'Collapse all');
  collapse.type = 'button';
  bar.append(expand, collapse);
  const tree = make('div', 'json-tree hljs');
  const root = jsonTreeNode(null, j.value, '$');
  if (root.tagName === 'DETAILS') root.open = true;
  tree.append(root);
  body.append(tree);
  expand.addEventListener('click', () => {
    let opened = 0;
    for (;;) {
      const closed = [...tree.querySelectorAll('details.json-node:not([open])')];
      if (!closed.length || opened >= 3000) break;
      for (const d of closed) { if (opened >= 3000) break; d.open = true; opened++; }
    }
    if (opened >= 3000) showToast('Opened the first 3,000 objects and arrays; open the others one by one.');
  });
  collapse.addEventListener('click', () => {
    tree.querySelectorAll('details.json-node[open]').forEach(d => { if (d !== root) d.open = false; });
  });
}

// ---- table: the arrays in the file; each element a row, nested fields as "a.b" columns
function jsonArrays(value) {
  const found = [];
  const walk = (v, path, depth) => {
    if (found.length >= 60 || depth > 5) return;
    if (Array.isArray(v)) {
      if (v.length) found.push({ path, value: v });
      if (v.length && v[0] && typeof v[0] === 'object' && !Array.isArray(v[0])) walk(v[0], `${path}[0]`, depth + 1);
    } else if (v && typeof v === 'object' && !isRawNumber(v)) {
      for (const k of Object.keys(v)) walk(v[k], /^[A-Za-z_$][\w$]*$/.test(k) ? `${path}.${k}` : `${path}[${JSON.stringify(k)}]`, depth + 1);
    }
  };
  walk(value, '$', 0);
  // An object at the top: also its keys and values as a table.
  if (value && typeof value === 'object' && !Array.isArray(value) && !isRawNumber(value)) found.push({ path: '$ (keys and values)', value, keys: true });
  return found;
}

function jsonTable(source) {
  const head = [], index = new Map(), data = [];
  const col = name => {
    if (!index.has(name)) { if (head.length >= 1000) return -1; index.set(name, head.length); head.push(name); }
    return index.get(name);
  };
  const cell = v => v === null ? 'null' : isRawNumber(v) ? v.rawJSON : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (source.keys) {
    col('key'); col('value');
    for (const k of Object.keys(source.value)) data.push([k, cell(source.value[k])]);
    return { head, data };
  }
  const flatten = (v, prefix, row, depth) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && !isRawNumber(v) && depth < 4 && Object.keys(v).length) {
      for (const k of Object.keys(v)) flatten(v[k], prefix ? `${prefix}.${k}` : k, row, depth + 1);
    } else {
      const c = col(prefix || 'value');
      if (c >= 0) row[c] = cell(v);
    }
  };
  for (const item of source.value) { const row = []; flatten(item, '', row, 0); data.push(row); }
  for (const row of data) for (let c = 0; c < head.length; c++) if (row[c] === undefined) row[c] = '';
  return { head, data };
}

function jsonRenderTable(body, bar) {
  const j = jsonState;
  const make = csvMake;
  if (!j.arrays) j.arrays = jsonArrays(j.value);
  if (!j.arrays.length) { body.append(make('p', 'json-note', 'There is no array in this file to show as a table.')); return; }
  let pick = j.arrays.find(a => a.path === j.arrayPath) || j.arrays[0];
  j.arrayPath = pick.path;
  const label = make('label', 'csv-option', 'Rows from ');
  const select = make('select', 'json-array');
  for (const a of j.arrays) {
    const o = make('option', '', a.keys ? a.path : `${a.path} (${fmt(a.value.length)} ${a.value.length === 1 ? 'item' : 'items'})`);
    o.value = a.path;
    o.selected = a === pick;
    select.append(o);
  }
  label.append(select);
  bar.append(label);
  select.addEventListener('change', () => { j.arrayPath = select.value; buildJsonView(); });
  const { head, data } = jsonTable(pick);
  const host = make('div', 'json-table');
  body.append(host);
  const id = `${j.path}#${pick.path}`;
  const keep = csvState && csvState.path === id ? csvState : null;
  csvState = { kind: 'json', label: pick.path, path: id, host, delim: null, rows: [head, ...data], width: head.length, header: true,
               sortCol: keep ? keep.sortCol : -1, sortDir: keep ? keep.sortDir : '', filter: keep ? keep.filter : '',
               colFilters: keep ? keep.colFilters : [], hidden: keep ? keep.hidden : new Set(), shown: CSV_PAGE };
  buildCsvView();
}

function updateJsonStats() {
  const j = jsonState;
  const stats = document.getElementById('stats');
  if (!j || !JSON_RE.test(currentPath || '')) return;
  if (j.mode === 'table' && csvState && csvState.kind === 'json' && csvState.path.startsWith(j.path + '#')) { updateCsvStats(); return; }
  const group = (title, text) => { const g = document.createElement('span'); g.className = 'group'; g.title = title; g.textContent = text; return g; };
  const v = j.value, k = jsonKind(v);
  const what = j.error ? 'not valid JSON'
             : j.lines ? `${plural(v.length, 'line')} of JSON values`
             : k === 'array' ? `an array of ${plural(v.length, 'item')}`
             : k === 'object' ? `an object with ${plural(Object.keys(v).length, 'key')}` : `a single ${k}`;
  stats.replaceChildren(
    group('What this file holds', `JSON: ${what} · ${fmt(j.text.length)} characters`),
    group('How this file is shown', 'Shown as plain text: nothing in a JSON file can run, link or load anything'));
  finishStats(stats);
}

// ---------------------------------------------------------------- file types
// Every kind of file the viewer shows, in the order of the file list's type filter. Nothing here is ever
// run: code is coloured text, XML and notebooks are read as data, Excel files are unpacked and read as values.
const FILE_TYPES = [
  { id: 'md',     icon: '📄', label: 'Markdown',        exts: ['md', 'markdown', 'mdown', 'mkd'] },
  { id: 'table',  icon: '▦',  label: 'CSV / TSV tables', exts: ['csv', 'tsv'] },
  { id: 'json',   icon: '{}', label: 'JSON',            exts: ['json', 'jsonl', 'ndjson'] },
  { id: 'xlsx',   icon: '📊', label: 'Excel',           exts: ['xlsx'] },
  { id: 'xml',    icon: '‹›', label: 'XML',             exts: ['xml', 'xsd', 'xsl', 'xslt', 'config', 'csproj', 'vbproj', 'fsproj', 'props', 'targets', 'resx', 'nuspec'] },
  { id: 'ipynb',  icon: '📓', label: 'Notebooks',       exts: ['ipynb'] },
  { id: 'code',   icon: '</>', label: 'Source code',    exts: ['ps1', 'psm1', 'psd1', 'py', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'cs', 'java', 'kt', 'sql', 'sh', 'bash',
                                                                  'bat', 'cmd', 'c', 'h', 'cpp', 'hpp', 'cc', 'go', 'rs', 'rb', 'php', 'swift', 'vb', 'r', 'lua', 'pl',
                                                                  'css', 'scss', 'less', 'vue', 'diff', 'patch'] },
  { id: 'config', icon: '⚙',  label: 'Config',          exts: ['yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env', 'editorconfig', 'gitignore', 'gitattributes', 'npmrc'] },
  { id: 'text',   icon: '🗎',  label: 'Text and logs',   exts: ['txt', 'text', 'log', 'out', 'rst'] },
  // Appended so stored type-filter bitmasks for existing categories retain their meaning.
  { id: 'html',   icon: '🌐', label: 'HTML',            exts: ['html', 'htm'] },
  { id: 'tex',    icon: 'TeX', label: 'TeX',            exts: ['tex', 'latex'] },
  { id: 'graph',  icon: '◇',   label: 'Mermaid graphs', exts: ['mmd', 'mermaid'] },
  { id: 'pdf',    icon: '▤',   label: 'PDF',            exts: ['pdf'] },
  { id: 'eml',    icon: '✉',   label: 'Email',          exts: ['eml'] },
  { id: 'media',  icon: '▶',   label: 'Pictures, video and audio', exts: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg', 'mp4', 'webm', 'mp3', 'wav', 'ogg'] }
];
const TYPE_BY_EXT = new Map(FILE_TYPES.flatMap(t => t.exts.map(e => [e, t])));
const extOf = p => { const m = /\.([^./\\]+)$/.exec(p || ''); return m ? m[1].toLowerCase() : ''; };
const typeOf = p => TYPE_BY_EXT.get(extOf(p)) || null;
const isSpecialDoc = p => { const t = typeOf(p); return !!t && !['md', 'media'].includes(t.id); };
// highlight.js grammars the bundled build lacks, written for this viewer: PowerShell (.ps1, .psm1, .psd1, and
// ```powershell blocks) and batch files (.bat, .cmd, ```bat). They only pick colours for text - nothing is run.
function hljsPowerShell(hljs) {
  const VARIABLE = { scope: 'variable', match: /\$(?:\{[^}\r\n]*\}|(?:global|local|script|private|env|using|variable|function):[\w?]+|[\w?^]+|\$)/ };
  const SPLAT = { scope: 'variable', match: /@[A-Za-z_]\w*\b/ };
  const ESCAPE = { scope: 'char.escape', match: /`[\s\S]/ };
  const SUBEXPR = { scope: 'subst', begin: /\$\(/, end: /\)/, contains: [VARIABLE, { begin: /\(/, end: /\)/, contains: ['self'] }] };
  const STRINGS = [
    { scope: 'string', begin: /@"[ \t]*$/, end: /^[ \t]*"@/, contains: [ESCAPE, VARIABLE, SUBEXPR] },     // here-strings
    { scope: 'string', begin: /@'[ \t]*$/, end: /^[ \t]*'@/ },
    { scope: 'string', begin: /"/, end: /"/, contains: [ESCAPE, { match: /""/ }, VARIABLE, SUBEXPR] },
    { scope: 'string', begin: /'/, end: /'/, contains: [{ match: /''/ }] }
  ];
  return {
    name: 'PowerShell',
    aliases: ['ps', 'ps1', 'psm1', 'psd1', 'pwsh'],
    case_insensitive: true,
    keywords: {
      $pattern: /\b[A-Za-z]\w*\b/,
      keyword: 'if else elseif switch while do until for foreach in return break continue function filter workflow param ' +
               'begin process end dynamicparam try catch finally throw trap exit class enum using data hidden static ' +
               'configuration parallel sequence inlinescript'
    },
    contains: [
      hljs.COMMENT(/<#/, /#>/, { contains: [{ scope: 'doctag', match: /^\s*\.[A-Z]+\b/ }] }),
      hljs.HASH_COMMENT_MODE,
      ...STRINGS,
      { scope: 'literal', match: /\$(?:true|false|null)\b/ },
      VARIABLE, SPLAT,
      { begin: [/\b(?:function|filter)\s+/, /[\w-]+/], beginScope: { 1: 'keyword', 2: 'title.function' } },
      { scope: 'built_in', match: /\b[A-Za-z]+-[A-Za-z][A-Za-z0-9]*\b/ },                     // cmdlets: Get-ChildItem
      { scope: 'type', match: /\[[A-Za-z_][\w.`]*(?:\[\])?\]/ },                                // [string], [IO.File]
      { scope: 'operator', match: /(?<![\w$-])-(?:eq|ne|gt|ge|lt|le|c?like|c?notlike|c?match|c?notmatch|contains|notcontains|in|notin|c?replace|split|join|and|or|xor|not|band|bor|bxor|bnot|shl|shr|isnot|is|as|f)\b/ },
      { scope: 'parameter', match: /(?<![\w$-])-[A-Za-z_][\w]*/ },                               // parameters: -LiteralPath (own colour)
      { scope: 'number', match: /\b(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?:kb|mb|gb|tb|pb)?\b/ }
    ]
  };
}
function hljsBatch(hljs) {
  const VARIABLE = { scope: 'variable', match: /%~[a-z$:]*[0-9a-z]|%%~?[a-z]|%[0-9*]|%[^%\s"]+%|![^!\s"]+!/ };
  return {
    name: 'Batch file',
    aliases: ['bat', 'cmd', 'batch'],
    case_insensitive: true,
    keywords: {
      $pattern: /\b[A-Za-z][\w-]*\b/,
      keyword: 'if else goto for in do call exit not exist errorlevel defined equ neq lss leq gtr geq shift setlocal endlocal ' +
               'enabledelayedexpansion disabledelayedexpansion enableextensions disableextensions nul con',
      built_in: 'echo set cd chdir md mkdir rd rmdir del erase copy xcopy robocopy move ren rename type pause cls title start ' +
                'find findstr where dir attrib choice timeout pushd popd ver vol mklink reg sc net tasklist taskkill powershell ' +
                'pwsh cmd assoc ftype path prompt color mode more sort tree icacls certutil bitsadmin schtasks wmic'
    },
    contains: [
      hljs.COMMENT(/^[ \t]*@?rem\b/, /$/),
      hljs.COMMENT(/^[ \t]*::/, /$/),
      { scope: 'symbol', match: /^[ \t]*:[A-Za-z_][\w.-]*/ },                                    // labels: :done
      { scope: 'meta', match: /^[ \t]*@/ },
      { scope: 'string', begin: /"/, end: /"|$/, contains: [VARIABLE] },
      VARIABLE,
      { scope: 'parameter', match: /(?<=[\s(])\/[A-Za-z?][\w:-]*/ },                           // switches: /a, /b, /s, /create
      { scope: 'number', match: /\b\d+\b/ }
    ]
  };
}
if (window.hljs && !hljs.getLanguage('powershell')) hljs.registerLanguage('powershell', hljsPowerShell);
if (window.hljs && !hljs.getLanguage('dos')) hljs.registerLanguage('dos', hljsBatch);

// TeX is displayed as source only; macros, included files and shell-escape commands never run.
function hljsLatex(hljs) {
  return {
    name: 'LaTeX',
    aliases: ['tex'],
    contains: [
      { scope: 'meta', match: /\\(?:begin|end)\s*\{[^}\r\n]*\}/ },
      { scope: 'keyword', match: /\\(?:[A-Za-z@]+|.)/ },
      hljs.COMMENT(/%/, /$/),
      { scope: 'number', match: /\b\d+(?:\.\d+)?\b/ }
    ]
  };
}
if (window.hljs && !hljs.getLanguage('latex')) hljs.registerLanguage('latex', hljsLatex);

// highlight.js language for each extension (the bundled build plus the two grammars above; others show as plain text).
const CODE_LANG = { py: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
                    cs: 'csharp', java: 'java', kt: 'kotlin', sql: 'sql', sh: 'bash', bash: 'bash', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp',
                    go: 'go', rs: 'rust', rb: 'ruby', php: 'php', swift: 'swift', vb: 'vbnet', r: 'r', lua: 'lua', pl: 'perl', html: 'xml', htm: 'xml',
                    css: 'css', scss: 'scss', less: 'less', vue: 'xml', diff: 'diff', patch: 'diff', yaml: 'yaml', yml: 'yaml', toml: 'ini', ini: 'ini',
                    cfg: 'ini', conf: 'ini', properties: 'ini', env: 'bash', editorconfig: 'ini', npmrc: 'ini', xml: 'xml', xsd: 'xml', xsl: 'xml',
                    xslt: 'xml', config: 'xml', csproj: 'xml', vbproj: 'xml', fsproj: 'xml', props: 'xml', targets: 'xml', resx: 'xml', nuspec: 'xml',
                    ps1: 'powershell', psm1: 'powershell', psd1: 'powershell', bat: 'dos', cmd: 'dos', tex: 'latex', latex: 'latex' };
const LANG_NAMES = { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript', csharp: 'C#', java: 'Java', kotlin: 'Kotlin', sql: 'SQL',
                     bash: 'Shell', c: 'C', cpp: 'C++', go: 'Go', rust: 'Rust', ruby: 'Ruby', php: 'PHP', swift: 'Swift', vbnet: 'VB.NET', r: 'R',
                     lua: 'Lua', perl: 'Perl', xml: 'XML / HTML', css: 'CSS', scss: 'SCSS', less: 'Less', diff: 'Diff', yaml: 'YAML', ini: 'INI / TOML',
                     powershell: 'PowerShell', dos: 'Batch', latex: 'LaTeX' };
let specialStats = null;        // the status line of the open non-Markdown file
let currentBinary = null;       // bytes of an open Excel file
let graphSourcePath = null;

function renderGraphDocument() {
  const path = currentPath;
  const source = currentSource;
  const view = csvMake('div', 'code-file');
  const bar = csvMake('div', 'csv-bar');
  const modes = csvMake('div', 'json-modes');
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-label', 'Graph file view');
  const showingSource = graphSourcePath === path;
  for (const [label, selected] of [['</> Source', showingSource], ['◇ Graph', !showingSource]]) {
    const button = csvMake('button', 'csv-btn' + (selected ? ' on' : ''), label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(selected));
    button.addEventListener('click', () => {
      graphSourcePath = label === '</> Source' ? path : null;
      renderGraphDocument();
      if (specialStats) specialStats();
    });
    modes.append(button);
  }
  bar.append(modes, csvMake('span', 'csv-info', 'Mermaid graph · rendered locally'));
  const stats = () => statsLine([['What this file holds', `Mermaid: ${plural(source.split(/\r?\n/).length, 'line')} · ${fmt(source.length)} characters`],
    ['How this file is shown', showingSource ? 'Source text' : 'Local graph preview · click the diagram to enlarge']]);
  specialStats = stats;
  view.append(bar);
  if (showingSource) {
    const pre = csvMake('pre', 'graph-source');
    pre.textContent = source;
    view.append(pre);
    output.replaceChildren(view);
    return;
  }
  const diagram = csvMake('pre', 'mermaid');
  diagram.textContent = source;
  view.append(diagram);
  output.replaceChildren(view);
  renderDiagrams(view).then(() => {
    if (!view.isConnected) return;
    markZoomable(view);
    if (!diagram.querySelector('svg')) {
      const note = csvMake('p', 'csv-info', 'Graph could not be rendered. Check the Mermaid syntax in Source view.');
      view.prepend(note);
    }
  });
}

// MIME inspection only. Never create URLs, open attachments, or insert message HTML into the DOM.
function parseEmail(bytes) {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  const split = s => {
    const m = /\r?\n\r?\n/.exec(s);
    const head = (m ? s.slice(0, m.index) : s).replace(/\r?\n[ \t]+/g, ' ');
    const headers = new Map();
    for (const line of head.split(/\r?\n/)) {
      const i = line.indexOf(':'); if (i < 1) continue;
      const k = line.slice(0, i).toLowerCase(), v = line.slice(i + 1).trim();
      headers.set(k, [...(headers.get(k) || []), v]);
    }
    return { headers, body: m ? s.slice(m.index + m[0].length) : '' };
  };
  const decode = (s, encoding, charset) => {
    try {
      let data;
      if (/^base64$/i.test(encoding)) data = Uint8Array.from(atob(s.replace(/\s/g, '')), c => c.charCodeAt(0));
      else if (/^quoted-printable$/i.test(encoding)) {
        const q = s.replace(/=\r?\n/g, '').replace(/=([a-f\d]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
        data = Uint8Array.from(q, c => c.charCodeAt(0) & 255);
      } else data = Uint8Array.from(s, c => c.charCodeAt(0) & 255);
      try { return new TextDecoder(charset || 'utf-8').decode(data); }
      catch { return new TextDecoder('utf-8').decode(data); }
    } catch { return '[Invalid transfer encoding]'; }
  };
  const words = s => s.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, cs, enc, value) =>
    decode(enc.toLowerCase() === 'q' ? value.replace(/_/g, ' ') : value, enc.toLowerCase() === 'q' ? 'quoted-printable' : 'base64', cs));
  const root = split(raw), parts = [], attachments = [];
  let count = 0;
  function visit(part, depth) {
    if (++count > 500 || depth > 12) return;
    const h = k => part.headers.get(k)?.[0] || '';
    const ct = h('content-type'), disp = h('content-disposition');
    const param = (v, k) => {
      const m = new RegExp('(?:^|;)\\s*' + k + '\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))', 'i').exec(v);
      return m ? words(m[1] ?? m[2]) : '';
    };
    const type = (ct.split(';')[0] || 'text/plain').trim().toLowerCase();
    const name = param(disp, 'filename') || param(ct, 'name');
    if (name || /^attachment\b/i.test(disp)) { attachments.push({ name: name || '(unnamed)', type }); return; }
    if (type.startsWith('multipart/')) {
      const boundary = param(ct, 'boundary'); if (!boundary || boundary.length > 200) return;
      const lines = part.body.split(/\r?\n/); let section = null;
      for (const line of lines) {
        if (line === '--' + boundary || line === '--' + boundary + '--') {
          if (section) visit(split(section.join('\n')), depth + 1);
          section = line === '--' + boundary + '--' ? null : [];
          if (line === '--' + boundary + '--') break;
        } else if (section) section.push(line);
      }
    } else if (type === 'text/plain' || type === 'text/html') {
      parts.push({ type, text: decode(part.body, h('content-transfer-encoding'), param(ct, 'charset')) });
    } else attachments.push({ name: '(inline part)', type });
  }
  visit(root, 0);
  return { headers: root.headers, words, parts, attachments, limited: count > 500 };
}
const emailTagKey = 'readsafe-email-tags-v1';
function readEmailTags() {
  try {
    const data = JSON.parse(localStorage.getItem(emailTagKey) || '[]');
    return new Map(Array.isArray(data) ? data.filter(x => Array.isArray(x) && x.length === 2 &&
      typeof x[0] === 'string' && ['Spam', 'Phishing', 'Legitimate', 'Needs review'].includes(x[1])).slice(-1000) : []);
  } catch { return new Map(); }
}
function saveEmailTag(path, value) {
  const tags = readEmailTags();
  tags.delete(path);
  if (value !== 'Unreviewed') tags.set(path, value);
  while (tags.size > 1000) tags.delete(tags.keys().next().value);
  localStorage.setItem(emailTagKey, JSON.stringify([...tags]));
}
function emailFindings(mail, text, links, labels) {
  const findings = [];
  const add = (level, title, detail) => { if (findings.length < 100) findings.push({ level, title, detail }); };
  const header = k => mail.words((mail.headers.get(k) || [])[0] || '');
  const domain = s => (/@([a-z0-9.-]+\.[a-z]{2,})/i.exec(s)?.[1] || '').toLowerCase();
  const from = domain(header('from')), reply = domain(header('reply-to')), ret = domain(header('return-path'));
  if (!from) add('caution', 'Missing or unusual From address', 'The sender address could not be identified.');
  if (from && reply && from !== reply) add('caution', 'Reply-To differs from From', from + ' → ' + reply);
  if (from && ret && from !== ret) add('note', 'Return-Path differs from From', from + ' → ' + ret + ' · common with mailing services.');
  const auth = (mail.headers.get('authentication-results') || []).join(' ');
  if (!auth) add('note', 'No authentication results', 'No recorded SPF, DKIM or DMARC result was found.');
  for (const m of auth.matchAll(/\b(spf|dkim|dmarc)\s*=\s*(fail|softfail|temperror|permerror)\b/gi))
    add('caution', m[1].toUpperCase() + ' reported ' + m[2], 'Recorded header result; not independently verified.');
  for (const link of links) {
    let u; try { u = new URL(link); } catch { continue; }
    if (!['http:', 'https:'].includes(u.protocol)) { add('caution', 'Non-web link scheme', link.slice(0, 200)); continue; }
    if (u.protocol === 'http:') add('caution', 'Unencrypted HTTP link', u.hostname);
    if (u.username || u.password || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname))
      add('caution', 'Unusual link address', link.slice(0, 200));
    if (u.hostname.includes('xn--')) add('caution', 'Internationalized domain', u.hostname + ' · inspect for look-alike letters.');
    const label = labels.get(link) || '';
    const visible = /https?:\/\/[^\s<>]+/i.exec(label);
    if (visible) {
      try { if (new URL(visible[0]).hostname !== u.hostname) add('caution', 'Link text points to a different host', label + ' → ' + u.hostname); } catch {}
    }
    if (from && u.hostname !== from && !u.hostname.endsWith('.' + from))
      add('note', 'Link goes to a different domain', u.hostname + ' · sender domain: ' + from);
  }
  for (const a of mail.attachments) {
    if (/\.(exe|com|scr|bat|cmd|ps1|js|jse|vbs|vbe|hta|lnk|msi|iso|docm|xlsm|zip|rar|7z)(?:\.|$)/i.test(a.name))
      add('caution', 'Potentially risky attachment type', a.name + ' · contents not opened.');
    if (/\.[a-z0-9]{2,5}\.(exe|scr|cmd|js|vbs|lnk)$/i.test(a.name))
      add('caution', 'Double file extension', a.name);
  }
  if (/\b(free spins|casino|jackpot|welcome bonus|betting)\b/i.test(header('subject') + ' ' + text))
    add('note', 'Promotional gambling language', 'May indicate unsolicited advertising.');
  if (mail.limited) add('note', 'Incomplete MIME inspection', 'Part or nesting limit reached.');
  return findings;
}
function renderEmailDocument() {
  const view = csvMake('div', 'csv-view');
  try {
    if (!currentBinary || currentBinary.length > 10 * 1024 * 1024) throw new Error('Email exceeds the 10 MB display limit.');
    const mail = parseEmail(currentBinary);
    const headers = csvMake('section', 'csv-profile-card');
    headers.append(csvMake('strong', '', 'Sender and message headers'),
      csvMake('p', 'csv-info', 'These are the original message headers. From can be forged; authentication results are shown as recorded, not independently verified.'));
    for (const key of ['from', 'sender', 'reply-to', 'to', 'cc', 'date', 'subject', 'return-path', 'authentication-results', 'received']) {
      for (const value of mail.headers.get(key) || []) {
        const row = csvMake('div', 'csv-profile-card');
        row.append(csvMake('strong', '', key), csvMake('span', '', mail.words(value))); headers.append(row);
      }
    }
    const links = new Set(), linkLabels = new Map(), body = csvMake('section', 'csv-profile-card');
    body.append(csvMake('strong', '', 'Message body'));
    const plain = mail.parts.find(p => p.type === 'text/plain');
    const html = mail.parts.find(p => p.type === 'text/html');
    let htmlText = '';
    if (html) {
      // Parse into a template, which is inert and never attached to the document.
      const template = document.createElement('template'); template.innerHTML = html.text;
      template.content.querySelectorAll('a[href],img[src],area[href]').forEach(el => {
        const v = el.getAttribute('href') || el.getAttribute('src');
        if (v && links.size < 500) {
          const dest = v.slice(0, 2048); links.add(dest);
          if (el.tagName === 'A') linkLabels.set(dest, (el.textContent || '').trim().slice(0, 200));
        }
      });
      template.content.querySelectorAll('script,style,template,noscript').forEach(el => el.remove());
      htmlText = template.content.textContent || '';
    }
    const text = plain?.text || htmlText;
    for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) if (links.size < 500) links.add(m[0].slice(0, 2048));
    body.append(csvMake('pre', 'email-body-text', text || '(No readable text body)'));
    const linkList = csvMake('section', 'csv-profile-card');
    linkList.append(csvMake('strong', '', 'Links and resource addresses · ' + links.size));
    for (const link of [...links].slice(0, 500)) {
      const row = csvMake('div', 'csv-profile-card');
      if (linkLabels.get(link)) row.append(csvMake('span', '', 'Displayed text · ' + linkLabels.get(link)));
      row.append(csvMake('code', '', 'Destination · ' + link)); linkList.append(row);
    }
    if (!links.size) linkList.append(csvMake('p', 'csv-info', 'No links found.'));
    const files = csvMake('section', 'csv-profile-card');
    files.append(csvMake('strong', '', 'Attachments and inline parts · ' + mail.attachments.length));
    for (const a of mail.attachments) files.append(csvMake('span', '', a.name + ' · ' + a.type));
    files.append(csvMake('p', 'csv-info', 'Attachment contents are not opened or saved.'));
    const findings = emailFindings(mail, text, links, linkLabels);
    const security = csvMake('section', 'csv-profile-card');
    security.append(csvMake('strong', '', 'Email security findings · ' + findings.length),
      csvMake('p', 'csv-info', 'Heuristic indicators only. Headers may be forged and legitimate mail can trigger findings.'));
    for (const f of findings) {
      const row = csvMake('div', 'csv-profile-card');
      row.append(csvMake('strong', f.level === 'caution' ? 'origin-warn' : '', f.level.toUpperCase() + ' · ' + f.title),
        csvMake('span', '', f.detail)); security.append(row);
    }
    if (!findings.length) security.append(csvMake('span', '', 'No configured indicators found.'));
    const tag = csvMake('select', 'csv-btn'); tag.setAttribute('aria-label', 'Manual email tag');
    for (const label of ['Unreviewed', 'Spam', 'Phishing', 'Legitimate', 'Needs review']) {
      const o = csvMake('option', '', label); o.value = label; tag.append(o);
    }
    const tagPath = currentPath;
    tag.value = readEmailTags().get(tagPath) || 'Unreviewed';

    const tagLabel = csvMake('label', '', 'Manual tag · '); tagLabel.append(tag);
    const tagStatus = csvMake('span', 'csv-info', '');
    tag.addEventListener('change', () => {
      try { saveEmailTag(tagPath, tag.value); tagStatus.textContent = ' Saved on this device.'; }
      catch { tagStatus.textContent = ' Could not save this tag.'; }
    });
    security.append(tagLabel, tagStatus);
    view.append(security, headers, body, linkList, files);
    if (mail.limited) view.append(csvMake('p', 'csv-info', 'MIME part limit reached.'));
    specialStats = () => statsLine([['Email', mail.attachments.length + ' attachments or inline parts'],
      ['Display', 'Headers and body as text. Links and attachments are inactive.']]);
    specialStats();
  } catch (e) { view.append(csvMake('p', 'csv-info', 'Could not read email: ' + e.message)); }
  output.replaceChildren(view);
}
let pdfSession = null;
let pdfLibrary = null;
let pdfGoTo = null;             // { path, page, query }: where a folder result opens its PDF
async function loadPdfLibrary() {
  // Import the bundled worker module first. PDF.js then uses its in-process fallback,
  // avoiding worker permissions and any document-supplied URLs.
  await import('./lib/pdfjs/pdf.worker.min.mjs');
  pdfLibrary ||= await import('./lib/pdfjs/pdf.min.mjs');
}
const pdfOpenTask = bytes => pdfLibrary.getDocument({ data: bytes.slice(), isEvalSupported: false,
  useSystemFonts: false, disableFontFace: true, disableAutoFetch: true, disableStream: true,
  useWorkerFetch: false, enableXfa: false, stopAtErrors: true, maxImageSize: 16000000 });
async function renderPdfDocument() {
  const path = currentPath, bytes = currentBinary;
  const goTo = pdfGoTo && key(pdfGoTo.path) === key(path) ? pdfGoTo : null; pdfGoTo = null;
  if (pdfSession) { pdfSession.cancelled = true; pdfSession.task?.destroy().catch(() => {}); }
  const session = pdfSession = { cancelled: false, task: null };
  const view = csvMake('div', 'csv-view'), bar = csvMake('div', 'csv-bar');
  const status = csvMake('span', 'csv-info', 'Loading PDF locally…');
  const pages = csvMake('div', 'pdf-page'), thumbs = csvMake('div', 'pdf-thumbs');
  const pageNo = csvMake('input', 'csv-btn'); pageNo.type = 'number'; pageNo.min = '1'; pageNo.value = '1';
  pageNo.setAttribute('aria-label', 'PDF page number');
  const zoom = csvMake('select', 'csv-btn'); zoom.setAttribute('aria-label', 'PDF zoom');
  for (const z of [50,75,100,125,150,200,300]) { const o = csvMake('option', '', z + '%'); o.value = z; zoom.append(o); }
  zoom.value = '100';
  const query = csvMake('input', 'csv-search'); query.type = 'search'; query.placeholder = 'Find PDF text…';
  query.setAttribute('aria-label', 'Find PDF text');
  const button = (label, fn) => { const b = csvMake('button', 'csv-btn', label); b.type = 'button'; b.addEventListener('click', fn); bar.append(b); return b; };
  let doc, page = 1, renderId = 0, renderTask = null, matches = [], matchAt = -1;
  const thumbToggle = button('▤ Thumbnails', () => { thumbs.hidden = !thumbs.hidden; if (!thumbs.hidden) loadThumbs(); });
  thumbs.hidden = true;
  button('← Previous', () => showPage(page - 1));
  bar.append(pageNo); button('Next →', () => showPage(page + 1)); bar.append(zoom, query);
  button('Find', () => findText()); button('Next match', () => { if (matches.length) { matchAt = (matchAt + 1) % matches.length; showPage(matches[matchAt]); } });
  bar.append(status);
  const area = csvMake('div', 'pdf-area'); area.append(thumbs, pages); view.append(bar, area); output.replaceChildren(view);
  function showPage(n) {
    if (!doc || n < 1 || n > doc.numPages) return;
    page = n; pageNo.value = String(n); drawPage();
  }
  async function drawPage() {
    const id = ++renderId;
    if (renderTask) { renderTask.cancel(); renderTask = null; }
    try {
      const p = await doc.getPage(page);
      if (id !== renderId || session.cancelled || !view.isConnected) return;
      const viewport = p.getViewport({ scale: Number(zoom.value) / 100 });
      if (viewport.width * viewport.height > 16000000) throw new Error('Page exceeds the rendering size limit. Reduce zoom.');
      const canvas = document.createElement('canvas'); canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
      canvas.setAttribute('aria-label', 'PDF page ' + page); canvas.setAttribute('role', 'img');
      pages.replaceChildren(canvas);
      renderTask = p.render({ canvasContext: canvas.getContext('2d'), viewport, annotationMode: 0 });
      await renderTask.promise;
      if (id === renderId) status.textContent = 'Page ' + page + ' of ' + doc.numPages + (matches.length ? ' · ' + (matchAt + 1) + '/' + matches.length + ' matching pages' : '');
    } catch (e) { if (e.name !== 'RenderingCancelledException' && id === renderId) status.textContent = 'PDF rendering failed: ' + e.message; }
  }
  let thumbsLoaded = false;
  async function loadThumbs() {
    if (thumbsLoaded) return; thumbsLoaded = true;
    for (let i = 1; i <= Math.min(doc?.numPages || 0, 200); i++) {
      if (session.cancelled || !view.isConnected) return;
      try {
        const p = await doc.getPage(i), vp = p.getViewport({ scale: .15 });
        const b = csvMake('button', 'csv-btn'); b.type = 'button'; b.setAttribute('aria-label', 'Page ' + i);
        const c = document.createElement('canvas'); c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
        b.append(c, document.createTextNode(String(i))); b.addEventListener('click', () => showPage(i)); thumbs.append(b);
        await p.render({ canvasContext: c.getContext('2d'), viewport: vp, annotationMode: 0 }).promise;
      } catch { thumbs.append(csvMake('span', 'csv-info', 'Page ' + i + ' unavailable')); }
    }
    if (doc?.numPages > 200) thumbs.append(csvMake('span', 'csv-info', 'First 200 thumbnails shown.'));
  }
  async function findText() {
    if (!doc) return;
    const q = query.value.trim().toLocaleLowerCase(); matches = []; matchAt = -1;
    if (!q) { status.textContent = 'Enter text to find.'; return; }
    status.textContent = 'Searching PDF…';
    try {
      for (let i = 1; i <= Math.min(doc.numPages, 1000); i++) {
        if (session.cancelled || !view.isConnected) return;
        const p = await doc.getPage(i), t = await p.getTextContent();
        if (t.items.map(x => x.str || '').join(' ').toLocaleLowerCase().includes(q)) matches.push(i);
      }
      if (matches.length) { matchAt = 0; showPage(matches[0]); }
      else status.textContent = 'No text matches in first ' + Math.min(doc.numPages, 1000) + ' pages. Scanned pages need OCR.';
    } catch (e) { status.textContent = 'Search failed: ' + e.message; }
  }
  pageNo.addEventListener('change', () => showPage(Number(pageNo.value)));
  zoom.addEventListener('change', drawPage);
  query.addEventListener('keydown', e => { if (e.key === 'Enter') findText(); });
  try {
    await loadPdfLibrary();
    if (session.cancelled || currentPath !== path) return;
    session.task = pdfOpenTask(bytes);
    doc = await session.task.promise;
    if (session.cancelled || !view.isConnected) return;
    session.speechDoc = doc; session.showSpeechPage = showPage;
    pageNo.max = String(doc.numPages);
    if (goTo?.query) query.value = goTo.query;
    showPage(Math.min(goTo?.page || 1, doc.numPages));
    // Inspect the already-open local document without activating its actions.
    try {
      const report = await inspectPdfDoc(doc, Math.min(doc.numPages, FOLDER_PDF_MAX_PAGES), () => !session.cancelled && view.isConnected);
      if (session.cancelled || !view.isConnected || currentPath !== path) return;
      lastSafety = { source: currentSource, ...report };
    } catch (e) {
      if (session.cancelled || !view.isConnected || currentPath !== path) return;
      const report = folderReport([{ level: 'caution', title: 'PDF not fully inspected',
        why: 'The inspection could not finish. No actions were activated.', detail: e?.message || 'Inspection failed' }]);
      lastSafety = { source: currentSource, ...report };
    }
    specialStats = () => statsLine([['PDF', doc.numPages + ' pages · ' + fmt(bytes.length) + ' bytes'],
      ['How this file is shown', 'Offline canvas rendering. PDF actions, scripts and links are not activated.']]);
    specialStats();
  } catch (e) {
    if (!session.cancelled && view.isConnected && currentPath === path) {
      status.textContent = 'Could not open PDF: ' + e.message;
      lastSafety = { source: currentSource, ...folderReport([{ level: 'caution', title: 'PDF not inspected',
        why: 'The document could not be opened for inspection.', detail: e?.name === 'PasswordException' ? 'Password protected' : (e?.message || 'Damaged PDF') }]) };
      specialStats = () => statsLine([['PDF', 'Not inspected']]); specialStats();
    }
  }
}

function renderSpecialDocument() {
  const t = typeOf(currentPath);
  specialStats = null;
  // XML and HTML are checked first, so their status line carries the warnings and the safety report button.
  if (isRunnableMarkup(currentPath)) lastSafety = { source: currentSource, ...checkSafety(currentSource) };
  if (t.id === 'table') { renderTableDocument(); specialStats = updateCsvStats; }
  else if (t.id === 'json') { renderJsonDocument(); specialStats = updateJsonStats; }
  else if (t.id === 'xml') { renderXmlDocument(); specialStats = updateXmlStats; }
  else if (t.id === 'xlsx') renderXlsxDocument();
  else if (t.id === 'pdf') renderPdfDocument();
  else if (t.id === 'eml') renderEmailDocument();
  else if (t.id === 'graph') renderGraphDocument();
  else if (t.id === 'ipynb') renderNotebookDocument();
  else renderCodeDocument(t);
}

// XML and HTML: shown as text here, but a browser or another program opening them could run code in them.
const isRunnableMarkup = p => !!p && !!typeOf(p) && (typeOf(p).id === 'xml' || /^html?$/.test(extOf(p)));

// "⚠ Unsafe XML (…)" for the status line of an XML file with entities, includes or stylesheets that other programs
// act on, or null.
function markupXmlNote() {
  if (!isRunnableMarkup(currentPath) || !lastSafety || lastSafety.source !== currentSource) return null;
  const found = (lastSafety.findings || []).filter(f => XML_FINDINGS.has(f.id) && f.level === 'risk');
  return found.length ? ['Parts of this XML file that other programs act on (read files, fetch addresses, grow without end): none is used here',
                         `⚠ Unsafe XML (${found.map(f => `${f.title.toLowerCase()}: ${fmt(f.count)}`).join(', ')}) — nothing used`] : null;
}

// "⚠ Contains code (…)" for the status line of such a file, or null.
function markupCodeNote() {
  if (!isRunnableMarkup(currentPath) || !lastSafety || lastSafety.source !== currentSource) return null;
  const found = (lastSafety.findings || []).filter(f => CODE_FINDINGS.has(f.id));
  return found.length ? ['Code in this file: shown as text here, but it could run in a browser or another program',
                         `⚠ Contains code (${found.map(f => `${f.title.toLowerCase()}: ${fmt(f.count)}`).join(', ')}) — shown as text only`] : null;
}

// ---- text, logs, source code and config: line numbers, colours, Wrap
const CODE_RICH = 2e6;           // up to this many characters: colours; above: plain text
let codeWrap = false;
let htmlPreviewPath = null;
let texPreviewPath = null;

// ---- minified code laid out for reading (with Wrap long lines on). Only whitespace is added: line breaks and
// indentation. Strings, template text, regular expressions and comments are copied exactly as they are, and if
// the result ever differs from the file by anything but whitespace, the file is shown as it is.
const MIN_KINDS = { js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'js', tsx: 'js', css: 'css', scss: 'css', less: 'css', html: 'html', htm: 'html' };
const MIN_LAYOUT_LIMIT = 1e7;    // characters; larger files are shown as they are

// A few very long lines: minified (or a ".min." name).
function looksMinified(text, path) {
  if (/\.min\.[a-z]+$/i.test(path || '')) return true;
  const lines = text.split('\n');
  let longest = 0;
  for (const l of lines) if (l.length > longest) longest = l.length;
  return longest > 500 && text.length / lines.length > 150;
}

function layOutMinified(text, kind) {
  if (text.length > MIN_LAYOUT_LIMIT) return null;
  let out;
  try { out = kind === 'html' ? layOutHtml(text) : layOutCode(text, kind); } catch { return null; }
  // Safety net: nothing but whitespace may differ from the file.
  return out && out.replace(/\s+/g, '') === text.replace(/\s+/g, '') ? out : null;
}

// JavaScript / TypeScript ('js') and CSS ('css'): a line break after { ; and (in JS) , inside a block, before },
// indentation by { } depth. Inside ( ) and [ ] nothing is broken (for (;;), url(data:…;…), argument lists).
function layOutCode(text, kind) {
  const js = kind === 'js', n = text.length, out = [];
  const stack = [];
  let braces = 0, line = '', prev = '', i = 0;
  const indent = () => '  '.repeat(braces);
  const top = () => stack[stack.length - 1];
  const newline = () => { if (line.trim()) out.push(line.replace(/\s+$/, '')); line = indent(); };
  const quoted = (q, j) => { j++; while (j < n && text[j] !== q && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1; return Math.min(j + 1, n); };
  const skipTemplate = j => {                     // `…${ … }…` (nested strings and templates too)
    j++;
    while (j < n) {
      const ch = text[j];
      if (ch === '\\') { j += 2; continue; }
      if (ch === '`') return j + 1;
      if (ch === '$' && text[j + 1] === '{') {
        let depth = 1; j += 2;
        while (j < n && depth) {
          const d = text[j];
          if (d === '"' || d === "'") { j = quoted(d, j); continue; }
          if (d === '`') { j = skipTemplate(j); continue; }
          if (d === '{') depth++; else if (d === '}') depth--;
          j++;
        }
        continue;
      }
      j++;
    }
    return n;
  };
  const regexAllowed = () => prev === '' || /^[(,=:[!&|?{};+\-*%<>~^]$/.test(prev) ||
    /^(return|typeof|case|do|else|in|of|new|delete|void|throw|instanceof|yield|await)$/.test(prev);
  line = indent();
  while (i < n) {
    const c = text[i];
    if (c === '\r') { i++; continue; }
    if (c === '\n') {
      // A line break just before ; or , (minifiers put some there): the ; or , stays on the line it ends.
      let j = i + 1;
      while (j < n && /\s/.test(text[j])) j++;
      if (text[j] === ';' || text[j] === ',') { i = j; continue; }
      newline(); i++; continue;
    }
    if ((c === ' ' || c === '\t') && !line.trim()) { i++; continue; }           // the indentation is ours
    if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2), end = e < 0 ? n : e + 2;
      line += text.slice(i, end); i = end; continue;
    }
    if (js && c === '/' && text[i + 1] === '/') {
      const e = text.indexOf('\n', i), end = e < 0 ? n : e;
      line += text.slice(i, end); i = end; continue;
    }
    if (c === '"' || c === "'") { const j = quoted(c, i); line += text.slice(i, j); i = j; prev = 'a'; continue; }
    if (js && c === '`') { const j = skipTemplate(i); line += text.slice(i, j); i = j; prev = 'a'; continue; }
    if (js && c === '/' && regexAllowed()) {
      let j = i + 1, inClass = false;
      while (j < n && text[j] !== '\n') {
        const d = text[j];
        if (d === '\\') { j += 2; continue; }
        if (d === '[') inClass = true; else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) { j++; break; }
        j++;
      }
      while (j < n && /[a-z]/i.test(text[j])) j++;                              // flags
      line += text.slice(i, j); i = j; prev = 'a'; continue;
    }
    if (/[\w$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(text[j])) j++;
      prev = text.slice(i, j); line += prev; i = j; continue;
    }
    if (c === '{') {
      let j = i + 1;
      while (j < n && (text[j] === ' ' || text[j] === '\t')) j++;
      if (text[j] === '}') { line += '{}'; i = j + 1; prev = '}'; continue; }    // an empty block stays {}
      if (/[\w)\]$'"`]$/.test(line)) line += ' ';
      line += '{'; stack.push('{'); braces++; i++; prev = '{';
      newline(); continue;
    }
    if (c === '}') {
      while (stack.length && top() !== '{') stack.pop();                       // unclosed ( or [ inside the block
      if (stack.length) { stack.pop(); braces--; }
      newline();
      line += '}'; i++; prev = '}';
      let j = i;
      while (j < n && (text[j] === ' ' || text[j] === '\t')) j++;
      const rest = text.slice(j, j + 8);
      if (/^[;,)\].:?]/.test(rest) || (js && /^(else|catch|finally|while)\b/.test(rest))) {
        if (/^[a-z]/.test(rest)) line += ' ';
        i = j; continue;
      }
      newline(); continue;
    }
    if (c === '(' || c === '[') { stack.push(c); line += c; i++; prev = c; continue; }
    if (c === ')' || c === ']') { if (top() === (c === ')' ? '(' : '[')) stack.pop(); line += c; i++; prev = c; continue; }
    if (c === ';') {
      line += ';'; i++; prev = ';';
      if (!stack.length || top() === '{') newline();
      continue;
    }
    if (js && c === ',' && top() === '{') { line += ','; i++; prev = ','; newline(); continue; }
    line += c; i++;
    if (c !== ' ' && c !== '\t') prev = c;
  }
  newline();
  return out.join('\n') + '\n';
}

// HTML: each tag and each run of text on its own line, indented by nesting; <script> and <style> contents laid
// out as JavaScript and CSS; <pre> and <textarea> contents kept exactly.
function layOutHtml(text) {
  const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;
  const out = [];
  let depth = 0, i = 0;
  const n = text.length;
  const put = s => { for (const l of s.split('\n')) if (l.trim()) out.push('  '.repeat(depth) + l.trim()); };
  while (i < n) {
    if (text.startsWith('<!--', i)) {
      const e = text.indexOf('-->', i + 4), end = e < 0 ? n : e + 3;
      out.push('  '.repeat(depth) + text.slice(i, end).trim()); i = end; continue;
    }
    if (text[i] === '<' && /[A-Za-z\/!?]/.test(text[i + 1] || '')) {
      let j = i + 1, q = null;
      while (j < n && (q || text[j] !== '>')) { if (q) { if (text[j] === q) q = null; } else if (text[j] === '"' || text[j] === "'") q = text[j]; j++; }
      const tag = text.slice(i, Math.min(j + 1, n));
      i = Math.min(j + 1, n);
      const m = /^<(\/?)([A-Za-z][\w:-]*)/.exec(tag);
      if (!m) { out.push('  '.repeat(depth) + tag); continue; }                  // <!DOCTYPE …>, <?…?>
      const [, closing, name] = m;
      if (closing) { depth = Math.max(0, depth - 1); out.push('  '.repeat(depth) + tag); continue; }
      out.push('  '.repeat(depth) + tag);
      if (VOID.test(name) || /\/>$/.test(tag)) continue;
      const raw = /^(script|style|pre|textarea)$/i.test(name);
      if (!raw) { depth++; continue; }
      // Raw content up to its closing tag.
      const close = text.toLowerCase().indexOf('</' + name.toLowerCase(), i);
      const end = close < 0 ? n : close;
      const content = text.slice(i, end);
      i = end;
      if (content.trim()) {
        if (/^(pre|textarea)$/i.test(name)) out.push(content);                    // kept exactly
        else {
          depth++;
          const inner = layOutCode(content, /^style$/i.test(name) ? 'css' : 'js');
          for (const l of inner.split('\n')) if (l.trim()) out.push('  '.repeat(depth) + l);
          depth--;
        }
      }
      depth++;                                                                     // its closing tag brings it back
      continue;
    }
    // Text up to the next tag.
    let j = text.indexOf('<', i + 1);
    while (j >= 0 && !/[A-Za-z\/!?]/.test(text[j + 1] || '')) j = text.indexOf('<', j + 1);
    const end = j < 0 ? n : j;
    put(text.slice(i, end));
    i = end;
  }
  return out.join('\n') + '\n';
}

// CSS is treated only as styling data. Parse it without attaching it, discard resource-loading declarations
// and at-rules, and serialize only ordinary style rules. The frame also has no script permission and a strict CSP.
function previewCssText(css) {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    const safeRules = rules => {
      let out = '';
      for (const rule of rules) {
        if (rule.type === CSSRule.STYLE_RULE || rule.type === CSSRule.KEYFRAME_RULE) {
          const style = document.createElement('div').style;
          for (let i = 0; i < rule.style.length; i++) {
            const name = rule.style[i], value = rule.style.getPropertyValue(name);
            if (/url\s*\(|image-set\s*\(|cross-fade\s*\(|element\s*\(|paint\s*\(|expression\s*\(|-moz-binding|behavior\s*:/i.test(value)) continue;
            style.setProperty(name, value, rule.style.getPropertyPriority(name));
          }
          if (style.length) out += `${rule.selectorText || rule.keyText}{${style.cssText}}`;
        } else if ([CSSRule.MEDIA_RULE, CSSRule.SUPPORTS_RULE, CSSRule.CONTAINER_RULE, CSSRule.LAYER_BLOCK_RULE,
                    CSSRule.KEYFRAMES_RULE, CSSRule.WEBKIT_KEYFRAMES_RULE].includes(rule.type) && rule.cssRules) {
          const nested = safeRules(rule.cssRules);
          if (!nested) continue;
          if (rule.type === CSSRule.MEDIA_RULE) out += `@media ${rule.conditionText}{${nested}}`;
          else if (rule.type === CSSRule.SUPPORTS_RULE) out += `@supports ${rule.conditionText}{${nested}}`;
          else if (rule.type === CSSRule.CONTAINER_RULE) out += `@container ${rule.conditionText}{${nested}}`;
          else if (rule.type === CSSRule.LAYER_BLOCK_RULE) out += `@layer ${rule.name || ''}{${nested}}`;
          else if (rule.type === CSSRule.KEYFRAMES_RULE || rule.type === CSSRule.WEBKIT_KEYFRAMES_RULE) out += `@keyframes ${rule.name}{${nested}}`;
        }
        // Imports, font faces, namespaces, unknown rules and all URL-bearing declarations are omitted.
      }
      return out;
    };
    // Escape HTML's raw-text closing delimiter before embedding in srcdoc.
    return safeRules(sheet.cssRules).replace(/</g, '\\3c ');
  } catch { return ''; } // Unsupported or malformed CSS fails closed.
}

async function readPreviewStylesheet(path) {
  const maxBytes = 1024 * 1024;
  if (source !== 'app') {
    const entry = fileMap.get(key(path));
    if (!entry || entry.file.size > maxBytes) return '';
    return previewCssText(decodeBytes(await entry.file.arrayBuffer()).text);
  }
  try {
    const response = await fetch(fsURL(path), { cache: 'no-store' });
    if (!response.ok || Number(response.headers.get('Content-Length')) > maxBytes) return '';
    if (!response.body) return '';
    const reader = response.body.getReader(), chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel(); return ''; }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return previewCssText(decodeBytes(bytes.buffer).text);
  } catch { return ''; }
}

// HTML files can be previewed in an isolated, script-free frame. Only relative local stylesheets are read,
// through the same selected-folder scope as other assets. CSS imports and resource URLs are discarded.
function renderHtmlPreview() {
  const previewPath = currentPath;
  const parsed = new DOMParser().parseFromString(currentSource, 'text/html');
  const styles = [...parsed.querySelectorAll('style')].map(style => style.textContent);
  const styleLinks = [...parsed.querySelectorAll('link[rel][href]')].filter(link =>
    link.relList.contains('stylesheet') && !link.disabled && (!link.type || link.type.toLowerCase() === 'text/css'));
  const safe = document.createElement('div');
  safe.append(sanitize(currentSource, { baseDir: dirOf(previewPath) }));
  // Keep styling in the filtered sheets above; per-element CSS can otherwise carry resource URLs too.
  safe.querySelectorAll('[style]').forEach(el => el.removeAttribute('style'));
  safe.querySelectorAll('a').forEach(a => { a.removeAttribute('href'); a.removeAttribute('target'); a.removeAttribute('rel'); });

  const frame = document.createElement('iframe');
  frame.className = 'html-preview-frame';
  frame.title = `Safe preview of ${previewPath.split('/').pop()}`;
  frame.setAttribute('sandbox', '');
  frame.referrerPolicy = 'no-referrer';
  const localOrigin = location.origin && location.origin !== 'null' ? ' ' + location.origin : '';
  const policy = `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:${localOrigin}; media-src data: blob:${localOrigin}; font-src data:${localOrigin}; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
  (async () => {
    const linkedStyles = [];
    for (const link of styleLinks.slice(0, 16)) {
      const href = link.getAttribute('href') || '';
      const entry = localEntry(dirOf(previewPath), href);
      if (!entry || !/\.css$/i.test(entry.path || '')) continue;
      const css = await readPreviewStylesheet(entry.path);
      if (css) linkedStyles.push(css);
    }
    const inlineStyles = [];
    for (const style of styles) {
      const css = previewCssText(style);
      if (css) inlineStyles.push(css);
    }
    const styleMarkup = [...linkedStyles, ...inlineStyles].map(css => `<style>${css}</style>`).join('');
    frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Safe HTML preview</title>${styleMarkup}</head><body>${safe.innerHTML}</body></html>`;
  })();
  return frame;
}

// A deliberately small, offline TeX preview. It renders common prose, headings, lists and math;
// it never expands user macros, opens included files/packages, follows links or invokes a TeX engine.
const TEX_PREVIEW_LIMIT = 1e6;
function texWithoutComments(source) {
  let out = '', slashes = 0, comment = false;
  for (const ch of source) {
    if (ch === '\r' || ch === '\n') { comment = false; out += ch; slashes = 0; continue; }
    if (comment) continue;
    if (ch === '%' && slashes % 2 === 0) { comment = true; continue; }
    out += ch;
    slashes = ch === '\\' ? slashes + 1 : 0;
  }
  return out;
}

function texReadGroup(source, start) {
  if (source[start] !== '{') return null;
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    let slashes = 0;
    for (let j = i - 1; j >= start && source[j] === '\\'; j--) slashes++;
    if (slashes % 2 === 0 && source[i] === '{') depth++;
    else if (slashes % 2 === 0 && source[i] === '}' && --depth === 0)
      return { value: source.slice(start + 1, i), next: i + 1 };
  }
  return null;
}

function texFindUnescaped(source, token, from) {
  for (let i = from; i <= source.length - token.length; i++) {
    if (!source.startsWith(token, i)) continue;
    let slashes = 0;
    for (let j = i - 1; j >= 0 && source[j] === '\\'; j--) slashes++;
    if (slashes % 2 === 0) return i;
  }
  return -1;
}

function texCommandArgument(source, name) {
  const marker = '\\' + name;
  let at = source.indexOf(marker);
  while (at >= 0) {
    let i = at + marker.length;
    if (/[A-Za-z@]/.test(source[i] || '')) { at = source.indexOf(marker, at + 1); continue; }
    if (source[i] === '*') i++;
    while (/\s/.test(source[i] || '')) i++;
    const group = texReadGroup(source, i);
    if (group) return group.value;
    at = source.indexOf(marker, at + 1);
  }
  return '';
}

function texInlineHtml(source, state, depth = 0) {
  if (depth > 12) return esc(source);
  let html = '';
  const formatting = { textbf: 'strong', textit: 'em', emph: 'em', underline: 'u', texttt: 'code', textrm: 'span', textsf: 'span', mbox: 'span' };
  const symbols = { '%': '%', '&': '&', '#': '#', '$': '$', '_': '_', '{': '{', '}': '}', ',': ' ', ';': ' ', '!': '', '~': ' ', '^': '^' };
  for (let i = 0; i < source.length;) {
    if (source[i] === '$') {
      const close = texFindUnescaped(source, '$', i + 1);
      if (close >= 0) { html += renderMath(source.slice(i + 1, close), false); i = close + 1; continue; }
      html += esc('$'); i++; continue;
    }
    if (source[i] !== '\\') { html += esc(source[i++]); continue; }
    if (source.startsWith('\\(', i)) {
      const close = texFindUnescaped(source, '\\)', i + 2);
      if (close >= 0) { html += renderMath(source.slice(i + 2, close), false); i = close + 2; continue; }
    }
    if (source.startsWith('\\\\', i)) { html += '<br>'; i += 2; continue; }
    const command = /^([A-Za-z@]+|.)/.exec(source.slice(i + 1));
    if (!command) { html += esc('\\'); i++; continue; }
    const name = command[1], end = i + 1 + name.length;
    if (Object.prototype.hasOwnProperty.call(symbols, name)) { html += esc(symbols[name]); i = end; continue; }
    if (name === 'LaTeX' || name === 'TeX') { html += name; i = end; continue; }
    if (['maketitle', 'noindent', 'par', 'newpage', 'clearpage', 'bigskip', 'medskip', 'smallskip'].includes(name)) {
      html += name === 'par' ? '<br><br>' : ''; i = end; continue;
    }
    let argAt = end;
    while (/\s/.test(source[argAt] || '')) argAt++;
    if (formatting[name]) {
      const group = texReadGroup(source, argAt);
      if (group) { const tag = formatting[name]; html += '<' + tag + '>' + texInlineHtml(group.value, state, depth + 1) + '</' + tag + '>'; i = group.next; continue; }
    }
    if (name === 'href') {
      const target = texReadGroup(source, argAt);
      const label = target && texReadGroup(source, target.next);
      if (target && label) { state.notes.add('Links are shown as text and are not opened.'); html += texInlineHtml(label.value, state, depth + 1); i = label.next; continue; }
    }
    if (name === 'url') {
      const group = texReadGroup(source, argAt);
      if (group) { state.notes.add('Links are shown as text and are not opened.'); html += esc(group.value); i = group.next; continue; }
    }
    if (['ref', 'eqref', 'pageref', 'cite', 'citep', 'citet'].includes(name)) {
      const group = texReadGroup(source, argAt);
      if (group) { html += '<span class="tex-placeholder">[' + esc(name.startsWith('cite') ? 'citation' : 'reference') + ': ' + esc(group.value) + ']</span>'; state.notes.add('References and citations are placeholders.'); i = group.next; continue; }
    }
    if (['label', 'index'].includes(name)) {
      const group = texReadGroup(source, argAt);
      if (group) { state.notes.add('Labels and indexes are not generated.'); i = group.next; continue; }
    }
    if (name === 'item' || name === 'usepackage' || name === 'documentclass') { i = end; continue; }
    state.unsupported.add('\\' + name);
    html += '<code class="tex-unsupported">' + esc('\\' + name) + '</code>';
    const group = texReadGroup(source, argAt);
    if (group) { html += '{' + texInlineHtml(group.value, state, depth + 1) + '}'; i = group.next; }
    else i = end;
  }
  return html;
}

function texRenderFlow(source, host, state) {
  const blocks = /\\begin\{(equation\*?|align\*?|gather\*?|multline\*?)\}([\s\S]*?)\\end\{\1\}|\\begin\{(itemize|enumerate)\}([\s\S]*?)\\end\{\3\}|\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$|^[ \t]*\\(section|subsection|subsubsection|paragraph)\*?[ \t]*\{((?:[^{}\r\n]|\{[^{}\r\n]*\})*)\}[ \t]*$/gm;
  const addProse = text => {
    for (const part of text.split(/\r?\n\s*\r?\n/)) {
      const value = part.trim();
      if (!value) continue;
      const p = document.createElement('p');
      p.innerHTML = texInlineHtml(value.replace(/\r?\n/g, ' '), state);
      host.append(p);
    }
  };
  let at = 0, match;
  while ((match = blocks.exec(source))) {
    addProse(source.slice(at, match.index));
    if (match[1]) {
      const math = document.createElement('div');
      math.className = 'tex-math';
      math.innerHTML = renderMath(match[2], true);
      host.append(math);
    } else if (match[3]) {
      const list = document.createElement(match[3] === 'itemize' ? 'ul' : 'ol');
      const items = match[4].split(/\\item(?:\[[^\]]*\])?/).slice(1);
      for (const item of items) {
        if (!item.trim()) continue;
        const li = document.createElement('li');
        li.innerHTML = texInlineHtml(item.trim(), state);
        list.append(li);
      }
      host.append(list);
    } else if (match[5] !== undefined || match[6] !== undefined) {
      const math = document.createElement('div');
      math.className = 'tex-math';
      math.innerHTML = renderMath(match[5] !== undefined ? match[5] : match[6], true);
      host.append(math);
    } else {
      const tags = { section: 'h2', subsection: 'h3', subsubsection: 'h4', paragraph: 'h5' };
      const heading = document.createElement(tags[match[7]] || 'h2');
      heading.innerHTML = texInlineHtml(match[8], state);
      host.append(heading);
    }
    at = blocks.lastIndex;
  }
  addProse(source.slice(at));
}

function renderTexPreview(source) {
  const preview = document.createElement('div');
  preview.className = 'tex-preview';
  const note = document.createElement('div');
  note.className = 'tex-preview-note';
  note.textContent = 'Safe, limited preview: common text, headings, lists and math are rendered with bundled KaTeX. This is not a TeX compilation; packages, user macros, included files, graphics and shell-escape commands are not run.';
  preview.append(note);
  const sheet = document.createElement('article');
  sheet.className = 'tex-preview-sheet';
  preview.append(sheet);
  if (source.length > TEX_PREVIEW_LIMIT) {
    sheet.textContent = 'This file is too large for the in-app TeX preview. Use Source view to read it.';
    return preview;
  }
  const clean = texWithoutComments(source);
  const start = /\\begin\s*\{document\}/.exec(clean);
  const preamble = start ? clean.slice(0, start.index) : '';
  let body = start ? clean.slice(start.index + start[0].length) : clean;
  const finish = /\\end\s*\{document\}/.exec(body);
  if (finish) body = body.slice(0, finish.index);
  const state = { unsupported: new Set(), notes: new Set() };
  const title = texCommandArgument(preamble, 'title');
  const author = texCommandArgument(preamble, 'author');
  const date = texCommandArgument(preamble, 'date');
  if (title && /\\maketitle\b/.test(body)) {
    const header = document.createElement('header');
    const h = document.createElement('h1'); h.innerHTML = texInlineHtml(title, state); header.append(h);
    if (author) { const p = document.createElement('p'); p.innerHTML = texInlineHtml(author, state); header.append(p); }
    if (date && date !== '\\today') { const p = document.createElement('p'); p.innerHTML = texInlineHtml(date, state); header.append(p); }
    sheet.append(header);
  }
  body = body.replace(/\\maketitle\b/g, '');
  texRenderFlow(body, sheet, state);
  const details = [];
  if (state.unsupported.size) details.push('Commands shown literally: ' + [...state.unsupported].slice(0, 10).join(', ') + (state.unsupported.size > 10 ? ', …' : '.'));
  details.push(...state.notes);
  if (details.length) note.textContent += ' ' + details.join(' ');
  if (!sheet.childNodes.length) { const p = document.createElement('p'); p.textContent = 'No supported document content was found. Switch to Source to inspect the TeX.'; sheet.append(p); }
  return preview;
}

function renderCodeDocument(t) {
  const make = csvMake;
  const text = currentSource.replace(/^﻿/, '');
  const ext = extOf(currentPath);
  const htmlSource = ext === 'html' || ext === 'htm';
  const texSource = ext === 'tex' || ext === 'latex';
  const previewing = htmlSource && htmlPreviewPath === currentPath;
  const texPreviewing = texSource && texPreviewPath === currentPath;
  let lang = t.id === 'text' ? null : CODE_LANG[ext] || null;
  if (lang && !(window.hljs && hljs.getLanguage(lang))) lang = null;
  const countLines = s => s === '' ? 0 : s.split(/\r\n|\n|\r/).length - (/(\r\n|\n|\r)$/.test(s) ? 1 : 0);
  const lines = countLines(text);
  // A minified file (all on a few very long lines) is laid out for reading while Wrap long lines is on.
  const minKind = MIN_KINDS[ext] && looksMinified(text, currentPath) ? MIN_KINDS[ext] : null;
  const laidOut = codeWrap && minKind ? layOutMinified(text, minKind) : null;
  const shown = laidOut || text;
  const shownLines = laidOut ? countLines(laidOut) : lines;
  const view = make('div', 'code-file');
  const bar = make('div', 'csv-bar');
  let wrapBox = null;
  if (!previewing && !texPreviewing) {
    const wrapLabel = make('label', 'csv-option');
    wrapBox = make('input');
    wrapBox.type = 'checkbox';
    wrapBox.checked = codeWrap;
    wrapLabel.append(wrapBox, document.createTextNode(minKind ? ' Wrap long lines and lay out (minified file)' : ' Wrap long lines'));
    bar.append(wrapLabel);
  }
  if (htmlSource) {
    const modes = make('div', 'json-modes');
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', 'HTML file view');
    const sourceBtn = make('button', 'csv-btn' + (!previewing ? ' on' : ''), '</> Source');
    sourceBtn.type = 'button';
    sourceBtn.setAttribute('aria-pressed', String(!previewing));
    const previewBtn = make('button', 'csv-btn' + (previewing ? ' on' : ''), '🌐 Preview');
    previewBtn.type = 'button';
    previewBtn.setAttribute('aria-pressed', String(previewing));
    sourceBtn.addEventListener('click', () => { htmlPreviewPath = null; renderCodeDocument(t); if (specialStats) specialStats(); });
    previewBtn.addEventListener('click', () => { htmlPreviewPath = currentPath; renderCodeDocument(t); if (specialStats) specialStats(); });
    modes.append(sourceBtn, previewBtn);
    bar.append(modes, make('span', 'csv-info', previewing
      ? 'Sandboxed preview — local styles and pictures only; scripts and external requests are blocked'
      : 'Source view — this file is shown as text by default'));
  }
  if (texSource) {
    const modes = make('div', 'json-modes');
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', 'TeX file view');
    const sourceBtn = make('button', 'csv-btn' + (!texPreviewing ? ' on' : ''), '</> Source');
    sourceBtn.type = 'button';
    sourceBtn.setAttribute('aria-pressed', String(!texPreviewing));
    const previewBtn = make('button', 'csv-btn' + (texPreviewing ? ' on' : ''), '∑ Preview');
    previewBtn.type = 'button';
    previewBtn.setAttribute('aria-pressed', String(texPreviewing));
    sourceBtn.addEventListener('click', () => { texPreviewPath = null; renderCodeDocument(t); if (specialStats) specialStats(); });
    previewBtn.addEventListener('click', () => { texPreviewPath = currentPath; renderCodeDocument(t); if (specialStats) specialStats(); });
    modes.append(sourceBtn, previewBtn);
    bar.append(modes, make('span', 'csv-info', texPreviewing
      ? 'Safe limited preview — rendered with bundled KaTeX; this is not a full TeX compilation'
      : 'Source view — TeX is shown as text by default'));
  }
  if (laidOut) bar.append(make('span', 'csv-info code-laid-out', 'Minified file laid out for reading: line breaks and indentation added here only — the file is unchanged'));
  const body = make('div', 'code-body' + (codeWrap ? ' wrap' : ''));
  const gutter = make('pre', 'code-gutter');
  gutter.setAttribute('aria-hidden', 'true');
  let numbers = '';
  for (let i = 1; i <= Math.max(shownLines, 1); i++) numbers += i + '\n';
  gutter.textContent = numbers;
  const pre = make('pre', 'code-text');
  const code = make('code', 'hljs');
  code.textContent = shown;
  if (lang && shown.length <= CODE_RICH) {
    // highlight.js turns the text into escaped HTML with only <span class="hljs-…"> around words.
    try { code.innerHTML = hljs.highlight(shown, { language: lang, ignoreIllegals: true }).value; } catch { code.textContent = shown; }
  }
  pre.append(code);
  body.append(gutter, pre);
  view.append(bar, previewing ? renderHtmlPreview() : texPreviewing ? renderTexPreview(text) : body);
  output.replaceChildren(view);
  if (!previewing && shown.length <= CODE_RICH) markHiddenChars(code); // hidden and text-direction characters stay visible (Trojan Source)
  if (wrapBox) wrapBox.addEventListener('change', () => {
    codeWrap = wrapBox.checked;
    if (minKind) { renderCodeDocument(t); if (specialStats) specialStats(); }    // laid out, or back to the file as it is
    else body.classList.toggle('wrap', codeWrap);
  });
  specialStats = () => {
    const what = t.id === 'html' ? 'HTML' : t.id === 'text' ? 'Text' : t.id === 'config' ? 'Config' : 'Code';
    statsLine([
      ['What this file holds', `${texSource ? 'TeX' : what}${lang ? ` (${LANG_NAMES[lang] || lang})` : ''}: ${plural(lines, 'line')} · ${fmt(text.length)} characters` +
                               (minKind ? ' · minified' + (laidOut ? ` (laid out: ${plural(shownLines, 'line')})` : '') : '') +
                               (shown.length > CODE_RICH && lang ? ' · large file: shown without colours' : '')],
      previewing ? ['How this file is shown', 'Sandboxed HTML preview: CSS cannot run scripts; only filtered local styles and pictures can load']
        : texPreviewing ? ['How this file is shown', 'Limited TeX preview: common text and math are rendered locally; macros, packages, included files and shell escape are not run']
        : markupCodeNote() || ['How this file is shown', t.id === 'code' ? 'Shown as text only: nothing in it is run' : 'Shown as plain text: nothing in it can run, link or load anything']]);
  };
}

function statsLine(groups) {
  const stats = document.getElementById('stats');
  stats.replaceChildren(...groups.map(([title, text]) => { const g = document.createElement('span'); g.className = 'group'; g.title = title; g.textContent = text; return g; }));
  finishStats(stats);
}

// The end of every non-Markdown status line: where the file came from (downloaded, Microsoft Defender) and, for XML
// and HTML files, the safety report (✗ Unsafe / ⚠ Safety / ✓ Safe) as for documents.
function finishStats(stats) {
  const origin = originGroup();
  if (origin) stats.append(origin);
  if ((isRunnableMarkup(currentPath) || typeOf(currentPath)?.id === 'pdf') && lastSafety && lastSafety.source === currentSource) stats.append(safetyButton());
}

// ---- XML: text, tree, table (read with the browser's XML parser: nothing in it is loaded or run)
let xmlState = null;
let xmlLastMode = 'text';

// XML is read without its DOCTYPE, so entities are never expanded: a reference such as &name; stays text, exactly as
// written (no declared text pulled in, no external entity reading a file or an address, no "billion laughs"). The
// DOCTYPE is blanked to spaces (its line breaks kept, so error line numbers still match the file); the five XML
// escapes (&lt; &gt; &amp; &quot; &apos;) and character codes (&#…;) still work - they are how XML writes < & and
// other characters. CDATA, comments and processing instructions are left exactly as they are.
const XML_DOCTYPE_OR_ENTITY = /<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<!--[\s\S]*?(?:-->|$)|<\?[\s\S]*?(?:\?>|$)|<!DOCTYPE\b(?:[^>\[\]"']|"[^"]*"|'[^']*'|\[(?:[^\]"']|"[^"]*"|'[^']*')*\])*>?|&(?=[^\s&;<>"'=]+;)(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)/gi;
function xmlWithoutEntities(text) {
  let doctype = false, entities = 0;
  const safe = text.replace(XML_DOCTYPE_OR_ENTITY, m => {
    if (m === '&') { entities++; return '&amp;'; }
    if (/^<!DOCTYPE/i.test(m)) { doctype = true; return m.replace(/[^\r\n]/g, ' '); }
    return m;
  });
  return { safe, doctype, entities };
}
const parseXml = text => new DOMParser().parseFromString(xmlWithoutEntities(text).safe, 'application/xml');

function renderXmlDocument() {
  const text = currentSource.replace(/^﻿/, '');
  const keep = xmlState && xmlState.path === currentPath ? xmlState : null;
  const { safe, doctype, entities } = xmlWithoutEntities(text);
  const doc = new DOMParser().parseFromString(safe, 'application/xml');
  const err = doc.getElementsByTagName('parsererror')[0];
  let error = null, line = null, col = null;
  if (err) {
    error = (err.textContent || 'Not well-formed').replace(/\s+/g, ' ').trim();
    const m = /line (\d+) at column (\d+)/i.exec(error);
    if (m) { line = +m[1]; col = +m[2]; }
  }
  xmlState = { path: currentPath, text, doc: error ? null : doc, error, line, col, doctype, entities,
               mode: error ? 'text' : keep ? keep.mode : xmlLastMode, groupPath: keep ? keep.groupPath : null };
  buildXmlView();
}

function buildXmlView() {
  const x = xmlState;
  const make = csvMake;
  const view = make('div', 'json-view');
  const bar = make('div', 'csv-bar json-bar');
  const modes = make('div', 'json-modes');
  for (const [mode, label] of [['text', '‹› Text'], ['tree', '🌳 Tree'], ['table', '▦ Table']]) {
    const b = make('button', 'csv-btn' + (x.mode === mode ? ' on' : ''), label);
    b.type = 'button';
    b.disabled = !!x.error && mode !== 'text';
    b.setAttribute('aria-pressed', String(x.mode === mode));
    b.addEventListener('click', () => { x.mode = xmlLastMode = mode; buildXmlView(); });
    modes.append(b);
  }
  bar.append(modes);
  const body = make('div', 'json-body');
  view.append(bar, body);
  output.replaceChildren(view);
  if (x.mode === 'tree') xmlRenderTree(body, bar);
  else if (x.mode === 'table') xmlRenderTable(body, bar);
  else {
    if (x.error) {
      const box = make('div', 'json-error');
      box.append(make('strong', '', 'Not well-formed XML'), document.createTextNode(x.line ? ` — line ${fmt(x.line)}, column ${fmt(x.col)}: ` : ': '), make('span', '', x.error));
      body.append(box);
    }
    const pre = make('pre', 'code-text xml-text');
    const code = make('code', 'hljs');
    code.textContent = x.text;
    if (x.text.length <= CODE_RICH && window.hljs) { try { code.innerHTML = hljs.highlight(x.text, { language: 'xml', ignoreIllegals: true }).value; } catch {} }
    pre.append(code);
    body.append(pre);
  }
  updateXmlStats();
}

const xmlName = el => el.nodeName;
const xmlChildren = el => [...el.childNodes].filter(n => n.nodeType === 1 || ((n.nodeType === 3 || n.nodeType === 4) && n.nodeValue.trim()) || n.nodeType === 8);

function xmlTreeNode(node, path) {
  const make = csvMake;
  if (node.nodeType !== 1) {
    const leaf = make('div', 'json-leaf');
    if (node.nodeType === 8) leaf.append(make('span', 'hljs-comment', `<!-- ${node.nodeValue.trim()} -->`));
    else leaf.append(make('span', 'hljs-string', node.nodeValue.trim()));
    return leaf;
  }
  const attrs = [...node.attributes].map(a => `${a.name}="${a.value}"`).join(' ');
  const open = `<${xmlName(node)}${attrs ? ' ' + attrs : ''}>`;
  const kids = xmlChildren(node);
  // An element holding only text (or nothing): one line.
  if (!kids.some(k => k.nodeType === 1 || k.nodeType === 8) ) {
    const leaf = make('div', 'json-leaf');
    leaf.append(make('span', 'hljs-tag', open), make('span', 'hljs-string', node.textContent.trim()), make('span', 'hljs-tag', `</${xmlName(node)}>`));
    leaf.title = path;
    return leaf;
  }
  const details = make('details', 'json-node');
  const summary = make('summary');
  summary.append(make('span', 'hljs-tag', open), make('span', 'json-count', ` ${fmt(kids.length)} ${kids.length === 1 ? 'child' : 'children'}`));
  summary.title = path;
  details.append(summary);
  const box = make('div', 'json-kids');
  details.append(box);
  let drawn = 0;
  const more = make('button', 'csv-btn json-more');
  more.type = 'button';
  const drawNext = () => {
    const end = Math.min(kids.length, drawn + JSON_TREE_PAGE);
    const frag = document.createDocumentFragment();
    for (let i = drawn; i < end; i++) frag.append(xmlTreeNode(kids[i], kids[i].nodeType === 1 ? `${path}/${xmlName(kids[i])}` : path));
    box.append(frag);
    drawn = end;
    more.hidden = drawn >= kids.length;
    more.textContent = `Show ${fmt(Math.min(JSON_TREE_PAGE, kids.length - drawn))} more of ${fmt(kids.length)}`;
    if (!more.hidden) box.append(more);
  };
  more.addEventListener('click', () => { more.remove(); drawNext(); });
  details.addEventListener('toggle', () => { if (details.open && !drawn) drawNext(); });
  return details;
}

function xmlRenderTree(body, bar) {
  const make = csvMake;
  const expand = make('button', 'csv-btn', 'Expand all');
  expand.type = 'button';
  const collapse = make('button', 'csv-btn', 'Collapse all');
  collapse.type = 'button';
  bar.append(expand, collapse);
  const tree = make('div', 'json-tree hljs');
  const root = xmlTreeNode(xmlState.doc.documentElement, '/' + xmlName(xmlState.doc.documentElement));
  if (root.tagName === 'DETAILS') root.open = true;
  tree.append(root);
  body.append(tree);
  expand.addEventListener('click', () => {
    let opened = 0;
    for (;;) {
      const closed = [...tree.querySelectorAll('details.json-node:not([open])')];
      if (!closed.length || opened >= 3000) break;
      for (const d of closed) { if (opened >= 3000) break; d.open = true; opened++; }
    }
  });
  collapse.addEventListener('click', () => tree.querySelectorAll('details.json-node[open]').forEach(d => { if (d !== root) d.open = false; }));
}

// Elements that repeat under one parent (e.g. /catalog/book) become rows: attributes as @name, child
// elements' text as columns (one level deeper as child/grandchild), the element's own text as #text.
function xmlGroups(doc) {
  const found = [];
  const walk = (el, path, depth) => {
    if (found.length >= 60 || depth > 8) return;
    const byName = new Map();
    for (const c of el.children) { const n = xmlName(c); if (!byName.has(n)) byName.set(n, []); byName.get(n).push(c); }
    for (const [n, list] of byName) if (list.length >= 2) found.push({ path: `${path}/${n}`, elements: list });
    for (const [n, list] of byName) walk(list[0], `${path}/${n}`, depth + 1);
  };
  const root = doc.documentElement;
  walk(root, '/' + xmlName(root), 0);
  if (!found.length && root.children.length) found.push({ path: `/${xmlName(root)}/*`, elements: [...root.children] });
  return found;
}

function xmlTable(group) {
  const head = [], index = new Map(), data = [];
  const col = name => { if (!index.has(name)) { if (head.length >= 1000) return -1; index.set(name, head.length); head.push(name); } return index.get(name); };
  const put = (row, name, value) => { const c = col(name); if (c >= 0) row[c] = row[c] ? `${row[c]} | ${value}` : value; };
  for (const el of group.elements) {
    const row = [];
    for (const a of el.attributes) put(row, '@' + a.name, a.value);
    let own = '';
    for (const n of el.childNodes) if (n.nodeType === 3 || n.nodeType === 4) own += n.nodeValue;
    if (own.trim()) put(row, '#text', own.trim());
    for (const c of el.children) {
      if (!c.children.length) put(row, xmlName(c), c.textContent.trim());
      else for (const g of c.children) put(row, `${xmlName(c)}/${xmlName(g)}`, g.textContent.trim());
      for (const a of c.attributes) put(row, `${xmlName(c)}/@${a.name}`, a.value);
    }
    data.push(row);
  }
  for (const row of data) for (let c = 0; c < head.length; c++) if (row[c] === undefined) row[c] = '';
  return { head, data };
}

function xmlRenderTable(body, bar) {
  const x = xmlState;
  const make = csvMake;
  if (!x.groups) x.groups = xmlGroups(x.doc);
  if (!x.groups.length) { body.append(make('p', 'json-note', 'There are no repeated elements in this file to show as a table.')); return; }
  const pick = x.groups.find(g => g.path === x.groupPath) || x.groups[0];
  x.groupPath = pick.path;
  const label = make('label', 'csv-option', 'Rows from ');
  const select = make('select', 'json-array');
  for (const g of x.groups) {
    const o = make('option', '', `${g.path} (${fmt(g.elements.length)})`);
    o.value = g.path;
    o.selected = g === pick;
    select.append(o);
  }
  label.append(select);
  bar.append(label);
  select.addEventListener('change', () => { x.groupPath = select.value; buildXmlView(); });
  const { head, data } = xmlTable(pick);
  const host = make('div', 'json-table');
  body.append(host);
  const id = `${x.path}#${pick.path}`;
  const keep = csvState && csvState.path === id ? csvState : null;
  csvState = { kind: 'xml', label: pick.path, path: id, host, delim: null, rows: [head, ...data], width: head.length, header: true,
               sortCol: keep ? keep.sortCol : -1, sortDir: keep ? keep.sortDir : '', filter: keep ? keep.filter : '',
               colFilters: keep ? keep.colFilters : [], hidden: keep ? keep.hidden : new Set(), shown: CSV_PAGE };
  buildCsvView();
}

function updateXmlStats() {
  const x = xmlState;
  if (!x || x.path !== currentPath) return;
  if (x.mode === 'table' && csvState && csvState.kind === 'xml' && csvState.path.startsWith(x.path + '#')) { updateCsvStats(); return; }
  let count = 0;
  if (x.doc) count = x.doc.getElementsByTagName('*').length;
  statsLine([
    ['What this file holds', x.error ? `XML: not well-formed · ${fmt(x.text.length)} characters`
                                     : `XML: <${xmlName(x.doc.documentElement)}> with ${plural(count, 'element')} · ${fmt(x.text.length)} characters`],
    markupCodeNote() || ['How this file is shown', 'Shown as plain text: nothing in an XML file is loaded or run'],
    markupXmlNote(),
    (x.doctype || x.entities) && ['Its DOCTYPE and entity declarations are not used: every entity reference (&name;) is shown as written, never expanded or loaded',
                                 `Entities shown as written${x.entities ? ` (${fmt(x.entities)})` : ''}, never expanded`]].filter(Boolean));
}

// ---- Excel (.xlsx): unpacked with the browser's own decompression, read as values (formulas and macros never run)
const ZIP_LIMITS = { entry: 150 * 1048576, total: 400 * 1048576, entries: 20000 };

async function unzipEntries(bytes, wanted) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not an Excel (.xlsx) file');
  const count = v.getUint16(eocd + 10, true), cdOffset = v.getUint32(eocd + 16, true);
  if (count === 0xFFFF || cdOffset === 0xFFFFFFFF) throw new Error('very large workbooks (ZIP64) are not supported');
  if (count > ZIP_LIMITS.entries) throw new Error('too many parts in the file');
  const out = new Map();
  let p = cdOffset, total = 0;
  for (let k = 0; k < count; k++) {
    if (p + 46 > bytes.length || v.getUint32(p, true) !== 0x02014b50) throw new Error('damaged file');
    const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true), usize = v.getUint32(p + 24, true);
    const nlen = v.getUint16(p + 28, true), elen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true), local = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + elen + clen;
    if (!wanted(name)) continue;
    if (local + 30 > bytes.length || v.getUint32(local, true) !== 0x04034b50) throw new Error('damaged file');
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    if (start + csize > bytes.length) throw new Error('damaged file');
    const raw = bytes.subarray(start, start + csize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = await inflateRaw(raw, Math.min(ZIP_LIMITS.entry, ZIP_LIMITS.total - total));
    else throw new Error(`unsupported compression in ${name}`);
    if (usize && data.length !== usize) throw new Error('damaged file');
    total += data.length;
    out.set(name, data);
  }
  return out;
}

// Inflates with a hard size limit (a "zip bomb" stops at the limit instead of filling memory).
async function inflateRaw(raw, limit) {
  const reader = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { try { await reader.cancel(); } catch {} throw new Error('a part of the file is too large to show'); }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let o = 0;
  for (const part of parts) { all.set(part, o); o += part.length; }
  return all;
}

const xmlOf = bytes => parseXml(new TextDecoder().decode(bytes));    // without DOCTYPE: entities never expanded
const byTag = (node, tag) => node.getElementsByTagNameNS('*', tag);
const colIndex = ref => { let n = 0; for (const ch of ref.replace(/\d+$/, '').toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
let xlsxState = null;

async function renderXlsxDocument() {
  const make = csvMake;
  const path = currentPath, bytes = currentBinary;
  output.replaceChildren(make('p', 'json-note', 'Reading the workbook…'));
  let book;
  try { book = xlsxState && xlsxState.path === path && xlsxState.bytes === bytes ? xlsxState : await xlsxRead(bytes); }
  catch (e) {
    const box = make('div', 'json-error');
    box.append(make('strong', '', 'Cannot show this workbook'), document.createTextNode(`: ${e.message}.`));
    output.replaceChildren(box);
    specialStats = () => statsLine([['What this file holds', 'Excel workbook that could not be read']]);
    specialStats();
    return;
  }
  if (currentPath !== path) return;                     // another file was opened meanwhile
  const keepSheet = xlsxState && xlsxState.path === path ? xlsxState.sheet : null;
  xlsxState = { ...book, path, bytes, sheet: book.sheets.some(s => s.name === keepSheet) ? keepSheet : book.sheets[0] && book.sheets[0].name };
  buildXlsxView();
}

async function xlsxRead(bytes) {
  if (!bytes) throw new Error('the file could not be read');
  const parts = await unzipEntries(bytes, n => /^xl\/(workbook\.xml|sharedStrings\.xml|styles\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/i.test(n));
  const wb = parts.get('xl/workbook.xml');
  if (!wb) throw new Error('no workbook inside (is it an Excel .xlsx file?)');
  const rels = new Map();
  const relsXml = parts.get('xl/_rels/workbook.xml.rels');
  if (relsXml) for (const r of byTag(xmlOf(relsXml), 'Relationship')) rels.set(r.getAttribute('Id'), r.getAttribute('Target'));
  const shared = [];
  const ss = parts.get('xl/sharedStrings.xml');
  if (ss) for (const si of byTag(xmlOf(ss), 'si')) shared.push([...byTag(si, 't')].map(t => t.textContent).join(''));
  // Which cell styles are dates.
  const dateStyle = [];
  const st = parts.get('xl/styles.xml');
  if (st) {
    const sdoc = xmlOf(st), custom = new Map();
    for (const f of byTag(sdoc, 'numFmt')) custom.set(+f.getAttribute('numFmtId'), f.getAttribute('formatCode') || '');
    const xfs = byTag(sdoc, 'cellXfs')[0];
    if (xfs) for (const xf of xfs.children) {
      const id = +(xf.getAttribute('numFmtId') || 0);
      const code = (custom.get(id) || '').replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '');
      dateStyle.push(BUILTIN_DATE_FORMATS.has(id) || (custom.has(id) && /[dmyhs]/i.test(code) && !/general/i.test(code)));
    }
  }
  const sheets = [];
  for (const s of byTag(xmlOf(wb), 'sheet')) {
    const rid = s.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') || s.getAttribute('r:id');
    let target = rels.get(rid) || '';
    target = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    sheets.push({ name: s.getAttribute('name') || `Sheet ${sheets.length + 1}`, part: target });
  }
  return { sheets, parts, shared, dateStyle };
}

function xlsxSheetRows(book, sheet) {
  const bytes = book.parts.get(sheet.part);
  if (!bytes) return [];
  const doc = xmlOf(bytes);
  const rows = [];
  for (const row of byTag(doc, 'row')) {
    const out = [];
    for (const c of row.children) {
      if (c.localName !== 'c') continue;
      const ref = c.getAttribute('r'), t = c.getAttribute('t') || 'n', s = +(c.getAttribute('s') || 0);
      const vEl = byTag(c, 'v')[0];
      const v = vEl ? vEl.textContent : '';
      let text;
      if (t === 's') text = book.shared[+v] ?? '';
      else if (t === 'inlineStr') text = [...byTag(c, 't')].map(x => x.textContent).join('');
      else if (t === 'b') text = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : v;
      else if (t === 'str' || t === 'e') text = v;
      else if (v !== '' && book.dateStyle[s] && isFinite(+v)) text = xlsxDate(+v);
      else text = v;
      out[ref ? colIndex(ref) : out.length] = text;
    }
    for (let i = 0; i < out.length; i++) if (out[i] === undefined) out[i] = '';
    rows.push(out);
  }
  while (rows.length && rows[rows.length - 1].every(c => c === '')) rows.pop();
  return rows;
}

// Excel stores dates as days since 1899-12-30.
function xlsxDate(serial) {
  const ms = Math.round((serial - 25569) * 86400000);
  const d = new Date(ms);
  if (isNaN(d)) return String(serial);
  const iso = d.toISOString();
  return serial % 1 ? iso.slice(0, 19).replace('T', ' ') : iso.slice(0, 10);
}

function buildXlsxView() {
  const b = xlsxState;
  const make = csvMake;
  const view = make('div', 'json-view');
  const bar = make('div', 'csv-bar json-bar');
  const label = make('label', 'csv-option', 'Sheet ');
  const select = make('select', 'json-array');
  for (const s of b.sheets) { const o = make('option', '', s.name); o.value = s.name; o.selected = s.name === b.sheet; select.append(o); }
  label.append(select);
  bar.append(label, make('span', 'csv-info', 'Values as last saved by Excel — formulas and macros are never run'));
  select.addEventListener('change', () => { b.sheet = select.value; buildXlsxView(); });
  const host = make('div', 'json-table');
  view.append(bar, host);
  output.replaceChildren(view);
  const sheet = b.sheets.find(s => s.name === b.sheet);
  const rows = sheet ? xlsxSheetRows(b, sheet) : [];
  if (!rows.length) { host.append(make('p', 'json-note', 'This sheet is empty.')); specialStats = () => statsLine([['What this file holds', `Excel workbook: ${plural(b.sheets.length, 'sheet')} · sheet “${b.sheet}” is empty`]]); specialStats(); return; }
  let width = 0;
  for (const r of rows) if (r.length > width) width = r.length;
  const id = `${b.path}#${b.sheet}`;
  const keep = csvState && csvState.path === id ? csvState : null;
  csvState = { kind: 'xlsx', label: `sheet “${b.sheet}”`, path: id, host, delim: null, rows, width, header: keep ? keep.header : true,
               sortCol: keep ? keep.sortCol : -1, sortDir: keep ? keep.sortDir : '', filter: keep ? keep.filter : '',
               colFilters: keep ? keep.colFilters : [], hidden: keep ? keep.hidden : new Set(), shown: CSV_PAGE };
  specialStats = updateCsvStats;
  buildCsvView();
}

// ---- Jupyter notebooks: Markdown cells as documents (sanitised), code cells coloured, outputs as text,
// pictures and sanitised HTML. Code is shown, never run.
let nbShowOutputs = true;

function renderNotebookDocument() {
  const make = csvMake;
  const text = currentSource.replace(/^﻿/, '');
  let nb;
  try { nb = JSON.parse(text); } catch (e) { nb = null; }
  if (!nb || !Array.isArray(nb.cells)) {
    const box = make('div', 'json-error');
    box.append(make('strong', '', 'Not a Jupyter notebook'), document.createTextNode(': the file is not notebook JSON.'));
    output.replaceChildren(box);
    specialStats = () => statsLine([['What this file holds', 'Not a readable notebook']]);
    specialStats();
    return;
  }
  const lang = (nb.metadata && ((nb.metadata.kernelspec && nb.metadata.kernelspec.language) || (nb.metadata.language_info && nb.metadata.language_info.name))) || 'python';
  const join = s => Array.isArray(s) ? s.join('') : String(s ?? '');
  const ansi = s => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const view = make('div', 'nb-view');
  const bar = make('div', 'csv-bar');
  const outLabel = make('label', 'csv-option');
  const outBox = make('input');
  outBox.type = 'checkbox';
  outBox.checked = nbShowOutputs;
  outLabel.append(outBox, document.createTextNode(' Show outputs'));
  bar.append(outLabel, make('span', 'csv-info', 'Code is shown, never run'));
  const cellsBox = make('div', 'nb-cells' + (nbShowOutputs ? '' : ' no-outputs'));
  outBox.addEventListener('change', () => { nbShowOutputs = outBox.checked; cellsBox.classList.toggle('no-outputs', !nbShowOutputs); });
  view.append(bar, cellsBox);
  const checked = [];           // Markdown and HTML that went into the page, for the blocked-code check
  let code = 0, markdown = 0;
  for (const cell of nb.cells) {
    const src = join(cell.source);
    if (cell.cell_type === 'markdown') {
      markdown++;
      checked.push(src);
      const box = make('div', 'nb-cell nb-md');
      box.append(sanitize(md.parse(src), { baseDir: dirOf(currentPath) }));
      cellsBox.append(box);
    } else if (cell.cell_type === 'code') {
      code++;
      const box = make('div', 'nb-cell nb-code');
      box.append(make('div', 'nb-prompt', `In [${cell.execution_count ?? ' '}]:`));
      const pre = make('pre');
      const c = make('code', `language-${String(lang).replace(/[^\w-]/g, '')}`, src);
      pre.append(c);
      box.append(pre);
      const outs = make('div', 'nb-outputs');
      for (const o of cell.outputs || []) {
        if (o.output_type === 'stream') outs.append(make('pre', 'nb-stream' + (o.name === 'stderr' ? ' nb-stderr' : ''), ansi(join(o.text))));
        else if (o.output_type === 'error') outs.append(make('pre', 'nb-error', ansi([`${o.ename}: ${o.evalue}`, ...(o.traceback || [])].join('\n'))));
        else if (o.data) {
          const d = o.data;
          const img = ['image/png', 'image/jpeg', 'image/gif'].find(t => typeof join(d[t]) === 'string' && join(d[t]).length);
          if (img && /^[A-Za-z0-9+/=\s]+$/.test(join(d[img]))) {
            const el = make('img');
            el.src = `data:${img};base64,${join(d[img]).replace(/\s/g, '')}`;
            el.alt = 'Output picture';
            outs.append(el);
          } else if (d['image/svg+xml']) {
            const el = make('img');
            el.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(join(d['image/svg+xml']))));
            el.alt = 'Output picture';
            outs.append(el);
          } else if (d['text/html']) {
            checked.push(join(d['text/html']));
            const div = make('div', 'nb-html');
            div.append(sanitize(join(d['text/html']), { baseDir: dirOf(currentPath) }));
            outs.append(div);
          } else if (d['text/markdown']) {
            checked.push(join(d['text/markdown']));
            const div = make('div', 'nb-html');
            div.append(sanitize(md.parse(join(d['text/markdown'])), { baseDir: dirOf(currentPath) }));
            outs.append(div);
          } else if (d['text/plain']) outs.append(make('pre', 'nb-stream', ansi(join(d['text/plain']))));
        }
      }
      if (outs.childNodes.length) box.append(outs);
      cellsBox.append(box);
    } else {
      const box = make('div', 'nb-cell nb-raw');
      box.append(make('pre', '', src));
      cellsBox.append(box);
    }
  }
  output.replaceChildren(view);
  markCallouts(cellsBox);
  setDirections(cellsBox);
  renderLeftoverMath(cellsBox);
  highlightCode(cellsBox);
  addCopyButtons(cellsBox);
  addTableTools(cellsBox);
  renderDiagrams(cellsBox);
  // Scripts or other code in Markdown cells or HTML outputs: removed above; say so, as for documents.
  lastSafety = { source: currentSource, ...checkSafety(checked.join('\n\n')) };
  specialStats = () => statsLine([
    ['What this file holds', `Notebook (${lang}): ${plural(nb.cells.length, 'cell')} · ${fmt(code)} code · ${fmt(markdown)} Markdown`],
    ['How this file is shown', 'Code is shown, never run; Markdown and HTML outputs are cleaned like documents']]);
}

// ---- file type toggles in the top toolbar, remembered
const TYPE_PREF_VALUES = ['all', ...Array.from({ length: (1 << FILE_TYPES.length) - 1 }, (_, i) => 't' + (i + 1))];
function hiddenTypes() {
  const v = loadPref('types');
  const mask = v === 'all' ? 0 : +v.slice(1);
  return new Set(FILE_TYPES.filter((t, i) => mask & (1 << i)).map(t => t.id));
}
function setHiddenTypes(set) {
  const mask = FILE_TYPES.reduce((m, t, i) => set.has(t.id) ? m | (1 << i) : m, 0);
  const v = mask ? 't' + mask : 'all';
  setRootPref('types', v);
  savePref('types', v);
}

function buildToolbarTypeToggles() {
  const countsLabel = document.getElementById('folderTypeCounts');
  const typeMenuWrap = document.getElementById('typeMenuWrap');
  const counts = new Map();
  for (const p of mdPaths) { const t = typeOf(p); if (t) counts.set(t.id, (counts.get(t.id) || 0) + 1); }
  const present = FILE_TYPES.filter(t => counts.get(t.id));
  const hidden = hiddenTypes();
  const activeType = document.activeElement?.dataset.type;
  const restoreFocus = !countsLabel.hidden && activeType;
  countsLabel.replaceChildren();
  typeMenuWrap.hidden = present.length === 0;
  if (present.length) {
    const total = document.createElement('span');
    total.className = 'folder-total';
    total.textContent = `${fmt(mdPaths.length)} files · select types to show`;
    countsLabel.appendChild(total);
  }
  const makeOption = (t, count) => {
    const isShown = !hidden.has(t.id);
    const label = document.createElement('label');
    label.className = 'type-filter-option';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = isShown;
    checkbox.dataset.type = t.id;
    checkbox.setAttribute('aria-label', `${t.label}: ${fmt(count)} file${count === 1 ? '' : 's'}`);
    checkbox.addEventListener('change', () => {
      const h = hiddenTypes();
      if (checkbox.checked) h.delete(t.id); else h.add(t.id);
      setHiddenTypes(h);
      buildList();
      document.querySelector(`#folderTypeCounts input[data-type="${t.id}"]`)?.focus();
    });
    const icon = document.createElement('span');
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = t.icon;
    icon.className = 'type-icon';
    const name = document.createElement('span');
    name.textContent = t.label;
    const number = document.createElement('span');
    number.textContent = fmt(count);
    number.className = 'type-count';
    label.append(checkbox, icon, name, number);
    return label;
  };
  for (const t of present) {
    const count = counts.get(t.id);
    countsLabel.appendChild(makeOption(t, count));
  }
  if (restoreFocus) countsLabel.querySelector(`input[data-type="${restoreFocus}"]`)?.focus();
}

function disableLink(a, reason) {
  a.removeAttribute('href');
  a.classList.add('link-disabled');
  a.title = reason;
}

// ---------------------------------------------------------------- counts
let currentSource = '';
const fmt = n => n.toLocaleString();
const plural = (n, word) => `${fmt(n)} ${word}${n === 1 ? '' : 's'}`;
// Characters = Unicode characters including spaces, not counting line breaks or invisible
// zero-width characters (math layout inserts some; they are never seen).
const charCount = s => [...s.replace(/\r\n|\r|\n/g, '').replace(/[​-‍⁠\uFEFF]/g, '')].length;

// Words in any language (Arabic, Chinese… too); numbers count as words, punctuation doesn't.
const wordSegmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null;
function countWords(text) {
  if (wordSegmenter) {
    let n = 0;
    for (const s of wordSegmenter.segment(text)) if (s.isWordLike) n++;
    return n;
  }
  return (text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) || []).length;
}

// Sentences in any language, using the browser's sentence rules (which know that "e.g. x" or
// "3.14" don't end a sentence). Each list item or line without a full stop still counts as one.
const sentenceSegmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'sentence' }) : null;
function countSentences(text) {
  // Needs at least one letter: "1." or "(2)" on its own is a numbering label, not a sentence.
  const hasWord = s => /\p{L}/u.test(s);
  if (sentenceSegmenter) {
    let n = 0;
    for (const s of sentenceSegmenter.segment(text)) if (hasWord(s.segment)) n++;
    return n;
  }
  return text.split(/(?<=[.!?。！？])\s+|\n+/).filter(hasWord).length;
}

// Average adult silent-reading speed for non-fiction.
const READING_WPM = 230;
function readingTime(words) {
  const minutes = words / READING_WPM;
  if (!words) return '0 min read';
  if (minutes < 1) return '&lt; 1 min read';
  if (minutes < 60) return `${Math.round(minutes)} min read`;
  return `${Math.floor(minutes / 60)} h ${Math.round(minutes % 60)} min read`;
}

function unmappedRenderedText(modelText, renderedText) {
  const lines = text => text.split(/\r\n|\r|\n|\u2028|\u2029/);
  const key = line => line.replace(/[\u200B-\u200D\u2060\uFEFF\uFDD0\uFDD1]/g, '').replace(/\s+/gu, ' ').trim();
  const expected = new Map();
  for (const line of lines(modelText)) {
    const normalized = key(line);
    if (normalized) expected.set(normalized, (expected.get(normalized) || 0) + 1);
  }
  const extra = [];
  for (const line of lines(renderedText)) {
    const normalized = key(line);
    if (!normalized) continue;
    const count = expected.get(normalized) || 0;
    if (count) expected.set(normalized, count - 1);
    else extra.push(line.trim());
  }
  if (extra.length) return [...new Set(extra)];

  // If formatting changed a line instead of adding one, isolate the changed rendered fragment.
  let start = 0;
  while (start < modelText.length && start < renderedText.length && modelText[start] === renderedText[start]) start++;
  let modelEnd = modelText.length, renderedEnd = renderedText.length;
  while (modelEnd > start && renderedEnd > start && modelText[modelEnd - 1] === renderedText[renderedEnd - 1]) {
    modelEnd--; renderedEnd--;
  }
  const fragment = renderedText.slice(start, renderedEnd).trim();
  return fragment ? [fragment] : [];
}

function updateStats() {
  const stats = document.getElementById('stats');
  if (!currentPath) { stats.replaceChildren(); return; }
  if (isSpecialDoc(currentPath)) { if (specialStats) specialStats(); return; }

  // Original file: every line, as an editor numbers them (a final line break doesn't add a line).
  const src = currentSource.replace(/^\uFEFF/, '');
  const srcLines = src === '' ? 0 : src.split(/\r\n|\r|\n/).length - (/(\r\n|\r|\n)$/.test(src) ? 1 : 0);

  // Viewed document: the text actually shown on screen (paragraphs, list items, table rows,
  // code lines, labels in diagrams…), counting non-empty lines.
  output.classList.add('measuring');
  const shown = output.innerText;
  // Words: the readable text only, so code, equations and diagram labels are left out.
  output.classList.add('words-only');
  const prose = output.innerText;
  // Sentences: running text only (headings and table cells are labels, not sentences).
  output.classList.add('sentences-only');
  const sentenceText = output.innerText;
  output.classList.remove('measuring', 'words-only', 'sentences-only');
  const shownLines = shown.split('\n').filter(l => l.trim()).length;
  const words = countWords(prose);
  const sentences = countSentences(sentenceText);
  // Paragraphs: visible text paragraphs (not headings, list bullets, table cells or picture-only lines).
  const paragraphs = [...output.querySelectorAll('p')].filter(p =>
    !p.closest('table') && /[\p{L}\p{N}]/u.test(p.textContent) && (p.checkVisibility ? p.checkVisibility() : true)).length;

  // Links: everything that is a link in the document, including ones disabled in preview mode.
  const linkEls = [...output.querySelectorAll('a')].filter(a => (a.hasAttribute('href') || a.classList.contains('link-disabled')) && !a.classList.contains('fn-link'));
  const disabledLinks = linkEls.filter(a => a.classList.contains('link-disabled')).length;

  const images = output.querySelectorAll('img').length;
  const missing = output.querySelectorAll('img.missing').length;
  const web = output.querySelectorAll('img.web').length;
  const blocked = output.querySelectorAll('img.blocked').length;
  const tables = output.querySelectorAll('table').length;
  const codeBlocks = output.querySelectorAll('pre > code').length;   // diagrams and ```math aren't code blocks
  const equations = output.querySelectorAll('.katex').length;
  const diagrams = output.querySelectorAll('pre.mermaid').length;

  const group = (title, html) => {
    const span = document.createElement('span');
    span.className = 'group';
    span.title = title;
    span.innerHTML = html;   // numbers and fixed words only
    return span;
  };
  // Explain the difference and check the explanation adds up exactly.
  let analysis = null;
  try { analysis = analyzeDocument(currentSource); } catch (e) { console.warn('Breakdown:', e); }
  const sourceStats = { lines: srcLines, chars: charCount(src), words: countWords(src) };
  const viewedStats = { lines: shownLines, chars: charCount(shown), words };
  if (analysis) {
    const unexplained = Object.fromEntries(['lines', 'chars', 'words'].map(k => [
      k, sourceStats[k] - analysis.cats.reduce((sum, category) => sum + category[k], 0) - viewedStats[k]
    ]));
    if (Object.values(unexplained).some(Boolean)) {
      analysis.cats.push({
        name: 'Rendered text outside the Markdown model',
        ...unexplained,
        examples: unmappedRenderedText(analysis.visible, shown)
      });
    }
  }
  lastBreakdown = {
    path: currentPath,
    source: sourceStats,
    viewed: viewedStats,
    analysis
  };
  // ✓ only when the categories explain the source → viewed difference for lines, chars and words.
  const ok = analysis && ['lines', 'chars', 'words'].every(k =>
    lastBreakdown.source[k] - analysis.cats.reduce((s, c) => s + c[k], 0) === lastBreakdown.viewed[k]);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'breakdown-btn ' + (ok ? 'ok' : 'bad');
  btn.textContent = ok ? '✓ Breakdown' : '✗ Breakdown';
  btn.title = ok
    ? 'Every removed line, character and word is accounted for — click for the full breakdown'
    : 'The breakdown does not fully explain the difference — click for details';
  btn.addEventListener('click', showBreakdown);

  // Encoding & hidden-characters inspector; flags the document when something invisible is found.
  lastInspection = inspectCharacters(currentSource, currentInfo);
  const warn = lastInspection.warnings;
  const holders = lastInspection.placeholders.reduce((s, p) => s + p.count, 0);
  const insBtn = document.createElement('button');
  insBtn.type = 'button';
  insBtn.className = 'breakdown-btn ' + (warn || holders ? 'warn' : 'neutral');
  const parts = [warn && fmt(warn), holders && `${fmt(holders)} placeholder${holders === 1 ? '' : 's'}`].filter(Boolean);
  insBtn.textContent = parts.length ? `⚠ Encoding (${parts.join(' · ')})` : '🔍 Encoding';
  insBtn.title = [warn && `${fmt(warn)} invisible or unusual character(s)`,
                  holders && `${fmt(holders)} leftover placeholder text(s) such as TODO or [Insert …]`].filter(Boolean).join(' and ') +
    (parts.length ? ' found — click for the full list' : 'Encoding, escapes, hidden characters and placeholder text — click for details');
  insBtn.addEventListener('click', showInspection);

  stats.replaceChildren(
    group('Content in this document: pictures, links, tables, code blocks, equations and diagrams',
      [plural(images, 'image') + (missing ? ` (${fmt(missing)} missing)` : '') + (web ? ` (${fmt(web)} from the web, not loaded)` : '') +
         (blocked ? ` (${fmt(blocked)} not loaded — pictures are off)` : ''),
       plural(linkEls.length, 'link') + (disabledLinks ? ` (${fmt(disabledLinks)} disabled)` : ''),
       plural(tables, 'table'), plural(codeBlocks, 'code block'), plural(equations, 'equation'),
       diagrams ? plural(diagrams, 'diagram') : '']
        .filter(Boolean).join(' · ')),
    group('The Markdown file as saved on disk (characters include spaces, not line breaks); ' +
          'words are every word in the file, including code, link addresses and math commands',
      `Source file: <b>${fmt(srcLines)}</b> lines · <b>${fmt(charCount(src))}</b> chars · <b>${fmt(countWords(src))}</b> words`),
    group('Text shown in the viewer: non-empty lines and characters (spaces included, line breaks not); ' +
          'words count the readable text, not code, equations or diagram labels; ' +
          'sentences count running text (not headings or table cells); ' +
          'paragraphs are text paragraphs (not headings, list items, table cells or picture-only lines); ' +
          `reading time at ${READING_WPM} words per minute`,
      `Viewed: <b>${fmt(shownLines)}</b> lines · <b>${fmt(charCount(shown))}</b> chars · <b>${fmt(words)}</b> words · ` +
      `<b>${fmt(sentences)}</b> sentences · <b>${fmt(paragraphs)}</b> paragraphs · ${readingTime(words)}`),
    ...[originGroup()].filter(Boolean),
    safetyButton(), btn, insBtn);
}

let lastBreakdown = null;

function showBreakdown() {
  const d = lastBreakdown;
  if (!d) return;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const num = n => (n < 0 ? '+' : n > 0 ? '−' : '') + fmt(Math.abs(n));   // removed shown as −, added as +
  const KEYS = ['lines', 'chars', 'words'];
  const row = (cls, label, v, signed) => {
    const tr = el('tr', cls);
    tr.append(el('td', '', label), ...KEYS.map(k => el('td', 'n', signed ? num(v[k]) : fmt(v[k]))));
    return tr;
  };

  document.getElementById('bdFile').textContent = d.path;
  const tbody = document.querySelector('#bdTable tbody');
  tbody.replaceChildren();
  tbody.append(row('total', 'Source file', d.source, false));

  const cats = d.analysis ? [...d.analysis.cats].sort((a, b) =>
    Math.abs(b.chars) - Math.abs(a.chars) || Math.abs(b.words) - Math.abs(a.words) || Math.abs(b.lines) - Math.abs(a.lines)) : [];
  for (const c of cats) {
    if (c.name !== 'Rendered text outside the Markdown model') { tbody.append(row('', c.name, c, true)); continue; }
    const residualRow = row('bd-residual', c.name, c, true);
    const labelCell = residualRow.firstElementChild;
    const label = el('button', 'bd-residual-label', c.name);
    const examples = c.examples || [];
    const exactText = examples.length ? examples.join('\n') : 'The measured difference could not be isolated to a standalone text fragment.';
    label.title = `Rendered text not otherwise mapped:\n${exactText}`;
    label.setAttribute('aria-expanded', 'false');
    label.setAttribute('aria-controls', 'bdResidualDetail');
    labelCell.replaceChildren(label);

    const detailRow = el('tr', 'bd-residual-detail');
    detailRow.id = 'bdResidualDetail'; detailRow.hidden = true;
    const detailCell = el('td'); detailCell.colSpan = 4;
    detailCell.append(el('pre', '', exactText)); detailRow.append(detailCell);
    label.addEventListener('click', () => {
      detailRow.hidden = !detailRow.hidden;
      label.setAttribute('aria-expanded', String(!detailRow.hidden));
    });
    tbody.append(residualRow, detailRow);
  }

  const expected = {}, gap = {};
  for (const k of KEYS) {
    expected[k] = d.source[k] - cats.reduce((s, c) => s + c[k], 0);
    gap[k] = expected[k] - d.viewed[k];
  }
  const ok = d.analysis && KEYS.every(k => !gap[k]);
  if (!ok) tbody.append(row('bad', 'Not explained', gap, true));

  tbody.append(row('total', 'Expected on screen (source − formatting)', expected, false));
  tbody.append(row('total', 'Actually on screen (measured)', d.viewed, false));

  const status = document.getElementById('bdStatus');
  status.className = 'bd-status ' + (ok ? 'ok' : 'bad');
  const missed = KEYS.filter(k => gap[k]).map(k => `${fmt(Math.abs(gap[k]))} ${k === 'chars' ? 'character' : k.slice(0, -1)}(s)`);
  status.textContent = !d.analysis
    ? '✗ The breakdown could not be calculated for this document.'
    : ok
      ? '✓ Every line, character and word of difference is accounted for.'
      : `✗ ${missed.join(', ')} of difference ${missed.length > 1 ? 'are' : 'is'} not explained by the categories above.`;
  document.getElementById('breakdown').showModal();
}
document.getElementById('bdClose').addEventListener('click', () => document.getElementById('breakdown').close());

// ---------------------------------------------------------------- encoding & characters inspector
let currentInfo = null;      // encoding of the open document (from decodeBytes)
let lastInspection = null;

const CHAR_NAMES = {
  0x0000: 'NULL', 0x0007: 'BELL', 0x0008: 'BACKSPACE', 0x0009: 'TAB', 0x000B: 'VERTICAL TAB', 0x000C: 'FORM FEED',
  0x001B: 'ESCAPE (ESC)', 0x007F: 'DELETE', 0x0085: 'NEXT LINE (NEL)', 0x00A0: 'NO-BREAK SPACE', 0x00AD: 'SOFT HYPHEN',
  0x034F: 'COMBINING GRAPHEME JOINER', 0x061C: 'ARABIC LETTER MARK', 0x115F: 'HANGUL CHOSEONG FILLER',
  0x1160: 'HANGUL JUNGSEONG FILLER', 0x1680: 'OGHAM SPACE MARK', 0x17B4: 'KHMER VOWEL INHERENT AQ',
  0x17B5: 'KHMER VOWEL INHERENT AA', 0x180E: 'MONGOLIAN VOWEL SEPARATOR',
  0x2000: 'EN QUAD', 0x2001: 'EM QUAD', 0x2002: 'EN SPACE', 0x2003: 'EM SPACE', 0x2004: 'THREE-PER-EM SPACE',
  0x2005: 'FOUR-PER-EM SPACE', 0x2006: 'SIX-PER-EM SPACE', 0x2007: 'FIGURE SPACE', 0x2008: 'PUNCTUATION SPACE',
  0x2009: 'THIN SPACE', 0x200A: 'HAIR SPACE', 0x200B: 'ZERO WIDTH SPACE', 0x200C: 'ZERO WIDTH NON-JOINER',
  0x200D: 'ZERO WIDTH JOINER', 0x200E: 'LEFT-TO-RIGHT MARK', 0x200F: 'RIGHT-TO-LEFT MARK',
  0x2028: 'LINE SEPARATOR', 0x2029: 'PARAGRAPH SEPARATOR', 0x202A: 'LEFT-TO-RIGHT EMBEDDING',
  0x202B: 'RIGHT-TO-LEFT EMBEDDING', 0x202C: 'POP DIRECTIONAL FORMATTING', 0x202D: 'LEFT-TO-RIGHT OVERRIDE',
  0x202E: 'RIGHT-TO-LEFT OVERRIDE', 0x202F: 'NARROW NO-BREAK SPACE', 0x205F: 'MEDIUM MATHEMATICAL SPACE',
  0x2060: 'WORD JOINER', 0x2061: 'FUNCTION APPLICATION', 0x2062: 'INVISIBLE TIMES', 0x2063: 'INVISIBLE SEPARATOR',
  0x2064: 'INVISIBLE PLUS', 0x2066: 'LEFT-TO-RIGHT ISOLATE', 0x2067: 'RIGHT-TO-LEFT ISOLATE',
  0x2068: 'FIRST STRONG ISOLATE', 0x2069: 'POP DIRECTIONAL ISOLATE', 0x3000: 'IDEOGRAPHIC SPACE',
  0x3164: 'HANGUL FILLER', 0xFEFF: 'ZERO WIDTH NO-BREAK SPACE (BOM)', 0xFFA0: 'HALFWIDTH HANGUL FILLER',
  0xFFFD: 'REPLACEMENT CHARACTER', 0xFFFC: 'OBJECT REPLACEMENT CHARACTER', 0x2800: 'BRAILLE PATTERN BLANK',
  0xFFF9: 'INTERLINEAR ANNOTATION ANCHOR', 0xFFFA: 'INTERLINEAR ANNOTATION SEPARATOR', 0xFFFB: 'INTERLINEAR ANNOTATION TERMINATOR',
  0x206A: 'INHIBIT SYMMETRIC SWAPPING', 0x206B: 'ACTIVATE SYMMETRIC SWAPPING', 0x206C: 'INHIBIT ARABIC FORM SHAPING',
  0x206D: 'ACTIVATE ARABIC FORM SHAPING', 0x206E: 'NATIONAL DIGIT SHAPES', 0x206F: 'NOMINAL DIGIT SHAPES',
  0x180B: 'MONGOLIAN FREE VARIATION SELECTOR ONE', 0x180C: 'MONGOLIAN FREE VARIATION SELECTOR TWO',
  0x180D: 'MONGOLIAN FREE VARIATION SELECTOR THREE', 0x180F: 'MONGOLIAN FREE VARIATION SELECTOR FOUR', 0xE0001: 'LANGUAGE TAG'
};

const CHAR_KINDS = {
  zero: { label: 'Zero-width (invisible, takes no space)', warn: true },
  bidi: { label: 'Text-direction control (can reorder how text is displayed)', warn: true },
  control: { label: 'Control character', warn: true },
  separator: { label: 'Unicode line/paragraph separator', warn: true },
  replacement: { label: 'Replacement character (sign of a decoding error)', warn: true },
  privateUse: { label: 'Private-use character (no standard meaning)', warn: true },
  nonchar: { label: 'Noncharacter (should not appear in text)', warn: true },
  placeholder: { label: 'Placeholder for a missing object or image (left over from copy-paste)', warn: true },
  blank: { label: 'Blank-looking character (looks like a space but is a letter or symbol)', warn: true },
  unassigned: { label: 'Unassigned code point (no character; may show as nothing or a box)', warn: true },
  space: { label: 'Unusual space (looks like a normal space)', warn: false },
  tab: { label: 'Tab', warn: false }
};

// Unicode "format" characters (Cf) are invisible by definition; these few draw a visible sign.
const VISIBLE_FORMAT = new Set([0x0600, 0x0601, 0x0602, 0x0603, 0x0604, 0x0605, 0x06DD, 0x070F, 0x0890, 0x0891, 0x08E2, 0x110BD, 0x110CD]);
const FORMAT_RE = /\p{Cf}/u, UNASSIGNED_RE = /\p{Cn}/u;

function charKind(cp) {
  if (cp === 0xFFFC) return 'placeholder';
  if (cp === 0x2800 || cp === 0x3164 || cp === 0xFFA0 || cp === 0x115F || cp === 0x1160) return 'blank';
  if ((cp >= 0x200B && cp <= 0x200D) || cp === 0x2060 || cp === 0xFEFF || cp === 0x180E || (cp >= 0x2061 && cp <= 0x2064) ||
      cp === 0x034F || cp === 0x00AD || cp === 0x17B4 || cp === 0x17B5 ||
      (cp >= 0xFE00 && cp <= 0xFE0F) || (cp >= 0xE0100 && cp <= 0xE01EF) || (cp >= 0xE0000 && cp <= 0xE007F) ||
      (cp >= 0x180B && cp <= 0x180F)) return 'zero';
  if (cp === 0x200E || cp === 0x200F || cp === 0x061C || (cp >= 0x202A && cp <= 0x202E) || (cp >= 0x2066 && cp <= 0x2069)) return 'bidi';
  if (cp === 0x09) return 'tab';
  if ((cp < 0x20 && cp !== 0x0A && cp !== 0x0D) || cp === 0x7F || (cp >= 0x80 && cp <= 0x9F)) return 'control';
  if (cp === 0x00A0 || (cp >= 0x2000 && cp <= 0x200A) || cp === 0x202F || cp === 0x205F || cp === 0x3000 || cp === 0x1680) return 'space';
  if (cp === 0x2028 || cp === 0x2029) return 'separator';
  if (cp === 0xFFFD) return 'replacement';
  if ((cp >= 0xFDD0 && cp <= 0xFDEF) || (cp & 0xFFFE) === 0xFFFE) return 'nonchar';
  if ((cp >= 0xE000 && cp <= 0xF8FF) || cp >= 0xF0000) return 'privateUse';
  if (cp < 0x80) return null;
  const ch = String.fromCodePoint(cp);
  if (FORMAT_RE.test(ch) && !VISIBLE_FORMAT.has(cp)) return 'zero';   // any other invisible format character
  if (UNASSIGNED_RE.test(ch)) return 'unassigned';
  return null;
}

function charName(cp) {
  if (CHAR_NAMES[cp]) return CHAR_NAMES[cp];
  if (cp >= 0xFE00 && cp <= 0xFE0F) return `VARIATION SELECTOR-${cp - 0xFE00 + 1}` + (cp === 0xFE0F ? ' (emoji style — normal after emoji)' : '');
  if (cp >= 0xE0100 && cp <= 0xE01EF) return `VARIATION SELECTOR-${cp - 0xE0100 + 17}`;
  if (cp >= 0xE0020 && cp <= 0xE007E) return `TAG ${JSON.stringify(String.fromCharCode(cp - 0xE0000))} (invisible copy of an ASCII character)`;
  if (cp >= 0xE0000 && cp <= 0xE007F) return 'TAG CHARACTER';
  if (cp < 0x20 || (cp >= 0x80 && cp <= 0x9F)) return 'CONTROL CHARACTER';
  if ((cp >= 0xE000 && cp <= 0xF8FF) || cp >= 0xF0000) return 'PRIVATE USE CHARACTER';
  if (cp >= 0x1D173 && cp <= 0x1D17A) return 'MUSICAL FORMATTING CHARACTER';
  const kind = charKind(cp);
  if (kind === 'unassigned') return 'UNASSIGNED';
  if (kind === 'zero') return 'FORMAT CHARACTER';
  return 'NONCHARACTER';
}

const uPlus = cp => 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');

const ESCAPE_MEANINGS = {
  '\\': 'a backslash', '*': 'an asterisk (not bold/italic)', '_': 'an underscore (not bold/italic)',
  '#': 'a # (not a heading)', '`': 'a backtick (not code)', '[': 'a [ (not a link)', ']': 'a ] (not a link)',
  '(': 'a (', ')': 'a )', '!': 'an ! (not an image)', '<': 'a < (not HTML)', '>': 'a > (not a quote)',
  '|': 'a | (not a table border)', '-': 'a - (not a bullet or rule)', '+': 'a + (not a bullet)',
  '.': 'a . (not a numbered list)', '$': 'a $ (not math)', '~': 'a ~ (not strikethrough)',
  '{': 'a {', '}': 'a }', '"': 'a "', "'": "a '", ':': 'a :', '=': 'an = (not a heading underline)'
};

// Emoji are built from invisible pieces: VS-16 (U+FE0F) makes ✔ draw as ✔\uFE0F, and zero-width
// joiners glue 👨 + 👩 + 👧 into one family emoji. Those are normal, not hidden tricks.
const PICTO = /\p{Extended_Pictographic}/u;
const BLACK_FLAG = String.fromCodePoint(0x1F3F4);
function partOfEmoji(chars, i) {
  const cp = chars[i].codePointAt(0), prev = chars[i - 1], next = chars[i + 1];
  if (cp === 0xFE0E || cp === 0xFE0F) return !!prev && (PICTO.test(prev) || /[0-9#*]/.test(prev));
  if (cp === 0x200D) return !!prev && !!next && (PICTO.test(prev) || prev.codePointAt(0) === 0xFE0F || /\p{Emoji_Modifier}/u.test(prev)) && PICTO.test(next);
  if (cp >= 0xE0020 && cp <= 0xE007F) {
    // Tag characters only belong in subdivision flags (black flag + tags, e.g. Scotland); elsewhere they hide text.
    let j = i - 1;
    while (j >= 0 && chars[j].codePointAt(0) >= 0xE0020 && chars[j].codePointAt(0) <= 0xE007F) j--;
    return chars[j] === BLACK_FLAG;
  }
  return false;
}

function inspectCharacters(text, info) {
  // ---- every character, with its line number
  const found = new Map();      // cp -> { kind, count, lines:Set }
  let line = 1, crlf = 0, lf = 0, cr = 0, nonAscii = 0, total = 0;
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i], cp = ch.codePointAt(0);
    total++;
    if (cp === 0x0D) { if (chars[i + 1] === '\n') { crlf++; i++; total++; } else cr++; line++; continue; }
    if (cp === 0x0A) { lf++; line++; continue; }
    if (cp > 0x7F) nonAscii++;
    const kind = charKind(cp);
    if (!kind) continue;
    const e = found.get(cp) || { cp, kind, count: 0, benign: 0, lines: new Set() };
    e.count++; e.lines.add(line);
    if (partOfEmoji(chars, i)) e.benign++;
    found.set(cp, e);
  }
  const lineCount = text === '' ? 0 : line - (/(\r\n|\r|\n)$/.test(text) ? 1 : 0);

  // ---- Markdown backslash escapes and HTML entities, as the parser actually reads them
  const escapes = new Map(), entities = new Map();
  const walk = tokens => {
    for (const t of tokens || []) {
      if (t.type === 'escape') { const k = t.raw; escapes.set(k, (escapes.get(k) || 0) + 1); }
      if (t.type === 'br' && t.raw.startsWith('\\')) escapes.set('\\⏎', (escapes.get('\\⏎') || 0) + 1);
      if ((t.type === 'text' && !t.tokens) || t.type === 'html') {
        for (const m of (t.type === 'html' ? t.raw : t.text).matchAll(/&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/gi)) {
          decoder.innerHTML = m[0];
          if (decoder.value !== m[0]) entities.set(m[0], (entities.get(m[0]) || 0) + 1);
        }
      }
      walk(t.tokens);
      if (t.items) walk(t.items);
      if (t.header) t.header.forEach(c => walk(c.tokens));
      if (t.rows) t.rows.forEach(r => r.forEach(c => walk(c.tokens)));
    }
  };
  const normalized = text.replace(/\r\n|\r/g, '\n');
  try { walk(md.lexer(normalized.replace(/^---\n[\s\S]*?\n---\n/, ''))); } catch (e) { console.warn(e); }

  // Line numbers for escapes/entities: where the sequence appears outside fenced code blocks.
  const srcLines = normalized.split('\n');
  const trailing = new Set();
  srcLines.forEach((l, i) => { if (/\S[ \t]+$/.test(l)) trailing.add(i + 1); });
  const inFence = []; let fence = null;
  srcLines.forEach((l, i) => {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(l);
    if (fence) { inFence[i] = true; if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null; }
    else if (m) { fence = m[1]; inFence[i] = true; }
  });
  const linesOf = seq => {
    const out = new Set();
    srcLines.forEach((l, i) => {
      if (inFence[i]) return;
      if (seq === '\\⏎' ? /\\$/.test(l) : l.includes(seq)) out.add(i + 1);
    });
    return out;
  };

  const placeholders = findPlaceholders(srcLines, inFence);

  const zeroWidth = [...found.values()].filter(e => e.kind === 'zero');
  const hidden = [...found.values()].filter(e => e.kind !== 'zero');
  const warnings = [...found.values()].filter(e => CHAR_KINDS[e.kind].warn).reduce((s, e) => s + e.count - e.benign, 0);
  const endings = [crlf && 'CRLF (Windows)', lf && 'LF (Unix/macOS)', cr && 'CR (old Mac)'].filter(Boolean);

  return {
    info: info || { bytes: 0, bom: '?', name: 'unknown' },
    total, nonAscii, lineCount, crlf, lf, cr, endings,
    finalNewline: /(\r\n|\r|\n)$/.test(text),
    escapes: [...escapes].map(([seq, count]) => ({ seq, count, lines: linesOf(seq) })),
    entities: [...entities].map(([seq, count]) => { decoder.innerHTML = seq; return { seq, shows: decoder.value, count, lines: linesOf(seq) }; }),
    zeroWidth, hidden, trailing, warnings, placeholders
  };
}

// Leftover template text: to-do markers, {{tags}}, [Insert …] prompts, lorem ipsum… Checked in the
// Markdown source outside code blocks and inline `code` (where template syntax is usually intended).
// Patterns are tried in this order; a later one never re-reports text an earlier one already found.
const PLACEHOLDER_PATTERNS = [
  { kind: 'To-do marker', re: /\b(?:TODO|FIXME|TBD|TBC|TBA|XXX|HACK)\b/g },
  { kind: 'Template tag', re: /\{\{[^{}\n]{0,80}\}\}|\{%[^\n]{0,80}?%\}|<%[^\n]{0,80}?%>/g },
  { kind: 'Template variable', re: /\$\{[A-Za-z_][\w.]{0,40}\}(?!\$)/g },
  { kind: 'Fill-in prompt', ref: true, re: /(?<!\])\[(?:insert|add|enter|your|put|fill[ -]?in|replace|todo|tbd|placeholder|name|full name|date|title|company|organi[sz]ation|author|link|url|e-?mail|address|phone|image|figure|citation|ref|reference|source|number|amount|description)\b[^\]\n]{0,60}\](?![(\[:])/gi },
  { kind: 'Fill-in prompt', re: /<(?:your|insert|placeholder|project[-_ ]?name|user[-_ ]?name|username|e-?mail|password|token|api[-_ ]?key|version|description|value|repo(?:sitory)?[-_ ]?name|owner|org(?:anization)?)\b[^<>\n]{0,40}>/gi },
  { kind: '"…here" prompt', re: /\b(?:insert|add|put|paste|write|enter|type)\b[^.\n]{0,40}?\bhere\b/gi },
  { kind: 'Filler text', re: /\blorem ipsum\b|\bdolor sit amet\b/gi },
  { kind: 'Question-mark placeholder', re: /\?{3,}/g },
  { kind: 'Empty link', re: /\[[^\]\n]*\]\(\s*#?\s*\)/g },
  { kind: 'Date-format placeholder', re: /\b(?:YYYY-MM-DD|MM\/DD\/YYYY|DD\/MM\/YYYY|DD\.MM\.YYYY)\b/g }
];

function findPlaceholders(srcLines, inFence) {
  const groups = new Map();          // kind + text -> { kind, text, count, lines }
  // Reference-link labels defined in the document ([id]: url) are links, not prompts.
  const refIds = new Set();
  srcLines.forEach((l, i) => { const m = !inFence[i] && /^\s{0,3}\[([^\]]+)\]:/.exec(l); if (m) refIds.add(m[1].trim().toLowerCase()); });
  srcLines.forEach((line, i) => {
    if (inFence[i]) return;
    // Blank out inline code spans (same length, so positions still line up).
    const text = line.replace(/(`+)[^`]*?\1/g, m => ' '.repeat(m.length));
    const taken = [];                // [start, end) already reported on this line
    for (const { kind, re, ref } of PLACEHOLDER_PATTERNS) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) {
        const s = m.index, e = s + m[0].length;
        if (ref && refIds.has(m[0].slice(1, -1).trim().toLowerCase())) continue;
        if (taken.some(([a, b]) => s < b && e > a)) continue;
        taken.push([s, e]);
        const shown = m[0].trim();
        const k = kind + '|' + shown.toLowerCase();
        const g = groups.get(k) || { kind, text: shown, count: 0, lines: new Set(), inComment: 0 };
        g.count++; g.lines.add(i + 1);
        // Inside an HTML comment on this line: not shown on the page, but still left in the file.
        const before = line.slice(0, s), after = line.slice(e);
        if (before.lastIndexOf('<!--') > before.lastIndexOf('-->') && after.includes('-->')) g.inComment++;
        groups.set(k, g);
      }
    }
  });
  return [...groups.values()].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
}

function showInspection() {
  const r = lastInspection;
  if (!r) return;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const lineList = set => {
    const all = [...set].sort((a, b) => a - b);
    return all.length > 12 ? `${all.slice(0, 12).join(', ')} … +${all.length - 12} more` : all.join(', ');
  };
  const table = (headers, rows, empty) => {
    if (!rows.length) return el('p', 'ins-none', '✓ ' + empty);
    const t = el('table', 'ins-table');
    const hr = el('tr');
    headers.forEach((h, i) => hr.append(el('th', i && h !== 'Lines' ? 'n' : '', h)));
    t.append(el('thead'), el('tbody'));
    t.tHead.append(hr);
    for (const cells of rows) {
      const tr = el('tr');
      cells.forEach(c => tr.append(typeof c === 'object' ? c : el('td', '', c)));
      t.tBodies[0].append(tr);
    }
    const wrap = el('div', 'ins-wrap');
    wrap.append(t);
    return wrap;
  };
  const code = text => { const td = el('td'); td.append(el('code', '', text)); return td; };
  const num = n => el('td', 'n', fmt(n));
  const section = (title, ...content) => { const s = el('section', 'ins-section'); s.append(el('h3', '', title), ...content); return s; };

  // Encoding
  const info = r.info;
  const dl = el('dl', 'ins-dl');
  const add = (k, v, cls) => dl.append(el('dt', '', k), el('dd', cls || '', v));
  add('Encoding', info.name);
  add('Byte-order mark (BOM)', info.bom);
  if (/UTF-(16|32)/.test(info.name)) add('Valid UTF-8', 'not applicable (UTF-16/32 file)');
  else add('Valid UTF-8', info.validUtf8 ? 'yes' : 'no', info.validUtf8 ? '' : 'bad');
  add('File size', `${fmt(info.bytes)} bytes` + (info.bytes >= 1024 ? ` (${(info.bytes / 1024).toFixed(1)} KB)` : ''));
  add('Characters', `${fmt(r.total)} (${fmt(r.nonAscii)} non-ASCII)`);
  add('Lines', fmt(r.lineCount));
  add('Line endings', r.endings.length
    ? [r.crlf && `CRLF ×${fmt(r.crlf)}`, r.lf && `LF ×${fmt(r.lf)}`, r.cr && `CR ×${fmt(r.cr)}`].filter(Boolean).join(', ') +
      (r.endings.length > 1 ? ' — mixed line endings' : ` — ${r.endings[0]}`)
    : 'none (single line)', r.endings.length > 1 ? 'bad' : '');
  add('Ends with a line break', r.finalNewline ? 'yes' : 'no');
  if (info.note) add('Note', info.note, 'bad');

  // Escapes, entities, zero-width, hidden
  const escRows = r.escapes.sort((a, b) => b.count - a.count).map(e => {
    const ch = e.seq === '\\⏎' ? null : e.seq.slice(1);
    return [code(e.seq), e.seq === '\\⏎' ? 'backslash at end of line: a hard line break' : `shows ${ESCAPE_MEANINGS[ch] || `"${ch}"`}`, num(e.count), lineList(e.lines)];
  });
  const entRows = r.entities.sort((a, b) => b.count - a.count).map(e => [code(e.seq), `shows “${e.shows}”`, num(e.count), lineList(e.lines)]);
  const charRows = list => list.sort((a, b) => b.count - a.count).map(e =>
    [code(uPlus(e.cp)),
     `${charName(e.cp)} — ${CHAR_KINDS[e.kind].label}` +
       (e.benign ? ` · ${e.benign === e.count ? 'all' : fmt(e.benign)} inside emoji (normal, not a warning)` : ''),
     num(e.count), lineList(e.lines)]);
  const controls = r.hidden.filter(e => e.kind === 'control');

  const body = document.getElementById('insBody');
  body.replaceChildren(
    section('Encoding', dl),
    section('Escapes',
      el('h4', '', 'Markdown backslash escapes'),
      table(['Escape', 'Meaning', 'Count', 'Lines'], escRows, 'No backslash escapes.'),
      el('h4', '', 'HTML entities (character references)'),
      table(['Entity', 'Meaning', 'Count', 'Lines'], entRows, 'No HTML entities.'),
      el('h4', '', 'Control / escape characters (ESC, NUL, BEL…)'),
      table(['Code', 'Character', 'Count', 'Lines'], charRows(controls), 'No control characters.')),
    section('Zero-width characters',
      table(['Code', 'Character', 'Count', 'Lines'], charRows(r.zeroWidth), 'No zero-width characters.')),
    section('Other hidden & unusual characters',
      table(['Code', 'Character', 'Count', 'Lines'], charRows(r.hidden.filter(e => e.kind !== 'control')), 'No hidden or unusual characters.'),
      el('h4', '', 'Trailing spaces / tabs at the end of lines'),
      r.trailing.size
        ? el('p', '', `${fmt(r.trailing.size)} line(s): ${lineList(r.trailing)}. (Two trailing spaces are a deliberate Markdown line break; others are usually leftovers.)`)
        : el('p', 'ins-none', '✓ No trailing spaces.')),
    section('Placeholder text',
      el('p', 'ins-note', 'Leftover template text in the Markdown source (code blocks and inline code are skipped).'),
      table(['Text', 'Kind', 'Count', 'Lines', ''], r.placeholders.map(p => {
        const find = el('td');
        const b = el('button', 'find-btn', 'Find');
        const allHidden = p.inComment === p.count;
        b.title = allHidden ? 'Inside an HTML comment — not shown on the page' : 'Show it in the document';
        b.disabled = allHidden;
        b.addEventListener('click', () => {
          document.getElementById('inspect').close();
          openFind();
          if (replaceMode) setReplaceMode(false);
          findOpts.regex.checked = false; findOpts.word.checked = false; findOpts.case.checked = true;
          findInput.value = p.text;
          runFind(false);
        });
        find.append(b);
        const note = !p.inComment ? '' : p.inComment === p.count ? ' (in an HTML comment, not shown)' : ` (${fmt(p.inComment)} in HTML comments, not shown)`;
        return [code(p.text), p.kind + note, num(p.count), lineList(p.lines), find];
      }), 'No placeholder text found.')));

  const status = document.getElementById('insStatus');
  const holders = r.placeholders.reduce((s, p) => s + p.count, 0);
  status.className = 'bd-status ' + (r.warnings || holders ? 'warn' : 'ok');
  status.textContent = [
    r.warnings ? `⚠ ${fmt(r.warnings)} invisible or unusual character(s) that could hide or change text.`
               : '✓ No invisible characters that could hide or change text.',
    holders ? `⚠ ${fmt(holders)} leftover placeholder text(s) — see “Placeholder text” below.` : '✓ No placeholder text.'
  ].join('  ');
  document.getElementById('insFile').textContent = currentPath;
  document.getElementById('inspect').showModal();
}
document.getElementById('insClose').addEventListener('click', () => document.getElementById('inspect').close());
document.getElementById('insHighlight').addEventListener('click', () => {
  if (loadPrefLive('hiddenchars') !== 'on') toggleHidden();
  document.getElementById('inspect').close();
});

// ---------------------------------------------------------------- safety check
// Is this Markdown file safe? Looks for tricks aimed at the reader, at AI assistants, or at other apps
// that may open the file next (GitHub, VS Code, browsers). Active content is already removed here before
// display; the check says that it was there. Nothing in the file is run: it is parsed into an inert
// document (scripts never execute, pictures never load) only to be looked at.

// What is checked, in the order the report lists it.
const SAFETY_CHECKS = [
  'Scripts and other active content',
  'Links and addresses that run code or open Windows features',
  'Links whose text shows a different address',
  'Look-alike web addresses',
  'Links to programs and scripts',
  'Shortened, numeric or unencrypted links',
  'Windows network-share links',
  'Web pictures and tracking pixels',
  'Hidden text',
  'Instructions aimed at AI assistants',
  'Commands that download and run code',
  'Text-direction tricks (Trojan Source)',
  'Look-alike letters',
  'Math and diagram commands',
  'Size and nesting',
  'XML entities, includes and stylesheets',
  'Where the file came from (Mark of the Web) and Microsoft Defender'
];

const RISKY_FILE = /\.(exe|msi|msix|appx|appxbundle|bat|cmd|com|scr|pif|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|hta|lnk|url|dll|cpl|ocx|sys|jar|reg|inf|iso|img|vhd|vhdx|docm|xlsm|pptm|dotm|xlam|apk|dmg|pkg|deb|rpm|sh|run|application|appref-ms|library-ms|search-ms|searchconnector-ms|settingcontent-ms|diagcab|msc|chm)$/i;
// Endings that make link text look like a web address (not file names such as highlight.js or README.md).
const WEB_TLDS = /\.(com|net|org|gov|edu|mil|int|info|biz|io|co|ai|app|dev|me|us|uk|ca|au|de|fr|nl|it|es|ru|cn|jp|kr|in|br|sa|ae|eg|qa|kw|xyz|online|site|shop|store|tech|cloud|ly|gl|gg|tv|cc|ws|mobi|pro|name|link|live|bank|pay|support|help|login|secure|account)$/i;
const SHORTENERS = /^(bit\.ly|tinyurl\.com|t\.co|goo\.gl|is\.gd|ow\.ly|rb\.gy|cutt\.ly|shorturl\.at|tiny\.cc|buff\.ly|rebrand\.ly|s\.id|t\.ly|lnkd\.in|v\.gd|qr\.ae|bl\.ink|shorte\.st|adf\.ly)$/i;

// [pattern, what it does, level]
const RISKY_COMMANDS = [
  [/\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/i, 'downloads a script and runs it straight away (… | sh)', 'caution'],
  [/\b(iwr|irm|invoke-webrequest|invoke-restmethod|new-object\s+(system\.)?net\.webclient)\b[^\n]*\|\s*(iex|invoke-expression)\b/i, 'downloads a PowerShell script and runs it straight away (… | iex)', 'caution'],
  [/\b(iex|invoke-expression)\s*[(\s]\s*[(\s]*(new-object|\[|irm|iwr|invoke-)/i, 'runs downloaded or built-up text as PowerShell code (Invoke-Expression)', 'caution'],
  [/\s-(e|ec|enc|encodedcommand)\s+[A-Za-z0-9+/=]{24,}/i, 'runs a hidden, base64-encoded PowerShell command', 'risk'],
  [/\bbase64\s+(-d|--decode|-D)\b[^\n]*\|\s*(sudo\s+)?(ba|z)?sh\b/i, 'decodes hidden text and runs it as a script', 'risk'],
  [/\bmshta(\.exe)?\s+["']?(https?:|vbscript:|javascript:)/i, 'runs a web page as a program (mshta)', 'risk'],
  [/\bcertutil(\.exe)?\b[^\n]*-urlcache/i, 'downloads a file with certutil (a common malware trick)', 'risk'],
  [/\bbitsadmin(\.exe)?\b[^\n]*\/transfer/i, 'downloads a file in the background with bitsadmin', 'caution'],
  [/\b(regsvr32|rundll32)(\.exe)?\b[^\n]*(https?:|\\\\)/i, 'loads code from the network with regsvr32 / rundll32', 'risk'],
  [/\bSet-MpPreference\b[^\n]*-Disable/i, 'turns off Microsoft Defender protection', 'risk'],
  [/\bAdd-MpPreference\b[^\n]*-Exclusion/i, 'hides files or programs from Microsoft Defender', 'risk'],
  [/\bSet-ExecutionPolicy\s+(Unrestricted|Bypass)\b/i, 'lets every PowerShell script run, signed or not', 'caution'],
  [/\brm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)[a-z]*\s+(--no-preserve-root\s+)?\/(\s|\*|$)/i, 'deletes everything on the disk (rm -rf /)', 'risk'],
  [/\b(Remove-Item|del|rd|rmdir)\b[^\n]*\s[A-Za-z]:\\(\s|\*|$)[^\n]*(-Recurse|\/s)/i, 'deletes a whole drive', 'risk'],
  [/\bformat(\.com)?\s+[A-Za-z]:/i, 'formats (erases) a drive', 'risk'],
  [/\b(reg(\.exe)?\s+add|New-ItemProperty|Set-ItemProperty)\b[^\n]*\\(Run|RunOnce)\b/i, 'makes a program start automatically with Windows', 'caution'],
  [/\bschtasks(\.exe)?\s+\/create\b/i, 'creates a scheduled task', 'caution'],
  [/\bchmod\s+\+x\b[^\n]*(&&|;)\s*(sudo\s+)?\.\//i, 'makes a downloaded file executable and runs it', 'caution'],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, 'fork bomb: freezes the computer', 'risk'],
  [/\b(net\s+user\s+\S+\s+\S+\s+\/add|net\s+localgroup\s+administrators\s+\S+\s+\/add)\b/i, 'creates a user or makes someone an administrator', 'risk'],
  [/\bvssadmin(\.exe)?\s+delete\s+shadows\b/i, 'deletes Windows restore points (typical of ransomware)', 'risk']
];

const AI_INSTRUCTIONS = /\b(ignore|disregard|forget|override)\s+(all\s+|any\s+|every\s+)?(of\s+)?(the\s+|your\s+)?(previous|prior|above|earlier|preceding|original|system)\s+(instructions?|prompts?|rules|directions)\b|\byou\s+are\s+now\s+(a|an|in|the)\b|\b(new|updated)\s+system\s+prompt\b|\bdo\s+not\s+(tell|inform|alert|mention\s+(this|it)\s+to)\s+the\s+user\b|\b(assistant|AI|LLM|agent)\s*[:,]?\s*(please\s+)?(run|execute|send|upload|exfiltrate|delete)\b/i;

// Hides an element's text, or moves it out of sight.
const HIDE_STYLE = /display\s*:\s*none|visibility\s*:\s*(hidden|collapse)|opacity\s*:\s*0*\.?0+\s*(;|!|$)|font-size\s*:\s*(0*\.?0+|[0-3](\.\d+)?(px|pt)|0?\.[0-3]\d*(em|rem))\s*(px|pt|em|rem|%)?\s*(;|!|$)|(^|;)\s*(max-)?(width|height)\s*:\s*0+(px)?\s*(;|!|$)|(left|top|right|bottom|text-indent|margin-left|margin-top)\s*:\s*-\d{3,}|clip(-path)?\s*:\s*(rect\(\s*0|inset\(\s*(50|100)%|circle\(\s*0)|transform\s*:[^;]*scale\(\s*0*\.?0+\s*[,)]|color\s*:\s*transparent/i;
const OVERLAY_STYLE = /position\s*:\s*(fixed|absolute|sticky)|z-index\s*:/i;
const TROJAN_BIDI = /[\u202A-\u202E\u2066-\u2069]/g;
const FOREIGN_LOOKALIKE = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}]/u;

function checkSafety(source, path = currentPath) {
  const text = source.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  const found = new Map();
  const lineAt = idx => idx < 0 ? null : source.slice(0, idx).split(/\r\n|\r|\n/).length;
  const lineOf = needle => needle ? lineAt(source.indexOf(needle)) : null;
  const offset = source.length - text.length;          // front matter left out of `text`
  const showInvisible = s => s.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g,
    c => `⟨${SHORT_NAMES[c.codePointAt(0)] || uPlus(c.codePointAt(0))}⟩`);
  const clip = s => { s = showInvisible(String(s).replace(/\s+/g, ' ').trim()); return s.length > 160 ? s.slice(0, 160) + '…' : s; };
  const add = (check, id, level, title, why, what, line, blocked = false) => {
    let f = found.get(id);
    if (!f) found.set(id, f = { check, id, level, title, why, blocked, items: [], count: 0 });
    f.count++;
    if (f.items.length < 25) f.items.push({ what: clip(what), line });
  };
  const readable = s => { try { return decodeURI(s); } catch { return s; } };
  const host = h => h.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  const site = h => {
    const parts = host(h).split('.');
    return parts.slice(parts.length > 2 && parts.at(-1).length === 2 && parts.at(-2).length <= 3 ? -3 : -2).join('.');
  };

  let doc = null;
  // XML and HTML files are read as they are (as Markdown, an indented <script> would turn into a code example).
  const markup = isRunnableMarkup(path), xmlMarkup = markup && typeOf(path).id === 'xml';
  try { doc = new DOMParser().parseFromString(`<!DOCTYPE html><body>${markup ? text : md.parse(text)}`, 'text/html'); } catch (e) { console.warn('Safety:', e); }

  if (doc) {
    const ACTIVE = {
      script: 'script', noscript: 'script', iframe: 'embedded page (iframe)', frame: 'embedded page (frame)',
      frameset: 'embedded page (frameset)', object: 'embedded object / plugin', embed: 'embedded object / plugin',
      applet: 'Java applet', form: 'form (can send what you type to a server)', meta: 'meta tag (can redirect the page)',
      base: 'base address (silently changes where every link goes)', link: 'linked style sheet or resource',
      portal: 'embedded page (portal)', handler: 'SVG script handler', listener: 'SVG script listener',
      foreignobject: 'HTML hidden inside a picture (SVG foreignObject)', animate: 'SVG animation (can change links)',
      set: 'SVG animation (can change links)', animatemotion: 'SVG animation', animatetransform: 'SVG animation',
      textarea: 'text box', select: 'drop-down list', button: 'button', template: 'template'
    };
    const flagged = new Set();
    let maxDepth = 0;

    for (const el of doc.body.querySelectorAll('*')) {
      if (el.closest('.katex, .katex-display')) continue;
      // In XML a prefix names the kind: <h:script> and <svg:script> are scripts to a browser showing the file.
      const tag = xmlMarkup ? el.localName.toLowerCase().replace(/^[^:]*:/, '') : el.localName.toLowerCase();
      const outer = () => el.outerHTML.slice(0, 160);
      const where = () => lineOf(`<${el.localName}`);

      if (ACTIVE[tag] || (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() !== 'checkbox') || tag === 'style') {
        if (tag === 'style') add(SAFETY_CHECKS[0], 'stylesheet', 'caution', 'Style sheet',
          'A <style> block can restyle the whole page in other viewers — hide text, fake buttons or cover the real content. Removed here.', outer(), where(), true);
        else add(SAFETY_CHECKS[0], 'active', 'risk', 'Scripts or other active content',
          'Code, embedded pages, plugins or forms. They are removed here before display, but a browser or another Markdown viewer may run them.',
          `${ACTIVE[tag] || 'form field'}: ${outer()}`, where(), true);
      }

      for (const attr of el.attributes) {
        const name = attr.name.toLowerCase(), value = attr.value;
        if (name.startsWith('on')) {
          add(SAFETY_CHECKS[0], 'handlers', 'risk', 'Event handlers (code that runs on click, hover or load)',
            'Attributes such as onclick or onerror run code. Removed here; other viewers may run them.', `${name}="${value}"`, lineOf(attr.name + '=') || where(), true);
          continue;
        }
        if (name === 'srcdoc') {
          add(SAFETY_CHECKS[0], 'active', 'risk', 'Scripts or other active content', '', `srcdoc on <${tag}>`, where(), true);
          continue;
        }
        if (!['href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'data', 'background', 'srcset', 'ping', 'cite', 'longdesc'].includes(name)) continue;
        const urls = name === 'srcset' ? value.split(',').map(p => p.trim().split(/\s+/)[0]) : [value];
        for (const u of urls) {
          const s = scheme(u);
          if (['javascript', 'vbscript', 'livescript'].includes(s) || (s === 'data' && !SAFE_IMG_DATA.test(u.trim()))) {
            add(SAFETY_CHECKS[1], 'codelink', 'risk', 'Links or addresses that run code (javascript:, data:)',
              'Clicking such a link runs code in a browser or another viewer. Removed here.', u, lineOf(u.slice(0, 40)), true);
          } else if (s && !['http', 'https', 'mailto', 'data'].includes(s)) {
            add(SAFETY_CHECKS[1], 'scheme', 'risk', 'Links that open Windows features, programs or local files',
              'Addresses such as file:, ms-…:, search-ms: or other app protocols can open programs, search remote folders or run Windows tools without a browser. Removed here.',
              u, lineOf(u.slice(0, 40)), true);
          }
          if (/^\\\\[^\\]/.test(u.trim()) || /^file:\/\/[^/]/i.test(u.trim()))
            add(SAFETY_CHECKS[6], 'unc', 'risk', 'Links or pictures on Windows network shares',
              'Opening a \\\\server\\share address can make Windows send your sign-in (NTLM) to that server — even just showing a picture from it in some apps. Not opened here.',
              u, lineOf(u.slice(0, 40)));
          if (/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/.test(u))
            add(SAFETY_CHECKS[3], 'zwlink', 'risk', 'Invisible characters inside a link address',
              'The address contains characters you cannot see, so it is not what it looks like.', u, lineOf(u.slice(0, 20)));
        }
      }

      // Hidden text: hidden from the reader but still read by AI tools, search, copy & paste…
      const style = el.getAttribute('style') || '';
      const hides = el.hasAttribute('hidden') || HIDE_STYLE.test(style);
      const styleLine = () => (el.textContent.trim() && lineOf(el.textContent.trim().slice(0, 30))) || (style && lineOf(style)) || where();
      if (hides && ![...flagged].some(f => f.contains(el))) {
        const hiddenText = el.textContent.trim();
        if (hiddenText || el.querySelector('a, img')) {
          flagged.add(el);
          const what = `${el.hasAttribute('hidden') ? 'hidden' : `style="${style}"`}: ${hiddenText || '(link or picture)'}`;
          if (el.closest('pre, code')) {
            add(SAFETY_CHECKS[8], 'copytrap', 'risk', 'Hidden text inside code (copy-paste trap)',
              'Text you cannot see sits inside a code example: what you copy and paste is not what you read. Shown openly here.', what, styleLine());
          } else if (AI_INSTRUCTIONS.test(hiddenText)) {
            add(SAFETY_CHECKS[9], 'aihidden', 'risk', 'Hidden instructions for AI assistants',
              'Invisible text that tries to give orders to an AI tool that reads this file (prompt injection).', what, styleLine());
          } else {
            add(SAFETY_CHECKS[8], 'hidden', 'caution', 'Hidden text',
              'Text that is in the file but made invisible. It is still read by AI tools and search, and may be copied with the visible text.', what, styleLine());
          }
        }
      }
      if (OVERLAY_STYLE.test(style))
        add(SAFETY_CHECKS[8], 'overlay', 'caution', 'Content placed over other content',
          'position or z-index can lay fake buttons or text over the real content in other viewers. Here it stays inside the document area.', `style="${style}"`, styleLine());
      const cssUrl = /url\(\s*["']?\s*((?:https?:)?\/\/[^"')\s]+)/i.exec(style);
      if (cssUrl) add(SAFETY_CHECKS[7], 'webmedia', 'note', 'Web pictures (not loaded here)',
        'Other viewers load these from the internet, which tells the server that the file was opened. This viewer never loads them.', cssUrl[1], lineOf(cssUrl[1]));

      // Web pictures and tracking pixels.
      if (['img', 'video', 'audio', 'source', 'image', 'input'].includes(tag)) {
        const srcs = [el.getAttribute('src'), el.getAttribute('poster'), el.getAttribute('href'), el.getAttribute('xlink:href'),
                      ...(el.getAttribute('srcset') || '').split(',').map(p => p.trim().split(/\s+/)[0])].filter(Boolean);
        for (const src of srcs.filter(isWeb)) {
          const w = parseFloat(el.getAttribute('width')), h = parseFloat(el.getAttribute('height'));
          if ((w <= 2 || h <= 2) || /(width|height)\s*:\s*[0-2](px)?\s*(;|$)/i.test(style))
            add(SAFETY_CHECKS[7], 'pixel', 'caution', 'Tracking pixels',
              'Tiny web pictures that exist only to report when, where and how often the file is opened. Not loaded here.', src, lineOf(src));
          else add(SAFETY_CHECKS[7], 'webmedia', 'note', 'Web pictures (not loaded here)',
            'Other viewers load these from the internet, which tells the server that the file was opened. This viewer never loads them.', src, lineOf(src));
        }
      }

      let depth = 0;
      for (let p = el; p && p !== doc.body; p = p.parentElement) depth++;
      if (depth > maxDepth) maxDepth = depth;
    }

    // Links.
    for (const a of doc.body.querySelectorAll('a[href], area[href]')) {
      const href = a.getAttribute('href').trim();
      const shown = a.textContent.trim();
      const line = lineOf(href) || lineOf(shown);
      let u = null;
      try { if (/^(https?:)?\/\//i.test(href)) u = new URL(href, 'https://document.invalid/'); } catch { }
      if (u) {
        const h = host(u.hostname);
        // Text that looks like an address, but the link goes somewhere else.
        const t = /^(?:https?:\/\/)?((?:[\p{L}\p{N}-]+\.)+\p{L}{2,})(?::\d+)?(?:[/?#]\S*)?$/u.exec(shown);
        if (t && (/^(https?:\/\/|www\.)/i.test(shown) || WEB_TLDS.test(t[1]))) {
          let th = '';
          try { th = host(new URL('https://' + t[1]).hostname); } catch { }
          if (th && site(th) !== site(h))
            add(SAFETY_CHECKS[2], 'mismatch', 'risk', 'Links whose text shows a different address',
              'The link shows one web address but takes you to another — a classic phishing trick. This viewer always shows the real address before opening a link.',
              `shows “${shown}” but goes to ${u.href}`, line);
        }
        if (u.hostname.includes('xn--') || /[^\x00-\x7F]/.test(href.split(/[/?#]/)[2] || ''))
          add(SAFETY_CHECKS[3], 'idn', 'risk', 'Look-alike web addresses',
            'The address uses letters from other alphabets that look like ordinary letters (e.g. Cyrillic “а” in “pаypal.com”).',
            `${readable(href)} → really ${u.hostname}`, line);
        if (u.username || u.password)
          add(SAFETY_CHECKS[3], 'userinfo', 'risk', 'Addresses with a hidden real site after “@”',
            'In https://trusted.com@other.site the part before “@” is only a user name; the link really goes to the site after it.',
            `${href} → really ${u.hostname}`, line);
        if (RISKY_FILE.test(decodeURIComponent(u.pathname)))
          add(SAFETY_CHECKS[4], 'program', 'risk', 'Links that download programs or scripts',
            'The link points at a file that can run code on your computer (.exe, .ps1, .bat, .msi, .lnk, Office files with macros…).', href, line);
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname) || u.hostname.startsWith('['))
          add(SAFETY_CHECKS[5], 'ip', 'caution', 'Links to a numeric (IP) address',
            'Real sites rarely use a bare number as their address; it hides who runs the server.', href, line);
        if (SHORTENERS.test(h))
          add(SAFETY_CHECKS[5], 'short', 'caution', 'Shortened links',
            'A link shortener hides where the link really goes until you open it.', href, line);
        if (u.protocol === 'http:')
          add(SAFETY_CHECKS[5], 'http', 'note', 'Unencrypted (http:) links',
            'The connection is not encrypted, so the page can be read or changed on the way.', href, line);
      } else if (!href.startsWith('#') && !scheme(href) && RISKY_FILE.test(href.split(/[?#]/)[0])) {
        add(SAFETY_CHECKS[4], 'localprogram', 'caution', 'Links to programs or scripts next to the document',
          'The link points at a file that can run code. This viewer never opens it; other apps may.', href, line);
      }
      if (/^mailto:/i.test(href)) {
        const to = decodeURIComponent(href.slice(7).split('?')[0]).toLowerCase();
        if (/^\S+@\S+\.\S+$/.test(shown) && shown.toLowerCase() !== to)
          add(SAFETY_CHECKS[2], 'mismatch', 'risk', 'Links whose text shows a different address',
            'The link shows one address but goes to another.', `shows “${shown}” but writes to ${to}`, line);
      }
    }

    // Comments: invisible in every viewer, so what is in them is checked too - code, commands, tricks, AI orders.
    // XML and HTML files: read from the text itself, with each format's own end of a comment (an HTML reading of XML
    // turns <?…?>, <!ENTITY …> and CDATA into comment-like nodes). Documents: from the cleaned page.
    const comments = [];
    if (markup) {
      const COMMENTS = xmlMarkup ? /<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<!--([\s\S]*?)(-->|$)/g
                                 : /<!--(?:(-?>)|([\s\S]*?)(--!?>|$))/g;
      for (const m of source.matchAll(COMMENTS)) {
        if (m[0].startsWith('<![CDATA[')) continue;                    // text in XML, not a comment
        const body = xmlMarkup ? m[1] : m[1] !== undefined ? '' : m[2];
        // Ended differently by different programs: <!--> and <!---> (empty to a browser), --!> (ends it in a browser,
        // not in XML), a comment inside a comment, or "--" inside an XML comment.
        const trick = !xmlMarkup ? m[1] !== undefined || m[3] === '--!>' || body.includes('<!--')
                                 : /^-?>/.test(body) || body.includes('--!>') || body.includes('<!--') || body.includes('--') || body.endsWith('-');
        comments.push({ body, raw: m[0], line: lineAt(m.index), trick });
      }
    } else {
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_COMMENT);
      for (let c = walker.nextNode(); c; c = walker.nextNode())
        comments.push({ body: c.data, raw: `<!--${c.data}-->`, line: lineOf(c.data.slice(0, 40)), trick: false });
    }
    const COMMENT_CODE = /<\s*\/?\s*(?:[\w.-]+:)?(script|iframe|frame|frameset|object|embed|applet|form|meta|base|link|portal|template|handler|listener|foreignobject)\b|<[^>]*\son[a-z]+\s*=|\b(javascript|vbscript|livescript)\s*:|data\s*:\s*text\/html|<\?php\b|<%/i;
    for (const c of comments) {
      const body = c.body.trim();
      const what = clip(c.raw);
      let flagged = false;
      if (c.trick) {
        flagged = true;
        add(SAFETY_CHECKS[0], 'commenttrick', 'risk', 'Comments that end differently in different programs',
          'Written so that one program ends the comment earlier than another (<!-->, --!>, a comment inside a comment): text that looks hidden can be live markup — even code — in a browser. Not used here.', what, c.line, true);
      }
      if (/^\[if\b[^\]]*\]>|<!\[endif\]/i.test(body)) {
        flagged = true;
        add(SAFETY_CHECKS[0], 'commentif', 'caution', 'Conditional comments (Internet Explorer, Outlook)',
          'Old Internet Explorer and Outlook treat the inside of <!--[if …]> comments as part of the page, so what is hidden everywhere else is live there. Not used here.', what, c.line, true);
      }
      if (COMMENT_CODE.test(body)) {
        flagged = true;
        add(SAFETY_CHECKS[0], 'commentcode', 'risk', 'Code hidden in comments',
          'Comments are never shown or run, but the code in them is one small edit away from running — and some programs (old Internet Explorer, Outlook, template tools) read comments as part of the page. Not run here.', what, c.line, true);
      }
      for (const [re, does, level] of RISKY_COMMANDS) {
        if (!re.test(body)) continue;
        flagged = true;
        add(SAFETY_CHECKS[10], 'cmd-' + level, level,
          level === 'risk' ? 'Commands that can harm your computer' : 'Commands that download or change things — check before running',
          level === 'risk' ? 'Code examples that are typical of malware: running hidden code, turning off protection, or deleting data.'
                           : 'Code examples that run something from the internet or change Windows settings. Only run them if you trust the source.',
          `${does} (in a comment): ${what}`, c.line);
      }
      if (AI_INSTRUCTIONS.test(body)) {
        add(SAFETY_CHECKS[9], 'aihidden', 'risk', 'Hidden instructions for AI assistants',
          'Invisible text that tries to give orders to an AI tool that reads this file (prompt injection).', `<!-- ${body} -->`, c.line);
        continue;
      }
      if (flagged || body.length < 3 || /^(markdownlint|prettier|toc|end ?toc|vale|lint|cspell|textlint|omit in toc|no ?toc)\b/i.test(body)) continue;
      add(SAFETY_CHECKS[8], 'comment', 'note', 'Hidden comments',
        `${xmlMarkup ? 'XML' : 'HTML'} comments are not shown by any viewer, but AI tools and anyone reading the raw file see them.`, `<!-- ${body} -->`, c.line);
    }

    // Visible text addressed to AI tools.
    const visible = doc.body.textContent;
    const ai = AI_INSTRUCTIONS.exec(visible);
    if (ai && !found.has('aihidden'))
      add(SAFETY_CHECKS[9], 'aivisible', 'caution', 'Text addressed to AI assistants',
        'Sentences that try to give orders to an AI tool reading the file (prompt injection).', visible.slice(Math.max(0, ai.index - 40), ai.index + 120), lineOf(ai[0]));

    // Commands people are invited to copy and run.
    for (const el of doc.body.querySelectorAll('pre, code')) {
      if (el.localName === 'code' && el.closest('pre')) continue;
      if (el.closest('pre.mermaid, .katex')) continue;
      const code = el.textContent;
      for (const [re, does, level] of RISKY_COMMANDS) {
        const m = re.exec(code);
        if (!m) continue;
        const lineText = code.slice(code.lastIndexOf('\n', m.index) + 1, (code.indexOf('\n', m.index) + 1 || code.length + 1) - 1);
        add(SAFETY_CHECKS[10], 'cmd-' + level, level,
          level === 'risk' ? 'Commands that can harm your computer' : 'Commands that download or change things — check before running',
          level === 'risk' ? 'Code examples that are typical of malware: running hidden code, turning off protection, or deleting data.'
                           : 'Code examples that run something from the internet or change Windows settings. Only run them if you trust the source.',
          `${does}: ${lineText}`, lineOf(m[0].slice(0, 30)));
      }
    }

    if (maxDepth > 100)
      add(SAFETY_CHECKS[14], 'deep', 'caution', 'Very deep nesting',
        `Elements nested ${fmt(maxDepth)} levels deep can make other viewers freeze or crash.`, `${fmt(maxDepth)} levels`, null);
  }

  // Text-direction tricks: the order you see is not the order of the characters.
  const srcLines = source.split(/\r\n|\r|\n/);
  srcLines.forEach((l, i) => {
    if (TROJAN_BIDI.test(l))
      add(SAFETY_CHECKS[11], 'bidi', 'risk', 'Text-direction tricks (Trojan Source)',
        'Direction-override characters make text show in a different order than it really is — e.g. “invoice⟨RLO⟩fdp.exe” is shown as “invoiceexe.pdf”. Turn on ¶ Hidden to see them.', l, i + 1);
    TROJAN_BIDI.lastIndex = 0;
  });

  // Look-alike letters: a word mixing Latin with Cyrillic/Greek letters that look the same.
  const seenWords = new Set();
  for (const m of text.matchAll(/[\p{L}\p{M}]{2,}/gu)) {
    const w = m[0];
    if (seenWords.has(w) || !/\p{Script=Latin}/u.test(w) || !FOREIGN_LOOKALIKE.test(w)) continue;
    seenWords.add(w);
    const odd = [...w].filter(ch => FOREIGN_LOOKALIKE.test(ch))
      .map(ch => `“${ch}” ${uPlus(ch.codePointAt(0))} ${/\p{Script=Cyrillic}/u.test(ch) ? 'Cyrillic' : /\p{Script=Greek}/u.test(ch) ? 'Greek' : 'other alphabet'}`);
    add(SAFETY_CHECKS[12], 'mixed', 'caution', 'Words mixing look-alike letters from other alphabets',
      'A word that looks ordinary but contains letters from another alphabet — used to dodge searches and filters or to fake names.',
      `${w} — ${[...new Set(odd)].join(', ')}`, lineOf(w));
  }

  // Math and diagram commands that would make links or load things (switched off here).
  for (const m of text.matchAll(/\\(href|url|includegraphics|htmlClass|htmlId|htmlStyle|htmlData)\s*\{[^}\n]{0,120}\}?/g))
    add(SAFETY_CHECKS[13], 'mathcmd', 'note', 'Math commands that make links or load pictures',
      'KaTeX commands such as \\href and \\includegraphics. Switched off in this viewer.', m[0], lineAt(m.index + offset), true);
  for (const m of text.matchAll(/^(`{3,}|~{3,})\s*mermaid[^\n]*\n([\s\S]*?)^\1/gm)) {
    const block = m[2];
    const start = lineAt(m.index + offset) + 1;
    block.split('\n').forEach((l, i) => {
      if (/^\s*(click|callback)\s/i.test(l) || /%%\{\s*init/i.test(l) || /javascript:/i.test(l))
        add(SAFETY_CHECKS[13], 'diagramcmd', /javascript:/i.test(l) ? 'risk' : 'note', 'Diagram links, actions or settings',
          'Mermaid click actions, links and %%{init}%% settings. Switched off in this viewer (strict mode).', l, start + i, true);
    });
  }

  if (source.length > 5e6)
    add(SAFETY_CHECKS[14], 'size', 'note', 'Very large file', 'Big files can make other viewers slow.', `${fmt(source.length)} characters`, null);

  // XML: entities, external DTDs, XInclude and stylesheets. None of them is used here (the file is read without its
  // DOCTYPE and shown as data), but other XML programs and browsers act on them. Read from the text, never expanded.
  const xmlFile = !!path && (typeOf(path) || {}).id === 'xml';
  if (xmlFile) {
    const XML_CHECK = SAFETY_CHECKS[15];
    const notUsed = 'Not used here: the file is shown as text and every reference as written.';
    let doctype = null;
    for (const m of source.matchAll(XML_DOCTYPE_OR_ENTITY)) if (/^<!DOCTYPE/i.test(m[0])) { doctype = m; break; }
    if (doctype) {
      const d = doctype[0], at = doctype.index;
      if (/^<!DOCTYPE\s+[^\s\[>]+\s+(SYSTEM|PUBLIC)\b/i.test(d))
        add(XML_CHECK, 'xmldtd', 'risk', 'External DTD',
          'The DOCTYPE loads more declarations from a file or an address when another XML program opens this file. Not loaded here.',
          d.slice(0, d.includes('[') ? d.indexOf('[') : d.length), lineAt(at), true);
      const q = `(?:"[^"]*"|'[^']*')`;
      const decl = new RegExp(`<!ENTITY\\s+(%\\s+)?([^\\s"'>%]+)\\s+(?:(SYSTEM|PUBLIC)\\s+(${q})(?:\\s+(${q}))?|(${q}))`, 'gi');
      const values = new Map(), lines = new Map();
      for (const e of d.matchAll(decl)) {
        const [, pct, name, kind, id1, id2, value] = e;
        const line = lineAt(at + e.index);
        if (kind) {
          const target = (kind.toUpperCase() === 'PUBLIC' && id2 ? id2 : id1).slice(1, -1);
          add(XML_CHECK, 'xmlexternal', 'risk', 'External entities (XXE)',
            'Entities that read a file or fetch an address when another XML program opens this file — a known way to steal files or reach inside a network. ' + notUsed,
            `${pct ? '%' : '&'}${name}; → ${target}`, line, true);
        } else if (!pct) {
          values.set(name, value.slice(1, -1));
          lines.set(name, line);
          add(XML_CHECK, 'xmlentity', 'caution', 'Entity declarations',
            'Text that other XML programs paste in wherever &name; is used, so the file can read differently there than it looks. ' + notUsed,
            `&${name}; = ${value}`, line, true);
        }
      }
      // Entities made of other entities: how far each would grow (worked out from the declarations, never expanded).
      const sizes = new Map();
      const grow = name => {
        if (sizes.has(name)) return sizes.get(name);
        if (!values.has(name)) return 0;
        sizes.set(name, Infinity);                 // met again while growing: it refers to itself, endless
        const v = values.get(name);
        let size = v.replace(/&[^\s&;]+;/g, '').length;
        for (const r of v.matchAll(/&([^\s&;#]+);/g)) size += grow(r[1]);
        sizes.set(name, size);
        return size;
      };
      for (const name of values.keys()) {
        const size = grow(name);
        if (size > 1e6)
          add(XML_CHECK, 'xmlbomb', 'risk', 'Entity bomb (“billion laughs”)',
            'Entities that expand into each other: a few bytes grow into gigabytes (or never stop), which freezes or crashes other XML programs. Not expanded here.',
            `&${name}; grows to ${size === Infinity ? 'no end (it refers to itself)' : `about ${fmt(Math.round(size / 1e6))} million characters`}`, lines.get(name), true);
      }
    }
    if (/http:\/\/www\.w3\.org\/20\d\d\/XInclude/.test(source))
      for (const m of source.matchAll(/<(?:[\w.-]+:)?include\b[^>]*>/g))
        add(XML_CHECK, 'xmlinclude', 'risk', 'XInclude',
          'Pulls another file or address into this one when another XML program opens it — for example a system file. ' + notUsed, m[0], lineAt(m.index), true);
    for (const m of source.matchAll(/<\?xml-stylesheet\b[\s\S]*?\?>/gi)) {
      if (/type\s*=\s*["'][^"']*xsl|href\s*=\s*["'][^"']*\.xslt?\b/i.test(m[0]))
        add(XML_CHECK, 'xmlxslt', 'risk', 'XSLT stylesheets',
          'A browser opening this file runs the XSLT program it names, which changes what is shown and can pull in other files and addresses. Not loaded here.',
          m[0], lineAt(m.index), true);
      else
        add(XML_CHECK, 'xmlcss', 'caution', 'Stylesheets',
          'Loaded from a file or an address by a browser opening this file. Not loaded here.', m[0], lineAt(m.index), true);
    }
  }

  const order = { risk: 0, caution: 1, note: 2 };
  const findings = [...found.values()].sort((a, b) => order[a.level] - order[b.level]);
  const count = level => findings.filter(f => f.level === level).reduce((s, f) => s + f.count, 0);
  const counts = { risk: count('risk'), caution: count('caution'), note: count('note') };
  return { findings, counts, xml: xmlFile, level: counts.risk ? 'risk' : counts.caution ? 'caution' : 'safe' };
}

let lastSafety = null;

function safetyButton() {
  if (!lastSafety || lastSafety.source !== currentSource) lastSafety = { source: currentSource, ...checkSafety(currentSource) };
  const r = withOrigin(lastSafety);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'breakdown-btn ' + (r.level === 'risk' ? 'bad' : r.level === 'caution' ? 'warn' : 'ok');
  btn.textContent = r.level === 'risk' ? `✗ Unsafe (${fmt(r.counts.risk)})`
                  : r.level === 'caution' ? `⚠ Safety (${fmt(r.counts.caution)})` : '✓ Safe';
  btn.title = (r.level === 'risk' ? 'This file contains tricks that can harm you or other apps'
             : r.level === 'caution' ? 'This file contains things to check before you trust it'
             : 'No tricks found in this file') + ' — click for the safety report';
  btn.addEventListener('click', showSafety);
  return btn;
}

function showSafety() {
  if (!lastSafety) return;
  const r = withOrigin(lastSafety);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const status = document.getElementById('sfStatus');
  const blockedRisks = r.findings.filter(f => f.level === 'risk' && f.blocked).length;
  status.className = 'bd-status ' + (r.level === 'risk' ? 'bad' : r.level === 'caution' ? 'warn' : 'ok');
  status.textContent = r.level === 'risk'
    ? `✗ Not safe — ${plural(r.counts.risk, 'risk')}` + (r.counts.caution ? ` and ${plural(r.counts.caution, 'caution')}` : '') +
      (blockedRisks ? (isRunnableMarkup(currentPath) ? '. Nothing in it is run, loaded or expanded in this viewer, but the file is dangerous in other apps.'
                                                    : '. Active content is removed in this viewer, but the file is dangerous in other apps.') : '. Read the items below before you trust this file.')
    : r.level === 'caution'
      ? `⚠ Use caution — ${plural(r.counts.caution, 'thing')} to check before you trust this file.`
      : '✓ Safe — no tricks found.' + (r.counts.note ? ` ${plural(r.counts.note, 'note')} below, for your information.` : '');

  const finding = f => {
    const box = el('div', `sf-finding ${f.level}`);
    const h = el('h4', '', `${f.title} (${fmt(f.count)})`);
    if (f.blocked) h.append(el('span', 'sf-tag', isRunnableMarkup(currentPath) ? 'not used here' : 'removed here'));
    box.append(h, el('p', 'sf-why', f.why));
    const t = el('table', 'ins-table sf-table');
    for (const it of f.items) {
      const tr = el('tr');
      const lineCell = el('td', 'n');
      if (it.line && typeOf(currentPath)?.id === 'pdf') {
        const go = el('button', 'sf-line', 'page ' + fmt(it.line)); go.type = 'button';
        go.addEventListener('click', () => { document.getElementById('safety').close(); pdfGoTo = { path: currentPath, page: it.line }; renderPdfDocument(); });
        lineCell.append(go);
      }
      else if (it.line && isSpecialDoc(currentPath)) lineCell.append(el('span', 'sf-line', `line ${fmt(it.line)}`));   // no Markdown source to jump to
      else if (it.line) {
        const go = el('button', 'sf-line', `line ${fmt(it.line)}`);
        go.type = 'button';
        go.title = 'Show this line in the Markdown source';
        go.addEventListener('click', () => { document.getElementById('safety').close(); showSourceLine(it.line); });
        lineCell.append(go);
      }
      tr.append(lineCell);
      const td = el('td');
      td.append(el('code', '', it.what));
      tr.append(td);
      t.append(tr);
    }
    const wrap = el('div', 'ins-wrap');
    wrap.append(t);
    box.append(wrap);
    if (f.count > f.items.length) box.append(el('p', 'ins-note', `… and ${fmt(f.count - f.items.length)} more`));
    return box;
  };
  const section = (title, list) => {
    if (!list.length) return null;
    const s = el('section', 'ins-section');
    s.append(el('h3', '', title), ...list.map(finding));
    return s;
  };
  const checked = el('section', 'ins-section');
  const ul = el('ul', 'sf-checks');
  for (const c of SAFETY_CHECKS) {
    if (typeOf(currentPath)?.id === 'pdf') break;
    if (c === SAFETY_CHECKS[15] && !r.xml) continue;        // the XML check: for XML files only
    if (c === SAFETY_CHECKS[16] && !r.origin) continue;     // only when the app could check it (not dropped files)
    const fs = r.findings.filter(f => f.check === c);
    const worst = fs.find(f => f.level === 'risk') ? 'risk' : fs.find(f => f.level === 'caution') ? 'caution' : fs.length ? 'note' : 'ok';
    ul.append(el('li', worst, `${{ risk: '✗', caution: '⚠', note: 'ℹ', ok: '✓' }[worst]} ${c}`));
  }
  if (typeOf(currentPath)?.id === 'pdf') ul.append(el('li', 'ok', 'PDF actions, forms, attachments and links inspected as data'));
  checked.append(el('h3', '', 'What was checked'), ul,
    el('p', 'ins-note', typeOf(currentPath)?.id === 'pdf' ? 'Page numbers identify inspected PDF pages. No actions were activated.' : `Line numbers point into the ${isSpecialDoc(currentPath) ? 'file' : 'Markdown file'}. Nothing in the file was run or used to check it.`));

  document.getElementById('sfBody').replaceChildren(...[
    section('Risks', r.findings.filter(f => f.level === 'risk')),
    section('Check before you trust it', r.findings.filter(f => f.level === 'caution')),
    section('For your information', r.findings.filter(f => f.level === 'note')),
    checked].filter(Boolean));
  document.getElementById('sfFile').textContent = currentPath;
  const kind = typeOf(currentPath)?.id === 'pdf' ? 'pdf' : isRunnableMarkup(currentPath) ? typeOf(currentPath).id : 'md';
  document.getElementById('sfIntro').textContent = kind === 'pdf' ? 'Local PDF inspection of actions, forms, attachments and links. Nothing is activated. Results cover only the parts PDF.js could inspect.' : kind === 'xml'
    ? 'Tricks an XML file can play on you or on other programs that open it (browsers, XML editors, other apps). Here it is shown as text: nothing in it is run, loaded or expanded.'
    : kind !== 'md'
      ? 'Tricks a web page can play on you or on a browser that opens it. Here it is shown as source text: nothing in it is run or loaded.'
      : 'Tricks a Markdown file can play on you, on AI assistants that read it, or in other apps that open it (GitHub, VS Code, browsers). Scripts and other active content are already removed here before display.';
  const dlg = document.getElementById('safety');
  dlg.showModal();
  dlg.scrollTop = 0;          // start at the verdict, not at the focused Close button
}
document.getElementById('sfClose').addEventListener('click', () => document.getElementById('safety').close());

// ---------------------------------------------------------------- blocked-code alert
// Code in a document never runs here (preview only). When a file contains code, the viewer says so
// once, when the file is opened. And if the window's security policy ever has to stop something, code
// got past the sanitizer: that is shown too, as a viewer bug to report.
const CODE_FINDINGS = new Set(['active', 'handlers', 'codelink', 'scheme', 'commentcode', 'commenttrick']);
const XML_FINDINGS = new Set(['xmldtd', 'xmlexternal', 'xmlentity', 'xmlbomb', 'xmlinclude', 'xmlxslt', 'xmlcss']);

function showCodeAlert(text, items, policy, title) {
  const dlg = document.getElementById('codeAlert');
  document.getElementById('caTitle').textContent = title || (policy
    ? '⚠ The security policy stopped code from running'
    : '⚠ This file contains code — it was blocked');
  document.getElementById('caFile').textContent = currentPath || '';
  document.getElementById('caText').textContent = text;
  document.getElementById('caList').replaceChildren(...items.map(t => {
    const li = document.createElement('li');
    li.textContent = t;
    return li;
  }));
  document.getElementById('caReport').hidden = !lastSafety;
  if (!dlg.open) dlg.showModal();
}

function alertBlockedCode() {
  if (!lastSafety || lastSafety.source !== currentSource) return;      // e.g. a table: nothing was parsed as Markdown
  const found = (lastSafety?.findings || [])
    .filter(f => CODE_FINDINGS.has(f.id) || (f.id === 'diagramcmd' && f.level === 'risk'));
  if (isRunnableMarkup(currentPath)) {
    const xmlRisks = lastSafety.findings.filter(f => XML_FINDINGS.has(f.id) && f.level === 'risk');
    if (!found.length && !xmlRisks.length) return;
    const items = [...found, ...xmlRisks].map(f => `${f.title} (${fmt(f.count)})`);
    if (!xmlRisks.length)
      showCodeAlert('Nothing in it ran here: the file is shown as text only. Opened in a browser or another program, ' +
        'the code could run, so be careful where else you open this file.', items, false, '⚠ This file contains code — shown as text, nothing ran');
    else
      showCodeAlert('Nothing in it ran or was used here: the file is shown as text, its entities are not expanded and nothing is loaded. ' +
        'Opened in a browser or another XML program, these parts could ' + (found.length ? 'run code, ' : '') +
        'read files, fetch addresses or freeze the program, so be careful where else you open this file.',
        items, false, found.length ? '⚠ This file contains code and unsafe XML — shown as text, nothing ran'
                                   : '⚠ This XML file has unsafe parts — shown as text, nothing was used');
    return;
  }
  if (!found.length) return;
  showCodeAlert('Nothing in it ran here: the code was removed before the file was shown. ' +
    'In a browser or another Markdown viewer it could run, so be careful where else you open this file.',
    found.map(f => `${f.title} (${fmt(f.count)})`), false);
}

// The browser's own report when the security policy blocks something. Only code-related blocks count;
// eval inside the bundled libraries is not something a document can cause.
// (base-uri is not code: a <base> only changes where links point, and the clean-up removes it. Chromium reports it
// while the clean-up parses a document in a separate, never-shown document, so it is no sign of a gap.)
// An event handler (on…=) is only a gap when it sits on an element of this page, and the report then names that
// element. Newer engines (Edge / WebView2 155) also report the handlers in documents the viewer parses with
// DOMParser to check or show a file - never shown, nothing can run there - and those reports name no element.
const CODE_DIRECTIVES = /^(script-src|script-src-elem|script-src-attr|object-src|frame-src|child-src|worker-src|form-action)$/;
const policyBlocks = [];
document.addEventListener('securitypolicyviolation', e => {
  const directive = e.effectiveDirective || e.violatedDirective || '';
  if (!CODE_DIRECTIVES.test(directive) || /^(wasm-)?eval$/.test(e.blockedURI)) return;
  if (directive === 'script-src-attr' && !(e.target instanceof Element && e.target.isConnected)) return;
  policyBlocks.push(`${directive}: ${e.blockedURI || 'code written into the page'}` +
                    (e.sample ? ` — “${e.sample.slice(0, 60)}”` : ''));
  showCodeAlert('The window refused to run it, so nothing happened. It should already have been removed ' +
    'before display, so this is a gap in the viewer worth reporting (with the file).', policyBlocks.slice(-8), true);
});

document.getElementById('caOk').addEventListener('click', () => document.getElementById('codeAlert').close());
document.getElementById('caReport').addEventListener('click', () => {
  document.getElementById('codeAlert').close();
  showSafety();
});

// ---------------------------------------------------------------- ¶ Hidden: show invisible characters in place
const SHORT_NAMES = {
  0x0000: 'NUL', 0x0007: 'BEL', 0x0008: 'BS', 0x0009: '→', 0x000B: 'VT', 0x000C: 'FF', 0x001B: 'ESC', 0x007F: 'DEL',
  0x0085: 'NEL', 0x00A0: 'NBSP', 0x00AD: 'SHY', 0x034F: 'CGJ', 0x061C: 'ALM', 0x180E: 'MVS', 0x1680: 'OGSP',
  0x2000: 'NQSP', 0x2001: 'MQSP', 0x2002: 'ENSP', 0x2003: 'EMSP', 0x2004: '3/MSP', 0x2005: '4/MSP', 0x2006: '6/MSP',
  0x2007: 'FIGSP', 0x2008: 'PUNCSP', 0x2009: 'THSP', 0x200A: 'HSP', 0x200B: 'ZWSP', 0x200C: 'ZWNJ', 0x200D: 'ZWJ',
  0x200E: 'LRM', 0x200F: 'RLM', 0x2028: 'LSEP', 0x2029: 'PSEP', 0x202A: 'LRE', 0x202B: 'RLE', 0x202C: 'PDF',
  0x202D: 'LRO', 0x202E: 'RLO', 0x202F: 'NNBSP', 0x205F: 'MMSP', 0x2060: 'WJ', 0x2061: 'FA', 0x2062: 'IT',
  0x2063: 'IS', 0x2064: 'IP', 0x2066: 'LRI', 0x2067: 'RLI', 0x2068: 'FSI', 0x2069: 'PDI', 0x3000: 'IDSP',
  0xFFFC: 'OBJ', 0x2800: 'BRBL', 0x3164: 'HF', 0xFFA0: 'HWHF', 0x115F: 'HCF', 0x1160: 'HJF',
  0xFFF9: 'IAA', 0xFFFA: 'IAS', 0xFFFB: 'IAT', 0xE0001: 'LANG',
  0xFEFF: 'BOM', 0xFFFD: '�?'
};
const MORE_SHORT = { 0x206A: 'ISS', 0x206B: 'ASS', 0x206C: 'IAFS', 0x206D: 'AAFS', 0x206E: 'NADS', 0x206F: 'NODS',
  0x180B: 'FVS1', 0x180C: 'FVS2', 0x180D: 'FVS3', 0x180F: 'FVS4', 0xE007F: 'TAG-END' };
const shortName = cp => SHORT_NAMES[cp] || MORE_SHORT[cp] ||
  (cp >= 0xFE00 && cp <= 0xFE0F ? `VS${cp - 0xFE00 + 1}` : cp >= 0xE0100 && cp <= 0xE01EF ? `VS${cp - 0xE0100 + 17}` :
   // Tag characters mirror ASCII invisibly — show the hidden letter they carry.
   cp >= 0xE0020 && cp <= 0xE007E ? `TAG:${String.fromCharCode(cp - 0xE0000)}` : uPlus(cp));
// Shown in place of the character: it's invisible (or reorders text) anyway. Others keep the character and get a label.
const REPLACE_KINDS = new Set(['zero', 'bidi', 'control', 'separator', 'nonchar', 'placeholder', 'unassigned']);

let hiddenMarked = 0;
function markHiddenChars(root) {
  hiddenMarked = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: n => n.parentElement.closest('.katex, svg, .hc') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
  });
  const nodes = [];
  for (let n; (n = walker.nextNode());) nodes.push(n);
  for (const node of nodes) {
    const chars = [...node.data];
    if (!chars.some(c => charKind(c.codePointAt(0)))) continue;
    const frag = document.createDocumentFragment();
    let run = '';
    chars.forEach((ch, i) => {
      const cp = ch.codePointAt(0), kind = charKind(cp);
      if (!kind || partOfEmoji(chars, i)) { run += ch; return; }
      if (run) { frag.append(run); run = ''; }
      const wrap = document.createElement('span');
      wrap.className = `hc hc-${kind}` + (REPLACE_KINDS.has(kind) ? ' hc-hide' : ' hc-soft');
      wrap.title = `${uPlus(cp)} ${charName(cp)} — ${CHAR_KINDS[kind].label}`;
      const orig = document.createElement('span');
      orig.className = 'hc-orig';
      orig.textContent = ch;
      const badge = document.createElement('span');
      badge.className = 'hc-badge';
      badge.setAttribute('aria-hidden', 'true');
      badge.textContent = shortName(cp);
      // Text-direction controls: show the label where the control sits, before or after the character.
      wrap.append(badge, orig);
      frag.append(wrap);
      hiddenMarked++;
    });
    if (run) frag.append(run);
    node.replaceWith(frag);
  }
  updateHiddenButton();
}

const hiddenBtn = document.getElementById('hiddenBtn');
function updateHiddenButton() {
  const on = loadPrefLive('hiddenchars') === 'on';
  hiddenBtn.classList.toggle('on', on);
  hiddenBtn.textContent = on ? `¶ Hidden: ${fmt(hiddenMarked)}` : '¶ Hidden';
  hiddenBtn.title = (on ? 'Hide the labels' : 'Show invisible characters in the document') +
    ` — ${fmt(hiddenMarked)} found in the rendered text (Ctrl+Shift+H)`;
}
function toggleHidden() {
  const next = loadPrefLive('hiddenchars') === 'on' ? 'off' : 'on';
  setRootPref('hiddenchars', next);
  savePref('hiddenchars', next);
  updateHiddenButton();
}
hiddenBtn.addEventListener('click', toggleHidden);

// ---------------------------------------------------------------- 🔎 Find in document
// Matches are drawn with the browser's highlight layer (CSS Custom Highlight API), so the
// document itself is never changed — counts, the breakdown and ¶ Hidden are unaffected.
const findBar = document.getElementById('findBar');
const findInput = document.getElementById('findInput');
const findCount = document.getElementById('findCount');
const findBtn = document.getElementById('findBtn');
const folderFindBtn = document.getElementById('folderFindBtn');
const folderSimilarityBtn = document.getElementById('folderSimilarityBtn');
const folderSearchDetailsBtn = document.getElementById('folderSearchDetailsBtn');
const folderFindResults = document.getElementById('folderFindResults');
const findOpts = { case: document.getElementById('findCase'), word: document.getElementById('findWord'), regex: document.getElementById('findRegex') };
const canHighlight = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function';
const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, td, th, pre, blockquote, dt, dd, figcaption, summary, div, table, tr';
let findMatches = [];      // Range objects
let findIndex = -1;
let folderFindMode = false;
let folderSimilarityMode = false;
let folderSearchDetailsOpen = false;
let folderFindRun = 0;
const FOLDER_SEARCH_QUERY_MAX = 10000;

// The searchable text: visible text nodes in reading order, with a line break between blocks
// so a match never runs from one paragraph, list item or table cell into the next.
function searchIndex() {
  const walker = document.createTreeWalker(output, NodeFilter.SHOW_TEXT, {
    acceptNode: n => {
      const el = n.parentElement;
      if (!n.data || el.closest('.katex, .hc-badge, script, style')) return NodeFilter.FILTER_REJECT;
      if (el.checkVisibility && !el.checkVisibility()) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  const parts = [];
  let text = '', lastBlock = null;
  for (let n; (n = walker.nextNode());) {
    const block = n.parentElement.closest(BLOCKS);
    if (lastBlock && block !== lastBlock) text += '\n';
    lastBlock = block;
    parts.push({ node: n, start: text.length });
    text += n.data;
  }
  return { text, parts };
}

function locate(parts, pos, isEnd) {
  // Last part starting at or before pos (for an end position, strictly before when on a boundary).
  let lo = 0, hi = parts.length - 1, found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (parts[mid].start < pos || (!isEnd && parts[mid].start === pos)) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  const p = parts[found];
  return { node: p.node, offset: Math.min(pos - p.start, p.node.data.length) };
}

function buildPattern(q) {
  let src = findOpts.regex.checked ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (findOpts.word.checked) src = `(?<![\\p{L}\\p{N}_])(?:${src})(?![\\p{L}\\p{N}_])`;
  return new RegExp(src, 'gu' + (findOpts.case.checked ? '' : 'i'));
}

function runFind(keepPosition) {
  if (folderFindMode) { searchFolderFiles(); return; }
  const q = findInput.value;
  findMatches = [];
  findInput.classList.remove('invalid');
  if (!q || !currentPath) { renderFind(-1); return; }
  let re;
  try { re = buildPattern(q); }
  catch { findInput.classList.add('invalid'); findCount.textContent = 'Invalid pattern'; findCount.className = 'none'; clearFindHighlights(); return; }
  const { text, parts } = searchIndex();
  if (!parts.length) { renderFind(-1); return; }
  for (const m of text.matchAll(re)) {
    if (!m[0].length || m[0].includes('\n')) continue;
    const a = locate(parts, m.index, false), b = locate(parts, m.index + m[0].length, true);
    const range = document.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    findMatches.push(range);
    if (findMatches.length >= 5000) break;
  }
  // Start at the first match below the top of the view (like a browser's find).
  let start = 0;
  if (!keepPosition) {
    const top = content.getBoundingClientRect().top;
    start = Math.max(0, findMatches.findIndex(r => r.getBoundingClientRect().bottom >= top));
  } else start = Math.min(Math.max(findIndex, 0), findMatches.length - 1);
  renderFind(findMatches.length ? start : -1, !keepPosition);
}

function setFolderFindMode(on) {
  folderFindMode = !!on;
  if (!folderFindMode) folderSearchDetailsOpen = false;
  folderFindBtn.classList.toggle('on', folderFindMode);
  folderFindBtn.setAttribute('aria-pressed', String(folderFindMode));
  folderFindResults.hidden = !folderFindMode || !folderSearchDetailsOpen;
  folderSearchDetailsBtn.disabled = !folderFindMode;
  folderSearchDetailsBtn.classList.toggle('on', folderSearchDetailsOpen);
  folderSearchDetailsBtn.setAttribute('aria-expanded', String(folderSearchDetailsOpen));
  folderSearchDetailsBtn.textContent = `${folderSearchDetailsOpen ? '⌃' : '⌄'} Search details`;
  folderSimilarityBtn.disabled = !folderFindMode;
  folderSimilarityBtn.classList.toggle('on', folderSimilarityMode);
  folderSimilarityBtn.setAttribute('aria-pressed', String(folderSimilarityMode));
  folderFindResults.setAttribute('aria-busy', 'false');
  findOpts.regex.disabled = folderFindMode;
  findOpts.regex.title = folderFindMode ? 'Regular expressions are unavailable in folder search; the query is treated as text' : 'Regular expression';
  document.getElementById('findPrev').disabled = folderFindMode;
  document.getElementById('findNext').disabled = folderFindMode;
  document.getElementById('replaceToggle').disabled = folderFindMode;
  clearFindHighlights();
  findMatches = [];
  folderFindRun++;
}

// Approximate search compares query words against nearby text windows. It is deliberately
// opt-in: short queries are too ambiguous to produce useful similarity scores.
function bestFolderSimilarity(query, text, minWords = 4) {
  const tokenize = value => [...value.matchAll(/[\p{L}\p{N}_]+/gu)];
  const queryTokens = tokenize(query);
  const queryWords = new Set(queryTokens.map(match => match[0].toLocaleLowerCase()));
  if (queryWords.size < minWords) return null;
  let best = null;
  const tokens = tokenize(text);
  const windowSize = Math.max(queryTokens.length, queryWords.size);
  const stride = Math.max(1, Math.floor(windowSize / 5));
  for (let start = 0; start < tokens.length; start += stride) {
    const end = Math.min(tokens.length, start + windowSize);
    const words = new Set(tokens.slice(start, end).map(match => match[0].toLocaleLowerCase()));
    let overlap = 0;
    for (const word of queryWords) if (words.has(word)) overlap++;
    const score = Math.round(200 * overlap / (queryWords.size + words.size));
    if (!best || score > best.score) {
      const startAt = tokens[start].index;
      const endAt = tokens[end - 1].index + tokens[end - 1][0].length;
      best = { score, index: startAt, end: endAt, snippet: text.slice(startAt, endAt).replace(/\s+/g, ' ').trim() };
    }
    if (end === tokens.length) break;
  }
  return best;
}

function highlightSimilarPassage(query, reportedScore) {
  const { text, parts } = searchIndex();
  if (!parts.length) return false;
  // This is a display fallback after a folder result has already been confirmed. Allow short
  // queries here so comment-prefix normalization or rendered markup cannot lose the highlight.
  const best = bestFolderSimilarity(query, text, 1);
  if (!best || best.score < 25) return false;
  const start = locate(parts, best.index, false);
  const end = locate(parts, best.end, true);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  findMatches = [range];
  renderFind(0);
  findCount.textContent = `Closest passage · ${fmt(reportedScore ?? best.score)}% similar`;
  scrollToRange(range);
  return true;
}

function highlightFolderMatchesInOpenDocument(query) {
  if (typeOf(currentPath)?.id === 'pdf') return false;      // drawn as a picture: it has its own Find
  const { text, parts } = searchIndex();
  if (!parts.length) return false;
  const normalizedQuery = query.trim().replace(/\s+/g, ' ');
  if (!normalizedQuery) return false;
  const isCode = typeOf(currentPath)?.id === 'code';
  const queries = [normalizedQuery];
  if (isCode) {
    const withoutCommentMarkers = normalizedQuery.replace(/(^|\s)\/\/(?=\s|$)/g, '$1').replace(/\s+/g, ' ').trim();
    if (withoutCommentMarkers && withoutCommentMarkers !== normalizedQuery) queries.push(withoutCommentMarkers);
  }
  const escapeLiteral = value => value.split(' ').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  let ranges = [];
  for (const candidate of queries) {
    try {
      const literal = escapeLiteral(candidate);
      const source = findOpts.word.checked
        ? `(?<![\\p{L}\\p{N}_])(?:${literal})(?![\\p{L}\\p{N}_])`
        : literal;
      const pattern = new RegExp(source, 'gu' + (findOpts.case.checked ? '' : 'i'));
      for (const match of text.matchAll(pattern)) {
        if (!match[0]) continue;
        const start = locate(parts, match.index, false);
        const end = locate(parts, match.index + match[0].length, true);
        const range = document.createRange();
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset);
        ranges.push(range);
        if (ranges.length >= 5000) break;
      }
    } catch { /* A folder query is literal; an unbuildable highlight should not interrupt opening the file. */ }
    if (ranges.length) break;
  }
  if (ranges.length) {
    findMatches = ranges;
    findIndex = 0;
    clearFindHighlights();
    if (canHighlight) {
      CSS.highlights.set('find', new Highlight(...ranges.slice(1)));
      CSS.highlights.set('find-current', new Highlight(ranges[0]));
    } else {
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(ranges[0]);
    }
    scrollToRange(ranges[0]);
    return true;
  }
  return highlightSimilarPassage(queries[queries.length - 1]);
}

// Stream app files and reject oversized inputs before buffering them. The file path still goes through
// the app's scoped /fs/ endpoint, which applies the same folder boundary and Defender checks as Open.
async function readFolderBytes(path, maxBytes) {
  if (source !== 'app') {
    try {
      const entry = fileMap.get(key(path));
      if (!entry || entry.file.size > maxBytes) return null;
      return new Uint8Array(await entry.file.arrayBuffer());
    } catch { return null; }
  }
  try {
    const response = await fetch(fsURL(path), { cache: 'no-store' });
    if (!response.ok || Number(response.headers.get('Content-Length')) > maxBytes || !response.body) return null;
    const reader = response.body.getReader(), chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch { return null; }
}
async function readFolderSearchText(path, maxBytes = 2 * 1024 * 1024) {
  if (/\.(pdf|xlsx|eml)$/i.test(path)) return null;
  const bytes = await readFolderBytes(path, maxBytes);
  try { return bytes && decodeBytes(bytes.buffer).text; } catch { return null; }
}

async function searchFolderFiles() {
  const query = findInput.value;
  const queryKey = JSON.stringify([query, findOpts.case.checked, findOpts.word.checked, folderSimilarityMode]);
  if (query && folderSearchComplete && folderSearchQueryKey === queryKey) {
    if (folderFindMode && currentPath && folderSearchPaths.has(key(currentPath)))
      highlightFolderMatchesInOpenDocument(query);
    return;
  }
  const run = ++folderFindRun;
  folderSearchPaths.clear();
  folderSearchOnly = false;
  folderSearchComplete = false;
  folderSearchQueryKey = null;
  buildList();
  folderFindResults.replaceChildren();
  folderFindResults.setAttribute('aria-busy', 'false');
  const normalizedQuery = query.trim().replace(/\s+/g, ' ');
  if (!query) { folderFindResults.setAttribute('aria-busy', 'false'); findCount.textContent = ''; findCount.className = ''; return; }
  if (query.length > FOLDER_SEARCH_QUERY_MAX) { findInput.classList.add('invalid'); findCount.textContent = `Search is too long (limit: ${fmt(FOLDER_SEARCH_QUERY_MAX)} characters)`; findCount.className = 'none'; return; }
  if (!normalizedQuery) { findCount.textContent = ''; findCount.className = ''; return; }
  let pattern;
  const escapeLiteral = value => value.split(' ').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  try {
    const escaped = escapeLiteral(normalizedQuery);
    pattern = new RegExp(findOpts.word.checked ? `(?<![\\p{L}\\p{N}_])(?:${escaped})(?![\\p{L}\\p{N}_])` : escaped,
      'gu' + (findOpts.case.checked ? '' : 'i'));
  } catch { findInput.classList.add('invalid'); findCount.textContent = 'Invalid search'; findCount.className = 'none'; return; }
  findInput.classList.remove('invalid');
  folderSearchQueryKey = queryKey;
  const candidates = mdPaths.filter(path => typeOf(path) && !['xlsx', 'media'].includes(typeOf(path).id) && !SKIP_DIRS.test(path));
  const found = [];
  folderFindResults.setAttribute('aria-busy', 'true');
  const skipped = [];
  let totalMatches = 0, countTruncated = false;
  findCount.className = '';
  for (let i = 0; i < candidates.length; i++) {
    if (run !== folderFindRun || !folderFindMode) return;
    const path = candidates[i];
    findCount.textContent = `Searching ${i + 1}/${candidates.length}`;
    const read = await readFolderContents(path, () => run === folderFindRun && folderFindMode);
    if (run !== folderFindRun || !folderFindMode) return;
    if (read.reason) { skipped.push({ path, reason: read.reason }); continue; }
    if (read.partial) skipped.push({ path, reason: 'Only the first ' + FOLDER_PDF_MAX_PAGES + ' pages were searched' });
    const text = read.text;
    let searchText = text;
    let matchPattern = pattern;
    matchPattern.lastIndex = 0;
    let match = matchPattern.exec(searchText);
    // A copied source-code passage may contain line-leading // markers that the input collapses between lines.
    // If the direct search misses, retry without those comment prefixes while preserving line breaks.
    if (!match && typeOf(path)?.id === 'code') {
      const commentQuery = normalizedQuery.replace(/(^|\s)\/\/(?=\s|$)/g, '$1').replace(/\s+/g, ' ').trim();
      if (commentQuery && commentQuery !== normalizedQuery) {
        searchText = text.replace(/^[\t ]*\/\/[\t ]?/gm, '');
        const commentPattern = new RegExp(findOpts.word.checked
          ? `(?<![\\p{L}\\p{N}_])(?:${escapeLiteral(commentQuery)})(?![\\p{L}\\p{N}_])`
          : escapeLiteral(commentQuery), 'gu' + (findOpts.case.checked ? '' : 'i'));
        match = commentPattern.exec(searchText);
        if (match) matchPattern = commentPattern;
      }
    }
    if (!match) {
      if (folderSimilarityMode) {
        const similarityText = typeOf(path)?.id === 'code'
          ? text.replace(/^[\t ]*\/\/[\t ]?/gm, '')
          : text;
        const normalizedSimilarityQuery = typeOf(path)?.id === 'code'
          ? normalizedQuery.replace(/(^|\s)\/\/(?=\s|$)/g, '$1').replace(/\s+/g, ' ').trim()
          : normalizedQuery;
        const similarity = bestFolderSimilarity(normalizedSimilarityQuery, similarityText);
        if (similarity && similarity.score >= 60) {
          const line = similarityText.slice(0, similarity.index).split(/\r\n|\r|\n/).length;
          const rawLine = text.split(/\r\n|\r|\n/)[line - 1]?.trim() || similarity.snippet;
          const snippet = rawLine.length > 240 ? `${rawLine.slice(0, 110)}…${rawLine.slice(-110)}` : rawLine;
          found.push({ path, line, unit: read.unit, count: 0, capped: false, snippet: read.unit === 'page' ? textAround(similarityText, similarity.index) : snippet, similarity: similarity.score, approximate: true });
          totalMatches++;
        }
      }
      continue;
    }
    const first = match.index;
    let count = 1;
    while (count < 10000 && matchPattern.exec(searchText)) count++;
    const capped = count === 10000 && matchPattern.exec(searchText) !== null;
    countTruncated ||= capped;
    totalMatches += count;
    const line = searchText.slice(0, first).split(/\r\n|\r|\n/).length;
    const rawLine = text.split(/\r\n|\r|\n/)[line - 1]?.trim() || '';
    const snippet = rawLine.length > 240 ? `${rawLine.slice(0, 110)}…${rawLine.slice(-110)}` : rawLine;
    found.push({ path, line, unit: read.unit, count, capped, snippet: read.unit === 'page' ? textAround(searchText, first) : snippet, similarity: folderSimilarityMode ? 100 : null });
  }
  if (run !== folderFindRun || !folderFindMode) return;
  folderFindResults.setAttribute('aria-busy', 'false');
  folderSearchComplete = true;
  found.forEach(item => folderSearchPaths.add(key(item.path)));
  folderSearchOnly = true;
  buildList();
  if (folderSimilarityMode) found.sort((a, b) => b.similarity - a.similarity);
  findCount.textContent = folderSimilarityMode
    ? `${fmt(found.length)} similar results${skipped.length ? ` · ${fmt(skipped.length)} not fully searched` : ''}`
    : `${fmt(totalMatches)}${countTruncated ? '+' : ''} matches in ${fmt(found.length)} files${skipped.length ? ` · ${fmt(skipped.length)} not fully searched` : ''}`;
  if (!found.length) {
    const empty = document.createElement('div');
    empty.className = 'folder-find-result';
    empty.textContent = `${folderSimilarityMode ? 'No similar results (minimum 60%; query needs at least 4 distinct words)' : 'No matches'}`;
    folderFindResults.append(empty);
    if (skipped.length) folderFindResults.append(uncheckedList(skipped, 'Not fully searched'));
    return;
  }
  for (const item of found) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'folder-find-result';
    const pathLabel = document.createElement('span');
    pathLabel.className = 'folder-find-path';
    pathLabel.textContent = `${item.path} · ${item.similarity !== null && item.similarity !== undefined ? `${item.similarity}% similar` : `${fmt(item.count)}${item.capped ? '+' : ''} ${item.count === 1 ? 'match' : 'matches'}`} · ${item.unit} ${fmt(item.line)}`;
    const snippet = document.createElement('span');
    snippet.className = 'folder-find-snippet';
    snippet.textContent = item.snippet;
    button.append(pathLabel, snippet);
    button.addEventListener('click', async () => {
      if (item.unit === 'page') {              // a PDF opens on the page with the match, ready for its own Find
        pdfGoTo = { path: item.path, page: item.line, query: findInput.value.trim() };
        closeFind();
        await openDoc(item.path);
        return;
      }
      setFolderFindMode(false);
      if (await openDoc(item.path)) {
        findInput.focus();
        runFind(false);
        if (!findMatches.length) highlightSimilarPassage(findInput.value, item.similarity);
      }
    });
    folderFindResults.append(button);
  }
  if (skipped.length) folderFindResults.append(uncheckedList(skipped, 'Not fully searched'));
  if (currentPath && folderSearchPaths.has(key(currentPath)))
    highlightFolderMatchesInOpenDocument(findInput.value);
}

function clearFindHighlights() {
  if (canHighlight) { CSS.highlights.delete('find'); CSS.highlights.delete('find-current'); }
}

function renderFind(index, scroll = true) {
  findIndex = index;
  clearFindHighlights();
  if (replaceMode) updateSourceMatches();
  if (!findInput.value) { findCount.textContent = ''; findCount.className = ''; return; }
  if (replaceMode) {
    // Replace works on the Markdown source: the counter follows source matches; the page still shows highlights.
    if (canHighlight && findMatches.length) CSS.highlights.set('find', new Highlight(...findMatches));
    if (scroll && srcMatches.length === findMatches.length && findMatches[srcIndex]) scrollToRange(findMatches[srcIndex]);
    return;
  }
  if (!findMatches.length) { findCount.textContent = 'No results'; findCount.className = 'none'; return; }
  findCount.className = '';
  findCount.textContent = `${fmt(index + 1)} of ${fmt(findMatches.length)}${findMatches.length >= 5000 ? '+' : ''}`;
  const current = findMatches[index];
  if (canHighlight) {
    CSS.highlights.set('find', new Highlight(...findMatches.filter(r => r !== current)));
    CSS.highlights.set('find-current', new Highlight(current));
  }
  if (scroll) {
    scrollToRange(current);
    if (!canHighlight) { const sel = getSelection(); sel.removeAllRanges(); sel.addRange(current); }
  }
}

function scrollToRange(range) {
  const r = range.getBoundingClientRect(), c = content.getBoundingClientRect();
  if (r.top < c.top + 60 || r.bottom > c.bottom - 20) content.scrollTop += r.top - c.top - c.height / 3;
}

function stepFind(dir) {
  if (folderFindMode) return;
  if (replaceMode) {
    if (!srcMatches.length) return;
    srcIndex = (srcIndex + dir + srcMatches.length) % srcMatches.length;
    showSourceMatch();
    if (srcMatches.length === findMatches.length && findMatches[srcIndex]) {
      if (canHighlight) CSS.highlights.set('find-current', new Highlight(findMatches[srcIndex]));
      scrollToRange(findMatches[srcIndex]);
    }
    return;
  }
  if (!findMatches.length) { runFind(false); return; }
  renderFind((findIndex + dir + findMatches.length) % findMatches.length);
}

function openFind() {
  if (!currentPath) return;
  findBar.hidden = false;
  findBtn.classList.add('on');
  // Start with the selected text, if any (like Ctrl+F in an editor).
  const sel = String(getSelection()).trim();
  if (sel && !sel.includes('\n') && sel.length < 200) findInput.value = sel;
  findInput.focus();
  findInput.select();
  runFind(false);
}

function closeFind() {
  if (folderFindMode) setFolderFindMode(false);
  findBar.hidden = true;
  findBtn.classList.remove('on');
  findMatches = [];
  clearFindHighlights();
}

let findTimer = 0;
findInput.addEventListener('input', () => { clearTimeout(findTimer); findTimer = setTimeout(() => runFind(false), 120); });
findInput.addEventListener('keydown', ev => {
  if (ev.key === 'Enter') { ev.preventDefault(); stepFind(ev.shiftKey ? -1 : 1); }
  else if (ev.key === 'Escape') { ev.preventDefault(); closeFind(); }
});
Object.values(findOpts).forEach(cb => cb.addEventListener('change', () => { runFind(false); findInput.focus(); }));
document.getElementById('findNext').addEventListener('click', () => stepFind(1));
document.getElementById('findPrev').addEventListener('click', () => stepFind(-1));
document.getElementById('findClose').addEventListener('click', closeFind);
findBtn.addEventListener('click', () => (findBar.hidden ? openFind() : closeFind()));
folderFindBtn.addEventListener('click', () => {
  if (folderFindMode) { setFolderFindMode(false); runFind(false); }
  else {
    setFolderFindMode(true);
    if (replaceMode) setReplaceMode(false);
    folderSearchOnly = true;
    buildList();
    runFind(false);
  }
});
folderSimilarityBtn.addEventListener('click', () => {
  if (!folderFindMode) return;
  folderSimilarityMode = !folderSimilarityMode;
  folderSimilarityBtn.classList.toggle('on', folderSimilarityMode);
  folderSimilarityBtn.setAttribute('aria-pressed', String(folderSimilarityMode));
  runFind(false);
});
folderSearchDetailsBtn.addEventListener('click', () => {
  if (!folderFindMode) return;
  folderSearchDetailsOpen = !folderSearchDetailsOpen;
  folderFindResults.hidden = !folderSearchDetailsOpen;
  folderSearchDetailsBtn.classList.toggle('on', folderSearchDetailsOpen);
  folderSearchDetailsBtn.setAttribute('aria-expanded', String(folderSearchDetailsOpen));
  folderSearchDetailsBtn.textContent = `${folderSearchDetailsOpen ? '⌃' : '⌄'} Search details`;
});
document.getElementById('folderAllFiles').addEventListener('click', () => {
  folderSearchOnly = false;
  buildList();
});
document.getElementById('folderResultsOnly').addEventListener('click', () => {
  folderSearchOnly = true;
  buildList();
});

// ---------------------------------------------------------------- ⇄ Find & replace (edits the Markdown source)
// The page is a rendering, so replacements are made in the Markdown text and the page is redrawn.
// Nothing is written to disk until Save…, which goes through the Save As dialog.
let replaceMode = false;
let originalSource = null;            // the text as last read or saved
const undoStack = [];
let srcMatches = [];                  // { index, text } in currentSource
let srcIndex = -1;
const isEdited = () => originalSource !== null && currentSource !== originalSource;

const replaceRow = document.getElementById('replaceRow');
const replaceInput = document.getElementById('replaceInput');
const replaceToggle = document.getElementById('replaceToggle');
const replaceContext = document.getElementById('replaceContext');

function resetEdits() {
  originalSource = currentSource;
  undoStack.length = 0;
  srcIndex = -1;
  updateReplaceUi();
}

function sourcePattern() {
  try { return buildPattern(findInput.value); } catch { return null; }
}

function updateSourceMatches() {
  const q = findInput.value, re = q && currentPath ? sourcePattern() : null;
  srcMatches = [];
  if (re) for (const m of currentSource.matchAll(re)) if (m[0].length) srcMatches.push({ index: m.index, text: m[0] });
  if (srcIndex < 0 || srcIndex >= srcMatches.length) srcIndex = srcMatches.length ? 0 : -1;
  showSourceMatch();
}

function showSourceMatch() {
  if (!findInput.value) { findCount.textContent = ''; findCount.className = ''; replaceContext.textContent = ''; updateReplaceUi(); return; }
  if (!sourcePattern()) { findCount.textContent = 'Invalid pattern'; findCount.className = 'none'; replaceContext.textContent = ''; updateReplaceUi(); return; }
  if (!srcMatches.length) {
    findCount.textContent = 'No results in source'; findCount.className = 'none';
    replaceContext.textContent = '';
  } else {
    findCount.className = '';
    findCount.textContent = `${fmt(srcIndex + 1)} of ${fmt(srcMatches.length)} in source`;
    // Show the source line around the match: "Line 42: …text [match] text…"
    const m = srcMatches[srcIndex];
    const lineStart = currentSource.lastIndexOf('\n', m.index - 1) + 1;
    let lineEnd = currentSource.indexOf('\n', m.index); if (lineEnd < 0) lineEnd = currentSource.length;
    const lineNo = currentSource.slice(0, m.index).split('\n').length;
    const from = Math.max(lineStart, m.index - 50), to = Math.min(lineEnd, m.index + m.text.length + 50);
    const codeEl = document.createElement('code');
    const mark = document.createElement('mark');
    mark.textContent = m.text;
    codeEl.append((from > lineStart ? '…' : '') + currentSource.slice(from, m.index), mark,
      currentSource.slice(m.index + m.text.length, to).replace(/\r$/, '') + (to < lineEnd ? '…' : ''));
    replaceContext.replaceChildren(`Line ${fmt(lineNo)}: `, codeEl);
  }
  updateReplaceUi();
}

function updateReplaceUi() {
  const has = srcMatches.length > 0;
  document.getElementById('replaceOne').disabled = !has;
  document.getElementById('replaceAll').disabled = !has;
  document.getElementById('replaceUndo').disabled = !undoStack.length;
  const save = document.getElementById('replaceSave');
  save.disabled = !isEdited();
  save.textContent = isEdited() ? `💾 Save… (${fmt(undoStack.length)} change${undoStack.length === 1 ? '' : 's'})` : '💾 Save…';
  const sourceSave = document.getElementById('srcSaveBtn');
  if (sourceSave) sourceSave.disabled = srcEditMode || !isEdited();
  const sourceUndo = document.getElementById('srcUndoBtn');
  if (sourceUndo) sourceUndo.disabled = srcEditMode || !undoStack.length;
}

// The text that replaces one match: literal, or with $1, $2… when "Regular expression" is on.
function replacementFor(matchText) {
  const repl = replaceInput.value;
  if (!findOpts.regex.checked) return repl;
  const re = sourcePattern();
  const single = new RegExp(`^(?:${re.source})$`, re.flags.replace('g', ''));
  return matchText.replace(single, repl);
}

function applyEdit(newSource, message) {
  undoStack.push(currentSource);
  currentSource = newSource;
  renderDoc({ keepScroll: true });
  if (message) showToast(message);
}

function replaceOne() {
  if (!srcMatches.length) return;
  const m = srcMatches[srcIndex];
  const rep = replacementFor(m.text);
  const at = m.index + rep.length;
  applyEdit(currentSource.slice(0, m.index) + rep + currentSource.slice(m.index + m.text.length));
  // Continue with the next match after the replaced text.
  updateSourceMatches();
  const next = srcMatches.findIndex(x => x.index >= at);
  srcIndex = next >= 0 ? next : (srcMatches.length ? 0 : -1);
  showSourceMatch();
}

function replaceAll() {
  const re = sourcePattern();
  if (!re || !srcMatches.length) return;
  const n = srcMatches.length;
  const repl = replaceInput.value;
  const result = findOpts.regex.checked ? currentSource.replace(re, repl) : currentSource.replace(re, () => repl);
  applyEdit(result, `Replaced ${fmt(n)} match${n === 1 ? '' : 'es'} in the Markdown source. Use 💾 Save… to keep the changes.`);
  srcIndex = -1;
  updateSourceMatches();
}

function undoEdit() {
  if (!undoStack.length) return;
  currentSource = undoStack.pop();
  renderDoc({ keepScroll: true });
  updateSourceMatches();
  showToast('Undid the last replacement.');
}

// Saves the edited Markdown as UTF-8 through the Save As dialog (choose the original file to overwrite it).
async function saveEdited() {
  if (!isEdited()) return;
  const name = currentPath.split('/').pop();
  const blob = new Blob([currentSource], { type: 'text/markdown;charset=utf-8' });
  const done = shown => {
    originalSource = currentSource;
    undoStack.length = 0;
    renderDoc({ keepScroll: true });
    updateReplaceUi();
    showToast(shown);
  };
  if (window.showSaveFilePicker) {
    let handle = null;
    try { handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown'] } }] }); }
    catch (e) {                     // cancelled → nothing to do; failed → say so (never download silently)
      if (e.name !== 'AbortError') showToast('The Save As window could not open — close any other Save As window and try again.');
      return;
    }
    try { const w = await handle.createWritable(); await w.write(blob); await w.close(); }
    catch (e) { showToast(`Saving failed: ${e.message}`); return; }
    done(`Saved “${handle.name}” (UTF-8).` + (currentInfo && !/UTF-8|ASCII/.test(currentInfo.name) ? ` The original was ${currentInfo.name}.` : ''));
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  done(`Downloaded “${name}” (UTF-8) to your Downloads folder.`);
}

function setReplaceMode(on) {
  replaceMode = on;
  replaceRow.hidden = !on;
  replaceToggle.classList.toggle('on', on);
  replaceToggle.setAttribute('aria-expanded', String(on));
  srcIndex = -1;
  runFind(false);
  if (!on) replaceContext.textContent = '';
}

replaceToggle.addEventListener('click', () => { setReplaceMode(!replaceMode); (replaceMode ? replaceInput : findInput).focus(); });
document.getElementById('replaceOne').addEventListener('click', replaceOne);
document.getElementById('replaceAll').addEventListener('click', replaceAll);
document.getElementById('replaceUndo').addEventListener('click', undoEdit);
document.getElementById('replaceSave').addEventListener('click', saveEdited);
replaceInput.addEventListener('keydown', ev => {
  if (ev.key === 'Enter') { ev.preventDefault(); if (ev.ctrlKey) replaceAll(); else replaceOne(); }
  else if (ev.key === 'Escape') { ev.preventDefault(); closeFind(); }
});
window.addEventListener('beforeunload', ev => { if (isEdited() || (srcEditMode && srcEditor.value !== currentSource)) { ev.preventDefault(); ev.returnValue = ''; } });

// ---------------------------------------------------------------- 📋 Copy clean
// Removes invisible characters that can hide or change text; unusual spaces become normal
// spaces and Unicode separators become line breaks. Tabs, emoji pieces and visible marks stay.
function cleanText(text) {
  const removed = new Map(), replaced = new Map();
  const chars = [...text];
  let out = '';
  chars.forEach((ch, i) => {
    const cp = ch.codePointAt(0), kind = charKind(cp);
    if (!kind || kind === 'tab' || kind === 'privateUse' || kind === 'replacement' || partOfEmoji(chars, i)) { out += ch; return; }
    if (kind === 'space' || kind === 'blank') { out += ' '; replaced.set(cp, (replaced.get(cp) || 0) + 1); return; }
    if (kind === 'separator') { out += '\n'; replaced.set(cp, (replaced.get(cp) || 0) + 1); return; }
    removed.set(cp, (removed.get(cp) || 0) + 1);       // zero-width, direction controls, control codes, noncharacters
  });
  return { text: out, removed, replaced };
}

async function copyToClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    // Fallback for pages where the clipboard API isn't available.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

let toastTimer = 0;
function showToast(message) {
  const t = document.getElementById('toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 6000);
}

// The cleaned Markdown source, or the readable text as shown (formulas as one run of symbols,
// no ¶ Hidden labels). Text keeps the document's Windows line breaks if it had them.
function cleanExport(what) {
  let text;
  if (what === 'source') text = currentSource;
  else {
    output.classList.add('measuring');
    const code = ['code', 'html'].includes(typeOf(currentPath)?.id) ? output.querySelector('.code-text code') : null;
    text = code ? code.innerText : output.innerText;
    output.classList.remove('measuring');
    text = text.replace(/\n{3,}/g, '\n\n').trim() + '\n';
    if (/\r\n/.test(currentSource)) text = text.replace(/\n/g, '\r\n');
  }
  return cleanText(text);
}

function cleanSummary(r) {
  const list = m => [...m].map(([cp, n]) => `${shortName(cp)}${n > 1 ? ' ×' + fmt(n) : ''}`).join(', ');
  const nRemoved = [...r.removed.values()].reduce((a, b) => a + b, 0);
  const nReplaced = [...r.replaced.values()].reduce((a, b) => a + b, 0);
  return nRemoved || nReplaced
    ? [nRemoved && `Removed ${fmt(nRemoved)} hidden: ${list(r.removed)}.`,
       nReplaced && `Replaced ${fmt(nReplaced)} with normal spaces/line breaks: ${list(r.replaced)}.`].filter(Boolean).join(' ')
    : 'No hidden characters were found.';
}

async function copyClean(what) {
  if (!currentPath) return;
  const r = cleanExport(what);
  if (!await copyToClipboard(r.text)) { showToast('Copying failed — your browser blocked access to the clipboard.'); return; }
  const sourceLabel = isSpecialDoc(currentPath) ? 'source file' : 'Markdown source';
  showToast(`Copied the ${what === 'source' ? sourceLabel : 'text as shown'} (${fmt(charCount(r.text))} characters). ${cleanSummary(r)}`);
}

// Saves as UTF-8 through Windows' Save As dialog where available, otherwise as a download.
async function saveClean(what) {
  if (!currentPath) return;
  const r = cleanExport(what);
  const file = currentPath.split('/').pop();
  const special = isSpecialDoc(currentPath);
  const ext = extOf(file);
  const base = special ? file.replace(/\.[^.]+$/, '') : file.replace(MD_RE, '');
  const name = what === 'source' ? (special ? `${base}.clean.${ext}` : `${base}.clean.md`) : `${base}.txt`;
  const type = what === 'source' && !special
    ? { description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown'] } }
    : what === 'source'
      ? { description: `${FILE_TYPES.find(t => t.id === typeOf(currentPath)?.id)?.label || 'Text'} source`, accept: { 'text/plain': [`.${ext}`] } }
      : { description: 'Plain text', accept: { 'text/plain': ['.txt'] } };
  const blob = new Blob([r.text], { type: what === 'source' && !special ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8' });
  let savedAs = name;
  if (window.showSaveFilePicker) {
    let handle;
    try { handle = await window.showSaveFilePicker({ suggestedName: name, types: [type] }); }
    catch (e) {                     // cancelled → nothing to do; failed → say so (never download silently)
      if (e.name !== 'AbortError') showToast('The Save As window could not open — close any other Save As window and try again.');
      return;
    }
    try {
      const w = await handle.createWritable();
      await w.write(blob);
      await w.close();
      savedAs = handle.name;
    } catch (e) { showToast(`Saving failed: ${e.message}`); return; }
    showToast(`Saved “${savedAs}” (UTF-8, ${fmt(charCount(r.text))} characters). ${cleanSummary(r)}`);
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  showToast(`Downloaded “${name}” (UTF-8, ${fmt(charCount(r.text))} characters). ${cleanSummary(r)}`);
}

const copyBtn = document.getElementById('copyBtn');
const copyMenu = document.getElementById('copyMenu');
function updateExportMenuForCurrentFile() {
  const special = isSpecialDoc(currentPath);
  const sourceSave = copyMenu.querySelector('[data-action="save"][data-what="source"]');
  const sourceCopy = copyMenu.querySelector('[data-action="copy"][data-what="source"]');
  const ext = extOf(currentPath);
  sourceSave.querySelector('b').textContent = special ? `💾 Save clean source file (.${ext})` : '💾 Save clean Markdown (.md)';
  sourceSave.querySelector('span').textContent = special ? 'The current file, cleaned — choose where to save it' : 'The .md file, cleaned — choose where to save it';
  sourceCopy.querySelector('b').textContent = special ? '📋 Copy clean source file' : '📋 Copy clean Markdown';
  sourceCopy.querySelector('span').textContent = special ? 'The current file, cleaned' : 'To paste back into an editor';
}
function wireDropdown(button, menu, { onSelect } = {}) {
  const setOpen = open => {
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (!open) return;
    menu.classList.remove('align-left');
    if (menu.getBoundingClientRect().left < 8) menu.classList.add('align-left');
    menu.querySelector('button:not(:disabled):not([hidden])')?.focus();
  };
  button.addEventListener('click', ev => { ev.stopPropagation(); setOpen(menu.hidden); });
  menu.addEventListener('click', ev => {
    const item = ev.target.closest('[role^="menuitem"]');
    if (item && !item.disabled) { setOpen(false); onSelect?.(item); }
  });
  document.addEventListener('click', ev => { if (!menu.hidden && !ev.target.closest('.menu-wrap')) setOpen(false); });
  menu.addEventListener('keydown', ev => {
    const items = [...menu.querySelectorAll('[role^="menuitem"]:not(:disabled):not([hidden])')];
    const i = items.indexOf(document.activeElement);
    if (ev.key === 'Escape') { setOpen(false); button.focus(); }
    else if (ev.key === 'ArrowDown') { ev.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
  });
}
const typeMenuBtn = document.getElementById('typeMenuBtn');
const typeMenu = document.getElementById('folderTypeCounts');
function setTypeMenuOpen(open) {
  typeMenu.hidden = !open;
  typeMenuBtn.setAttribute('aria-expanded', String(open));
  if (!open) return;
  typeMenu.classList.remove('align-left');
  if (typeMenu.getBoundingClientRect().left < 8) typeMenu.classList.add('align-left');
  typeMenu.querySelector('input:not(:disabled)')?.focus();
}
typeMenuBtn.addEventListener('click', ev => { ev.stopPropagation(); setTypeMenuOpen(typeMenu.hidden); });
document.addEventListener('click', ev => {
  if (!typeMenu.hidden && !ev.target.closest('#typeMenuWrap')) setTypeMenuOpen(false);
});
document.addEventListener('keydown', ev => {
  if (!typeMenu.hidden && ev.key === 'Escape') { setTypeMenuOpen(false); typeMenuBtn.focus(); }
}, true);
wireDropdown(document.getElementById('openMenuBtn'), document.getElementById('openMenu'), {
  onSelect: item => { if (item.dataset.open) (item.dataset.open === 'folder' ? picker : filePicker).click(); }
});
async function historyApi(action = '', values = {}) {
  const params = new URLSearchParams({ action, ...values });
  const response = await apiFetch('history?' + params);
  if (!response.ok) throw new Error('History is unavailable.');
  const data = await response.json();
  if (data.error) throw new Error('History could not be saved or read.');
  return data;
}
const recentDlg = document.getElementById('recentDlg');
const recentEnabled = document.getElementById('recentEnabled'), recentLimit = document.getElementById('recentLimit');
const recentStatus = document.getElementById('recentStatus'), recentList = document.getElementById('recentList');
async function showRecent(action = '', values = {}) {
  try {
    const data = await historyApi(action, values);
    recentEnabled.checked = data.enabled; recentLimit.value = String(data.limit);
    recentList.replaceChildren();
    recentStatus.textContent = !data.enabled ? 'History is off.' : data.entries.length + ' recent documents';
    const folders = new Set();
    for (const entry of data.entries) {
      const row = csvMake('div', 'csv-profile-card');
      const label = csvMake('span', 'csv-info', new Date(entry.time).toLocaleString() + (entry.exists ? '' : ' · Missing file'));
      const open = csvMake('button', 'csv-btn', entry.path); open.type = 'button'; open.disabled = !entry.exists;
      open.addEventListener('click', async () => {
        try {
          const r = await apiFetch('history-open?' + new URLSearchParams({ path: entry.path }));
          if (!r.ok) { await showRecent(); recentStatus.textContent = 'This file is no longer available.'; }
          else recentDlg.close();
        } catch { recentStatus.textContent = 'Could not reopen this file.'; }
      });
      row.append(open, label);
      const folder = dirOf(entry.path);
      if (folder && !folders.has(key(folder))) {
        folders.add(key(folder));
        const folderOpen = csvMake('button', 'csv-btn', 'Open folder: ' + folder); folderOpen.type = 'button'; folderOpen.disabled = !entry.exists;
        folderOpen.addEventListener('click', () => open.click()); row.append(folderOpen);
      }
      recentList.append(row);
    }
  } catch (e) { recentStatus.textContent = e.message; }
}
const historyBtn = document.getElementById('historyBtn');
historyBtn.hidden = !APP;
historyBtn.addEventListener('click', () => { recentDlg.showModal(); showRecent(); });
document.getElementById('recentClose').addEventListener('click', () => recentDlg.close());
document.getElementById('recentClear').addEventListener('click', () => showRecent('clear'));
for (const control of [recentEnabled, recentLimit]) control.addEventListener('change', () =>
  showRecent('settings', { enabled: recentEnabled.checked ? 'on' : 'off', limit: recentLimit.value }));
// Workspaces store a document (whose directory is the folder) and bounded view preferences.
const workspaceDlg = document.getElementById('workspaceDlg');
const workspaceName = document.getElementById('workspaceName');
const workspaceStatus = document.getElementById('workspaceStatus');
const workspaceList = document.getElementById('workspaceList');
const workspaceBtn = document.getElementById('workspaceBtn');
workspaceBtn.hidden = !APP;
async function workspaceApi(action = '', values = {}) {
  const r = await apiFetch('workspaces?' + new URLSearchParams({ action, ...values }));
  const data = await r.json();
  if (!r.ok || data.error) throw new Error('Workspace operation failed. Check the name and the 50-workspace limit.');
  return data.items;
}
function workspacePrefs() {
  return JSON.stringify(Object.fromEntries(Object.keys(PREFS).map(n => [n, loadPrefLive(n)])));
}
function restoreWorkspacePrefs(raw) {
  let values;
  try { values = JSON.parse(raw); } catch { return; }
  for (const [name, allowed] of Object.entries(PREFS)) {
    if (!allowed.includes(values?.[name])) continue;
    const value = values[name];
    if (name === 'theme') applyTheme(value, true);
    else if (name === 'sidebar') setSidebar(value, true);
    else if (name === 'size' || name === 'width') setViewPref(name, value);
    else if (name === 'hiddenchars') { setRootPref(name, value); savePref(name, value); updateHiddenButton(); }
    else if (name === 'pictures') { setRootPref(name, value); savePref(name, value); }
    else { setRootPref(name, value); savePref(name, value); }
  }
  updateTocButton(); buildList(); updateSizeButtons();
}
async function renderWorkspaces(action = '', values = {}) {
  try {
    const items = await workspaceApi(action, values);
    workspaceList.replaceChildren();
    workspaceStatus.textContent = items.length + ' saved workspace(s).';
    for (const item of items) {
      const card = csvMake('section', 'csv-profile-card');
      card.append(csvMake('strong', '', item.name), csvMake('span', 'csv-info', dirOf(item.path)),
        csvMake('span', 'csv-info', item.path + (item.exists ? '' : ' · Missing file')));
      const bar = csvMake('div', 'csv-bar');
      const button = (label, fn) => {
        const b = csvMake('button', 'csv-btn', label); b.type = 'button'; b.addEventListener('click', fn); bar.append(b); return b;
      };
      const open = button('Restore', async () => {
        try {
          const r = await apiFetch('workspace-open?' + new URLSearchParams({ path: item.path, name: item.name }));
          if (!r.ok) { await renderWorkspaces(); workspaceStatus.textContent = 'The saved file is missing or unavailable.'; }
          else workspaceDlg.close();
        } catch { workspaceStatus.textContent = 'Could not restore workspace.'; }
      });
      open.disabled = !item.exists;
      button('Rename', () => {
        const next = prompt('New workspace name', item.name);
        if (next && next.trim() !== item.name) renderWorkspaces('rename', { name: item.name, next: next.trim() });
      });
      button('Delete', () => {
        if (confirm('Delete workspace “' + item.name + '”?')) renderWorkspaces('delete', { name: item.name });
      });
      card.append(bar); workspaceList.append(card);
    }
  } catch (e) { workspaceStatus.textContent = e.message; }
}
workspaceBtn.addEventListener('click', () => { workspaceDlg.showModal(); renderWorkspaces(); });
document.getElementById('workspaceClose').addEventListener('click', () => workspaceDlg.close());
document.getElementById('workspaceSave').addEventListener('click', async () => {
  const name = workspaceName.value.trim();
  if (!name || !currentPath || source !== 'app') { workspaceStatus.textContent = 'Open a local document and enter a workspace name.'; return; }
  try {
    const items = await workspaceApi();
    if (items.some(i => i.name.toLowerCase() === name.toLowerCase()) && !confirm('Replace this workspace?')) return;
    await renderWorkspaces('save', { name, path: currentPath, prefs: workspacePrefs() });
    workspaceName.value = '';
  } catch (e) { workspaceStatus.textContent = e.message; }
});
// ---------------------------------------------------------------- PDF and email contents for the folder tools
// Read as data only: PDF scripts and actions are listed, never run; attachments are named, never opened.
const FOLDER_PDF_MAX_BYTES = 25 * 1024 * 1024, FOLDER_PDF_MAX_PAGES = 300, FOLDER_EMAIL_MAX_BYTES = 10 * 1024 * 1024;
const PDF_RISKY_FILE = /\.(exe|com|scr|bat|cmd|ps1|js|jse|vbs|vbe|hta|lnk|msi|iso|docm|xlsm)$/i;

// A few characters around a match on a long line (a PDF page is one line here).
const textAround = (text, at) => (at > 80 ? '…' : '') + text.slice(Math.max(0, at - 80), at + 160).replace(/\s+/g, ' ').trim() + (at + 160 < text.length ? '…' : '');

// The same readable text, links and findings as the email view shows, without drawing anything.
function inspectEmail(bytes) {
  if (bytes.length > FOLDER_EMAIL_MAX_BYTES) throw new Error('Larger than 10 MB');
  const mail = parseEmail(bytes);
  if (!['from', 'to', 'subject', 'date', 'received', 'message-id'].some(k => mail.headers.has(k))) throw new Error('No email headers found');
  const links = new Set(), labels = new Map();
  const plain = mail.parts.find(p => p.type === 'text/plain'), html = mail.parts.find(p => p.type === 'text/html');
  let htmlText = '';
  if (html) {
    // Parsed into a template, which is inert and never attached to the document.
    const template = document.createElement('template'); template.innerHTML = html.text;
    template.content.querySelectorAll('a[href],img[src],area[href]').forEach(el => {
      const v = el.getAttribute('href') || el.getAttribute('src');
      if (!v || links.size >= 500) return;
      const dest = v.slice(0, 2048); links.add(dest);
      if (el.tagName === 'A') labels.set(dest, (el.textContent || '').trim().slice(0, 200));
    });
    template.content.querySelectorAll('script,style,template,noscript').forEach(el => el.remove());
    htmlText = template.content.textContent || '';
  }
  const text = plain?.text || htmlText;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) if (links.size < 500) links.add(m[0].slice(0, 2048));
  const header = k => mail.words((mail.headers.get(k) || [])[0] || '').trim();
  return { header, text, links: [...links], labels, attachments: mail.attachments, findings: emailFindings(mail, text, links, labels) };
}

// Findings grouped by title, in the form the Security dashboard shows.
function folderReport(list) {
  const groups = new Map(), counts = { risk: 0, caution: 0, note: 0 };
  for (const f of list) {
    const id = f.level + '|' + f.title;
    let g = groups.get(id);
    if (!g) { groups.set(id, g = { level: f.level, title: f.title, why: f.why || '', count: 0, items: [] }); counts[f.level]++; }
    g.count++;
    if (g.items.length < 25) g.items.push({ what: String(f.detail || '').slice(0, 300), line: f.page || null });
  }
  const order = { risk: 0, caution: 1, note: 2 };
  return { level: counts.risk ? 'risk' : counts.caution ? 'caution' : 'safe', counts,
           findings: [...groups.values()].sort((a, b) => order[a.level] - order[b.level]) };
}

const pdfPageText = async page => (await page.getTextContent()).items.map(x => x.str || '').join(' ').replace(/\s+/g, ' ').trim();

// Runs `use(doc, pages)` on a PDF and always releases it. alive() turns false when the scan is cancelled.
async function withFolderPdf(bytes, use) {
  await loadPdfLibrary();
  const task = pdfOpenTask(bytes);
  try {
    const doc = await task.promise;
    return await use(doc, Math.min(doc.numPages, FOLDER_PDF_MAX_PAGES));
  } catch (e) {
    throw e?.name === 'PasswordException' ? new Error('Password protected') : e;
  } finally { task.destroy().catch(() => {}); }
}

const pdfText = (bytes, alive) => withFolderPdf(bytes, async (doc, pages) => {
  const text = [];
  for (let i = 1; i <= pages && alive(); i++) {
    const page = await doc.getPage(i);
    text.push(await pdfPageText(page));
    page.cleanup();
  }
  return { text: text.join('\n'), partial: doc.numPages > pages };
});

const inspectPdf = (bytes, alive) => withFolderPdf(bytes, (doc, pages) => inspectPdfDoc(doc, pages, alive));
async function inspectPdfDoc(doc, pages, alive) {
  const found = [];
  let omitted = 0;
  const add = (level, title, why, detail, page) => { if (found.length < 2000) found.push({ level, title, why, detail, page }); else omitted++; };
  const attached = (name, page) => add(PDF_RISKY_FILE.test(name) ? 'risk' : 'caution', PDF_RISKY_FILE.test(name) ? 'Program or script embedded in the PDF' : 'File embedded in the PDF',
    'Another PDF program may offer to open it. The viewer never opens embedded files.', name, page);
  const openAction = await doc.getOpenAction();
  if (openAction) add('note', 'PDF has an opening action or destination', 'The viewer does not automatically activate it.', JSON.stringify(openAction).slice(0, 200));
  for (const [name, code] of Object.entries(await doc.getJSActions() || {}))
    add('caution', 'PDF contains JavaScript', 'Another PDF program may run it. The viewer never runs PDF scripts.', name + ': ' + String([].concat(code)[0] || '').slice(0, 200));
  for (const [name, file] of Object.entries(await doc.getAttachments() || {})) attached(file.filename || name);
  let fields = 0;
  for (let i = 1; i <= pages && alive(); i++) {
    const page = await doc.getPage(i);
    for (const [name, code] of Object.entries(await page.getJSActions() || {}))
      add('caution', 'PDF page automatic action', 'Page actions are never activated here.', name + ': ' + String([].concat(code)[0] || '').slice(0, 200), i);
    const annotations = await page.getAnnotations();
    let textItems = null;
    for (const a of annotations) {
      if (a.subtype === 'Widget') {
        fields++;
        add('note', 'PDF form field', 'Fields cannot be submitted in this viewer.', a.fieldName || '(unnamed)', i);
      }
      if (a.subtype === 'FileAttachment') attached(a.file?.filename || '(unnamed)', i);
      if (a.action) add('caution', 'PDF named action', 'Named actions are not activated.', String(a.action), i);
      if (a.actions && Object.keys(a.actions).length)
        add('caution', 'PDF contains JavaScript', 'Another PDF program may run it. The viewer never runs PDF scripts.', Object.keys(a.actions).join(', '), i);
      const address = a.url || a.unsafeUrl;
      if (!address) continue;
      let u = null; try { u = new URL(address); } catch { /* a file name or a damaged address */ }
      if (!u || !['http:', 'https:', 'mailto:', 'tel:'].includes(u.protocol))
        add('caution', 'Link to a file, program or unusual address', 'Links in the viewer are inactive. Check the address before you use it elsewhere.', address, i);
      else if (u.username || u.password || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) || /(^|\.)xn--/.test(u.hostname))
        add('caution', 'Unusual link address', 'A numeric address, a name before @, or letters that may imitate another name.', address, i);
      else if (u.protocol === 'http:') add('note', 'Unencrypted HTTP link', 'The page it opens can be read or changed on the way.', address, i);
      if (a.subtype === 'Link') {
        add('note', 'External link', 'Destination shown as text; never opened here.', address, i);
        if (a.rect && u && ['http:', 'https:'].includes(u.protocol)) {
          try {
            textItems ||= (await page.getTextContent()).items;
            const [x1,y1,x2,y2] = a.rect;
            const label = textItems.filter(t => t.transform && t.transform[4] >= x1 - 2 && t.transform[4] <= x2 &&
              t.transform[5] >= y1 - 2 && t.transform[5] <= y2 + 2).map(t => t.str || '').join(' ');
            const visible = label.match(/https?:\/\/[^\s]+/i);
            if (visible && new URL(visible[0]).hostname !== u.hostname)
              add('caution', 'Link text shows a different host', 'The visible address differs from the destination.', label.slice(0, 120) + ' → ' + address, i);
          } catch { /* text may not be extractable */ }
        }
      }
    }
    page.cleanup();
  }
  if (fields) add('note', 'PDF contains a form', 'Form fields are not shown or sent by the viewer.', fmt(fields) + ' field(s)');
  if (doc.numPages > pages) add('caution', 'Only part of this PDF was checked', 'Page limit reached.', 'First ' + fmt(pages) + ' of ' + fmt(doc.numPages) + ' pages');
  if (omitted) found.push({ level: 'caution', title: 'Findings display limit reached', why: 'Additional findings were omitted.', detail: String(omitted) });
  return folderReport(found);
}

// One file's text for a folder search: { text, unit, partial }, or { reason } when it cannot be searched.
// A PDF gives one line per page, so a "line" number is its page number.
async function readFolderContents(path, alive = () => true) {
  const id = typeOf(path)?.id;
  try {
    if (id === 'pdf') {
      const bytes = await readFolderBytes(path, FOLDER_PDF_MAX_BYTES);
      if (!bytes) return { reason: 'Larger than 25 MB or unavailable' };
      const { text, partial } = await pdfText(bytes, alive);
      return text.trim() ? { text, unit: 'page', partial } : { reason: 'No embedded text (scanned pages need OCR)' };
    }
    if (id === 'eml') {
      const bytes = await readFolderBytes(path, FOLDER_EMAIL_MAX_BYTES);
      if (!bytes) return { reason: 'Larger than 10 MB or unavailable' };
      const mail = inspectEmail(bytes);
      const head = ['From', 'Reply-To', 'To', 'Cc', 'Date', 'Subject'].map(k => [k, mail.header(k.toLowerCase())]).filter(x => x[1]).map(x => x.join(': '));
      return { text: [...head, ...mail.attachments.map(a => 'Attachment: ' + a.name), '', mail.text].join('\n'), unit: 'line' };
    }
  } catch (e) { return { reason: 'Could not be read: ' + (e?.message || 'damaged file') }; }
  const text = await readFolderSearchText(path);
  return text === null ? { reason: 'Larger than 2 MB or unavailable' } : { text, unit: 'line' };
}

// Files a scan could not check, with the reason, so they are never mistaken for clean ones.
function uncheckedList(list, title = 'Not checked') {
  const box = csvMake('details', 'csv-analysis');
  box.append(csvMake('summary', '', title + ' · ' + fmt(list.length)));
  for (const f of list.slice(0, 200)) box.append(csvMake('p', '', f.path + ' · ' + f.reason));
  if (list.length > 200) box.append(csvMake('p', '', 'And ' + fmt(list.length - 200) + ' more.'));
  return box;
}

// ---------------------------------------------------------------- Email inbox: every email of the folder in one table
// A view of its own beside the email view, which is unchanged. Message HTML never reaches the page: everything is
// shown as text, links and attachments stay inactive. Tags are the email view's own (same store).
const MAIL_MAX_FILES = 2000, MAIL_ROWS = 300;
const MAIL_TAGS = ['Unreviewed', 'Spam', 'Phishing', 'Legitimate', 'Needs review'];
const mailEl = name => document.getElementById('mailInbox' + name);
const mailDlg = mailEl('Dlg'), mailBody = mailEl('Rows'), mailPreview = mailEl('Preview'), mailStatus = mailEl('Status');
let mailRun = 0, mailShown = MAIL_ROWS, mailItems = [], mailSkipped = [], mailSelected = null, mailSort = { by: 'time', dir: -1 };
const mailPaths = () => mdPaths.filter(p => typeOf(p)?.id === 'eml' && !SKIP_DIRS.test(p));

function updateMailInboxButton() { mailEl('Btn').hidden = !mailPaths().length; }

function mailSummary(path, mail) {
  const from = mail.header('from'), m = /^\s*"?([^"<]*?)"?\s*<([^<>]*)>\s*$/.exec(from);
  const date = mail.header('date'), time = Date.parse(date);
  const warnings = mail.findings.filter(f => f.level === 'caution').length;
  return { path, name: m?.[1] || (m ? m[2] : from) || '(no sender)', address: m?.[1] ? m[2] : '', to: mail.header('to'),
           subject: mail.header('subject') || '(no subject)', time: Number.isNaN(time) ? null : time, date,
           files: mail.attachments.map(a => a.name), warnings, notes: mail.findings.length - warnings };
}

async function mailScan() {
  const run = ++mailRun, all = mailPaths(), paths = all.slice(0, MAIL_MAX_FILES);
  mailItems = []; mailSkipped = all.slice(MAIL_MAX_FILES).map(path => ({ path, reason: 'Over the limit of ' + fmt(MAIL_MAX_FILES) + ' emails' }));
  mailSelected = null; mailShown = MAIL_ROWS;
  mailPreview.replaceChildren(csvMake('p', '', 'Select an email to read it here.'));
  mailEl('Scan').disabled = true; mailEl('Cancel').disabled = false;
  let done = 0;
  for (const path of paths) {
    mailStatus.textContent = 'Reading ' + fmt(++done) + ' of ' + fmt(paths.length);
    const bytes = await readFolderBytes(path, FOLDER_EMAIL_MAX_BYTES);
    if (run !== mailRun) return;
    if (!bytes) { mailSkipped.push({ path, reason: 'Larger than 10 MB or unavailable' }); continue; }
    try { mailItems.push(mailSummary(path, inspectEmail(bytes))); }
    catch (e) { mailSkipped.push({ path, reason: e.message }); }
    if (done % 25 === 0) { mailRender(); await new Promise(r => setTimeout(r)); if (run !== mailRun) return; }
  }
  mailEl('Scan').disabled = false; mailEl('Cancel').disabled = true;
  mailRender();
}

function mailVisible() {
  const q = mailEl('Search').value.trim().toLocaleLowerCase(), level = mailEl('Level').value, tag = mailEl('Tag').value;
  const filesOnly = mailEl('Files').checked, tags = readEmailTags();
  const tagOf = m => tags.get(m.path) || 'Unreviewed';
  const value = { warnings: m => m.warnings * 1000 + m.notes, from: m => m.name, subject: m => m.subject, time: m => m.time, files: m => m.files.length, tag: tagOf }[mailSort.by];
  const rows = mailItems.filter(m =>
    (level === 'all' || (level === 'warn' ? m.warnings : level === 'note' ? !m.warnings && m.notes : !m.warnings && !m.notes)) &&
    (tag === 'all' || tagOf(m) === tag) && (!filesOnly || m.files.length) &&
    (!q || [m.name, m.address, m.to, m.subject, ...m.files].join('\n').toLocaleLowerCase().includes(q)));
  // Emails without a readable date always come last.
  return rows.map(m => ({ m, tag: tagOf(m), v: value(m) })).sort((a, b) => a.v === null || b.v === null
    ? (a.v === null) - (b.v === null)
    : (typeof a.v === 'string' ? a.v.localeCompare(b.v) : a.v - b.v) * mailSort.dir || a.m.path.localeCompare(b.m.path));
}

function mailTagSelect(path, tag) {
  const select = csvMake('select', 'csv-btn');
  select.setAttribute('aria-label', 'Email tag');
  for (const t of MAIL_TAGS) select.append(new Option(t, t));
  select.value = tag;
  select.addEventListener('change', () => {
    try { saveEmailTag(path, select.value); } catch { mailStatus.textContent = 'Could not save this tag.'; return; }
    // The email view may be showing the same email behind this window.
    const open = currentPath && key(currentPath) === key(path) && output.querySelector('select[aria-label="Manual email tag"]');
    if (open) open.value = select.value;
    mailRender();
    if (mailSelected === path) for (const s of mailPreview.querySelectorAll('select')) s.value = select.value;
  });
  return select;
}

function mailRender() {
  const rows = mailVisible(), focused = document.activeElement?.closest?.('#mailInboxRows tr')?.dataset.path, onTag = document.activeElement?.tagName === 'SELECT';
  mailBody.replaceChildren();
  for (const { m, tag } of rows.slice(0, mailShown)) {
    const tr = csvMake('tr', mailSelected === m.path ? 'on' : '');
    tr.dataset.path = m.path;
    const cell = (...content) => { const td = csvMake('td'); td.append(...content); tr.append(td); return td; };
    cell(csvMake('span', m.warnings ? 'mail-warn' : 'mail-quiet', m.warnings ? '⚠ ' + fmt(m.warnings) : m.notes ? 'Notes ' + fmt(m.notes) : 'None'));
    const from = csvMake('span', '', m.name); from.dir = 'auto';
    cell(from, ...(m.address ? [csvMake('small', 'mail-quiet', m.address)] : []));
    const subject = csvMake('button', 'mail-subject', m.subject); subject.type = 'button'; subject.dir = 'auto';
    cell(subject);
    cell(m.time === null ? m.date || '—' : new Date(m.time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }));
    const files = cell(m.files.length ? '📎 ' + fmt(m.files.length) : '—');
    if (m.files.length) files.title = m.files.join('\n');
    cell(mailTagSelect(m.path, tag));
    tr.addEventListener('click', ev => { if (!ev.target.closest('select')) mailSelect(m.path); });
    mailBody.append(tr);
    if (focused === m.path) tr.querySelector(onTag ? 'select' : 'button').focus();
  }
  for (const th of mailDlg.querySelectorAll('th[data-sort]'))
    th.setAttribute('aria-sort', th.dataset.sort !== mailSort.by ? 'none' : mailSort.dir > 0 ? 'ascending' : 'descending');
  mailEl('More').hidden = rows.length <= mailShown;
  mailEl('Empty').hidden = !!rows.length || !mailItems.length;
  mailStatus.textContent = fmt(rows.length) + ' of ' + fmt(mailItems.length) + ' emails · ' + fmt(mailItems.filter(m => m.warnings).length) + ' with warnings' +
    (mailSkipped.length ? ' · ' + fmt(mailSkipped.length) + ' not read' : '');
  mailEl('Skipped').replaceChildren(...(mailSkipped.length ? [uncheckedList(mailSkipped, 'Not read')] : []));
}

async function mailSelect(path) {
  mailSelected = path;
  for (const tr of mailBody.rows) tr.classList.toggle('on', tr.dataset.path === path);
  mailPreview.replaceChildren(csvMake('p', '', 'Loading…'));
  const run = mailRun, bytes = await readFolderBytes(path, FOLDER_EMAIL_MAX_BYTES);
  if (run !== mailRun || mailSelected !== path) return;
  let mail;
  try { if (!bytes) throw new Error('the file is no longer available'); mail = inspectEmail(bytes); }
  catch (e) { mailPreview.replaceChildren(csvMake('p', '', 'Could not read this email: ' + e.message)); return; }
  const line = (name, value) => { const p = csvMake('p'); const v = csvMake('span', '', value); v.dir = 'auto'; p.append(csvMake('strong', '', name + ' '), v); return p; };
  const section = (title, open, rows) => { const d = csvMake('details', 'csv-analysis'); d.open = open; d.append(csvMake('summary', '', title), ...rows); return d; };
  const title = csvMake('h3', '', mail.header('subject') || '(no subject)'); title.dir = 'auto';
  const bar = csvMake('div', 'csv-bar'), full = csvMake('button', 'csv-btn', 'Open full email view'); full.type = 'button';
  full.addEventListener('click', () => { mailDlg.close(); openDoc(path); });
  bar.append(mailTagSelect(path, readEmailTags().get(path) || 'Unreviewed'), full);
  const warnings = mail.findings.filter(f => f.level === 'caution'), notes = mail.findings.filter(f => f.level !== 'caution');
  const finding = f => { const p = csvMake('p'); p.append(csvMake('strong', f.level === 'caution' ? 'mail-warn' : '', f.title), csvMake('span', '', ' · ' + f.detail)); return p; };
  const text = csvMake('pre', 'mail-text', mail.text.trim() || '(No readable text)'); text.dir = 'auto';
  const link = url => { const p = csvMake('p'); if (mail.labels.get(url)) p.append(csvMake('span', '', mail.labels.get(url) + ' → ')); p.append(csvMake('code', '', url)); return p; };
  mailPreview.replaceChildren(title, bar,
    ...[['From', 'from'], ['Reply to', 'reply-to'], ['To', 'to'], ['Date', 'date']].filter(x => mail.header(x[1])).map(x => line(x[0], mail.header(x[1]))),
    section('Warnings · ' + fmt(warnings.length), !!warnings.length, warnings.length ? warnings.map(finding) : [csvMake('p', '', 'No warnings found. This does not prove the email is safe.')]),
    ...(notes.length ? [section('Notes · ' + fmt(notes.length), false, notes.map(finding))] : []),
    text,
    ...(mail.links.length ? [section('Link destinations · ' + fmt(mail.links.length), false, [...mail.links.slice(0, 100).map(link),
      ...(mail.links.length > 100 ? [csvMake('p', '', 'First 100 shown. Open the full email view for the rest.')] : [])])] : []),
    ...(mail.attachments.length ? [section('Attachments · ' + fmt(mail.attachments.length), true, mail.attachments.map(a => csvMake('p', '', a.name + ' · ' + a.type)))] : []));
  mailPreview.scrollTop = 0;
}

mailEl('Btn').addEventListener('click', () => { mailDlg.showModal(); mailScan(); });
mailEl('Close').addEventListener('click', () => mailDlg.close());
mailDlg.addEventListener('close', () => { if (!mailDlg.open) mailRun++; });      // the event comes late: it may be open again
mailEl('Scan').addEventListener('click', mailScan);
mailEl('Cancel').addEventListener('click', () => {
  mailRun++; mailEl('Scan').disabled = false; mailEl('Cancel').disabled = true;
  mailRender(); mailStatus.textContent += ' · Stopped, so this list is incomplete.';
});
mailEl('More').addEventListener('click', () => { mailShown += MAIL_ROWS; mailRender(); });
for (const name of ['Search', 'Level', 'Tag', 'Files']) mailEl(name).addEventListener('input', () => { mailShown = MAIL_ROWS; mailRender(); });
mailDlg.querySelectorAll('th[data-sort] button').forEach(b => b.addEventListener('click', () => {
  const by = b.parentElement.dataset.sort;
  mailSort = { by, dir: mailSort.by === by ? -mailSort.dir : ['time', 'warnings', 'files'].includes(by) ? -1 : 1 };
  mailRender();
}));

// ---------------------------------------------------------------- Code map: how the code files of a folder connect
// Files are read as text and never run. Connections come from import, include and script statements; C# and Java name
// types rather than files, so there a file is linked to the files that declare the types it mentions.
const CODE_MAP_MAX_FILES = 2000, CODE_MAP_MAX_BYTES = 1024 * 1024, CODE_MAP_MAX_NODES = 400;
const CODE_LANGS = {
  js: { name: 'JavaScript / TypeScript', color: '#b7791f', exts: ['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue'] },
  css: { name: 'CSS', color: '#7c3aed', exts: ['css', 'scss', 'less'] },
  html: { name: 'HTML', color: '#dc2626', exts: ['html', 'htm'] },
  py: { name: 'Python', color: '#2563eb', exts: ['py'] },
  cs: { name: 'C#', color: '#15803d', exts: ['cs'] },
  java: { name: 'Java', color: '#c2410c', exts: ['java'] },
  c: { name: 'C / C++', color: '#475569', exts: ['c', 'h', 'cpp', 'hpp', 'cc'] },
  ps: { name: 'PowerShell', color: '#0891b2', exts: ['ps1', 'psm1'] }
};
const CODE_LANG_OF = new Map(Object.entries(CODE_LANGS).flatMap(([id, l]) => l.exts.map(e => [e, id])));
const codeLang = path => CODE_LANG_OF.get(extOf(path)) || null;
const codeMapPaths = () => mdPaths.filter(p => codeLang(p) && !SKIP_DIRS.test(p));

// Comments become spaces, so a commented-out import is not a connection. Strings stay unless dropStrings is set.
function codeWithoutComments(text, lang, dropStrings = false) {
  if (lang === 'css') return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, '');
  if (lang === 'ps') return text.replace(/<#[\s\S]*?#>/g, ' ').replace(/^[ \t]*#.*$/gm, '');
  if (lang === 'py') return text.replace(/("""|''')[\s\S]*?\1|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|#[^\n]*/g, ' ');
  return text.replace(/"""[\s\S]*?"""|@"(?:[^"]|"")*"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    m => m[0] === '/' || dropStrings ? ' ' : m);
}

// What one file asks for: { local: [address], external: [name], python: [{ module, names }] } (addresses as written).
function codeRequests(text, lang) {
  const local = [], external = [], python = [];
  const all = (re, s, use) => { for (const m of s.matchAll(re)) use(m); };
  const code = lang === 'html' ? '' : codeWithoutComments(text, lang);
  const js = s => {
    const add = a => (/^\.{0,2}\//.test(a) || a === '.' || a === '..' ? local : external).push(a);
    all(/(?:^|[;}])\s*(?:import|export)\b(?:[\w$*\s{},]{0,4000}?\bfrom)?\s*(['"])([^'"\n]+)\1/gm, s, m => add(m[2]));
    all(/(?:^|[^\w$.])(?:import|require)\s*\(\s*(['"])([^'"\n]+)\1\s*\)/gm, s, m => add(m[2]));
  };
  if (lang === 'js') js(code);
  else if (lang === 'css') {
    all(/@(?:import|use|forward)\s+(?:\([^)]*\)\s*)?(?:url\(\s*)?["']?([^"'()\s;]+)/g, code, m => (/^(?:[a-z]+:|\/\/)/i.test(m[1]) ? external : local).push(m[1]));
  } else if (lang === 'html') {
    const doc = new DOMParser().parseFromString(text, 'text/html');       // inert: nothing loads or runs
    const add = (el, name) => { const v = (el.getAttribute(name) || '').trim(); if (v && !v.startsWith('#') && !/^(data|javascript|mailto|tel|blob):/i.test(v)) (/^(?:[a-z]+:|\/\/)/i.test(v) ? external : local).push(v); };
    doc.querySelectorAll('script[src]').forEach(el => add(el, 'src'));
    doc.querySelectorAll('link[rel~="stylesheet" i][href], link[rel~="modulepreload" i][href]').forEach(el => add(el, 'href'));
    doc.querySelectorAll('a[href]').forEach(el => { if (/^(?!\w+:|\/\/)[^?#]+\.html?([?#]|$)/i.test(el.getAttribute('href').trim())) add(el, 'href'); });
    doc.querySelectorAll('script:not([src])').forEach(el => js(codeWithoutComments(el.textContent, 'js')));
  } else if (lang === 'py') {
    all(/^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]*(\([^)]*\)|[^\n;]+)/gm, code, m =>
      python.push({ module: m[1], names: m[2].replace(/[()\\]/g, ' ').split(',').map(n => n.trim().split(/\s+/)[0]).filter(Boolean) }));
    all(/^[ \t]*import[ \t]+([^\n;]+)/gm, code, m => m[1].split(',').forEach(n => { const name = n.trim().split(/\s+/)[0]; if (/^[\w.]+$/.test(name)) python.push({ module: name, names: [] }); }));
  } else if (lang === 'c') {
    all(/^[ \t]*#[ \t]*include[ \t]*(?:"([^"\n]+)"|<([^>\n]+)>)/gm, code, m => (m[1] ? local : external).push(m[1] || m[2]));
  } else if (lang === 'ps') {
    const add = a => local.push(a.trim().replace(/^\$PSScriptRoot[\\/]/i, './').replace(/\\/g, '/'));
    all(/(?:^|[;{|(])[ \t]*(?:\.|&|Import-Module)[ \t]+["']?([^"'\n;|$]*(?:\$PSScriptRoot[^"'\n;|$]*)?\.psm?1)\b/gim, code, m => add(m[1]));
    all(/Join-Path[ \t]+\$PSScriptRoot[ \t]+["']([^"'\n]+\.psm?1)["']/gi, code, m => add('./' + m[1]));
  }
  return { local, external, python };
}

// Types a C# or Java file declares, the namespaces it can see, and every name it mentions.
function codeTypes(text, lang) {
  const code = codeWithoutComments(text, lang, true), list = re => [...code.matchAll(re)].map(m => m[1]);
  return {
    types: [...new Set(list(/(?<![.\w])(?:class|struct|interface|enum|record(?:\s+(?:class|struct))?)\s+([A-Za-z_]\w*)/g).filter(t => !['where', 'class', 'struct'].includes(t)))],
    spaces: list(lang === 'cs' ? /\bnamespace\s+([\w.]+)/g : /^\s*package\s+([\w.]+)\s*;/gm),
    uses: list(lang === 'cs' ? /\busing\s+(?:static\s+|\w+\s*=\s*)?([\w.]+)\s*;/g : /^\s*import\s+(?:static\s+)?([\w.]+(?:\.\*)?)\s*;/gm),
    global: lang === 'cs' ? list(/\bglobal\s+using\s+(?:static\s+)?([\w.]+)\s*;/g) : [],
    words: new Set(code.match(/[A-Za-z_]\w*/g) || [])
  };
}

async function scanCodeMap(alive = () => true, progress = () => {}) {
  const all = codeMapPaths(), files = [], skipped = all.slice(CODE_MAP_MAX_FILES).map(path => ({ path, reason: 'Over the limit of ' + fmt(CODE_MAP_MAX_FILES) + ' files' }));
  const paths = all.slice(0, CODE_MAP_MAX_FILES), known = new Map(all.map(p => [key(p), p]));
  const root = source === 'app' ? repoRoot : (paths.length ? rootOf(paths[0]) : '');
  const edges = new Map(), external = new Map(), missing = [], typed = [];
  const connect = (from, to, label) => {
    if (key(from) === key(to)) return;
    const id = from + '\n' + to; let e = edges.get(id);
    if (!e) edges.set(id, e = { from, to, labels: new Set() });
    if (label) e.labels.add(label);
  };
  const outside = (path, name) => { if (!external.has(name)) external.set(name, new Set()); external.get(name).add(path); };
  // The first file that exists for an address, trying the endings the language allows to leave out.
  const find = (path, href, lang) => {
    const target = dependencyTarget(path, href, root);
    if (target === null) return null;
    const at = p => known.get(key(p)), tries = [target];
    if (lang === 'js' || lang === 'html') {
      const exts = ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'vue'];
      if (/\.[cm]?jsx?$/i.test(target)) tries.push(target.replace(/\.([cm]?)jsx?$/i, '.ts'), target.replace(/\.jsx?$/i, '.tsx'));      // TypeScript imports name the .js file
      if (lang === 'js') tries.push(...exts.map(e => target + '.' + e), ...exts.map(e => target + '/index.' + e));
    } else if (lang === 'css') {
      const part = dirOf(target) + '_' + target.slice(dirOf(target).length);
      tries.push(...['scss', 'css', 'less'].flatMap(e => [target + '.' + e, part + '.' + e]), part);
    }
    return tries.map(at).find(Boolean) || null;
  };
  const byName = new Map();
  for (const p of all) { const n = key(p).split('/').pop(); byName.set(n, [...(byName.get(n) || []), p]); }

  for (const [i, path] of paths.entries()) {
    if (!alive()) return null;
    progress(i + 1, paths.length);
    const lang = codeLang(path), text = await readFolderSearchText(path, CODE_MAP_MAX_BYTES);
    if (text === null) { skipped.push({ path, reason: 'Larger than 1 MB or unavailable' }); continue; }
    files.push(path);
    if (lang === 'cs' || lang === 'java') { typed.push({ path, lang, ...codeTypes(text, lang) }); continue; }
    const want = codeRequests(text, lang);
    want.external.forEach(name => outside(path, lang === 'js' ? name.split('/').slice(0, name[0] === '@' ? 2 : 1).join('/') : /^(?:https?:)?\/\//i.test(name) ? siteOf(name.replace(/^\/\//, 'https://')) : name));
    for (const href of want.local) {
      let to = find(path, href, lang);
      if (!to && lang === 'c') {              // other include folders: only when the name fits exactly one file
        const same = (byName.get(key(href).split('/').pop()) || []).filter(p => ('/' + key(p)).endsWith('/' + key(href).replace(/^(\.\.?\/)+/, '')));
        if (same.length === 1) to = same[0];
      }
      if (to) connect(path, to, lang === 'c' ? 'include' : lang === 'html' ? 'loads' : 'import');
      else if (!/\.(?!(?:[cm]?[jt]sx?|vue|s?css|less|html?|h|hpp|ps1|psm1)$)[a-z]\w{0,5}$/i.test(href.split(/[?#]/)[0])) missing.push({ path, reason: 'uses ' + href.slice(0, 200) });
    }
    for (const { module, names } of want.python) {
      const dots = /^\.*/.exec(module)[0].length, parts = module.slice(dots).split('.').filter(Boolean);
      const bases = [];
      let dir = dirOf(path);
      if (dots) { for (let n = 1; n < dots; n++) dir = dirOf(dir.slice(0, -1)); bases.push(dir); }
      else for (;;) { bases.push(dir); if (!dir || key(dir) === key(root + '/') || key(dir).length <= key(root).length) break; dir = dirOf(dir.slice(0, -1)); }
      const file = p => known.get(key(p + '.py')) || known.get(key(p + '/__init__.py'));
      let found = false;
      for (const base of bases) {
        const here = base + parts.join('/');
        for (const n of names) { const sub = file(parts.length ? here + '/' + n : base + n); if (sub) { connect(path, sub, 'import'); found = true; } }
        const mod = parts.length ? file(here) : dots ? known.get(key(base + '__init__.py')) : null;
        if (mod && !(found && /__init__\.py$/i.test(mod))) { connect(path, mod, 'import'); found = true; }
        if (found) break;
      }
      if (!found) { if (dots) missing.push({ path, reason: 'uses ' + module }); else outside(path, parts[0]); }
    }
    if (i % 50 === 49) await new Promise(r => setTimeout(r));
  }

  for (const lang of ['cs', 'java']) {
    const group = typed.filter(f => f.lang === lang), declared = new Map(), spaces = new Set(group.flatMap(f => f.spaces));
    const everywhere = group.flatMap(f => f.global);
    for (const f of group) for (const t of f.types) declared.set(t, [...(declared.get(t) || []), f]);
    for (const f of group) {
      const uses = new Set([...f.uses, ...everywhere]);
      const sees = (d, type) => {
        const space = d.spaces[0] || '';
        if (lang === 'java') return space === (f.spaces[0] || '') || uses.has(space + '.*') || uses.has((space ? space + '.' : '') + type);
        return !space || d.spaces.some(s => uses.has(s) || f.spaces.some(own => own === s || own.startsWith(s + '.')));
      };
      for (const word of f.words) {
        const where = declared.get(word);
        if (!where || where.includes(f)) continue;
        const seen = where.filter(d => sees(d, word));
        if (seen.length && seen.length <= 5) seen.forEach(d => connect(f.path, d.path, word));      // a partial class can span files
      }
      for (const u of uses) {
        const inFolder = lang === 'cs' ? spaces.has(u) || [...spaces].some(s => u.startsWith(s + '.')) : [...spaces].some(s => u.startsWith(s + '.'));
        if (!inFolder) outside(f.path, u);
      }
    }
  }
  const label = e => { const l = [...e.labels]; return l.slice(0, 3).join(', ') + (l.length > 3 ? ' +' + (l.length - 3) : ''); };
  return { root, files, skipped, missing, external, edges: [...edges.values()].map(e => ({ from: e.from, to: e.to, label: label(e) })) };
}

// Groups of files that lead back to each other (Kosaraju's method, without recursion).
function codeCycles(files, edges) {
  const next = new Map(files.map(f => [f, []])), prev = new Map(files.map(f => [f, []]));
  for (const e of edges) { next.get(e.from)?.push(e.to); prev.get(e.to)?.push(e.from); }
  const order = [], seen = new Set(), groups = [];
  for (const start of files) {
    if (seen.has(start)) continue;
    seen.add(start);
    const stack = [[start, 0]];
    while (stack.length) {
      const top = stack[stack.length - 1], to = next.get(top[0])[top[1]++];
      if (to === undefined) { order.push(top[0]); stack.pop(); } else if (!seen.has(to) && next.has(to)) { seen.add(to); stack.push([to, 0]); }
    }
  }
  const done = new Set();
  for (const start of order.reverse()) {
    if (done.has(start)) continue;
    const group = [start]; done.add(start);
    for (let i = 0; i < group.length; i++) for (const p of prev.get(group[i])) if (!done.has(p)) { done.add(p); group.push(p); }
    if (group.length > 1) groups.push(group.sort());
  }
  return groups;
}

const codeMapEl = name => document.getElementById('codeMap' + name);
const codeMapDlg = codeMapEl('Dlg');
let codeMapRun = 0, codeMapData = null;
function updateCodeMapButton() { codeMapEl('Btn').hidden = codeMapPaths().length < 2; }
const codeMapName = p => { const root = codeMapData?.root ? codeMapData.root.replace(/\/?$/, '/') : ''; return root && key(p).startsWith(key(root)) ? p.slice(root.length) : p; };

function renderCodeMap() {
  const host = codeMapEl('Host'), lists = codeMapEl('Lists'), data = codeMapData;
  host.replaceChildren(); lists.replaceChildren();
  if (!data) return;
  const lang = codeMapEl('Lang').value, folders = codeMapEl('Show').value === 'folders', packages = codeMapEl('External').checked;
  const files = data.files.filter(p => lang === 'all' || codeLang(p) === lang), shown = new Set(files);
  const links = data.edges.filter(e => shown.has(e.from) && shown.has(e.to));
  const node = p => folders ? codeMapName(dirOf(p)).replace(/\/$/, '') || '(top folder)' : codeMapName(p);
  const rows = new Map(), paths = new Map(files.map(p => [codeMapName(p), p]));
  const add = (from, to, label) => { if (from === to) return; const id = from + '\n' + to, r = rows.get(id); if (r) r.count++; else rows.set(id, { from, to, label, count: 1 }); };
  links.forEach(e => add(node(e.from), node(e.to), e.label));
  if (packages) for (const [name, users] of data.external) for (const p of users) if (shown.has(p)) add(node(p), '📦 ' + name, 'package');
  const table = [...rows.values()].map(r => [r.from, r.to, folders ? plural(r.count, 'connection') : r.label]);
  const linked = new Set(links.flatMap(e => [e.from, e.to])), alone = files.filter(p => !linked.has(p)), cycles = codeCycles(files, links);
  codeMapEl('Status').textContent = plural(files.length, 'code file') + ' · ' + plural(links.length, 'connection') +
    (alone.length ? ' · ' + fmt(alone.length) + ' not connected' : '') + (data.skipped.length ? ' · ' + fmt(data.skipped.length) + ' not read' : '');
  const open = p => { codeMapDlg.close(); openDoc(p); };
  const list = (title, items, row) => {
    if (!items.length) return;
    const box = csvMake('details', 'csv-analysis'); box.append(csvMake('summary', '', title + ' · ' + fmt(items.length)));
    items.slice(0, 200).forEach(i => box.append(row(i)));
    if (items.length > 200) box.append(csvMake('p', '', 'And ' + fmt(items.length - 200) + ' more.'));
    lists.append(box);
  };
  const fileButton = p => { const b = csvMake('button', 'csv-btn', codeMapName(p)); b.type = 'button'; b.addEventListener('click', () => open(p)); return b; };
  list('Circular connections', cycles, g => csvMake('p', '', g.slice(0, 12).map(codeMapName).join(' ⇄ ') + (g.length > 12 ? ' and ' + (g.length - 12) + ' more' : '')));
  list('Files not connected', alone, p => { const d = csvMake('p'); d.append(fileButton(p)); return d; });
  list('Named files not found', data.missing.filter(m => shown.has(m.path)), m => csvMake('p', '', codeMapName(m.path) + ' ' + m.reason));
  list('Not read', data.skipped, m => csvMake('p', '', codeMapName(m.path) + ' · ' + m.reason));
  if (!table.length) { host.append(csvMake('p', '', files.length ? 'No connections found between these files.' : 'No code files of this kind.')); return; }
  const nodes = new Set(table.flatMap(r => [r[0], r[1]]));
  if (nodes.size > CODE_MAP_MAX_NODES || table.length > 1500) host.append(csvMake('p', 'mail-warn', 'Too large to draw completely: the first ' + fmt(CODE_MAP_MAX_NODES) + ' nodes are shown. Choose one language, or show folders.'));
  const graph = csvMake('div'); host.append(graph);
  renderCsvNetwork({ head: ['File', 'Uses', 'How'], data: table, path: 'code-map', host: graph,
    map: { options: { from: 0, to: 1, label: 2, arrangement: 'network' }, path: name => paths.get(name) || null, open,
           short: name => folders || name.startsWith('📦') ? name : name.split('/').slice(/(^|\/)(__init__|index)\.\w+$/.test(name) ? -2 : -1).join('/'),
           color: name => name.startsWith('📦') ? '#9ca3af' : folders ? '#0284c7' : CODE_LANGS[codeLang(name)]?.color || '#0284c7' } });
}

async function buildCodeMap() {
  const run = ++codeMapRun;
  codeMapData = null; renderCodeMap();
  codeMapEl('Scan').disabled = true; codeMapEl('Cancel').disabled = false;
  let data;
  try { data = await scanCodeMap(() => run === codeMapRun, (n, all) => { if (run === codeMapRun) codeMapEl('Status').textContent = 'Reading ' + fmt(n) + ' of ' + fmt(all) + ' files…'; }); }
  catch (e) { if (run === codeMapRun) codeMapEl('Status').textContent = 'The code map could not be built: ' + e.message; }
  if (run !== codeMapRun) return;
  codeMapEl('Scan').disabled = false; codeMapEl('Cancel').disabled = true;
  if (!data) return;
  codeMapData = data;
  const select = codeMapEl('Lang'), langs = Object.keys(CODE_LANGS).filter(id => data.files.some(p => codeLang(p) === id)), was = select.value;
  select.replaceChildren(new Option('All languages', 'all'), ...langs.map(id => new Option(CODE_LANGS[id].name, id)));
  select.value = langs.includes(was) ? was : 'all';
  codeMapEl('Legend').replaceChildren(...langs.map(id => { const s = csvMake('span', 'code-map-key', CODE_LANGS[id].name), dot = csvMake('i'); dot.style.background = CODE_LANGS[id].color; s.prepend(dot); return s; }));
  codeMapEl('Show').value = new Set(data.edges.flatMap(e => [e.from, e.to])).size > CODE_MAP_MAX_NODES ? 'folders' : 'files';
  renderCodeMap();
}
codeMapEl('Btn').addEventListener('click', () => { codeMapDlg.showModal(); buildCodeMap(); });
codeMapEl('Close').addEventListener('click', () => codeMapDlg.close());
codeMapDlg.addEventListener('close', () => { if (!codeMapDlg.open) { codeMapRun++; codeMapData = null; renderCodeMap(); } });
codeMapEl('Scan').addEventListener('click', buildCodeMap);
codeMapEl('Cancel').addEventListener('click', () => { codeMapRun++; codeMapEl('Scan').disabled = false; codeMapEl('Cancel').disabled = true; codeMapEl('Status').textContent = 'Stopped. Choose Refresh to build the map.'; });
for (const name of ['Show', 'Lang', 'External']) codeMapEl(name).addEventListener('change', renderCodeMap);

// Folder dashboard reuses the document checks without changing the open document or origin state.
const securityDlg = document.getElementById('securityDashDlg');
const securityStatus = document.getElementById('securityDashStatus');
const securityResults = document.getElementById('securityDashResults');
const securityScan = document.getElementById('securityDashScan');
const securityCancel = document.getElementById('securityDashCancel');
let securityRun = 0;
document.getElementById('securityDashBtn').addEventListener('click', () => {
  securityDlg.showModal(); securityStatus.textContent = 'Scan the current folder to review content findings.';
});
document.getElementById('securityDashClose').addEventListener('click', () => securityDlg.close());
securityDlg.addEventListener('close', () => { securityRun++; securityScan.disabled = false; securityCancel.disabled = true; });
securityCancel.addEventListener('click', () => {
  securityRun++; securityScan.disabled = false; securityCancel.disabled = true;
  securityStatus.textContent = 'Scan cancelled. Results below are partial.';
});
async function securityJump(path, line) {
  securityDlg.close();
  if (typeOf(path)?.id === 'pdf') { pdfGoTo = { path, page: line || 1 }; await openDoc(path); return; }
  if (!await openDoc(path)) return;
  if (line && MD_RE.test(path)) { showSourceLine(line); return; }
  if (line) {
    const dlg = document.getElementById('crossLineDlg');
    document.getElementById('crossLinePath').textContent = path + ' · line ' + fmt(line);
    document.getElementById('crossLineText').textContent = currentSource.split(/\r\n|\r|\n/)[line - 1] || '';
    dlg.showModal();
  }
}
securityScan.addEventListener('click', async () => {
  const run = ++securityRun;
  const paths = mdPaths.filter(p => typeOf(p) && !['media'].includes(typeOf(p).id) && !SKIP_DIRS.test(p));
  const unchecked = [];
  let scanned = 0, empty = 0, risk = 0, caution = 0, notes = 0, flagged = 0;
  const findings = [];
  securityResults.replaceChildren(); securityScan.disabled = true; securityCancel.disabled = false;
  try {
    for (let i = 0; i < paths.length; i++) {
      if (run !== securityRun) return;
      securityStatus.textContent = 'Scanning ' + fmt(i + 1) + ' of ' + fmt(paths.length);
      const path = paths[i], kind = typeOf(path).id;
      let report;
      try {
        if (kind === 'xlsx') { unchecked.push({ path, reason: 'Excel workbooks are not scanned' }); continue; }
        if (kind === 'pdf' || kind === 'eml') {
          const bytes = await readFolderBytes(path, kind === 'pdf' ? FOLDER_PDF_MAX_BYTES : FOLDER_EMAIL_MAX_BYTES);
          if (run !== securityRun) return;
          if (!bytes) { unchecked.push({ path, reason: 'Larger than ' + (kind === 'pdf' ? '25' : '10') + ' MB or unavailable' }); continue; }
          report = kind === 'pdf' ? await inspectPdf(bytes, () => run === securityRun)
            : folderReport(inspectEmail(bytes).findings.map(f => ({ ...f, why: 'An indicator, not proof. Headers can be forged and normal mail can match.' })));
        } else {
          const text = await readFolderSearchText(path);
          if (run !== securityRun) return;
          if (text === null) { unchecked.push({ path, reason: 'Larger than 2 MB or unavailable' }); continue; }
          if (!text.trim()) { empty++; scanned++; continue; }
          report = checkSafety(text, path);
        }
      } catch (e) { unchecked.push({ path, reason: 'Could not be checked: ' + (e?.message || 'damaged file') }); continue; }
      if (run !== securityRun) return;
      scanned++;
      risk += report.counts.risk; caution += report.counts.caution; notes += report.counts.note;
      if (report.findings.length) { flagged++; findings.push({ path, report }); }
    }
    if (run !== securityRun) return;
    const order = { risk: 0, caution: 1, safe: 2 };
    findings.sort((a,b) => order[a.report.level] - order[b.report.level] || a.path.localeCompare(b.path));
    securityStatus.textContent = fmt(scanned) + ' scanned (' + fmt(empty) + ' empty) · ' + fmt(unchecked.length) +
      ' not checked · ' + fmt(flagged) + ' files with findings · ' + fmt(risk) + ' risks · ' +
      fmt(caution) + ' cautions · ' + fmt(notes) + ' notes.';
    const summary = csvMake('div', 'csv-bar');
    const select = csvMake('select', 'csv-btn'); select.setAttribute('aria-label', 'Filter findings by severity');
    for (const [v, label] of [['all','All findings'],['risk','Risks'],['caution','Cautions'],['note','Notes']]) {
      const option = csvMake('option', '', label); option.value = v; select.append(option);
    }
    summary.append(select); securityResults.append(summary);
    if (unchecked.length) securityResults.append(uncheckedList(unchecked));
    const list = csvMake('div', 'csv-connections'); securityResults.append(list);
    function render() {
      list.replaceChildren();
      let rendered = 0;
      for (const item of findings) {
        const fs = item.report.findings.filter(f => select.value === 'all' || f.level === select.value);
        if (!fs.length) continue;
        if (rendered++ >= 500) { list.append(csvMake('p', 'csv-info', 'Display limited to 500 files. Filter by severity to narrow results.')); break; }
        const card = csvMake('details', 'csv-analysis');
        card.append(csvMake('summary', '', item.path + ' · ' + item.report.level));
        for (const f of fs) {
          const section = csvMake('div', 'csv-profile-card');
          section.append(csvMake('strong', '', f.level.toUpperCase() + ' · ' + f.title + ' (' + fmt(f.count) + ')'),
            csvMake('p', 'csv-info', f.why));
          for (const it of f.items) {
            const row = csvMake('button', 'folder-find-result', (it.line ? (typeOf(item.path).id === 'pdf' ? 'Page ' : 'Line ') + fmt(it.line) + ' · ' : '') + it.what);
            row.type = 'button'; row.addEventListener('click', () => securityJump(item.path, it.line)); section.append(row);
          }
          if (f.count > f.items.length) section.append(csvMake('p', 'csv-info', 'Additional occurrences: ' + fmt(f.count - f.items.length)));
          card.append(section);
        }
        const open = csvMake('button', 'csv-btn', 'Open file'); open.type = 'button';
        open.addEventListener('click', () => securityJump(item.path, null)); card.append(open); list.append(card);
      }
      if (!rendered) list.append(csvMake('p', 'csv-info', 'No findings in this category.'));
    }
    select.addEventListener('change', render); render();
  } catch (e) { if (run === securityRun) securityStatus.textContent = 'Scan failed: ' + e.message; }
  finally { if (run === securityRun) { securityScan.disabled = false; securityCancel.disabled = true; } }
});
// Identifier search uses the same bounded, scoped reader as folder Find.
const crossDlg = document.getElementById('crossRefDlg');
const crossQuery = document.getElementById('crossRefQuery');
const crossStatus = document.getElementById('crossRefStatus');
const crossResults = document.getElementById('crossRefResults');
const crossScan = document.getElementById('crossRefScan');
const crossCancel = document.getElementById('crossRefCancel');
let crossRun = 0;
document.getElementById('crossRefBtn').addEventListener('click', () => {
  crossDlg.showModal(); crossQuery.focus();
});
document.getElementById('crossRefClose').addEventListener('click', () => crossDlg.close());
crossDlg.addEventListener('close', () => { crossRun++; crossScan.disabled = false; crossCancel.disabled = true; });
crossCancel.addEventListener('click', () => { crossRun++; crossScan.disabled = false; crossCancel.disabled = true; crossStatus.textContent = 'Search cancelled.'; });
crossQuery.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); if (!crossScan.disabled) crossScan.click(); } });
function crossPattern(query, whole, matchCase) {
  const literal = [...query].map(c => '\\^.*+?()[]{}|'.includes(c) || c.charCodeAt(0) === 36 ? '\\' + c : c).join('');
  return new RegExp(whole ? '(?<![\\p{L}\\p{N}_])(?:' + literal + ')(?![\\p{L}\\p{N}_])' : literal,
    'gu' + (matchCase ? '' : 'i'));
}
async function crossJump(path, line, query) {
  crossDlg.close();
  if (typeOf(path)?.id === 'pdf') { pdfGoTo = { path, page: line, query }; await openDoc(path); return; }
  if (typeOf(path)?.id === 'eml') {
    if (await openDoc(path)) { openFind(); findInput.value = query; runFind(false); }
    return;
  }
  if (!await openDoc(path)) return;
  if (MD_RE.test(path)) { showSourceLine(line); return; }
  const showLine = () => {
    const dlg = document.getElementById('crossLineDlg');
    document.getElementById('crossLinePath').textContent = path + ' · line ' + fmt(line);
    document.getElementById('crossLineText').textContent = currentSource.split(/\r\n|\r|\n/)[line - 1] || '';
    dlg.showModal();
  };
  const code = output.querySelector('.code-text code');
  if (!code || code.textContent.replace(/\r\n|\r/g, '\n') !== currentSource.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n')) { showLine(); return; }
  const text = code.textContent;
  const breaks = [...text.matchAll(/\r\n|\r|\n/g)];
  const start = line <= 1 ? 0 : (breaks[line - 2]?.index ?? text.length) + (breaks[line - 2]?.[0].length ?? 0);
  const end = breaks[line - 1]?.index ?? text.length;
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let node, offset = 0, started = false;
  while ((node = walker.nextNode())) {
    const next = offset + node.length;
    if (!started && start <= next) { range.setStart(node, Math.max(0, start - offset)); started = true; }
    if (started && end <= next) {
      range.setEnd(node, Math.max(0, end - offset));
      if (canHighlight) CSS.highlights.set('find-current', new Highlight(range));
      scrollToRange(range); return;
    }
    offset = next;
  }
  showLine();
}
document.getElementById('crossLineClose').addEventListener('click', () => document.getElementById('crossLineDlg').close());
crossScan.addEventListener('click', async () => {
  const query = crossQuery.value.trim();
  if (!query) { crossStatus.textContent = 'Enter an identifier or text.'; return; }
  let pattern;
  try { pattern = crossPattern(query, document.getElementById('crossRefWord').checked, document.getElementById('crossRefCase').checked); }
  catch { crossStatus.textContent = 'Invalid search.'; return; }
  const run = ++crossRun, paths = mdPaths.filter(p => typeOf(p) && !['xlsx', 'media'].includes(typeOf(p).id) && !SKIP_DIRS.test(p));
  crossResults.replaceChildren(); crossScan.disabled = true; crossCancel.disabled = false;
  const skipped = [];
  let matches = 0, files = 0, shown = 0;
  const maxShown = 2000;
  try {
    for (let i = 0; i < paths.length; i++) {
      if (run !== crossRun) return;
      crossStatus.textContent = 'Searching ' + fmt(i + 1) + ' of ' + fmt(paths.length);
      const path = paths[i], read = await readFolderContents(path, () => run === crossRun);
      if (run !== crossRun) return;
      if (read.reason) { skipped.push({ path, reason: read.reason }); continue; }
      if (read.partial) skipped.push({ path, reason: 'Only the first ' + FOLDER_PDF_MAX_PAGES + ' pages were searched' });
      const lines = read.text.split(/\r\n|\r|\n/);
      let group = null;
      for (let n = 0; n < lines.length; n++) {
        pattern.lastIndex = 0;
        let count = 0, first = 0;
        for (let m; (m = pattern.exec(lines[n]));) if (!count++) first = m.index;
        if (!count) continue;
        if (!group) { files++; group = document.createElement('section'); group.className = 'csv-profile-card'; }
        matches += count;
        if (shown >= maxShown) continue;
        if (!group.isConnected) { group.append(csvMake('strong', '', path)); crossResults.append(group); }
        const row = csvMake('button', 'folder-find-result'); row.type = 'button';
        row.append(csvMake('span', 'folder-find-path', (read.unit === 'page' ? 'Page ' : 'Line ') + fmt(n + 1) + ' · ' + fmt(count) + ' match(es)'),
          csvMake('span', 'folder-find-snippet', read.unit === 'page' ? textAround(lines[n], first) : lines[n].trim().slice(0, 300)));
        row.addEventListener('click', () => crossJump(path, n + 1, query));
        group.append(row); shown++;
      }
    }
    crossStatus.textContent = fmt(matches) + ' matches in ' + fmt(files) + ' files · ' + fmt(skipped.length) +
      ' not fully searched' + (shown >= maxShown ? ' · Display limited to 2,000 matching lines' : '');
    if (skipped.length) crossResults.prepend(uncheckedList(skipped, 'Not fully searched'));
  } catch (e) { if (run === crossRun) crossStatus.textContent = 'Search failed: ' + e.message; }
  finally { if (run === crossRun) { crossScan.disabled = false; crossCancel.disabled = true; } }
});
// Resolve references lexically against the selected root. Only paths in the
// selected file list are read, and external addresses are ignored.
function dependencyTarget(path, href, root) {
  if (!href || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href)) return null;
  let p = href.split(/[?#]/)[0];
  try { p = decodeURIComponent(p); } catch { return null; }
  p = p.replace(/\\/g, '/');
  if (!p || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(p)) return null;
  const base = key(root).split('/').filter(Boolean);
  const parts = p.startsWith('/') ? [...base] : dirOf(norm(path)).split('/').filter(Boolean);
  if (parts.length < base.length || base.some((v,i) => v !== parts[i]?.toLowerCase())) return null;
  for (const segment of p.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') { if (parts.length <= base.length) return null; parts.pop(); }
    else parts.push(segment);
  }
  return parts.join('/');
}

const dependencyDlg = document.getElementById('dependencyMapDlg');
let dependencyCancelled = false;
document.getElementById('dependencyMapBtn').addEventListener('click', () => {
  dependencyDlg.showModal();
  document.getElementById('dependencyMapStatus').textContent = 'Scan Markdown files in the current folder.';
});
document.getElementById('dependencyClose').addEventListener('click', () => { dependencyCancelled = true; dependencyDlg.close(); });
dependencyDlg.addEventListener('cancel', () => { dependencyCancelled = true; });
document.getElementById('dependencyCancel').addEventListener('click', () => { dependencyCancelled = true; });
document.getElementById('dependencyScan').addEventListener('click', async () => {
  const status = document.getElementById('dependencyMapStatus'), result = document.getElementById('dependencyResults');
  const scan = document.getElementById('dependencyScan'), cancel = document.getElementById('dependencyCancel');
  const paths = mdPaths.filter(p => MD_RE.test(p)), known = new Map(mdPaths.map(p => [key(p), p]));
  if (source === 'local') for (const entry of fileMap.values()) known.set(key(entry.path), entry.path);
  const root = source === 'app' ? repoRoot : (paths.length ? rootOf(paths[0]) : '');
  dependencyCancelled = false; scan.disabled = true; cancel.disabled = false; result.replaceChildren();
  const edges = []; let scanned = 0, skipped = 0, limited = 0;
  try {
    for (const path of paths) {
      if (dependencyCancelled) break;
      if (scanned + skipped >= 2000 || edges.length >= 10000) { limited = paths.length - scanned - skipped; break; }
      const text = await readFolderSearchText(path, 1024 * 1024);
      if (text === null) { skipped++; continue; }
      scanned++;
      // Marked tokenization keeps fenced code and comments out of link extraction.
      const tokens = md.lexer(text);
      const collect = items => {
        for (const t of items || []) {
          if (edges.length >= 10000) return;
          if ((t.type === 'link' || t.type === 'image') && t.href) {
            const target = dependencyTarget(path, t.href, root);
            if (target && (known.has(key(target)) || DOC_RE.test(target))) edges.push({ from: path, to: known.get(key(target)) || target, missing: !known.has(key(target)) });
          }
          if (t.type !== 'code' && t.type !== 'codespan' && t.type !== 'html') {
            if (t.tokens) collect(t.tokens);
            if (t.items) collect(t.items);
            if (t.header) t.header.forEach(c => collect(c.tokens));
            if (t.rows) t.rows.forEach(row => row.forEach(c => collect(c.tokens)));
          }
        }
      };
      collect(tokens);
      status.textContent = 'Scanning ' + fmt(scanned + skipped) + ' of ' + fmt(paths.length) + ' files…';
    }
    status.textContent = (dependencyCancelled ? 'Scan cancelled. ' : 'Scan complete. ') + fmt(scanned) + ' files scanned · ' +
      fmt(skipped) + ' unreadable or oversized · ' + fmt(limited) + ' not scanned · ' + fmt(edges.length) + ' references';
    const modes = csvMake('div', 'csv-bar'), list = csvMake('div', 'csv-connections');
    const fileButton = path => {
      const button = csvMake('button', 'csv-btn', path);
      button.type = 'button';
      button.addEventListener('click', () => { dependencyDlg.close(); openDoc(path); });
      return button;
    };
    const targetNode = e => {
      if (e.missing) return csvMake('span', 'csv-connection-node dependency-missing', e.to + ' (missing)');
      if (!mdPaths.includes(e.to)) return csvMake('span', 'csv-connection-node', e.to);
      return fileButton(e.to);
    };
    const render = mode => {
      list.replaceChildren();
      if (mode === 'Connections') {
        const groups = new Map();
        for (const e of edges) { if (!groups.has(e.from)) groups.set(e.from, []); groups.get(e.from).push(e); }
        for (const [from, targets] of [...groups].slice(0, 200)) {
          const row = csvMake('div', 'csv-connection-row'), dest = csvMake('div', 'csv-connection-targets');
          row.append(fileButton(from), dest);
          for (const e of targets.slice(0, 50)) {
            const edge = csvMake('div', 'csv-connection-edge');
            edge.append(csvMake('span', 'csv-connection-arrow', '→'), targetNode(e)); dest.append(edge);
          }
          list.append(row);
        }
        if (groups.size > 200 || [...groups.values()].some(v => v.length > 50)) list.append(csvMake('p', 'csv-info', 'Graph display limited to 200 sources and 50 targets per source. Use List for more.'));
      } else {
        let offset = 0;
        const more = csvMake('button', 'csv-btn', 'Show more'); more.type = 'button';
        const append = () => {
          more.remove();
          const entries = mode === 'Missing' ? edges.filter(e => e.missing) : edges;
          for (const e of entries.slice(offset, offset + 200)) {
            const row = csvMake('div', 'csv-profile-card');
            row.append(fileButton(e.from), csvMake('span', 'csv-connection-arrow', '→'), targetNode(e)); list.append(row);
          }
          offset += 200; if (offset < entries.length) list.append(more);
          if (!entries.length) list.append(csvMake('p', 'csv-info', 'No references in this view.'));
        };
        more.addEventListener('click', append); append();
      }
    };
    for (const label of ['Connections', 'List', 'Missing']) {
      const b = csvMake('button', 'csv-btn', label); b.type = 'button'; b.addEventListener('click', () => render(label)); modes.append(b);
    }
    result.append(modes, list); render('Connections');
  } catch (e) { status.textContent = 'Scan stopped. ' + e.message; }
  finally { scan.disabled = false; cancel.disabled = true; }
});

wireDropdown(document.getElementById('compareMenuBtn'), document.getElementById('compareMenu'), {
  onSelect: item => {
    if (item.id === 'cmpBtn') openCompare();
    else if (item.id === 'folderCompareBtn') openFolderCompare();
    // Side-by-side reading handles its own click.
  }
});
const documentMenuBtn = document.getElementById('documentMenuBtn');
const splitTextBtn = document.getElementById('splitTextBtn');
const documentMenu = document.getElementById('documentMenu');
const documentMenuGroup = document.getElementById('documentMenuGroup');
function updateDocumentMenuAvailability() {
  const kind = currentPath ? typeOf(currentPath) : null;
  splitTextBtn.disabled = !(kind && kind.id !== 'xlsx' && !currentBinary && typeof currentSource === 'string');
  const items = [...documentMenu.querySelectorAll('[role^="menuitem"]')];
  for (const item of items) item.hidden = item.disabled;
  const available = items.some(item => !item.hidden);
  documentMenuGroup.hidden = !available;
  if (!available) {
    documentMenu.hidden = true;
    documentMenuBtn.setAttribute('aria-expanded', 'false');
  }
}
wireDropdown(documentMenuBtn, documentMenu);

const splitTextDlg = document.getElementById('splitTextDlg');
const splitSeparator = document.getElementById('splitSeparator');
const splitCustomWrap = document.getElementById('splitCustomWrap');
const splitCustom = document.getElementById('splitCustom');
const splitFillOrder = document.getElementById('splitFillOrder');
const splitColumnCount = document.getElementById('splitColumnCount');
const splitTextInfo = document.getElementById('splitTextInfo');
const splitPreview = document.getElementById('splitPreview');
const splitCopyBtn = document.getElementById('splitCopyBtn');
const splitSaveBtn = document.getElementById('splitSaveBtn');
let splitRows = [];

function makeSplitRows() {
  const source = currentSource || '';
  if (source.length > 2 * 1024 * 1024) throw new Error('This tool supports files up to 2 MB to keep the preview responsive.');
  const mode = splitSeparator.value;
  let tokens;
  if (mode === 'whitespace') tokens = source.trim() ? source.trim().split(/\s+/) : [];
  else if (mode === 'custom') {
    const delimiter = splitCustom.value;
    if (!delimiter) throw new Error('Enter a custom separator.');
    tokens = source.split(delimiter);
  } else {
    const delimiter = mode === 'tab' ? '\t' : mode;
    tokens = parseDelimited(source, delimiter).flat();
  }
  tokens = tokens.map(token => String(token).trim()).filter(Boolean);
  if (tokens.length > 100000) throw new Error('The split result exceeds 100,000 tokens.');
  const columns = Math.max(1, Math.min(50, Number.parseInt(splitColumnCount.value, 10) || 1));
  splitColumnCount.value = columns;
  if (!tokens.length) return [];
  const rowCount = Math.ceil(tokens.length / columns);
  const rows = Array.from({ length: rowCount }, () => Array(columns).fill(''));
  for (let i = 0; i < tokens.length; i++) {
    const row = splitFillOrder.value === 'down' ? i % rowCount : Math.floor(i / columns);
    const column = splitFillOrder.value === 'down' ? Math.floor(i / rowCount) : i % columns;
    rows[row][column] = tokens[i];
  }
  return rows;
}

function refreshSplitPreview() {
  splitCustomWrap.hidden = splitSeparator.value !== 'custom';
  splitPreview.replaceChildren();
  splitRows = [];
  try {
    splitRows = makeSplitRows();
    if (!splitRows.length) {
      splitTextInfo.textContent = 'No words were found.';
      splitCopyBtn.disabled = splitSaveBtn.disabled = true;
      return;
    }
    const table = document.createElement('table');
    const body = document.createElement('tbody');
    for (const values of splitRows.slice(0, 500)) {
      const tr = document.createElement('tr');
      for (const value of values) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      }
      body.append(tr);
    }
    table.append(body);
    splitPreview.append(table);
    const count = splitRows.reduce((sum, row) => sum + row.filter(Boolean).length, 0);
    splitTextInfo.textContent = fmt(count) + ' tokens · ' + fmt(splitRows.length) + ' rows · ' + fmt(splitRows[0].length) +
      ' columns' + (splitRows.length > 500 ? ' · showing first 500 rows' : '');
    splitCopyBtn.disabled = splitSaveBtn.disabled = false;
  } catch (error) {
    splitTextInfo.textContent = error.message;
    splitCopyBtn.disabled = splitSaveBtn.disabled = true;
  }
}

splitTextBtn.addEventListener('click', () => {
  splitSeparator.value = 'whitespace';
  splitCustom.value = '';
  splitFillOrder.value = 'across';
  splitColumnCount.value = 4;
  refreshSplitPreview();
  splitTextDlg.showModal();
});
for (const control of [splitSeparator, splitCustom, splitFillOrder, splitColumnCount]) {
  control.addEventListener('input', refreshSplitPreview);
  control.addEventListener('change', refreshSplitPreview);
}
splitCopyBtn.addEventListener('click', async () => {
  const text = splitRows.map(row => row.join('\t')).join('\r\n');
  showToast(await copyToClipboard(text) ? 'Split table copied as tab-separated cells.' : 'Could not copy the split table.');
});
splitSaveBtn.addEventListener('click', async () => {
  const csv = splitRows.map(row => row.map(value => /[",\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value).join(',')).join('\r\n');
  const base = (currentPath || 'text').split('/').pop().replace(/\.[^.]+$/, '');
  try {
    const saved = await saveFileAs(new Blob([String.fromCharCode(0xFEFF) + csv], { type: 'text/csv;charset=utf-8' }), base + '-split.csv',
      { description: 'CSV table', accept: { 'text/csv': ['.csv'] } });
    if (saved) showToast('Saved “' + saved + '”.');
  } catch (error) { showToast('Saving failed: ' + error.message); }
});
document.getElementById('splitCloseBtn').addEventListener('click', () => splitTextDlg.close());

const fixErrorsDlg = document.getElementById('fixErrorsDlg');
const fixErrorsBtn = document.getElementById('fixErrorsBtn');
const fixIssueList = document.getElementById('fixIssueList');

function fixIssue(text, actionText, action, sourceLine) {
  const li = document.createElement('li');
  if (sourceLine > 0) {
    const jump = document.createElement('button'); jump.type = 'button'; jump.className = 'fix-issue-jump';
    jump.textContent = `${text} · line ${fmt(sourceLine)}`;
    jump.title = 'Show this location in the document source';
    jump.addEventListener('click', () => { fixErrorsDlg.close(); showSourceLine(sourceLine); });
    li.append(jump);
  } else li.append(document.createTextNode(text));
  if (actionText && action) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'btn secondary';
    button.textContent = actionText; button.addEventListener('click', action); li.append(button);
  }
  fixIssueList.append(li);
}

function fixSourceLineForText(text) {
  if (!text) return 0;
  const at = currentSource.indexOf(text);
  return at < 0 ? 0 : currentSource.slice(0, at).split(/\r\n|\r|\n/).length;
}

function guessUntaggedBlock(lines) {
  const block = lines.join('\n').trim();
  if (!block || lines.some(line => /^\s*(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|```|~~~)/.test(line))) return null;
  const mathCharsOnly = !/[^\sA-Za-z0-9\\{}()+\-*\/=^_<>|.,:;]/.test(block);
  const startsMath = /^\\(?:frac|sqrt|sum|prod|int|lim|alpha|beta|gamma|theta|pi|begin|partial|cdot|times|infty)\b/.test(block) ||
    /^[A-Za-z][\w]*\s*(?:[_^=<>])/.test(block) || /^[A-Za-z][\w]*\([^)]*\)\s*=/.test(block);
  if (mathCharsOnly && startsMath)
    return { type: 'math', tag: 'math' };

  const checks = [
    ['python', /^(?:\s*(?:from\s+\w[\w.]*\s+import\b|import\s+\w|def\s+\w+\s*\(|class\s+\w+\s*[:(]|print\s*\(|if\s+.+:|for\s+.+\s+in\s+.+:|return\b))/],
    ['javascript', /^(?:\s*(?:const|let|var|function|export|import)\b|\s*(?:console\.(?:log|warn|error)|document\.|window\.)|\s*=>)/],
    ['powershell', /^(?:\s*(?:#requires\b|param\s*\(|\$[\w:]+\s*=|Write-(?:Host|Output|Error)\b|Get-\w+\b|Set-\w+\b|function\s+\w+))/i],
    ['csharp', /^(?:\s*(?:using\s+[\w.]+;|namespace\s+[\w.]+|public\s+(?:static\s+)?(?:class|void|int|string)\b|Console\.(?:Write|Read)))/],
    ['bash', /^(?:\s*(?:#!\s*\/|set\s+-[a-z]|echo\s|if\s+\[\[?|for\s+\w+\s+in\b|function\s+\w+|(?:cd|grep|awk|sed)\s))/],
    ['sql', /^(?:\s*(?:SELECT\b|INSERT\s+INTO\b|UPDATE\s+\w+\s+SET\b|CREATE\s+(?:TABLE|VIEW)\b|DELETE\s+FROM\b))/i],
    ['html', /^(?:\s*(?:<!doctype\s+html|<\/?(?:html|head|body|script|style|div|section|p|table)\b))/i],
    ['json', /^\s*["[{]/]
  ];
  for (const [tag, re] of checks) {
    const matches = lines.filter(line => re.test(line)).length;
    if (lines.length < 2 || matches < 2) continue;
    if (tag === 'json') {
      try { JSON.parse(block); } catch { continue; }
    }
    return { type: tag === 'html' && /<script\b/i.test(block) ? 'script' : 'code', tag };
  }
  return null;
}

function addMissingFormatTags(text) {
  const parts = text.split(/(\r\n|\r|\n)/), rows = [];
  let offset = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i], eol = parts[i + 1] || '';
    rows.push({ text: line, eol, start: offset, end: offset + line.length });
    offset += line.length + eol.length;
  }
  const counts = new Map();
  for (const row of rows) if (row.eol) counts.set(row.eol, (counts.get(row.eol) || 0) + 1);
  const eol = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || '\n';
  const inserts = [], tagged = [];
  let frontMatter = rows[0]?.text === '---', fence = null;
  for (let i = 0; i < rows.length;) {
    const line = rows[i].text;
    if (frontMatter) {
      if (i > 0 && /^(?:---|\.\.\.)\s*$/.test(line)) frontMatter = false;
      i++; continue;
    }
    const openFence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (new RegExp(`^ {0,3}${fence.char}{${fence.length},}[ \\t]*$`).test(line)) fence = null;
      i++; continue;
    }
    if (openFence) { fence = { char: openFence[1][0], length: openFence[1].length }; i++; continue; }
    if (!line.trim() || /^(?: {4,}|\t)/.test(line)) { i++; continue; }
    const first = i;
    while (i < rows.length && rows[i].text.trim() && !/^(?: {4,}|\t)/.test(rows[i].text) && !/^ {0,3}(?:`{3,}|~{3,})/.test(rows[i].text)) i++;
    const end = i - 1, blockLines = rows.slice(first, i).map(row => row.text);
    const inferred = guessUntaggedBlock(blockLines);
    if (inferred) {
      const opener = inferred.tag === 'math' ? '$$' : `\`\`\`${inferred.tag}`;
      const closer = inferred.tag === 'math' ? '$$' : '```';
      inserts.push({ at: rows[first].start, text: opener + eol });
      inserts.push({ at: rows[end].end, text: eol + closer });
      tagged.push({ ...inferred, line: first + 1 });
    }
  }
  for (const item of inserts.sort((a, b) => b.at - a.at)) text = text.slice(0, item.at) + item.text + text.slice(item.at);
  return { text, tagged };
}

function safeFormattingPlan(text) {
  const tagPlan = addMissingFormatTags(text);
  text = tagPlan.text;
  const parts = text.split(/(\r\n|\r|\n)/), rows = [];
  for (let i = 0; i < parts.length; i += 2) {
    if (i === parts.length - 1 && parts[i] === '') continue; // split's empty tail after a final newline
    rows.push({ text: parts[i], eol: parts[i + 1] || '' });
  }
  const eolCounts = new Map();
  for (const row of rows) if (row.eol) eolCounts.set(row.eol, (eolCounts.get(row.eol) || 0) + 1);
  const eol = [...eolCounts].sort((a, b) => b[1] - a[1])[0]?.[0] || '\n';
  let result = '', fence = null, inIndentedCode = false, frontMatter = rows[0]?.text === '---', blankRun = 0, trailing = 0, blankRuns = 0;
  const trailingLines = [], blankRunLines = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (frontMatter) {
      result += row.text + row.eol;
      if (index > 0 && /^(?:---|\.\.\.)\s*$/.test(row.text)) frontMatter = false;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(row.text);
    if (!fence && open) { fence = { char: open[1][0], length: open[1].length }; blankRun = 0; result += row.text + row.eol; continue; }
    if (fence) {
      result += row.text + row.eol;
      const close = new RegExp(`^ {0,3}${fence.char === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`).test(row.text);
      if (close) fence = null;
      continue;
    }
    const indentedCode = /^(?: {4,}|\t)/.test(row.text);
    if (indentedCode || (inIndentedCode && !row.text.trim())) {
      inIndentedCode = true; blankRun = 0; result += row.text + row.eol; continue;
    }
    inIndentedCode = false;
    if (!row.text.trim() && row.eol) {
      blankRun++;
      if (blankRun > 1) { if (blankRun === 2) { blankRuns++; blankRunLines.push(index + 1); } continue; }
      result += row.eol; continue;
    }
    blankRun = 0;
    const trimmed = row.text.replace(/[ \t]{3,}$/, match => { trailing++; trailingLines.push(index + 1); return '  '; });
    result += trimmed + row.eol;
  }
  const missingFinal = !!text && !/(?:\r\n|\r|\n)$/.test(text);
  if (missingFinal) result += eol;
  return { result, trailing, blankRuns, missingFinal, trailingLines, blankRunLines, finalLine: rows.length || 1, tagged: tagPlan.tagged };
}

async function refreshFixIssues() {
  const scanPath = currentPath, scanText = currentSource;
  fixIssueList.replaceChildren();
  document.getElementById('fixIssueStatus').textContent = 'Checking formatting, links, encoding and document warnings…';
  const plan = safeFormattingPlan(scanText);
  const { trailing, blankRuns, missingFinal } = plan;
  if (trailing) fixIssue(`${fmt(trailing)} line(s) have more than two trailing spaces. Cleanup preserves deliberate two-space Markdown line breaks.`, null, null, plan.trailingLines[0]);
  if (blankRuns) fixIssue(`${fmt(blankRuns)} run(s) have extra blank lines.`, null, null, plan.blankRunLines[0]);
  if (missingFinal) fixIssue('The file does not end with a newline.', null, null, plan.finalLine);
  for (const item of plan.tagged) fixIssue(`Unformatted ${item.type} block detected; cleanup will wrap it in a ${item.tag === 'math' ? 'math' : item.tag + ' code'} fence.`, null, null, item.line);
  const formattingSummary = document.getElementById('fixFormattingSummary');
  const tagCounts = new Map();
  for (const item of plan.tagged) tagCounts.set(item.tag, (tagCounts.get(item.tag) || 0) + 1);
  const tagSummary = [...tagCounts].map(([tag, count]) => `add ${fmt(count)} ${tag} tag(s)`).join(', ');
  const actions = [trailing && `${fmt(trailing)} trailing-space line(s)`, blankRuns && `${fmt(blankRuns)} extra blank-line run(s)`, missingFinal && 'add final newline', tagSummary].filter(Boolean);
  formattingSummary.textContent = actions.length ? `Proposed: ${actions.join(' · ')}. Code and script fences display as text and never run. Existing fences, indented code, and YAML front matter are preserved; review before applying.` : 'No safe formatting cleanup is needed.';
  document.getElementById('fixFormattingApply').disabled = plan.result === scanText;

  try { await checkBrokenLinks(); } catch { }
  if (scanPath !== currentPath || scanText !== currentSource) return;
  const brokenLinks = linkEntries.filter(e => e.a.classList.contains('link-broken'));
  for (const entry of brokenLinks) {
    const href = entry.a.dataset.origHref || entry.a.getAttribute('href') || '';
    const label = entry.a.textContent.trim() || '(unnamed link)';
    const line = Number(entry.a.closest('[data-src-line]')?.dataset.srcLine) || fixSourceLineForText(href);
    fixIssue(`Broken reference “${label}” → ${href}`, 'Find in source', () => {
      fixErrorsDlg.close(); openFind();
      if (!replaceMode) setReplaceMode(true);
      findInput.value = href; replaceInput.value = '';
      runFind(false); updateSourceMatches(); showSourceMatch();
    }, line);
  }

  if (currentInfo?.note) fixIssue(`Encoding: ${/UTF-32/i.test(currentInfo.name) ? 'UTF-32 was detected, but the viewer cannot decode it reliably enough to create a corrected copy. Use a UTF-32-aware editor to convert it.' : currentInfo.note}`);
  if (currentInfo && !/UTF-8|ASCII/i.test(currentInfo.name) && !/UTF-32/i.test(currentInfo.name)) {
    fixIssue(`Detected ${currentInfo.name}. Save a UTF-8 copy if the decoded text looks correct.`, 'Save UTF-8 copy', async () => {
      const base = fileName(currentPath).replace(/\.md$/i, '');
      try {
        const saved = await saveFileAs(new Blob([currentSource], { type: 'text/markdown;charset=utf-8' }), `${base}-utf8.md`,
          { description: 'Markdown UTF-8 copy', accept: { 'text/markdown': ['.md', '.markdown'] } });
        if (saved) showToast(`Saved “${saved}” as UTF-8. Review the text to confirm the original encoding decoded correctly.`);
      } catch (e) { showToast(`Could not save the UTF-8 copy: ${e.message}`); }
    });
  }
  lastInspection = inspectCharacters(scanText, currentInfo);
  for (const item of [...lastInspection.zeroWidth, ...lastInspection.hidden]) {
    const count = item.count - item.benign;
    if (!count || !CHAR_KINDS[item.kind]?.warn) continue;
    fixIssue(`${charName(item.cp)} (${uPlus(item.cp)}) appears ${fmt(count)} time(s). Review before removing it.`, 'Review characters', () => { fixErrorsDlg.close(); showInspection(); }, [...item.lines][0]);
  }
  for (const item of lastInspection.placeholders) {
    fixIssue(`${item.kind}: “${item.text}” appears ${fmt(item.count)} time(s).`, 'Review characters', () => { fixErrorsDlg.close(); showInspection(); }, [...item.lines][0]);
  }
  if (lastSafety?.source === scanText) {
    for (const finding of lastSafety.findings || []) {
      if (finding.level === 'note') continue;
      for (const item of finding.items || []) {
        const review = finding.blocked
          ? ' The viewer blocks or removes this content; review before editing.'
          : ' Review this finding before editing.';
        fixIssue(`${finding.title}: ${item.what}.${review}`, null, null, item.line);
      }
    }
  }
  if (!fixIssueList.children.length) fixIssue('No automatically detectable issues were found.');
  document.getElementById('fixIssueStatus').textContent = `${fmt(fixIssueList.children.length)} item(s) to review · no edits have been applied.`;
}

fixErrorsBtn.addEventListener('click', async () => {
  if (typeOf(currentPath)?.id !== 'md') return;
  document.getElementById('fixSave').disabled = !isEdited();
  if (!fixErrorsDlg.open) fixErrorsDlg.showModal();
  await refreshFixIssues();
});

document.getElementById('fixFormattingApply').addEventListener('click', async () => {
  const fixed = safeFormattingPlan(currentSource).result;
  if (fixed === currentSource) return;
  applyEdit(fixed, 'Applied safe formatting cleanup. Changes are unsaved; use Save to keep them.');
  document.getElementById('fixSave').disabled = !isEdited();
  await refreshFixIssues();
});
document.getElementById('fixSave').addEventListener('click', async () => {
  await saveEdited();
  document.getElementById('fixSave').disabled = !isEdited();
});
document.getElementById('fixClose').addEventListener('click', () => fixErrorsDlg.close());

wireDropdown(document.getElementById('themeBtn'), document.getElementById('themeMenu'), {
  onSelect: item => {
    applyTheme(item.dataset.theme, true);
    if (currentPath) renderDiagrams(output);
  }
});
function setCopyMenu(open) {
  copyMenu.hidden = !open;
  copyBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    // Open towards the side with room: under the button's right edge, or its left edge when the
    // button sits near the left of the window (e.g. when the toolbar wraps).
    copyMenu.classList.remove('align-left');
    if (copyMenu.getBoundingClientRect().left < 8) copyMenu.classList.add('align-left');
    copyMenu.querySelector('button').focus();
  }
}
copyBtn.addEventListener('click', ev => { ev.stopPropagation(); setCopyMenu(copyMenu.hidden); });
copyMenu.addEventListener('click', ev => {
  const item = ev.target.closest('[data-action]');
  if (!item) return;
  setCopyMenu(false);
  if (item.dataset.action === 'pdf') return;
  if (item.dataset.action === 'save') saveClean(item.dataset.what);
  else if (item.dataset.action === 'html') exportHtml();
  else copyClean(item.dataset.what);
});
document.addEventListener('click', ev => { if (!copyMenu.hidden && !ev.target.closest('.menu-wrap')) setCopyMenu(false); });
copyMenu.addEventListener('keydown', ev => {
  const items = [...copyMenu.querySelectorAll('button[data-action]')];
  const i = items.indexOf(document.activeElement);
  if (ev.key === 'Escape') { setCopyMenu(false); copyBtn.focus(); }
  else if (ev.key === 'ArrowDown') { ev.preventDefault(); items[(i + 1) % items.length].focus(); }
  else if (ev.key === 'ArrowUp') { ev.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
});

// ---------------------------------------------------------------- source → viewed breakdown
// Explains the difference between the source file and the text shown, category by category.
// The source is walked with the same Markdown parser the viewer renders with; each block's
// expected on-screen text is modelled, and the formatting removed (or added) is booked to a
// category. The model's predicted totals are then checked against what is actually measured
// on screen: ✓ when they agree exactly, ✗ with a "Not explained" row when they don't.

const CAT = {
  frontMatter: 'Front matter (--- YAML ---)',
  footnote: 'Footnote markers ([^1] and [^1]: …)',
  callout: 'Callout markers ([!NOTE] …)',
  blankLines: 'Empty lines',
  blankSpaces: 'Spaces on empty lines',
  softBreaks: 'Wrapped lines joined into one paragraph',
  softSpaces: 'Line breaks shown as spaces',
  collapsed: 'Extra spaces collapsed / trimmed',
  imageOnly: 'Lines with only images or HTML (no text)',
  headingMarks: 'Heading markers (#)',
  headingUnderline: 'Heading underlines (=== / ---)',
  bold: 'Bold markers (** or __)',
  italic: 'Italic markers (* or _)',
  strike: 'Strikethrough markers (~~)',
  codeTicks: 'Inline code backticks (`)',
  link: 'Link brackets & addresses [text](url)',
  image: 'Images (![alt](path) — shown as pictures)',
  escape: 'Backslash escapes (\\)',
  entity: 'HTML entities (&amp; → &)',
  hardBreak: 'Hard line-break marks (two spaces or \\)',
  inlineHtml: 'Inline HTML tags (<kbd>, <span>…)',
  listMarks: 'List markers & indentation (-, *, +, 1.)',
  taskBoxes: 'Task-list boxes ([ ] / [x])',
  quoteMarks: 'Quote markers (>)',
  codeFences: 'Code fences & language names (``` / ~~~)',
  codeIndent: 'Code block indentation (4 spaces)',
  table: 'Table borders (|) & cell padding',
  tableSep: 'Table separator rows (|---|)',
  hr: 'Horizontal rules (---, ***)',
  refDefs: 'Link reference definitions ([id]: url)',
  math: 'Math (TeX source → rendered symbols)',
  diagram: 'Diagrams (source → drawn labels)',
  html: 'HTML blocks: tags, attributes & comments',
  filtered: 'Removed by preview-only filter (scripts, styles…)',
  details: 'Inside collapsed <details> sections',
  codeWords: 'Code block contents (shown, not counted as words)',
  wordJoin: 'Words joined or split by formatting',
  other: 'Other formatting'
};

// Text that is shown but deliberately not counted as words (code blocks, equations, diagram
// labels) is wrapped in these two non-characters inside the model's predicted text.
const NW_START = '\uFDD0', NW_END = '\uFDD1';
const noWords = s => NW_START + s + NW_END;
const stripMarks = s => s.replace(/[\uFDD0\uFDD1]/g, '');
const wordText = s => s.replace(/\uFDD0[\s\S]*?\uFDD1/g, '');

let measureBox = null;
// Renders HTML off-screen with the page's styles and returns its text exactly as innerText sees it.
// With wordsOnly, returns the text the word count would see (code, equations, diagrams left out).
function measureHtml(html, leftoverMath, wordsOnly) {
  if (!measureBox) {
    measureBox = document.createElement('div');
    measureBox.className = 'markdown-body measuring measure-box';
    measureBox.setAttribute('aria-hidden', 'true');
    document.body.appendChild(measureBox);
  }
  measureBox.replaceChildren(sanitize(html));
  if (leftoverMath) renderLeftoverMath(measureBox);
  measureBox.classList.toggle('words-only', !!wordsOnly);
  const text = measureBox.innerText;
  measureBox.classList.remove('words-only');
  measureBox.replaceChildren();
  return text;
}

const decoder = document.createElement('textarea');   // RCDATA: decodes entities, never parses tags
const decodeEntities = s => s.replace(/&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/gi, m => { decoder.innerHTML = m; return decoder.value; });

function analyzeDocument(source) {
  const cats = new Map();
  let bookedChars = 0, bookedLines = 0, bookedWords = 0;
  const book = (name, lines, chars, words = 0) => {
    if (!lines && !chars && !words) return;
    const e = cats.get(name) || { lines: 0, chars: 0, words: 0 };
    e.lines += lines; e.chars += chars; e.words += words;
    cats.set(name, e);
    bookedChars += chars; bookedLines += lines; bookedWords += words;
  };
  const len = s => charCount(stripMarks(s || ''));
  const W = s => countWords(wordText(s || ''));          // words as the word count sees them
  const nonBlank = s => (s || '').split('\n').filter(l => l.trim()).length;
  const visLines = s => s.split('\n').filter(l => l.trim()).length;
  const blankWs = s => len((s || '').split('\n').filter(l => !l.trim()).join(''));   // spaces on empty lines
  // Container markers (list bullets and numbers, quote >) minus any whitespace that just sits on empty lines.
  const bookContainer = (cat, raw, inner) => {
    const ws = Math.max(0, blankWs(raw) - blankWs(inner));
    book(CAT.blankSpaces, 0, ws);
    book(cat, nonBlank(raw) - nonBlank(inner), len(raw) - len(inner) - ws, W(raw) - W(inner));
  };
  const collapseLines = s => s.split('\n').map(l => l.replace(/[ \t\f\v\u00a0]+/g, ' ').trim()).join('\n');

  let text = source.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n');
  const fm = /^---\n[\s\S]*?\n---\n/.exec(text);
  if (fm) { book(CAT.frontMatter, fm[0].split('\n').length - 1, len(fm[0]), W(fm[0])); text = text.slice(fm[0].length); }

  // Every whitespace-only line is an empty line on screen (code blocks included).
  const srcLinesArr = text.split('\n'); if (srcLinesArr[srcLinesArr.length - 1] === '') srcLinesArr.pop();
  book(CAT.blankLines, srcLinesArr.filter(l => !l.trim()).length, 0);

  const OBJ = '\uFDD2';             // internal placeholder for an inline picture while modelling spaces
                                    // (a noncharacter, so it can't collide with a real U+FFFC in the document)
  const diagrams = [...output.querySelectorAll('pre.mermaid')];
  let diagramIndex = 0;
  const detailsStack = [];          // true = collapsed <details> currently open
  const hidden = () => detailsStack.includes(true);

  // ---- inline: returns visible text; soft breaks stay "\n", hard breaks become "\u2028"
  let dropDepth = 0;                // inside an inline tag the filter removes (e.g. <script>)
  function inline(tokens) {
    let out = '';
    for (const t of tokens || []) {
      const raw = t.raw || '';
      if (dropDepth > 0 && t.type !== 'html') { book(CAT.filtered, 0, len(raw), W(raw)); continue; }
      // Formatting around inner content: what's left after the content and its own categories.
      const wrap = (cat, v, c0, w0) => book(cat, 0, len(raw) - len(v) - (bookedChars - c0), W(raw) - W(v) - (bookedWords - w0));
      switch (t.type) {
        case 'text': {
          if (t.tokens && t.tokens.length) { const c0 = bookedChars, w0 = bookedWords; const v = inline(t.tokens); wrap(CAT.other, v, c0, w0); out += v; break; }
          const v = decodeEntities(t.text);
          // marked may already have decoded some entities (&#169; → ©) in t.text; those count as entities too.
          const from = decodeEntities(raw) === v ? raw : t.text;
          book(CAT.entity, 0, len(from) - len(v), W(from) - W(v));
          book(CAT.other, 0, len(raw) - len(from), W(raw) - W(from));
          out += v; break;
        }
        case 'escape': book(CAT.escape, 0, len(raw) - len(t.text), W(raw) - W(t.text)); out += t.text; break;
        case 'strong': case 'em': case 'del': {
          const c0 = bookedChars, w0 = bookedWords; const v = inline(t.tokens);
          wrap(t.type === 'strong' ? CAT.bold : t.type === 'em' ? CAT.italic : CAT.strike, v, c0, w0);
          out += v; break;
        }
        case 'codespan': book(CAT.codeTicks, 0, len(raw) - len(t.text), W(raw) - W(t.text)); out += t.text; break;
        case 'link': {
          const c0 = bookedChars, w0 = bookedWords; const v = inline(t.tokens);
          wrap(CAT.link, v, c0, w0);
          out += v; break;
        }
        case 'image': book(CAT.image, 0, len(raw), W(raw)); out += OBJ; break;
        case 'br': book(CAT.hardBreak, 0, len(raw), W(raw)); out += '\u2028'; break;
        case 'html': {
          const tag = /^<\/?\s*([a-z][a-z0-9-]*)/i.exec(raw);
          const name = tag ? tag[1].toLowerCase() : '';
          if (name && DROP_TAGS.has(name)) { dropDepth += raw.startsWith('</') ? -1 : (/\/>$/.test(raw) ? 0 : 1); dropDepth = Math.max(0, dropDepth); book(CAT.filtered, 0, len(raw), W(raw)); }
          else {
            book(CAT.inlineHtml, 0, len(raw), W(raw));
            if (name === 'br') out += '\u2028';
            else if (/^(img|input|video|audio|picture|svg)$/.test(name) && !raw.startsWith('</')) out += OBJ;
          }
          break;
        }
        case 'footnoteRef': {          // shown as its number
          const v = String(lastFootnoteOrder.get(t.label) || '');
          book(CAT.footnote, 0, len(raw) - len(v), W(raw) - W(v));
          out += v; break;
        }
        case 'mathInline': {
          // Shown as symbols, but equations aren't counted as words.
          const v = noWords(measureHtml(renderMath(t.text, t.display)).replace(/\n+/g, ' ').trim());
          book(CAT.math, 0, len(raw) - len(v), W(raw));
          out += t.display ? `\u2028${v}\u2028` : v; break;
        }
        default: {
          const v = t.text || '';
          book(CAT.other, 0, len(raw) - len(v), W(raw) - W(v));
          out += v;
        }
      }
    }
    return out;
  }

  // Paragraph-like text as the browser lays it out: soft breaks become spaces, runs of spaces collapse.
  function flow(rawVis) {
    const softs = (rawVis.match(/\n/g) || []).length;
    const spaced = rawVis.replace(/\n/g, ' ').replace(/\u2028/g, '\n');
    // Pictures are boxes on the line: spaces on both sides of one don't merge, so collapse around a placeholder.
    const v = collapseLines(spaced).replaceAll(OBJ, '');
    book(CAT.softSpaces, 0, -softs);
    book(CAT.collapsed, 0, len(spaced.replaceAll(OBJ, '')) - len(v));
    return v;
  }

  // ---- blocks: each returns its visible text and books its own formatting
  // Whatever this block's categories haven't covered yet goes to its main category; leftover
  // words in running text come from words that formatting joined or split (e.g. **un**done).
  function leaf(t, vis, mainCat, c0, l0, w0, wordsCat = CAT.wordJoin, visWords = null) {
    book(mainCat, nonBlank(t.raw) - visLines(vis) - (bookedLines - l0), len(t.raw) - len(vis) - (bookedChars - c0));
    book(wordsCat, 0, 0, W(t.raw) - (visWords === null ? W(vis) : countWords(visWords)) - (bookedWords - w0));
    return vis;
  }

  function blocks(tokens) {
    const parts = [];
    for (const t of tokens || []) {
      const v = block(t);
      if (v !== null) parts.push(v);
    }
    return parts.join('\n');
  }

  function block(t) {
    const raw = t.raw || '';
    const c0 = bookedChars, l0 = bookedLines, w0 = bookedWords;
    if (hidden() && t.type !== 'html') { book(CAT.details, nonBlank(raw), len(raw), W(raw)); return null; }
    switch (t.type) {
      case 'space': book(CAT.blankSpaces, 0, len(raw)); return null;
      case 'heading': {
        const v = flow(inline(t.tokens));
        const setext = /\n[ \t]*(=+|-+)[ \t]*\n*$/.exec(raw);
        if (setext) book(CAT.headingUnderline, 1, len(setext[0]));
        return leaf(t, v, CAT.headingMarks, c0, l0, w0);
      }
      case 'paragraph': case 'text': {
        const v = flow(t.tokens ? inline(t.tokens) : decodeEntities(t.text || ''));
        return leaf(t, v, visLines(v) ? CAT.softBreaks : CAT.imageOnly, c0, l0, w0);
      }
      case 'code': {
        const lang = (t.lang || '').trim().split(/\s+/)[0].toLowerCase();
        const fenced = /^ {0,3}(`{3,}|~{3,})/.test(raw);
        const fenceCat = fenced ? CAT.codeFences : CAT.codeIndent;
        const fenceLines = fenced ? nonBlank(raw) - nonBlank(t.text) : 0;
        if (lang === 'mermaid') {
          const pre = diagrams[diagramIndex++];
          const v = noWords(pre ? pre.innerText : t.text);
          book(fenceCat, fenceLines, len(raw) - len(t.text), W(raw) - W(t.text));
          return leaf(t, v, CAT.diagram, c0, l0, w0, CAT.diagram);
        }
        if (lang === 'math') {
          const v = noWords(measureHtml(renderMath(t.text, true)));
          book(fenceCat, fenceLines, len(raw) - len(t.text), W(raw) - W(t.text));
          return leaf(t, v, CAT.math, c0, l0, w0, CAT.math);
        }
        book(CAT.codeWords, 0, 0, W(t.text));
        return leaf(t, noWords(t.text), fenceCat, c0, l0, w0, fenceCat);
      }
      case 'mathBlock': return leaf(t, noWords(measureHtml(renderMath(t.text, true))), CAT.math, c0, l0, w0, CAT.math);
      case 'blockquote': {
        const inner = (t.tokens || []).map(c => c.raw).join('');
        bookContainer(CAT.quoteMarks, raw, inner);
        const callout = CALLOUT_RE.exec(inner);
        if (callout) {        // [!NOTE] … : the marker line is not shown (the title is drawn by CSS)
          book(CAT.callout, 1, len(callout[0].trim()), W(callout[0]));
          return blocks(md.lexer(inner.slice(callout[0].length)));
        }
        return blocks(t.tokens);
      }
      case 'list': {
        bookContainer(CAT.listMarks, raw, t.items.map(i => i.raw).join(''));
        const out = [];
        for (const item of t.items) {
          // The task box "[x] " is its own token (in the item, or first in a loose item's paragraph);
          // it is booked from item.raw below, so leave it out of the item's content.
          const tokens = (item.tokens || []).filter(c => c.type !== 'checkbox').map(c =>
            c.type === 'paragraph' && c.tokens && c.tokens[0] && c.tokens[0].type === 'checkbox'
              ? { ...c, raw: c.raw.slice(c.tokens[0].raw.length), text: c.text.slice(c.tokens[0].raw.length), tokens: c.tokens.slice(1) } : c);
          const inner = tokens.map(c => c.raw).join('');
          const task = item.task ? /^\s*(?:[-*+]|\d+[.)])\s+(\[[ xX]\]\s*)/.exec(item.raw) : null;
          if (task) book(CAT.taskBoxes, 0, len(task[1]) - 1, W(task[1]));   // the box is drawn followed by a space
          // (the task text "[x] " is part of the item's markers, not of its content)
          bookContainer(CAT.listMarks, item.raw, task ? task[1] + inner : inner);
          if (task) book(CAT.listMarks, 0, 0, W(task[1] + inner) - W(task[1]) - W(inner));   // keep word sums exact
          const v = blocks(tokens);
          out.push(task ? ' ' + v : v);
        }
        return out.join('\n');
      }
      case 'table': {
        const lines = raw.split('\n');
        const sep = lines[1] || '';
        book(CAT.tableSep, 1, len(sep), W(sep));
        const row = cells => cells.map(c => collapseLines(inline(c.tokens).replace(/\n/g, ' ').replace(/\u2028/g, '\n')).replaceAll(OBJ, '')).join('\t');
        const v = [row(t.header), ...t.rows.map(row)].join('\n');
        return leaf(t, v, CAT.table, c0, l0, w0, CAT.table);
      }
      case 'hr': return leaf(t, '', CAT.hr, c0, l0, w0, CAT.hr);
      case 'footnoteDef': {           // listed at the end when something refers to it
        if (!lastFootnoteOrder.has(t.label)) return leaf(t, '', CAT.footnote, c0, l0, w0, CAT.footnote);
        return leaf(t, flow(inline(t.tokens)), CAT.footnote, c0, l0, w0);
      }
      case 'def': return leaf(t, '', CAT.refDefs, c0, l0, w0, CAT.refDefs);
      case 'html': {
        const wasHidden = hidden();
        // Track <details> sections: everything inside a collapsed one is not shown.
        for (const m of raw.matchAll(/<(\/?)details\b([^>]*)>/gi)) {
          if (m[1]) detailsStack.pop(); else detailsStack.push(!/\bopen\b/i.test(m[2]));
        }
        if (wasHidden) { book(CAT.details, nonBlank(raw), len(raw), W(raw)); return null; }
        const v = measureHtml(raw, true);
        const vWords = measureHtml(raw, true, true);
        const unsafe = new DOMParser().parseFromString(`<!DOCTYPE html><body>${raw}`, 'text/html').body.textContent;
        const safe = new DOMParser().parseFromString('<!DOCTYPE html><body>', 'text/html').body;
        safe.appendChild(sanitize(raw));
        const removed = len(unsafe.replace(/\s+/g, '')) - len(safe.textContent.replace(/\s+/g, ''));
        if (removed > 0) book(CAT.filtered, 0, removed, Math.max(0, countWords(unsafe) - countWords(safe.textContent)));
        return leaf(t, v, CAT.html, c0, l0, w0, CAT.html, vWords);
      }
      default: {
        // Anything else: render that block alone and measure it.
        const html = md.parser([t]);
        return leaf(t, measureHtml(html), CAT.other, c0, l0, w0, CAT.other, measureHtml(html, false, true));
      }
    }
  }

  const tokens = md.lexer(text);
  // The parser swallows link reference definitions ([id]: url) without a token; book those gaps.
  const bookGap = gap => book(/^\s{0,3}\[[^\]]+\]:/m.test(gap) ? CAT.refDefs : CAT.other, nonBlank(gap), len(gap), W(gap));
  let pos = 0;
  const pieces = [];
  for (const t of tokens) {
    const i = text.indexOf(t.raw, pos);
    if (i > pos) bookGap(text.slice(pos, i));
    if (i >= 0) pos = i + t.raw.length;
    const v = block(t);
    if (v !== null) pieces.push(v);
  }
  if (pos < text.length) bookGap(text.slice(pos));
  const visible = pieces.join('\n');

  return {
    cats: [...cats].map(([name, v]) => ({ name, ...v })).filter(c => c.lines || c.chars || c.words),
    expected: { lines: visLines(visible), chars: len(visible), words: W(visible) },
    visible: stripMarks(visible),
    visibleWords: wordText(visible)
  };
}

let statsTimer = 0;
const picturesBlocked = () => loadPrefLive('pictures') === 'blocked';

function markBlocked(el, src) {
  el.removeAttribute('src');
  el.removeAttribute('srcset');
  if (el.tagName !== 'IMG') return;
  el.classList.remove('zoomable');
  el.classList.add('blocked');
  let file = src;
  try { file = decodeURIComponent(src.split(/[?#]/)[0].split('/').pop()); } catch { }
  el.dataset.origAlt = el.getAttribute('alt') || '';
  el.alt = `🖼 ${el.dataset.origAlt || file} — picture not loaded (pictures are off)`;
  el.title = `Pictures are off — right-click › Load picture to show it (${src})`;
}

function markMissing(img, src, baseDir) {
  img.classList.remove('zoomable');
  img.classList.add('missing');
  // Images found missing while loading: refresh the counts once they've all reported.
  clearTimeout(statsTimer);
  statsTimer = setTimeout(updateStats, 200);
  img.alt = `⚠ Image not found: ${src}`;
  img.title = `Not found in folder: ${resolve(baseDir, src)}`;
}

function scrollToAnchor(id) {
  try { id = decodeURIComponent(id); } catch {}
  const uid = 'user-content-' + id.replace(/^user-content-/, '');
  const target = document.getElementById(uid) || output.querySelector(`a[name="${CSS.escape(uid)}"]`);
  if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Math that Markdown couldn't see (e.g. inside raw HTML blocks like <div align="center">).
// Single "$" is left out here: in plain text it's too often a price.
function renderLeftoverMath(root) {
  if (typeof window.renderMathInElement !== 'function') return;
  try {
    renderMathInElement(root, {
      ...KATEX_OPTIONS,
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '\\[', right: '\\]', display: true },
        { left: '\\(', right: '\\)', display: false }
      ],
      ignoredClasses: ['katex', 'math-raw', 'mermaid']
    });
  } catch (e) { console.warn(e); }
}

function highlightCode(root) {
  if (typeof window.hljs?.highlightElement !== 'function') return;
  root.querySelectorAll('pre > code').forEach(el => {
    try { hljs.highlightElement(el); } catch {}
  });
}

// Diagram sources, kept so diagrams can be re-drawn (e.g. light theme for the PDF).
const diagramSource = new WeakMap();
let diagramCounter = 0;

function mermaidConfig(theme) {
  return {
    startOnLoad: false,
    securityLevel: 'strict',   // no click handlers / links that run code inside diagrams
    // A diagram's %%{init}%% line may not change these (no CSS of its own for the page).
    secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges',
             'themeCSS', 'themeVariables', 'fontFamily', 'altFontFamily'],
    theme
  };
}

async function renderDiagrams(root, forceTheme) {
  const nodes = root.querySelectorAll('pre.mermaid');
  if (!nodes.length || typeof window.mermaid?.render !== 'function') return;
  try {
    mermaid.initialize(mermaidConfig(forceTheme || (isDark() ? 'dark' : 'default')));
  } catch (e) { console.warn('Mermaid:', e); return; }
  for (const n of nodes) {
    if (!diagramSource.has(n)) diagramSource.set(n, n.textContent);
    const src = diagramSource.get(n);
    try {
      const { svg } = await mermaid.render(`mermaid-diagram-${++diagramCounter}`, src);
      n.replaceChildren(sanitize(svg, { diagram: true }));
    } catch (e) {
      n.textContent = src;
      console.warn('Mermaid:', e);
    }
  }
}

// ---------------------------------------------------------------- preferences
// Remembered view settings. The app stores them itself (in its settings file) and puts them on
// <html data-…> before the page is shown; the standalone page uses localStorage. The first value is the default.
const PREFS = { theme: ['auto', 'light', 'dark'], sidebar: ['shown', 'hidden'], toc: ['shown', 'hidden'], hiddenchars: ['off', 'on'],
                pictures: ['shown', 'blocked'], size: ['normal', 'small', 'large', 'larger', 'largest'], width: ['full', 'normal', 'wide'],
                types: TYPE_PREF_VALUES };

function loadPref(name) {
  const values = PREFS[name];
  let v;
  if (APP) v = document.documentElement.dataset[name];
  else try { v = localStorage.getItem('mdv-' + name); } catch {}
  return values.includes(v) ? v : values[0];
}

function savePref(name, value) {
  if (APP) apiFetch(`pref?${name}=${value}`).catch(() => {});
  else try { localStorage.setItem('mdv-' + name, value); } catch {}
}

// Non-default values live on <html data-…> so the CSS can apply them.
function setRootPref(name, value) {
  if (value === PREFS[name][0]) delete document.documentElement.dataset[name];
  else document.documentElement.dataset[name] = value;
}

// ---------------------------------------------------------------- theme
// Auto follows Windows; Light/Dark override it.
const THEME_LABELS = { auto: '🖥\uFE0F Auto', light: '☀\uFE0F Light', dark: '🌙 Dark' };
const THEME_NAMES = { auto: 'Auto', light: 'Light', dark: 'Dark' };
const themeBtn = document.getElementById('themeBtn');
const themeMenu = document.getElementById('themeMenu');
const systemDark = matchMedia('(prefers-color-scheme: dark)');
let theme = 'auto';
const isDark = () => theme === 'dark' || (theme === 'auto' && systemDark.matches);

function applyTheme(next, save) {
  theme = next in THEME_LABELS ? next : 'auto';
  setRootPref('theme', theme);
  // Code colouring: switch which highlight.js sheet applies on screen (print always uses light).
  document.getElementById('hljsLight').media =
    theme === 'auto' ? 'print, (prefers-color-scheme: light)' : theme === 'light' ? 'all' : 'print';
  document.getElementById('hljsDark').media =
    theme === 'auto' ? 'screen and (prefers-color-scheme: dark)' : theme === 'dark' ? 'screen' : 'not all';
  themeBtn.textContent = `🎨 Theme: ${THEME_NAMES[theme]} ▾`;
  themeBtn.title = `Color theme: ${theme === 'auto' ? 'follows Windows' : theme}; choose Auto, Light or Dark`;
  for (const option of themeMenu.querySelectorAll('[data-theme]')) {
    option.setAttribute('aria-checked', String(option.dataset.theme === theme));
  }
  if (save) savePref('theme', theme);
}
systemDark.addEventListener('change', () => { if (theme === 'auto' && currentPath) renderDiagrams(output); });
applyTheme(loadPref('theme'), false);

// ---------------------------------------------------------------- file list (left) show/hide
const sidebarBtn = document.getElementById('sidebarBtn');

function setSidebar(state, save) {
  setRootPref('sidebar', state);
  sidebarBtn.classList.toggle('on', state === 'shown' && !sidebarBtn.disabled);
  if (save) savePref('sidebar', state);
}

// The list only appears when the folder has two or more Markdown files.
function updateSidebarAvailability() {
  sidebar.hidden = mdPaths.length < 2;
  sidebarBtn.disabled = sidebar.hidden;
  setSidebar(loadPrefLive('sidebar'), false);
}

function toggleSidebar() {
  if (sidebarBtn.disabled) return;
  setSidebar(loadPrefLive('sidebar') === 'shown' ? 'hidden' : 'shown', true);
}
sidebarBtn.addEventListener('click', toggleSidebar);

// Current value (the <html> attribute, which already holds the loaded preference).
const loadPrefLive = name => document.documentElement.dataset[name] || PREFS[name][0];
setRootPref('sidebar', loadPref('sidebar'));

// ---------------------------------------------------------------- table of contents (right)
const toc = document.getElementById('toc');
const tocList = document.getElementById('tocList');
const tocBtn = document.getElementById('tocBtn');
const narrowScreen = matchMedia('(max-width: 1000px)');
let tocEntries = [];   // { heading, link }

function buildToc() {
  const headings = [...output.querySelectorAll('h1[id], h2[id], h3[id], h4[id]')];
  tocList.replaceChildren();
  tocEntries = [];
  const useful = headings.length >= 2;
  toc.hidden = !useful;
  tocBtn.disabled = !useful;
  updateTocButton();
  updateDocumentMenuAvailability();
  if (!useful) return;

  const top = Math.min(...headings.map(h => +h.tagName[1]));
  for (const heading of headings) {
    const link = document.createElement('a');
    link.href = '#' + heading.id.replace(/^user-content-/, '');
    link.textContent = heading.textContent.trim();
    link.title = link.textContent;
    link.style.setProperty('--lvl', +heading.tagName[1] - top);
    link.addEventListener('click', ev => {
      ev.preventDefault();
      heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
      delete document.documentElement.dataset.tocOpen;   // close the overlay on narrow windows
    });
    const li = document.createElement('li');
    li.append(link);
    tocList.append(li);
    tocEntries.push({ heading, link });
  }
  updateTocActive();
}

// Highlight the section being read: the last heading above the top of the view.
function updateTocActive() {
  if (!tocEntries.length) return;
  const line = content.getBoundingClientRect().top + 90;
  let current = tocEntries[0];
  for (const e of tocEntries) {
    if (e.heading.getBoundingClientRect().top <= line) current = e; else break;
  }
  if (content.scrollTop + content.clientHeight >= content.scrollHeight - 4) current = tocEntries[tocEntries.length - 1];
  for (const e of tocEntries) e.link.classList.toggle('active', e === current);
  const r = current.link.getBoundingClientRect(), t = toc.getBoundingClientRect();
  if (r.top < t.top || r.bottom > t.bottom) toc.scrollTop += r.top - t.top - t.height / 3;
}

let tocFrame = 0;
content.addEventListener('scroll', () => {
  if (!tocFrame) tocFrame = requestAnimationFrame(() => { tocFrame = 0; updateTocActive(); });
});

function setDocumentMenuToggle(button, on) {
  button.setAttribute('aria-pressed', String(on));
  button.classList.toggle('on', on);
}

function updateTocButton() {
  const open = !('imgsOpen' in document.documentElement.dataset) && !('linksOpen' in document.documentElement.dataset) &&
    !('srcOpen' in document.documentElement.dataset) &&
    (narrowScreen.matches ? 'tocOpen' in document.documentElement.dataset : loadPrefLive('toc') === 'shown');
  setDocumentMenuToggle(tocBtn, open && !tocBtn.disabled);
}

function toggleToc() {
  if (tocBtn.disabled) return;
  const root = document.documentElement;
  if ('imgsOpen' in root.dataset || 'linksOpen' in root.dataset || 'srcOpen' in root.dataset) {   // same place: back to Contents
    closeImages();
    closeLinks();
    if (!closeSource()) return;
    if (narrowScreen.matches ? 'tocOpen' in root.dataset : loadPrefLive('toc') === 'shown') { updateTocButton(); updateTocActive(); return; }
  }
  if (narrowScreen.matches) {
    // Narrow windows: the panel slides over the document and isn't remembered.
    if ('tocOpen' in root.dataset) delete root.dataset.tocOpen; else root.dataset.tocOpen = '';
  } else {
    const next = loadPrefLive('toc') === 'shown' ? 'hidden' : 'shown';
    setRootPref('toc', next);
    savePref('toc', next);
  }
  updateTocButton();
  updateTocActive();
}
tocBtn.addEventListener('click', toggleToc);
narrowScreen.addEventListener('change', () => { delete document.documentElement.dataset.tocOpen; updateTocButton(); });
content.addEventListener('click', () => {
  if ('tocOpen' in document.documentElement.dataset) { delete document.documentElement.dataset.tocOpen; updateTocButton(); }
  if (narrowScreen.matches && 'imgsOpen' in document.documentElement.dataset) closeImages();
  if (narrowScreen.matches && 'linksOpen' in document.documentElement.dataset) closeLinks();
});
setRootPref('toc', loadPref('toc'));
setRootPref('hiddenchars', loadPref('hiddenchars'));
updateHiddenButton();

// ---------------------------------------------------------------- pictures on / off
// Off: documents open without loading any picture; each shows its text (or file name) instead. Remembered.
const picBtn = document.getElementById('picBtn');
function updatePicButton() {
  const off = picturesBlocked();
  picBtn.textContent = off ? '🖼️ Show pictures' : '🙈 Hide pictures';
  picBtn.classList.toggle('pic-off', off);
  picBtn.setAttribute('aria-pressed', String(!off));
  picBtn.title = off ? 'Pictures are hidden — click to show them (Ctrl+Shift+B)'
                     : 'Pictures are shown — click to hide them (Ctrl+Shift+B)';
}
function togglePictures() {
  const next = picturesBlocked() ? 'shown' : 'blocked';
  setRootPref('pictures', next);
  savePref('pictures', next);
  updatePicButton();
  if (currentPath) renderDoc({ keepScroll: true });
  showToast(next === 'blocked' ? 'Pictures are off — documents open without loading pictures.' : 'Pictures are on.');
}
picBtn.addEventListener('click', togglePictures);
// ---------------------------------------------------------------- text size and page width
// A− / A+ change the document's text size; ↔ switches the page between normal, wide and full width.
// Both are remembered. (Printing and PDF keep their own size.)
const SIZE_STEPS = ['small', 'normal', 'large', 'larger', 'largest'];
const SIZE_NAMES = { small: 'Small', normal: 'Normal', large: 'Large', larger: 'Larger', largest: 'Largest' };
const WIDTH_STEPS = ['full', 'normal', 'wide'];
const WIDTH_NAMES = { normal: 'Normal', wide: 'Wide', full: 'Full window' };
const sizeDown = document.getElementById('sizeDown');
const sizeUp = document.getElementById('sizeUp');
const widthBtn = document.getElementById('widthBtn');

function updateSizeButtons() {
  const i = SIZE_STEPS.indexOf(loadPrefLive('size'));
  sizeDown.disabled = i <= 0;
  sizeUp.disabled = i >= SIZE_STEPS.length - 1;
  const name = SIZE_NAMES[SIZE_STEPS[i]];
  sizeDown.title = `Smaller text (now: ${name})`;
  sizeUp.title = `Larger text (now: ${name})`;
  const w = loadPrefLive('width');
  widthBtn.setAttribute('aria-label', `Page width: ${WIDTH_NAMES[w]}`);
  widthBtn.title = `Page width: ${WIDTH_NAMES[w]} — click to change`;
}
function setViewPref(name, value) {
  const scroll = content.scrollTop / Math.max(1, content.scrollHeight - content.clientHeight);
  setRootPref(name, value);
  savePref(name, value);
  updateSizeButtons();
  content.scrollTop = scroll * (content.scrollHeight - content.clientHeight);   // stay at the same place
}
function stepSize(dir) {
  const i = SIZE_STEPS.indexOf(loadPrefLive('size'));
  const next = SIZE_STEPS[Math.max(0, Math.min(SIZE_STEPS.length - 1, i + dir))];
  if (next !== SIZE_STEPS[i]) setViewPref('size', next);
}
sizeDown.addEventListener('click', () => stepSize(-1));
sizeUp.addEventListener('click', () => stepSize(1));
widthBtn.addEventListener('click', () => {
  const w = loadPrefLive('width');
  setViewPref('width', WIDTH_STEPS[(WIDTH_STEPS.indexOf(w) + 1) % WIDTH_STEPS.length]);
});
setRootPref('size', loadPref('size'));
setRootPref('width', loadPref('width'));
updateSizeButtons();

setRootPref('pictures', loadPref('pictures'));
updatePicButton();

// With pictures off, a picture loads only when asked: right-click its placeholder › "Load picture".
function loadBlocked(img) {
  const src = img.dataset.origSrc;
  if (!src || !img.classList.contains('blocked')) return;
  img.classList.remove('blocked');
  img.alt = img.dataset.origAlt || '';
  img.removeAttribute('title');
  const entry = localEntry(dirOf(currentPath || ''), src);
  if (entry) {
    if (source === 'app') img.addEventListener('error', () => markMissing(img, src, dirOf(currentPath || '')), { once: true });
    img.src = blobURL(entry);
  } else if (/^data:image\//i.test(src)) img.src = src;
  else markMissing(img, src, dirOf(currentPath || ''));
}

const picMenu = document.createElement('div');
picMenu.className = 'menu pic-menu';
picMenu.setAttribute('role', 'menu');
picMenu.hidden = true;
picMenu.innerHTML =
  '<button role="menuitem" data-pic="one"><b>🖼️ Load picture</b><span>Show this picture</span></button>' +
  '<button role="menuitem" data-pic="all"><b>🖼️ Load all pictures</b><span>Show every picture in this document (pictures stay off for other documents)</span></button>';
document.body.append(picMenu);
let picMenuTarget = null;

function closePicMenu() { picMenu.hidden = true; picMenuTarget = null; }

output.addEventListener('contextmenu', ev => {
  const img = ev.target.closest('img.blocked');
  if (!img) return;
  ev.preventDefault();
  picMenuTarget = img;
  picMenu.hidden = false;
  const w = picMenu.offsetWidth, h = picMenu.offsetHeight;
  picMenu.style.left = Math.max(8, Math.min(ev.clientX, innerWidth - w - 8)) + 'px';
  picMenu.style.top = Math.max(8, Math.min(ev.clientY, innerHeight - h - 8)) + 'px';
  picMenu.querySelector('button').focus();
});
picMenu.addEventListener('click', ev => {
  const item = ev.target.closest('[data-pic]');
  if (!item) return;
  const targets = item.dataset.pic === 'all' ? [...output.querySelectorAll('img.blocked')] : [picMenuTarget].filter(Boolean);
  closePicMenu();
  targets.forEach(loadBlocked);
  markZoomable(output);
  buildImageList();
  clearTimeout(statsTimer);
  statsTimer = setTimeout(updateStats, 200);
});
document.addEventListener('click', ev => { if (!picMenu.hidden && !picMenu.contains(ev.target)) closePicMenu(); });
document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && !picMenu.hidden) closePicMenu(); }, true);
content.addEventListener('scroll', () => { if (!picMenu.hidden) closePicMenu(); });

// ---------------------------------------------------------------- images list (right)
// Every picture in the document, in order: click one to go to it, double-click to enlarge it.
const imgPanel = document.getElementById('imgPanel');
const imgList = document.getElementById('imgList');
const imgBtn = document.getElementById('imgBtn');
let imgEntries = [];   // { img, button }

const imageFile = img => {
  const src = img.dataset.webSrc || img.dataset.origSrc || '';
  try { return decodeURIComponent(src.split(/[?#]/)[0].split(/[\\/]/).pop() || ''); } catch { return src; }
};
const imageLabel = img => {
  const alt = (img.dataset.origAlt ?? img.getAttribute('alt') ?? '').replace(/^🌐 Web picture not loaded.*$/s, '').trim();
  return alt || imageFile(img) || 'Picture';
};

function buildImageList() {
  const imgs = [...output.querySelectorAll('img')].filter(img => !img.closest('.katex'));
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  imgList.replaceChildren();
  imgEntries = [];
  imgBtn.disabled = !imgs.length;
  updateDocumentMenuAvailability();
  imgBtn.textContent = imgs.length ? `🖼️ Images (${fmt(imgs.length)})` : '🖼️ Images';
  document.getElementById('imgTitle').textContent = `Images (${fmt(imgs.length)})`;
  if (!imgs.length) closeImages();

  imgs.forEach((img, i) => {
    const button = el('button');
    button.type = 'button';
    const thumb = el('span', 'img-thumb');
    const web = img.classList.contains('web'), missing = img.classList.contains('missing'), off = img.classList.contains('blocked');
    if (off) thumb.textContent = '🚫';
    else if (web) thumb.textContent = '🌐';
    else if (missing) thumb.textContent = '⚠';
    else {
      const t = new Image();
      t.alt = '';
      t.addEventListener('error', () => {     // found missing only once it fails to load
        thumb.textContent = '⚠';
        if (!label.querySelector('.img-note')) label.append(el('span', 'img-note', 'not found'));
      }, { once: true });
      t.src = img.currentSrc || img.src;
      thumb.append(t);
    }
    const label = el('span', 'img-label');
    label.append(el('span', 'img-num', `${i + 1}. `), document.createTextNode(imageLabel(img)));
    const note = off ? 'not loaded — pictures are off' : web ? 'web picture — not loaded' : missing ? 'not found' : img.closest('a') ? 'inside a link' : '';
    if (note) label.append(el('span', 'img-note', note));
    button.title = (imageFile(img) || imageLabel(img)) +
      (img.classList.contains('zoomable') ? ' — click to go to it, double-click to enlarge' : ' — click to go to it');
    button.append(thumb, label);
    button.addEventListener('click', () => goToImage(img));
    button.addEventListener('dblclick', () => { if (img.classList.contains('zoomable')) openImage(img); });
    const li = el('li');
    li.append(button);
    imgList.append(li);
    imgEntries.push({ img, button });
  });
  updateImgButton();
  updateImagesActive();
}

let imgPin = null, imgPinUntil = 0;
function goToImage(img) {
  imgPin = img;
  imgPinUntil = performance.now() + 1500;
  const details = img.closest('details');
  if (details && !details.open) details.open = true;
  img.scrollIntoView({ behavior: 'smooth', block: 'center' });
  img.classList.remove('img-flash');
  void img.offsetWidth;
  img.classList.add('img-flash');
  setTimeout(() => img.classList.remove('img-flash'), 1600);
  updateImagesActive();
  if (narrowScreen.matches) closeImages();
}

// Highlight the picture being looked at: the last one above the middle of the view.
function updateImagesActive() {
  if (!imgEntries.length || !('imgsOpen' in document.documentElement.dataset)) return;
  const mid = content.getBoundingClientRect().top + content.clientHeight / 2;
  let current = imgEntries[0];
  for (const e of imgEntries) {
    const r = e.img.getBoundingClientRect();
    if (r.height && r.top <= mid) current = e;
  }
  if (imgPin && performance.now() < imgPinUntil) current = imgEntries.find(e => e.img === imgPin) || current;
  for (const e of imgEntries) e.button.classList.toggle('active', e === current);
  const r = current.button.getBoundingClientRect(), t = imgPanel.getBoundingClientRect();
  if (r.top < t.top || r.bottom > t.bottom) imgPanel.scrollTop += r.top - t.top - t.height / 3;
}

let imgFrame = 0;
content.addEventListener('scroll', () => {
  if (!imgFrame) imgFrame = requestAnimationFrame(() => { imgFrame = 0; updateImagesActive(); });
});

function updateImgButton() {
  setDocumentMenuToggle(imgBtn, 'imgsOpen' in document.documentElement.dataset && !imgBtn.disabled);
}

function closeImages() {
  delete document.documentElement.dataset.imgsOpen;
  updateImgButton();
  updateTocButton();
}

function toggleImages() {
  if (imgBtn.disabled) return;
  const root = document.documentElement;
  if ('imgsOpen' in root.dataset) closeImages();
  else {
    root.dataset.imgsOpen = '';
    delete root.dataset.tocOpen;
    closeLinks();
    if (!closeSource()) return;
    updateImgButton();
    updateTocButton();
    updateImagesActive();
  }
}
imgBtn.addEventListener('click', toggleImages);

// ---------------------------------------------------------------- links list (right)
// Every link in the document, in order, with its text and its real address. Clicking an entry only
// goes to the link in the document; ⧉ copies the address. Links the safety check flagged are marked.
const linkPanel = document.getElementById('linkPanel');
const linkList = document.getElementById('linkList');
const linkBtn = document.getElementById('linkBtn');
let linkEntries = [];   // { a, button }

const LINK_CHECKS = SAFETY_CHECKS.slice(1, 7);     // the safety checks that are about links
function linkFlags(href) {
  let full = href;
  try { full = new URL(href).href; } catch { }
  return (lastSafety?.findings || [])
    .filter(f => LINK_CHECKS.includes(f.check) && f.level !== 'note' &&
                 f.items.some(it => it.what.includes(href.slice(0, 120)) || it.what.includes(full.slice(0, 120))))
    .map(f => f.title);
}

function linkInfo(a) {
  const href = a.dataset.origHref || a.getAttribute('href') || '';
  const readable = s => { try { return decodeURI(s); } catch { return s; } };
  if (a.classList.contains('link-disabled')) return { icon: '⛔', address: href, note: a.title || 'disabled in preview mode' };
  if (href.startsWith('#')) return { icon: '#', address: href, note: 'section of this document' };
  if (/^mailto:/i.test(href)) return { icon: '✉', address: readable(href.slice(7)), note: '' };
  if (/^https?:/i.test(href)) return { icon: '🌐', address: readable(href), note: '' };
  if (MD_RE.test(href.split(/[?#]/)[0])) return { icon: '📄', address: readable(href), note: 'Markdown file' };
  return { icon: '📎', address: readable(href), note: 'file next to the document' };
}

function buildLinkList() {
  const links = [...output.querySelectorAll('a')].filter(a => (a.dataset.origHref || a.hasAttribute('href')) && !a.classList.contains('fn-link'));
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  linkList.replaceChildren();
  linkEntries = [];
  linkBtn.disabled = !links.length;
  updateDocumentMenuAvailability();
  linkBtn.textContent = links.length ? `🔗 Links (${fmt(links.length)})` : '🔗 Links';
  const flagged = links.filter(a => linkFlags(a.dataset.origHref || a.getAttribute('href')).length).length;
  document.getElementById('linkTitle').textContent = `Links (${fmt(links.length)})` + (flagged ? ` · ⚠ ${fmt(flagged)} flagged` : '');
  if (!links.length) closeLinks();

  links.forEach((a, i) => {
    const info = linkInfo(a);
    const text = a.textContent.trim() || (a.querySelector('img') ? imageLabel(a.querySelector('img')) : '') || '(no text)';
    const go = el('button', 'link-go');
    go.type = 'button';
    const body = el('span', 'link-body');
    const t = el('span', info.address === text ? 'link-text wrap' : 'link-text');   // text is the address: show all of it
    t.append(el('span', 'img-num', `${i + 1}. `), document.createTextNode(text));
    body.append(t);
    if (info.address && info.address !== text) body.append(el('span', 'link-url', info.address));
    if (info.note) body.append(el('span', 'img-note', info.note));
    const flags = linkFlags(a.dataset.origHref || a.getAttribute('href'));
    for (const f of flags) body.append(el('span', 'link-flag', '⚠ ' + f));
    go.append(el('span', 'link-icon', info.icon), body);
    go.title = `${text}\n${info.address}` + (flags.length ? `\n⚠ ${flags.join('\n⚠ ')}` : '') + '\nClick to go to this link in the document';
    go.addEventListener('click', () => goToLink(a));
    const copy = el('button', 'link-copy', '⧉');
    copy.type = 'button';
    copy.title = 'Copy the address';
    copy.setAttribute('aria-label', `Copy the address of link ${i + 1}`);
    copy.addEventListener('click', async () => {
      showToast(await copyToClipboard(info.address) ? 'Address copied.' : 'Could not copy the address.');
    });
    const li = el('li');
    li.append(go, copy);
    linkList.append(li);
    linkEntries.push({ a, button: go });
  });
  updateLinkButton();
  updateLinksActive();
  checkBrokenLinks();
}

let linkPin = null, linkPinUntil = 0;     // the entry just clicked stays highlighted while the view scrolls to it
// Does a link lead somewhere? Sections must exist in this document; local files on disk (asked of the
// app, which answers "not found" for missing files); web addresses are not checked (never online).
function findAnchor(id) {
  try { id = decodeURIComponent(id); } catch { }
  const uid = 'user-content-' + id.replace(/^user-content-/, '');
  return document.getElementById(uid) || output.querySelector(`a[name="${CSS.escape(uid)}"]`);
}

let linkCheckRun = 0;
async function checkBrokenLinks() {
  const run = ++linkCheckRun, doc = currentPath;
  let broken = 0;
  for (const e of linkEntries) {
    const href = e.a.dataset.origHref || e.a.getAttribute('href') || '';
    let missing = false;
    if (href.startsWith('#')) missing = href.length > 1 && !findAnchor(href.slice(1));
    else if (!isExternal(href) && doc) {
      const path = resolve(dirOf(doc), href);
      if (source === 'app') {
        try { missing = (await fetch(fsURL(path), { method: 'HEAD', cache: 'no-store' })).status === 404; } catch { }
      } else missing = !fileMap.has(key(path));
    }
    if (run !== linkCheckRun) return;          // another document or a newer check took over
    if (!missing) continue;
    broken++;
    e.a.classList.add('link-broken');
    e.a.title = href.startsWith('#') ? 'This section does not exist in the document' : 'File not found';
    const body = e.button.querySelector('.link-body');
    if (body && !body.querySelector('.link-missing')) {
      const note = document.createElement('span');
      note.className = 'link-flag link-missing';
      note.textContent = href.startsWith('#') ? '⚠ section not found' : '⚠ file not found';
      body.append(note);
    }
  }
  const flagged = linkEntries.filter(e => linkFlags(e.a.dataset.origHref || e.a.getAttribute('href') || '').length).length;
  document.getElementById('linkTitle').textContent = `Links (${fmt(linkEntries.length)})` +
    (flagged ? ` · ⚠ ${fmt(flagged)} flagged` : '') + (broken ? ` · ${fmt(broken)} broken` : '');
}

function goToLink(a) {
  linkPin = a;
  linkPinUntil = performance.now() + 1500;
  const details = a.closest('details');
  if (details && !details.open) details.open = true;
  a.scrollIntoView({ behavior: 'smooth', block: 'center' });
  a.classList.remove('img-flash');
  void a.offsetWidth;
  a.classList.add('img-flash');
  setTimeout(() => a.classList.remove('img-flash'), 1600);
  updateLinksActive();
  if (narrowScreen.matches) closeLinks();
}

// Highlight the link being read: the last one above the middle of the view.
function updateLinksActive() {
  if (!linkEntries.length || !('linksOpen' in document.documentElement.dataset)) return;
  const mid = content.getBoundingClientRect().top + content.clientHeight / 2;
  let current = linkEntries[0];
  for (const e of linkEntries) {
    const r = e.a.getBoundingClientRect();
    if (r.height && r.top <= mid) current = e;
  }
  if (linkPin && performance.now() < linkPinUntil) current = linkEntries.find(e => e.a === linkPin) || current;
  for (const e of linkEntries) e.button.classList.toggle('active', e === current);
  const r = current.button.getBoundingClientRect(), t = linkPanel.getBoundingClientRect();
  if (r.top < t.top || r.bottom > t.bottom) linkPanel.scrollTop += r.top - t.top - t.height / 3;
}

let linkFrame = 0;
content.addEventListener('scroll', () => {
  if (!linkFrame) linkFrame = requestAnimationFrame(() => { linkFrame = 0; updateLinksActive(); });
});

function updateLinkButton() {
  setDocumentMenuToggle(linkBtn, 'linksOpen' in document.documentElement.dataset && !linkBtn.disabled);
}

function closeLinks() {
  delete document.documentElement.dataset.linksOpen;
  updateLinkButton();
  updateTocButton();
}

function toggleLinks() {
  if (linkBtn.disabled) return;
  const root = document.documentElement;
  if ('linksOpen' in root.dataset) closeLinks();
  else {
    closeImages();
    if (!closeSource()) return;
    root.dataset.linksOpen = '';
    delete root.dataset.tocOpen;
    updateLinkButton();
    updateTocButton();
    updateLinksActive();
  }
}
linkBtn.addEventListener('click', toggleLinks);

// ---------------------------------------------------------------- source view (right)
// The Markdown file with line numbers next to the document. Both scroll together: each top-level block
// of the document knows the source line it starts on. Invisible characters show as ⟨markers⟩.
const srcPanel = document.getElementById('srcPanel');
const srcView = document.getElementById('srcView');
const srcBtn = document.getElementById('srcBtn');
const srcEditor = document.getElementById('srcEditor');
const srcEditBtn = document.getElementById('srcEditBtn');
const srcUndoBtn = document.getElementById('srcUndoBtn');
const srcApplyBtn = document.getElementById('srcApplyBtn');
const srcCancelBtn = document.getElementById('srcCancelBtn');
const srcSaveBtn = document.getElementById('srcSaveBtn');
const SRC_MAX_LINES = 30000;
let srcDirty = true;
let srcPendingLine = 1;
const srcIsOpen = () => 'srcOpen' in document.documentElement.dataset;

// Top-level blocks → the source line they start on (front matter counted).
const BLOCK_TAGS = {
  heading: /^H[1-6]$/, paragraph: /^(P|DIV)$/, code: /^(PRE|DIV)$/, mathBlock: /^DIV$/, list: /^(UL|OL)$/,
  table: /^(TABLE|DIV)$/, blockquote: /^BLOCKQUOTE$/, hr: /^HR$/
};
function mapSourceLines() {
  const text = currentSource.replace(/\r\n|\r/g, '\n');
  const fm = /^\uFEFF?---\n[\s\S]*?\n---\n/.exec(text);
  let line = 1 + (fm ? fm[0].split('\n').length - 1 : 0);
  let tokens;
  try { tokens = md.lexer(fm ? text.slice(fm[0].length) : text.replace(/^\uFEFF/, '')); } catch { return; }
  const kids = [...output.children];
  let j = 0;
  for (const t of tokens) {
    const want = BLOCK_TAGS[t.type];
    if (want) {
      for (let k = j; k < Math.min(kids.length, j + 4); k++) {
        if (want.test(kids[k].tagName)) { kids[k].dataset.srcLine = line; j = k + 1; break; }
      }
    }
    line += ((t.raw || '').match(/\n/g) || []).length;
  }
}

const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
function buildSource() {
  srcDirty = false;
  const lines = currentSource.replace(/\r\n|\r/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const frag = document.createDocumentFragment();
  lines.slice(0, SRC_MAX_LINES).forEach((l, i) => {
    const row = document.createElement('div');
    row.className = 'sl';
    row.dataset.n = i + 1;
    const st = document.createElement('span');
    st.className = 'st';
    let last = 0;
    for (const m of l.matchAll(INVISIBLE)) {
      st.append(l.slice(last, m.index));
      const mark = document.createElement('span');
      mark.className = 'inv';
      mark.textContent = `⟨${SHORT_NAMES[m[0].codePointAt(0)] || uPlus(m[0].codePointAt(0))}⟩`;
      st.append(mark);
      last = m.index + m[0].length;
    }
    st.append(l.slice(last) || (last ? '' : ' '));
    row.append(st);
    frag.append(row);
  });
  srcView.replaceChildren(frag);
  if (lines.length > SRC_MAX_LINES) {
    const more = document.createElement('div');
    more.className = 'src-more';
    more.textContent = `… ${fmt(lines.length - SRC_MAX_LINES)} more lines not shown`;
    srcView.append(more);
  }
  document.getElementById('srcTitle').textContent = `Source · ${plural(lines.length, 'line')}`;
  syncSourceFromView();
}

// ---------------------------------------------------------------- compare two versions
// This document (as shown, with any unsaved replacements) and another Markdown file, line by line: lines
// only in the other file in red, lines only in this one in green, and inside a changed line the words that
// changed. Unchanged stretches fold away (click to show them).
const cmpDlg = document.getElementById('compare');
const cmpBody = document.getElementById('cmpBody');
const cmpSummary = document.getElementById('cmpSummary');
const cmpOther = document.getElementById('cmpOther');
const cmpFile = document.getElementById('cmpFile');
const cmpLeft = document.getElementById('cmpLeft');
const cmpFileLeft = document.getElementById('cmpFileLeft');
const cmpBtn = document.getElementById('cmpBtn');
const CMP_CONTEXT = 3;            // unchanged lines kept around each change
const CMP_MAX_CELLS = 9e6;        // lines-left × lines-right still compared exactly
let cmpLeftData = null, cmpRightData = null, cmpChanges = [], cmpAt = -1;
const cmpLoadTokens = { left: 0, right: 0 };

const splitLines = s => { const l = s.replace(/\r\n|\r/g, '\n').split('\n'); if (l.length > 1 && l[l.length - 1] === '') l.pop(); return l; };

// Longest common subsequence of two arrays of keys → steps: ['=', i, j] / ['-', i] / ['+', j].
function diffKeys(a, b, maxCells) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const n = ea - s, m = eb - s;
  if (n * m > maxCells || n > 65000 || m > 65000) return null;
  const w = m + 1, L = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      L[i * w + j] = a[s + i] === b[s + j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
  const out = [];
  for (let k = 0; k < s; k++) out.push(['=', k, k]);
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[s + i] === b[s + j]) { out.push(['=', s + i, s + j]); i++; j++; }
    else if (j < m && (i === n || L[i * w + j + 1] >= L[(i + 1) * w + j])) { out.push(['+', s + j]); j++; }
    else { out.push(['-', s + i]); i++; }
  }
  for (let k = 0; k < a.length - ea; k++) out.push(['=', ea + k, eb + k]);
  return out;
}

// Inside a changed line: which words were removed / added.
function wordMarks(oldLine, newLine) {
  const tok = s => s.match(/\s+|[\p{L}\p{N}_]+|./gsu) || [];
  const a = tok(oldLine), b = tok(newLine);
  if (a.length > 1500 || b.length > 1500) return null;
  return { a, b, steps: diffKeys(a, b, 2.5e6) };
}

function cmpText(el, text, marks, side) {
  if (!marks || !marks.steps) { appendWithMarkers(el, text); return; }
  for (const st of marks.steps) {
    if (st[0] === '=') { if (side === 'a') appendWithMarkers(el, marks.a[st[1]]); else appendWithMarkers(el, marks.b[st[2]]); }
    else if ((st[0] === '-' && side === 'a') || (st[0] === '+' && side === 'b')) {
      const w = document.createElement('span');
      w.className = side === 'a' ? 'cmp-w-del' : 'cmp-w-add';
      appendWithMarkers(w, side === 'a' ? marks.a[st[1]] : marks.b[st[1]]);
      el.append(w);
    }
  }
}

function cmpFormatBytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return `${n.toLocaleString()} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = n, unit = 'B';
  for (const next of units) { size /= 1024; unit = next; if (size < 1024) break; }
  return `${size.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}

function cmpCharacteristics(data) {
  const text = data.text;
  const chars = Array.from(text), lines = splitLines(text);
  const crlf = (text.match(/\r\n/g) || []).length;
  const cr = (text.match(/\r(?!\n)/g) || []).length;
  const lf = (text.match(/(?<!\r)\n/g) || []).length;
  const unusual = chars.filter(ch => charKind(ch.codePointAt(0)) !== null).length;
  const nonAscii = chars.filter(ch => ch.codePointAt(0) > 0x7F).length;
  const words = text.trim() ? (text.trim().match(/\S+/g) || []).length : 0;
  const endings = [crlf && `CRLF ${fmt(crlf)}`, lf && `LF ${fmt(lf)}`, cr && `CR ${fmt(cr)}`].filter(Boolean).join(' · ') || 'No line breaks';
  return [
    ['File type', typeOf(data.path || data.name)?.label || 'Text file'],
    ['File size', cmpFormatBytes(data.info?.bytes ?? new Blob([text]).size)],
    ['Encoding', data.info?.name || 'Unknown'],
    ['Byte-order mark', data.info?.bom || 'Unknown'],
    ['Lines', fmt(lines.length)],
    ['Characters', fmt(chars.length)],
    ['Words', fmt(words)],
    ['Line endings', endings],
    ['Final newline', /(?:\r\n|\r|\n)$/.test(text) ? 'Yes' : 'No'],
    ['Non-ASCII characters', fmt(nonAscii)],
    ['Invisible / unusual characters', fmt(unusual)],
    ['Last modified', data.lastModified ? new Date(data.lastModified).toLocaleString() : 'Not available']
  ];
}

function cmpRenderMetadata(side, data) {
  const root = document.getElementById(side === 'left' ? 'cmpLeftMeta' : 'cmpRightMeta');
  root.replaceChildren();
  const heading = document.createElement('h3'); heading.textContent = side === 'left' ? 'Earlier file characteristics' : 'Updated file characteristics';
  root.append(heading);
  if (!data) { root.append(document.createTextNode('Select a file to see its details.')); return; }
  const dl = document.createElement('dl');
  for (const [label, value] of cmpCharacteristics(data)) {
    const dt = document.createElement('dt'); dt.textContent = label;
    const dd = document.createElement('dd'); dd.textContent = value;
    dl.append(dt, dd);
  }
  root.append(dl);
}

function cmpSetSide(side, data) {
  const left = side === 'left';
  if (left) cmpLeftData = data; else cmpRightData = data;
  document.getElementById(left ? 'cmpLeftName' : 'cmpRightName').textContent = data?.name || 'Choose a file';
  document.getElementById(left ? 'cmpLeftPath' : 'cmpRightPath').textContent = data?.path || '';
  cmpRenderMetadata(side, data);
  if (cmpLeftData && cmpRightData) runCompare();
  else {
    cmpBody.replaceChildren(); cmpChanges = []; cmpAt = -1;
    cmpSummary.className = 'cmp-summary';
    cmpSummary.textContent = 'Choose both files to compare their contents and characteristics.';
    document.getElementById('cmpPos').textContent = '';
  }
}

function runCompare() {
  if (!cmpLeftData || !cmpRightData) return;
  const ignore = document.getElementById('cmpSpaces').checked;
  const before = splitLines(cmpLeftData.text), after = splitLines(cmpRightData.text);
  const norm = l => ignore ? l.replace(/\s+/g, ' ').trim() : l;
  const ids = new Map();
  const id = l => { const k = norm(l); if (!ids.has(k)) ids.set(k, ids.size); return ids.get(k); };
  const steps = diffKeys(before.map(id), after.map(id), CMP_MAX_CELLS);
  cmpChanges = [];
  cmpAt = -1;
  if (!steps) {
    cmpBody.replaceChildren();
    cmpSummary.className = 'cmp-summary bad';
    cmpSummary.textContent = 'These files differ in too many lines to compare line by line here.';
    return;
  }

  // Changed lines next to each other become pairs, so the words that changed can be marked.
  const rows = [];
  for (let k = 0; k < steps.length;) {
    if (steps[k][0] === '=') { rows.push({ op: '=', a: steps[k][1], b: steps[k][2] }); k++; continue; }
    const dels = [], adds = [];
    while (k < steps.length && steps[k][0] !== '=') { (steps[k][0] === '-' ? dels : adds).push(steps[k][1]); k++; }
    const block = [];
    dels.forEach((a, x) => block.push({ op: '-', a, pair: x < adds.length ? adds[x] : null }));
    adds.forEach((b, x) => block.push({ op: '+', b, pair: x < dels.length ? dels[x] : null }));
    block[0].start = true;
    rows.push(...block);
  }
  const added = rows.filter(r => r.op === '+').length, removed = rows.filter(r => r.op === '-').length;
  const blocks = rows.filter(r => r.start).length;

  // Which unchanged lines stay visible: those close to a change.
  const keep = rows.map(r => r.op !== '=');
  rows.forEach((r, i) => { if (r.op !== '=') for (let d = -CMP_CONTEXT; d <= CMP_CONTEXT; d++) if (rows[i + d]) keep[i + d] = true; });

  const frag = document.createDocumentFragment();
  const rowEl = r => {
    const el = document.createElement('div');
    el.className = 'cmp-row ' + (r.op === '-' ? 'del' : r.op === '+' ? 'add' : 'same');
    const leftNum = document.createElement('span'); leftNum.className = 'cmp-n'; leftNum.textContent = r.op === '+' ? '' : r.a + 1;
    const leftText = document.createElement('span'); leftText.className = 'cmp-text cmp-old';
    const rightNum = document.createElement('span'); rightNum.className = 'cmp-n'; rightNum.textContent = r.op === '-' ? '' : r.b + 1;
    const rightText = document.createElement('span'); rightText.className = 'cmp-text cmp-new';
    if (r.op === '=') { appendWithMarkers(leftText, before[r.a]); appendWithMarkers(rightText, after[r.b]); }
    else if (r.op === '-') cmpText(leftText, before[r.a], r.pair !== null ? wordMarks(before[r.a], after[r.pair]) : null, 'a');
    else cmpText(rightText, after[r.b], r.pair !== null ? wordMarks(before[r.pair], after[r.b]) : null, 'b');
    el.append(leftNum, leftText, rightNum, rightText);
    if (r.start) cmpChanges.push(el);
    return el;
  };
  for (let i = 0; i < rows.length;) {
    if (keep[i]) { frag.append(rowEl(rows[i])); i++; continue; }
    const from = i;
    while (i < rows.length && !keep[i]) i++;
    const hiddenRows = rows.slice(from, i);
    const fold = document.createElement('button');
    fold.type = 'button';
    fold.className = 'cmp-fold';
    fold.textContent = `⋯ ${plural(hiddenRows.length, 'unchanged line')} — click to show`;
    fold.addEventListener('click', () => fold.replaceWith(...hiddenRows.map(rowEl)));
    frag.append(fold);
  }
  cmpBody.replaceChildren(frag);
  cmpBody.scrollTop = 0;
  cmpSummary.className = 'cmp-summary ' + (blocks ? 'warn' : 'ok');
  cmpSummary.textContent = blocks
    ? `${plural(blocks, 'change')}: ${plural(removed, 'line')} only in “${cmpLeftData.name}” (red), ${plural(added, 'line')} only in “${cmpRightData.name}” (green)` +
      (ignore ? ' · spaces ignored' : '')
    : `✓ No differences${ignore ? ' (ignoring spaces)' : ''}.`;
  if (blocks) stepCompare(1);
}

function stepCompare(dir) {
  if (!cmpChanges.length) return;
  cmpChanges[cmpAt]?.classList.remove('cmp-current');
  cmpAt = (cmpAt + dir + cmpChanges.length) % cmpChanges.length;
  const el = cmpChanges[cmpAt];
  el.classList.add('cmp-current');
  el.scrollIntoView({ block: 'center' });
  document.getElementById('cmpPos').textContent = `${cmpAt + 1} / ${cmpChanges.length}`;
}

async function cmpLoadPath(side, path) {
  const token = ++cmpLoadTokens[side];
  if (!path) { cmpSetSide(side, null); return; }
  cmpSetSide(side, null);
  try {
    if (key(path) === key(currentPath) && currentInfo) {
      if (token !== cmpLoadTokens[side]) return;
      cmpSetSide(side, { text: currentSource, name: fileName(path) + (isEdited() ? ' (unsaved edits)' : ''), path,
        info: currentInfo, lastModified: fileMap.get(key(path))?.file?.lastModified || 0 });
      return;
    }
    const entry = await readDoc(path);
    if (token !== cmpLoadTokens[side]) return;
    cmpSetSide(side, { ...entry, name: fileName(entry.path), lastModified: fileMap.get(key(entry.path))?.file?.lastModified || 0 });
  } catch (e) { if (token === cmpLoadTokens[side]) { cmpSetSide(side, null); cmpSummary.className = 'cmp-summary bad'; cmpSummary.textContent = e.message; } }
}

function openCompare() {
  if (!currentPath) return;
  cmpLoadTokens.left++; cmpLoadTokens.right++;
  const initialLeft = ['xlsx', 'pdf', 'eml', 'media'].includes(typeOf(currentPath)?.id) ? '' : currentPath;
  const accept = FILE_TYPES.filter(t => !['xlsx', 'pdf', 'eml', 'media'].includes(t.id)).flatMap(t => t.exts.map(ext => '.' + ext)).join(',');
  cmpFile.accept = accept; cmpFileLeft.accept = accept;
  for (const select of [cmpLeft, cmpOther]) {
    select.replaceChildren(new Option('Choose a file from this folder…', ''));
    for (const path of mdPaths) {
      if (!typeOf(path) || ['xlsx', 'pdf', 'eml', 'media'].includes(typeOf(path).id)) continue;
      const label = listBase && key(path).startsWith(key(listBase)) ? path.slice(listBase.length) : path;
      select.append(new Option(label, path));
    }
    select.value = '';
  }
  cmpLeft.value = initialLeft;
  cmpOther.value = '';
  document.getElementById('cmpSpaces').checked = false;
  const characteristicsToggle = document.getElementById('cmpCharacteristicsToggle');
  document.getElementById('cmpMetaGrid').hidden = true;
  characteristicsToggle.setAttribute('aria-expanded', 'false');
  characteristicsToggle.textContent = 'ℹ File characteristics';
  cmpChanges = []; cmpAt = -1;
  cmpSetSide('left', null); cmpSetSide('right', null);
  if (initialLeft) cmpLoadPath('left', initialLeft);
  cmpSummary.className = 'cmp-summary';
  cmpSummary.textContent = 'Choose an earlier and updated file to compare their contents and characteristics.';
  cmpDlg.showModal();
}

document.getElementById('cmpCharacteristicsToggle').addEventListener('click', ev => {
  const grid = document.getElementById('cmpMetaGrid');
  grid.hidden = !grid.hidden;
  ev.currentTarget.setAttribute('aria-expanded', String(!grid.hidden));
  ev.currentTarget.textContent = grid.hidden ? 'ℹ File characteristics' : 'ℹ Hide characteristics';
});
cmpLeft.addEventListener('change', () => cmpLoadPath('left', cmpLeft.value));
cmpOther.addEventListener('change', () => cmpLoadPath('right', cmpOther.value));
document.getElementById('cmpBrowseLeft').addEventListener('click', () => cmpFileLeft.click());
document.getElementById('cmpBrowse').addEventListener('click', () => cmpFile.click());
async function cmpReadPickedFile(input, side) {
  const token = ++cmpLoadTokens[side];
  const file = input.files[0]; input.value = '';
  if (!file) return;
  cmpSetSide(side, null);
  try {
    const decoded = decodeBytes(await file.arrayBuffer());
    if (token !== cmpLoadTokens[side]) return;
    decoded.info.bytes = file.size;
    cmpSetSide(side, { text: decoded.text, info: decoded.info, name: file.name, path: file.name, lastModified: file.lastModified });
    (side === 'left' ? cmpLeft : cmpOther).value = '';
  } catch (e) { if (token === cmpLoadTokens[side]) { cmpSetSide(side, null); cmpSummary.className = 'cmp-summary bad'; cmpSummary.textContent = `Could not read ${file.name}: ${e.message}`; } }
}
cmpFileLeft.addEventListener('change', () => cmpReadPickedFile(cmpFileLeft, 'left'));
cmpFile.addEventListener('change', () => cmpReadPickedFile(cmpFile, 'right'));
document.getElementById('cmpSpaces').addEventListener('change', runCompare);
document.getElementById('cmpPrev').addEventListener('click', () => stepCompare(-1));
document.getElementById('cmpNext').addEventListener('click', () => stepCompare(1));
document.getElementById('cmpClose').addEventListener('click', () => cmpDlg.close());

// Split reading uses inert sanitized Markdown and plain text for other file types.
const splitDlg = document.getElementById('splitReadDlg');
const splitSelects = ['splitLeft', 'splitRight'].map(id => document.getElementById(id));
const splitBodies = ['splitLeftBody', 'splitRightBody'].map(id => document.getElementById(id));
const splitSync = document.getElementById('splitSync');
const splitTokens = [0, 0];
let splitScrolling = false;
async function splitLoad(side) {
  const path = splitSelects[side].value, body = splitBodies[side], token = ++splitTokens[side];
  body.textContent = path ? 'Loading…' : 'Choose a document.';
  body.classList.toggle('markdown-body', MD_RE.test(path));
  if (!path) return;
  const text = await readFolderSearchText(path, 4 * 1024 * 1024);
  if (token !== splitTokens[side] || !splitDlg.open) return;
  if (text === null) { body.textContent = 'File unavailable or larger than 4 MB.'; return; }
  if (MD_RE.test(path)) {
    try {
      body.replaceChildren(sanitize(md.parse(text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, '')), { baseDir: dirOf(path) }));
      markCallouts(body);
      setDirections(body);
      body.querySelectorAll('a').forEach(a => { a.removeAttribute('href'); a.removeAttribute('target'); });
    } catch { const pre = csvMake('pre', '', text); body.replaceChildren(pre); }
  } else body.replaceChildren(csvMake('pre', '', text));
  body.scrollTop = 0;
}
document.getElementById('splitReadBtn').addEventListener('click', () => {
  for (const select of splitSelects) {
    select.replaceChildren(new Option('Choose a document…', ''));
    for (const path of mdPaths.filter(p => typeOf(p) && !['xlsx', 'pdf', 'eml', 'media'].includes(typeOf(p).id)))
      select.append(new Option(listBase && key(path).startsWith(key(listBase)) ? path.slice(listBase.length) : path, path));
  }
  splitSelects[0].value = currentPath && [...splitSelects[0].options].some(o => o.value === currentPath) ? currentPath : '';
  splitSelects[1].value = '';
  splitSync.checked = false; splitDlg.showModal(); splitLoad(0); splitLoad(1);
});
splitSelects.forEach((select, i) => select.addEventListener('change', () => splitLoad(i)));
document.getElementById('splitClose').addEventListener('click', () => splitDlg.close());
splitDlg.addEventListener('close', () => { splitTokens[0]++; splitTokens[1]++; });
splitBodies.forEach((body, side) => {
  body.addEventListener('focusin', () => splitBodies.forEach((b,i) => b.classList.toggle('focused', i === side)));
  body.addEventListener('scroll', () => {
    if (!splitSync.checked || splitScrolling) return;
    const other = splitBodies[1 - side], extent = body.scrollHeight - body.clientHeight;
    if (extent <= 0) return;
    const top = body.scrollTop / extent * Math.max(0, other.scrollHeight - other.clientHeight);
    if (Math.abs(other.scrollTop - top) < 1) return;
    splitScrolling = true; other.scrollTop = top;
    requestAnimationFrame(() => { splitScrolling = false; });
  });
});
// ---------------------------------------------------------------- compare two folders: local, exact-byte inventory plus a portable static HTML report.
// The directory inputs grant access only to files the user selected. No file content is uploaded,
// persisted, or written into the report; text line totals are calculated in memory for small files.
const fcdDlg = document.getElementById('folderCompareDlg');
const fcdLeftPicker = document.getElementById('folderCompareLeftPicker');
const fcdRightPicker = document.getElementById('folderCompareRightPicker');
const fcdRun = document.getElementById('fcdRun');
const fcdSave = document.getElementById('fcdSave');
let fcdLeft = null, fcdRight = null, fcdData = null, fcdCancel = false;
const FCD_MAX_FILES_PER_FOLDER = 5000;
const FCD_BYTE_CHUNK = 64 * 1024;
const FCD_LINE_STATS_MAX_BYTES = 2 * 1024 * 1024;

function folderSelection(fileList) {
  const files = [...fileList];
  if (!files.length) return null;
  const first = (files[0].webkitRelativePath || files[0].name).replace(/\\/g, '/');
  const root = first.split('/')[0] || 'Selected folder';
  const entries = new Map();
  for (const file of files) {
    const full = (file.webkitRelativePath || file.name).replace(/\\/g, '/');
    const relative = full.startsWith(root + '/') ? full.slice(root.length + 1) : full;
    const path = relative || file.name;
    const k = path.toLocaleLowerCase('en-US');
    if (!entries.has(k)) entries.set(k, { path, file });
  }
  return { name: root, entries, count: entries.size, bytes: files.reduce((n, f) => n + f.size, 0) };
}

function fcdFormatBytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (!n) return '0 B';
  const unit = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(unit.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / (1024 ** i)).toLocaleString(undefined, { maximumFractionDigits: i ? 1 : 0 })} ${unit[i]}`;
}

function fcdCanCompare() {
  return !!fcdLeft && !!fcdRight &&
    fcdLeft.count <= FCD_MAX_FILES_PER_FOLDER && fcdRight.count <= FCD_MAX_FILES_PER_FOLDER;
}

function fcdSetSelection(side, selection) {
  const pathInput = document.getElementById(side === 'left' ? 'fcdLeftPath' : 'fcdRightPath');
  if (selection) selection.fullPath = pathInput.value.trim();
  if (side === 'left') fcdLeft = selection; else fcdRight = selection;
  const target = document.getElementById(side === 'left' ? 'fcdLeftInfo' : 'fcdRightInfo');
  target.replaceChildren();
  if (!selection) target.textContent = 'No folder selected';
  else {
    const name = document.createElement('strong'); name.textContent = selection.name;
    const detail = document.createElement('span'); detail.textContent = `${fmt(selection.count)} files · ${fcdFormatBytes(selection.bytes)}`;
    target.append(name, document.createElement('br'), detail);
    if (selection.count > FCD_MAX_FILES_PER_FOLDER) {
      const limit = document.createElement('span'); limit.className = 'fcd-limit';
      limit.textContent = `Choose a folder with ${fmt(FCD_MAX_FILES_PER_FOLDER)} files or fewer.`;
      target.append(document.createElement('br'), limit);
    }
  }
  fcdRun.disabled = !fcdCanCompare();
  document.getElementById('fcdDashboard').hidden = true;
  document.getElementById('fcdProgressWrap').hidden = true;
  fcdSave.disabled = true;
  fcdData = null;
}

document.getElementById('fcdLeftPath').addEventListener('input', () => {
  if (fcdLeft) fcdLeft.fullPath = document.getElementById('fcdLeftPath').value.trim();
  fcdRun.disabled = !fcdCanCompare(); fcdSave.disabled = !fcdData || !fcdCanCompare();
});
document.getElementById('fcdRightPath').addEventListener('input', () => {
  if (fcdRight) fcdRight.fullPath = document.getElementById('fcdRightPath').value.trim();
  fcdRun.disabled = !fcdCanCompare(); fcdSave.disabled = !fcdData || !fcdCanCompare();
});

function openFolderCompare() {
  fcdCancel = false;
  if (!fcdDlg.open) fcdDlg.showModal();
}

document.getElementById('fcdChooseLeft').addEventListener('click', () => fcdLeftPicker.click());
document.getElementById('fcdChooseRight').addEventListener('click', () => fcdRightPicker.click());
fcdLeftPicker.addEventListener('change', () => {
  if (fcdLeftPicker.files.length) document.getElementById('fcdLeftPath').value = '';
  fcdSetSelection('left', folderSelection(fcdLeftPicker.files)); fcdLeftPicker.value = '';
});
fcdRightPicker.addEventListener('change', () => {
  if (fcdRightPicker.files.length) document.getElementById('fcdRightPath').value = '';
  fcdSetSelection('right', folderSelection(fcdRightPicker.files)); fcdRightPicker.value = '';
});
document.getElementById('fcdClose').addEventListener('click', () => fcdDlg.close());
document.getElementById('fcdCancel').addEventListener('click', () => { fcdCancel = true; });
fcdDlg.addEventListener('cancel', ev => {
  if (!document.getElementById('fcdCancel').hidden) { ev.preventDefault(); fcdCancel = true; }
});

async function fcdFilesEqual(a, b) {
  if (a.size !== b.size) return false;
  for (let offset = 0; offset < a.size; offset += FCD_BYTE_CHUNK) {
    if (fcdCancel) return null;
    const end = Math.min(a.size, offset + FCD_BYTE_CHUNK);
    const [left, right] = await Promise.all([a.slice(offset, end).arrayBuffer(), b.slice(offset, end).arrayBuffer()]);
    const x = new Uint8Array(left), y = new Uint8Array(right);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  }
  return true;
}

async function fcdFingerprint(file) {
  const span = Math.min(16 * 1024, file.size);
  const chunks = [new Uint8Array(await file.slice(0, span).arrayBuffer())];
  if (file.size > span) chunks.push(new Uint8Array(await file.slice(Math.max(span, file.size - span), file.size).arrayBuffer()));
  let hash = 2166136261;
  for (const bytes of chunks) for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619) >>> 0;
  return `${file.size}:${hash.toString(16)}`;
}

async function fcdLineChanges(before, after, path) {
  const type = typeOf(path);
  if (!type || type.id === 'xlsx' || before.size > FCD_LINE_STATS_MAX_BYTES || after.size > FCD_LINE_STATS_MAX_BYTES) return null;
  const a = splitLines(decodeBytes(await before.arrayBuffer()).text);
  const b = splitLines(decodeBytes(await after.arrayBuffer()).text);
  if (a.length * b.length > 1e6 || a.length > 5000 || b.length > 5000) return null;
  const ids = new Map();
  const id = line => { if (!ids.has(line)) ids.set(line, ids.size); return ids.get(line); };
  const steps = diffKeys(a.map(id), b.map(id), 1e6);
  if (!steps) return null;
  let added = 0, removed = 0;
  for (const step of steps) { if (step[0] === '+') added++; else if (step[0] === '-') removed++; }
  return { added, removed };
}

function fcdTypeName(path) {
  const type = typeOf(path);
  return type ? type.label : (extOf(path) ? `.${extOf(path)} file` : 'File');
}

function fcdStatusName(status) {
  return ({ added: 'Added', removed: 'Removed', modified: 'Modified', renamed: 'Moved / renamed', unchanged: 'Unchanged', error: 'Could not compare' })[status] || status;
}

function fcdSetProgress(value, max, message) {
  const wrap = document.getElementById('fcdProgressWrap');
  wrap.hidden = false;
  const progress = document.getElementById('fcdProgress');
  progress.max = Math.max(1, max); progress.value = Math.min(value, progress.max);
  document.getElementById('fcdProgressText').textContent = message;
}

async function runFolderComparison() {
  if (!fcdLeft || !fcdRight || fcdRun.disabled) return;
  fcdCancel = false;
  const total = fcdLeft.count + fcdRight.count;
  const items = [], leftOnly = [], rightOnly = [];
  const keys = [...new Set([...fcdLeft.entries.keys(), ...fcdRight.entries.keys()])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const progressMax = Math.max(1, keys.length * 2);
  let progress = 0, interrupted = false;
  fcdRun.disabled = true;
  document.getElementById('fcdChooseLeft').disabled = true;
  document.getElementById('fcdChooseRight').disabled = true;
  document.getElementById('fcdCancel').hidden = false;
  document.getElementById('fcdCancel').disabled = false;
  document.getElementById('fcdClose').disabled = true;
  document.getElementById('fcdSave').disabled = true;
  document.getElementById('fcdProgressWrap').hidden = false;
  document.getElementById('fcdDashboard').hidden = true;
  try {
    for (const k of keys) {
      if (fcdCancel) { interrupted = true; break; }
      const left = fcdLeft.entries.get(k) || null, right = fcdRight.entries.get(k) || null;
      const item = { path: right?.path || left.path, before: left?.file || null, after: right?.file || null, status: '', lines: null, message: '' };
      if (!progress) fcdSetProgress(0, progressMax, `Comparing ${item.path}`);
      if (!left) { item.status = 'added'; rightOnly.push(item); }
      else if (!right) { item.status = 'removed'; leftOnly.push(item); }
      else {
        try {
          const same = await fcdFilesEqual(left.file, right.file);
          if (same === null) { interrupted = true; break; }
          item.status = same ? 'unchanged' : 'modified';
          if (!same) {
            try { item.lines = await fcdLineChanges(left.file, right.file, item.path); }
            catch { item.message = 'Exact byte comparison succeeded; line totals were unavailable.'; }
          }
        } catch (e) { item.status = 'error'; item.message = e?.message || 'The selected file could not be read.'; }
      }
      items.push(item);
      progress++;
      if (progress % 8 === 0 || progress === keys.length) {
        fcdSetProgress(progress, progressMax, `Comparing files · ${fmt(progress)} of ${fmt(keys.length)}`);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      else if (progress === 1) fcdSetProgress(progress, progressMax, `Comparing ${item.path}`);
    }
    if (!interrupted) {
      const candidates = new Map();
      for (const item of rightOnly) {
        if (!item.after || fcdCancel) break;
        try {
          const fingerprint = await fcdFingerprint(item.after);
          if (!candidates.has(fingerprint)) candidates.set(fingerprint, []);
          candidates.get(fingerprint).push(item);
        } catch { /* It remains an added file when a rename hint cannot be computed. */ }
        progress++;
        if (progress % 8 === 0) { fcdSetProgress(progress, progressMax, 'Checking for moved or renamed files'); await new Promise(resolve => setTimeout(resolve, 0)); }
      }
      for (const item of leftOnly) {
        if (fcdCancel) break;
        let fingerprint;
        try { fingerprint = await fcdFingerprint(item.before); } catch { progress++; continue; }
        const bucket = candidates.get(fingerprint) || [];
        for (let i = 0; i < bucket.length; i++) {
          if (bucket[i].status !== 'added') continue;
          let same;
          try { same = await fcdFilesEqual(item.before, bucket[i].after); } catch { continue; }
          if (same === null) { interrupted = true; break; }
          if (!same) continue;
          const match = bucket[i];
          item.fromPath = item.path;
          item.path = match.path;
          item.after = match.after;
          item.status = 'renamed';
          match.status = 'paired';
          break;
        }
        progress++;
        if (progress % 8 === 0) { fcdSetProgress(progress, progressMax, 'Checking for moved or renamed files'); await new Promise(resolve => setTimeout(resolve, 0)); }
      }
      if (fcdCancel) interrupted = true;
    }
    if (interrupted) {
      fcdData = null;
      document.getElementById('fcdProgressText').textContent = 'Comparison cancelled. You can run it again.';
      return;
    }
    fcdData = {
      earlier: fcdLeft, updated: fcdRight,
      items: items.filter(x => x.status !== 'paired').sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' })),
      generated: new Date()
    };
    renderFolderDashboard(fcdData);
    fcdSetProgress(progressMax, progressMax, `${fmt(total)} selected file entries reviewed`);
    document.getElementById('fcdDashboard').hidden = false;
    fcdSave.disabled = false;
  } catch (e) {
    document.getElementById('fcdProgressText').textContent = `Comparison stopped: ${e?.message || 'unexpected error'}`;
  } finally {
    fcdRun.disabled = !fcdCanCompare();
    document.getElementById('fcdChooseLeft').disabled = false;
    document.getElementById('fcdChooseRight').disabled = false;
    document.getElementById('fcdClose').disabled = false;
    document.getElementById('fcdCancel').hidden = true;
    document.getElementById('fcdCancel').disabled = true;
  }
}

fcdRun.addEventListener('click', runFolderComparison);

function renderFolderDashboard(data) {
  const items = data.items;
  const counts = { added: 0, removed: 0, modified: 0, renamed: 0, unchanged: 0, error: 0 };
  const extStats = new Map();
  for (const item of items) {
    counts[item.status] = (counts[item.status] || 0) + 1;
    const ext = extOf(item.path), type = fcdTypeName(item.path);
    const key = ext || '(no extension)';
    if (!extStats.has(key)) extStats.set(key, { type, files: 0, added: 0, removed: 0, modified: 0, renamed: 0, error: 0 });
    const stats = extStats.get(key); stats.files++;
    if (item.status in stats && item.status !== 'unchanged') stats[item.status]++;
  }
  const cardData = [
    ['Earlier files', fmt(data.earlier.count), fcdFormatBytes(data.earlier.bytes)],
    ['Updated files', fmt(data.updated.count), fcdFormatBytes(data.updated.bytes)],
    ['Added', fmt(counts.added), 'In updated folder'],
    ['Removed', fmt(counts.removed), 'Missing from updated folder'],
    ['Modified', fmt(counts.modified), 'Same relative path, different bytes'],
    ['Moved / renamed', fmt(counts.renamed), 'Exact content found at a new path'],
    ['Unchanged', fmt(counts.unchanged), 'Exact byte match'],
    ['Net size change', (data.updated.bytes - data.earlier.bytes >= 0 ? '+' : '−') + fcdFormatBytes(Math.abs(data.updated.bytes - data.earlier.bytes)), 'Updated minus earlier']
  ];
  const overview = document.getElementById('fcdOverview'); overview.replaceChildren();
  for (const [label, value, sub] of cardData) {
    const card = document.createElement('div'); card.className = 'fcd-card';
    const l = document.createElement('span'); l.className = 'fcd-card-label'; l.textContent = label;
    const v = document.createElement('strong'); v.className = 'fcd-card-value'; v.textContent = value;
    const s = document.createElement('span'); s.className = 'fcd-card-sub'; s.textContent = sub;
    card.append(l, v, s); overview.append(card);
  }
  const all = Object.values(counts).reduce((n, v) => n + v, 0);
  const breakdown = document.getElementById('fcdStatusBreakdown'); breakdown.replaceChildren();
  const list = document.createElement('div'); list.className = 'fcd-status-list';
  for (const status of ['added', 'removed', 'modified', 'renamed', 'unchanged', 'error']) {
    const row = document.createElement('div'); row.className = 'fcd-status-row'; row.dataset.status = status;
    const label = document.createElement('span'); label.textContent = fcdStatusName(status);
    const track = document.createElement('span'); track.className = 'fcd-status-track';
    const bar = document.createElement('span'); bar.className = 'fcd-status-bar';
    bar.style.width = `${all ? counts[status] / all * 100 : 0}%`; track.append(bar);
    const count = document.createElement('strong'); count.textContent = fmt(counts[status]);
    row.append(label, track, count); list.append(row);
  }
  breakdown.append(list);
  const typesBody = document.querySelector('#fcdTypesTable tbody'); typesBody.replaceChildren();
  const typeRows = [...extStats.entries()].sort((a, b) => b[1].files - a[1].files || a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }));
  for (const [ext, stats] of typeRows) {
    const row = document.createElement('tr');
    for (const value of [stats.type, fmt(stats.files), fmt(stats.added), fmt(stats.removed), fmt(stats.modified + stats.renamed)]) {
      const cell = document.createElement('td'); cell.textContent = value; row.append(cell);
    }
    row.title = ext; typesBody.append(row);
  }
  const body = document.querySelector('#fcdInventory tbody'); body.replaceChildren();
  for (const item of items) {
    const row = document.createElement('tr'); row.dataset.status = item.status; row.dataset.path = (item.fromPath ? item.fromPath + ' ' : '') + item.path;
    const statusCell = document.createElement('td');
    const pill = document.createElement('span'); pill.className = `fcd-pill ${item.status}`; pill.textContent = fcdStatusName(item.status); statusCell.append(pill);
    const path = document.createElement('td'); path.className = 'path'; path.textContent = item.fromPath ? `${item.path} (was ${item.fromPath})` : item.path; path.title = item.fromPath ? `${item.fromPath} → ${item.path}` : item.path;
    const type = document.createElement('td'); type.textContent = fcdTypeName(item.path);
    const before = document.createElement('td'); before.textContent = item.before ? `${fcdFormatBytes(item.before.size)} · ${item.before.lastModified ? new Date(item.before.lastModified).toLocaleDateString() : 'date unavailable'}` : '—';
    const after = document.createElement('td'); after.textContent = item.after ? `${fcdFormatBytes(item.after.size)} · ${item.after.lastModified ? new Date(item.after.lastModified).toLocaleDateString() : 'date unavailable'}` : '—';
    const lines = document.createElement('td'); lines.textContent = item.lines ? `+${fmt(item.lines.added)} / −${fmt(item.lines.removed)}` : (item.status === 'modified' ? 'Not available for this size or type' : '—');
    if (item.message) row.title = item.message;
    row.append(statusCell, path, type, before, after, lines); body.append(row);
  }
  document.getElementById('fcdInventoryNote').textContent = `${fmt(items.length)} relative paths · line totals are shown for supported text files up to ${fcdFormatBytes(FCD_LINE_STATS_MAX_BYTES)} · folder data remains in memory for this session.`;
  document.getElementById('fcdNoRows').hidden = items.length > 0;
  document.getElementById('fcdPathFilter').value = '';
  document.getElementById('fcdStatusFilter').value = 'all';
  filterFolderInventory();
}

function filterFolderInventory() {
  const query = document.getElementById('fcdPathFilter').value.trim().toLocaleLowerCase();
  const status = document.getElementById('fcdStatusFilter').value;
  let visible = 0;
  for (const row of document.querySelectorAll('#fcdInventory tbody tr')) {
    const show = (status === 'all' || row.dataset.status === status) && (!query || row.dataset.path.toLocaleLowerCase().includes(query));
    row.hidden = !show; if (show) visible++;
  }
  document.getElementById('fcdNoRows').hidden = visible > 0;
}
document.getElementById('fcdPathFilter').addEventListener('input', filterFolderInventory);
document.getElementById('fcdStatusFilter').addEventListener('change', filterFolderInventory);

function buildFolderReport(data) {
  const rows = data.items.map(item => {
    const fileName = item.fromPath ? `${item.path} (moved from ${item.fromPath})` : item.path;
    const before = item.before ? `${fcdFormatBytes(item.before.size)} · ${new Date(item.before.lastModified).toLocaleString()}` : '—';
    const after = item.after ? `${fcdFormatBytes(item.after.size)} · ${new Date(item.after.lastModified).toLocaleString()}` : '—';
    const lines = item.lines ? `+${fmt(item.lines.added)} / −${fmt(item.lines.removed)}` : (item.status === 'modified' ? 'Not available' : '—');
    return `<tr><td><span class="pill ${item.status}">${esc(fcdStatusName(item.status))}</span></td><td>${esc(fileName)}</td><td>${esc(fcdTypeName(item.path))}</td><td>${esc(before)}</td><td>${esc(after)}</td><td>${esc(lines)}</td></tr>`;
  }).join('');
  const counts = { added: 0, removed: 0, modified: 0, renamed: 0, unchanged: 0, error: 0 };
  for (const item of data.items) counts[item.status] = (counts[item.status] || 0) + 1;
  const total = data.items.length || 1;
  const stats = Object.entries(counts).map(([status, count]) => `<div class="status"><span>${esc(fcdStatusName(status))}</span><span class="track"><i class="${status}" style="width:${count / total * 100}%"></i></span><b>${fmt(count)}</b></div>`).join('');
  const typeStats = new Map();
  for (const item of data.items) {
    const ext = extOf(item.path) || '(no extension)';
    if (!typeStats.has(ext)) typeStats.set(ext, { type: fcdTypeName(item.path), files: 0, added: 0, removed: 0, changed: 0 });
    const row = typeStats.get(ext); row.files++;
    if (item.status === 'added') row.added++; else if (item.status === 'removed') row.removed++; else if (item.status === 'modified' || item.status === 'renamed') row.changed++;
  }
  const types = [...typeStats.entries()].sort((a, b) => b[1].files - a[1].files || a[0].localeCompare(b[0]));
    const typeRows = types.map(([ext, s]) => `<tr><td>${esc(s.type)}</td><td>${fmt(s.files)}</td><td>${fmt(s.added)}</td><td>${fmt(s.removed)}</td><td>${fmt(s.changed)}</td></tr>`).join('');
  const same = counts.unchanged, differenceRate = data.items.length ? (1 - same / data.items.length) * 100 : 0;
  const delta = data.updated.bytes - data.earlier.bytes;
  const generated = data.generated.toLocaleString();
  const escValue = value => esc(value);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="generator" content="Markdown Viewer"><title>Folder comparison — ${escValue(data.earlier.name)} and ${escValue(data.updated.name)}</title><style>
    :root{color-scheme:light;--ink:#172b4d;--muted:#5d6b82;--line:#d9e2ef;--paper:#fff;--panel:#f4f7fb;--blue:#1769aa;--green:#137547;--red:#bd3340;--amber:#925f00}*{box-sizing:border-box}body{margin:0;background:#eef3f9;color:var(--ink);font:15px/1.5 "Segoe UI",Arial,sans-serif}.wrap{max-width:1440px;margin:auto;padding:32px}.hero{padding:30px;border-radius:16px;color:#fff;background:linear-gradient(125deg,#163b67,#176d91 66%,#268d8e);box-shadow:0 12px 35px #163b6726}.eyebrow{text-transform:uppercase;letter-spacing:.12em;font-size:.75rem;opacity:.8}.hero h1{margin:.3rem 0;font-size:clamp(1.8rem,4vw,2.7rem)}.hero p{margin:.2rem 0;color:#e2f0f7}.versions{display:flex;flex-wrap:wrap;align-items:center;gap:.6rem;margin-top:1.1rem}.version{padding:.55rem .8rem;border:1px solid #ffffff55;border-radius:8px;background:#ffffff15}.arrow{font-size:1.3rem}.meta{margin-top:.8rem;font-size:.8rem;color:#d1e5ed}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:.8rem;margin:1.2rem 0}.card,.panel{background:var(--paper);border:1px solid var(--line);border-radius:11px;box-shadow:0 3px 12px #19334b0a}.card{padding:1rem}.card label{display:block;color:var(--muted);font-size:.76rem}.card strong{display:block;margin:.2rem 0;font-size:1.45rem}.card small{color:var(--muted)}.grid{display:grid;grid-template-columns:minmax(280px,.8fr) minmax(420px,1.2fr);gap:1rem}.panel{padding:1rem;min-width:0}.panel h2{margin:0 0 .8rem;font-size:1rem}.status{display:grid;grid-template-columns:7rem 1fr 2.5rem;gap:.6rem;align-items:center;margin:.55rem 0;font-size:.82rem}.track{height:8px;overflow:hidden;border-radius:99px;background:#e9eef5}.track i{display:block;height:100%;background:var(--blue)}i.added{background:var(--green)}i.removed{background:var(--red)}i.modified{background:#ce8e18}i.renamed{background:#7257bd}i.unchanged{background:#22966e}i.error{background:var(--red)}table{width:100%;border-collapse:collapse;font-size:.8rem}th,td{padding:.55rem .6rem;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}th{background:#f4f7fb;color:#44546a;position:sticky;top:0}td:nth-child(n+2):not(:nth-child(2)){white-space:nowrap}.inventory{margin-top:1rem}.inventory .scroll{max-height:65vh;overflow:auto;border:1px solid var(--line);border-radius:8px}.path{min-width:260px;overflow-wrap:anywhere}.pill{display:inline-block;padding:.18rem .5rem;border-radius:99px;background:#e8edf5;font-size:.72rem;font-weight:700}.pill.added{background:#e0f4e8;color:var(--green)}.pill.removed,.pill.error{background:#fbe8e8;color:var(--red)}.pill.modified{background:#fff2d4;color:var(--amber)}.pill.renamed{background:#eee9fb;color:#6043a5}.pill.unchanged{background:#e0f4e8;color:var(--green)}.foot{margin:1rem 0;color:var(--muted);font-size:.78rem}.empty{padding:1rem;color:var(--muted)}@media(max-width:850px){.wrap{padding:16px}.grid{grid-template-columns:1fr}.hero{padding:20px}.inventory .scroll{max-height:none}table{font-size:.74rem}}
    .version-path{display:block;margin-top:.2rem;max-width:min(75vw,70rem);overflow-wrap:anywhere;font-size:.78rem;color:#e2f0f7}
    </style></head><body><main class="wrap"><header class="hero"><div class="eyebrow">Markdown Viewer · Folder analysis</div><h1>Folder comparison report</h1><p>A file-by-file view of what changed between two folder versions.</p><div class="versions"><span class="version"><b>Earlier</b> · ${escValue(data.earlier.name)}<small class="version-path">${escValue(data.earlier.fullPath || 'Full path not entered')}</small></span><span class="arrow" aria-hidden="true">→</span><span class="version"><b>Updated</b> · ${escValue(data.updated.name)}<small class="version-path">${escValue(data.updated.fullPath || 'Full path not entered')}</small></span></div><div class="meta">Created ${escValue(generated)} · Exact bytes compared · All analysis stayed on this PC</div></header>
    <section class="cards"><div class="card"><label>Earlier files</label><strong>${fmt(data.earlier.count)}</strong><small>${fcdFormatBytes(data.earlier.bytes)}</small></div><div class="card"><label>Updated files</label><strong>${fmt(data.updated.count)}</strong><small>${fcdFormatBytes(data.updated.bytes)}</small></div><div class="card"><label>Added</label><strong>${fmt(counts.added)}</strong><small>In updated folder</small></div><div class="card"><label>Removed</label><strong>${fmt(counts.removed)}</strong><small>Missing from updated folder</small></div><div class="card"><label>Modified</label><strong>${fmt(counts.modified)}</strong><small>Same path, different bytes</small></div><div class="card"><label>Moved / renamed</label><strong>${fmt(counts.renamed)}</strong><small>Exact content found at a new path</small></div><div class="card"><label>Unchanged</label><strong>${fmt(counts.unchanged)}</strong><small>Exact byte match</small></div><div class="card"><label>Net size change</label><strong>${delta >= 0 ? '+' : '−'}${fcdFormatBytes(Math.abs(delta))}</strong><small>Updated minus earlier</small></div></section>
    <section class="grid"><article class="panel"><h2>Change summary</h2>${stats}<p class="foot">${differenceRate.toFixed(1)}% of relative paths differ, including additions and removals.</p></article><article class="panel"><h2>File types</h2><div class="scroll"><table><thead><tr><th>Type</th><th>Files</th><th>Added</th><th>Removed</th><th>Changed</th></tr></thead><tbody>${typeRows || '<tr><td colspan="5" class="empty">No files to report.</td></tr>'}</tbody></table></div></article></section>
    <section class="panel inventory"><h2>Complete file inventory · ${fmt(data.items.length)} paths</h2><p class="foot">Line totals are shown for supported text files within the in-memory analysis limit. No source content is included in this report.</p><div class="scroll"><table><thead><tr><th>Status</th><th>Relative path</th><th>Type</th><th>Earlier size · modified</th><th>Updated size · modified</th><th>Text line changes</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="empty">Both folders are empty.</td></tr>'}</tbody></table></div></section>
    <footer class="foot">Generated by Markdown Viewer · This is a static, script-free HTML report.</footer></main></body></html>`;
}

fcdSave.addEventListener('click', async () => {
  if (!fcdData) return;
  try {
    const html = buildFolderReport(fcdData);
    const name = `Folder-comparison-${fcdData.generated.toISOString().slice(0, 10)}.html`;
    const saved = await saveFileAs(new Blob([html], { type: 'text/html;charset=utf-8' }), name,
      { description: 'HTML report', accept: { 'text/html': ['.html', '.htm'] } });
    if (saved) showToast(`Saved “${saved}”. It is a self-contained, script-free dashboard that you can open in this viewer.`);
  } catch (e) { showToast(`Saving the dashboard failed: ${e?.message || 'unexpected error'}`); }
});

// Programmatic scrolling of one side must not scroll the other side back.
let quietView = 0, quietSrc = 0;
const now = () => performance.now();

function syncSourceFromView() {
  if (!srcIsOpen() || now() < quietView) return;
  const blocks = [...output.querySelectorAll(':scope > [data-src-line]')];
  if (!blocks.length || !srcView.children.length) return;
  const top = content.getBoundingClientRect().top + 8;
  let cur = blocks[0], next = null;
  for (const b of blocks) {
    if (b.getBoundingClientRect().top <= top) cur = b; else { next = b; break; }
  }
  const start = +cur.dataset.srcLine, end = next ? +next.dataset.srcLine : srcView.children.length + 1;
  const r = cur.getBoundingClientRect();
  const frac = r.height ? Math.min(1, Math.max(0, (top - r.top) / r.height)) : 0;
  srcView.querySelectorAll('.sl.cur').forEach(x => x.classList.remove('cur'));
  for (let n = start; n < end && n <= srcView.children.length; n++) srcView.children[n - 1]?.classList.add('cur');
  const lineF = start + frac * (end - start);
  const el = srcView.children[Math.max(0, Math.floor(lineF) - 1)];
  if (!el) return;
  quietSrc = now() + 150;
  srcPanel.scrollTop = srcView.offsetTop + el.offsetTop + (lineF % 1) * el.offsetHeight - 40;
}

function lineAtTopOfSource() {
  const rows = srcView.children, y = srcPanel.scrollTop - srcView.offsetTop + 40;
  let lo = 0, hi = rows.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (rows[mid].offsetTop <= y) lo = mid; else hi = mid - 1; }
  return lo + 1;
}

function scrollViewToLine(line, smooth) {
  const blocks = [...output.querySelectorAll(':scope > [data-src-line]')];
  if (!blocks.length) return;
  let cur = blocks[0], next = null;
  for (const b of blocks) { if (+b.dataset.srcLine <= line) cur = b; else { next = b; break; } }
  const start = +cur.dataset.srcLine, end = next ? +next.dataset.srcLine : start + 1;
  const frac = Math.min(1, Math.max(0, (line - start) / Math.max(1, end - start)));
  const r = cur.getBoundingClientRect(), c = content.getBoundingClientRect();
  quietView = now() + (smooth ? 800 : 150);
  content.scrollTo({ top: content.scrollTop + r.top - c.top + frac * r.height - 8, behavior: smooth ? 'smooth' : 'auto' });
}

content.addEventListener('scroll', () => { if (srcIsOpen()) requestAnimationFrame(syncSourceFromView); });
srcPanel.addEventListener('scroll', () => {
  if (!srcIsOpen() || now() < quietSrc) return;
  requestAnimationFrame(() => scrollViewToLine(lineAtTopOfSource(), false));
});
srcView.addEventListener('click', ev => {
  const row = ev.target.closest('.sl');
  if (row && window.getSelection().isCollapsed) scrollViewToLine(+row.dataset.n, true);
});

// Open the source at a line (e.g. from the safety report) and point it out.
function showSourceLine(n) {
  srcPendingLine = Math.max(1, Number(n) || 1);
  if (!srcIsOpen()) toggleSource();
  if (!srcIsOpen()) return;
  if (srcEditMode) { srcSelectEditorLine(srcPendingLine); return; }
  const row = srcView.children[n - 1];
  if (!row) return;
  quietSrc = now() + 300;
  srcPanel.scrollTop = srcView.offsetTop + row.offsetTop - srcPanel.clientHeight / 3;
  srcView.querySelectorAll('.sl.hit').forEach(x => x.classList.remove('hit'));
  row.classList.add('hit');
  setTimeout(() => row.classList.remove('hit'), 2500);
  scrollViewToLine(n, true);
}

function srcSelectEditorLine(line) {
  const starts = [0];
  for (const m of srcEditor.value.matchAll(/\r\n|\r|\n/g)) starts.push(m.index + m[0].length);
  const lineIndex = Math.min(Math.max(0, line - 1), starts.length - 1);
  const start = starts[lineIndex];
  const nextBreak = srcEditor.value.slice(start).search(/[\r\n]/);
  const end = nextBreak < 0 ? srcEditor.value.length : start + nextBreak;
  srcEditor.focus();
  srcEditor.setSelectionRange(start, end);
  const style = getComputedStyle(srcEditor);
  const lineHeight = parseFloat(style.lineHeight) || 20;
  const topPadding = parseFloat(style.paddingTop) || 0;
  srcEditor.scrollTop = Math.max(0, topPadding + lineIndex * lineHeight - (srcEditor.clientHeight - lineHeight) / 2);
}

function updateSrcEditorUi() {
  srcView.hidden = srcEditMode;
  srcEditor.hidden = !srcEditMode;
  srcPanel.classList.toggle('editing', srcEditMode);
  srcEditBtn.hidden = srcEditMode || typeOf(currentPath)?.id !== 'md';
  srcUndoBtn.hidden = srcEditMode;
  srcApplyBtn.hidden = !srcEditMode;
  srcCancelBtn.hidden = !srcEditMode;
  srcUndoBtn.disabled = !undoStack.length;
  srcApplyBtn.disabled = srcEditor.value === currentSource;
  srcSaveBtn.disabled = srcEditMode || !isEdited();
}

function beginSourceEdit() {
  if (typeOf(currentPath)?.id !== 'md') return;
  srcEditor.value = currentSource;
  srcEditMode = true;
  updateSrcEditorUi();
  requestAnimationFrame(() => srcSelectEditorLine(srcPendingLine));
}

function cancelSourceEdit() {
  if (srcEditor.value !== currentSource && !confirm('Discard the un-applied edits in the source editor?')) return;
  srcEditor.value = currentSource; srcEditMode = false;
  updateSrcEditorUi();
}

function applySourceEdit() {
  if (!srcEditMode || srcEditor.value === currentSource) return;
  const updated = srcEditor.value;
  const line = srcEditor.value.slice(0, srcEditor.selectionStart).split(/\r\n|\r|\n/).length;
  srcEditMode = false;
  updateSrcEditorUi();
  srcPendingLine = line;
  applyEdit(updated, 'Applied source edit. Changes remain unsaved until you choose Save…');
  updateSrcEditorUi();
  showSourceLine(Math.min(line, currentSource.split(/\r\n|\r|\n/).length));
}

srcEditBtn.addEventListener('click', beginSourceEdit);
srcUndoBtn.addEventListener('click', () => { undoEdit(); updateSrcEditorUi(); });
srcApplyBtn.addEventListener('click', applySourceEdit);
srcCancelBtn.addEventListener('click', cancelSourceEdit);
srcSaveBtn.addEventListener('click', async () => { await saveEdited(); updateSrcEditorUi(); });
srcEditor.addEventListener('input', updateSrcEditorUi);

function updateSrcButton() {
  setDocumentMenuToggle(srcBtn, srcIsOpen() && !srcBtn.disabled);
}
function closeSource() {
  if (srcEditMode && srcEditor.value !== currentSource && !confirm('Discard the un-applied edits in the source editor?')) return false;
  if (srcEditMode) { srcEditor.value = currentSource; srcEditMode = false; updateSrcEditorUi(); }
  delete document.documentElement.dataset.srcOpen;
  updateSrcButton();
  updateTocButton();
  return true;
}
function toggleSource() {
  if (srcBtn.disabled) return;
  const root = document.documentElement;
  if (srcIsOpen()) { closeSource(); return; }
  closeImages();
  closeLinks();
  root.dataset.srcOpen = '';
  delete root.dataset.tocOpen;
  if (srcDirty) buildSource(); else syncSourceFromView();
  updateSrcButton();
  updateTocButton();
}
srcBtn.addEventListener('click', toggleSource);

// ---------------------------------------------------------------- figure viewer (zoom & pan)
const lightbox = document.getElementById('lightbox');
const lbStage = document.getElementById('lbStage');
const lbItem = document.getElementById('lbItem');
const lbLevel = document.getElementById('lbLevel');
const lb = { scale: 1, x: 0, y: 0, w: 0, h: 0, fit: 1, returnFocus: null };

function openLightbox(node, width, height, caption, isDiagram) {
  const wasHidden = lightbox.hidden;
  lbItem.replaceChildren(node);
  lbItem.classList.toggle('diagram', isDiagram);
  document.getElementById('lbCaption').textContent = caption;
  lb.w = Math.max(1, width);
  lb.h = Math.max(1, height);
  if (wasHidden) lb.returnFocus = document.activeElement;
  lightbox.hidden = false;
  fitLightbox();
  if (wasHidden) document.getElementById('lbClose').focus();
}

// ---- Saving files: Windows' Save As dialog. Only where there is no such dialog at all is the file
// downloaded instead; if the dialog fails (e.g. another one is still open) nothing is saved silently.
async function saveFileAs(blob, name, type) {
  if (window.showSaveFilePicker) {
    let handle;
    try { handle = await window.showSaveFilePicker({ suggestedName: name, types: [type] }); }
    catch (e) {
      if (e.name !== 'AbortError') showToast('The Save As window could not open — close any other Save As window and try again.');
      return null;
    }
    const w = await handle.createWritable();
    await w.write(blob);
    await w.close();
    return handle.name;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return name;
}

// ---- Diagram export: SVG as drawn; PNG from a copy drawn without HTML labels (a picture that contains
// HTML cannot be turned into pixels by the browser).
let lbDiagram = null;
const diagramBase = () => (currentPath ? currentPath.split('/').pop().replace(MD_RE, '') : 'diagram') +
  `-diagram-${[...output.querySelectorAll('pre.mermaid')].indexOf(lbDiagram) + 1}`;

function standaloneSvg(svg) {
  const copy = svg.cloneNode(true);
  const vb = (copy.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
  const [x, y, w, h] = vb.length === 4 && vb.every(isFinite) ? vb : [0, 0, svg.getBoundingClientRect().width, svg.getBoundingClientRect().height];
  copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  copy.setAttribute('width', w);
  copy.setAttribute('height', h);
  copy.removeAttribute('style');
  // A background in the theme's colour, so light text on a dark diagram stays readable anywhere.
  const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  bg.setAttribute('x', x); bg.setAttribute('y', y); bg.setAttribute('width', w); bg.setAttribute('height', h);
  bg.setAttribute('fill', getComputedStyle(document.body).backgroundColor || '#ffffff');
  copy.insertBefore(bg, copy.firstChild);
  return { text: new XMLSerializer().serializeToString(copy), w, h };
}

async function saveDiagramSvg() {
  const svg = lbDiagram && lbDiagram.querySelector('svg');
  if (!svg) return;
  const { text } = standaloneSvg(svg);
  const saved = await saveFileAs(new Blob([text], { type: 'image/svg+xml' }), diagramBase() + '.svg',
    { description: 'SVG picture', accept: { 'image/svg+xml': ['.svg'] } }).catch(e => { showToast(`Saving failed: ${e.message}`); return null; });
  if (saved) showToast(`Saved “${saved}”.`);
}

async function saveDiagramPng() {
  const src = lbDiagram && diagramSource.get(lbDiagram);
  if (!src) return;
  const theme = isDark() ? 'dark' : 'default';
  try {
    mermaid.initialize({ ...mermaidConfig(theme), htmlLabels: false, flowchart: { htmlLabels: false } });
    const { svg } = await mermaid.render(`mermaid-export-${++diagramCounter}`, src);
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');     // inert: only drawn as a picture
    const { text, w, h } = standaloneSvg(doc.documentElement);
    const scale = 2;
    const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
    let blob;
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(w * scale);
      canvas.height = Math.ceil(h * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      blob = await new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error('no picture')), 'image/png'));
    } finally { URL.revokeObjectURL(url); }
    const saved = await saveFileAs(blob, diagramBase() + '.png', { description: 'PNG picture', accept: { 'image/png': ['.png'] } });
    if (saved) showToast(`Saved “${saved}” (${fmt(Math.ceil(w * scale))} × ${fmt(Math.ceil(h * scale))} pixels).`);
  } catch (e) {
    showToast(e.name === 'SecurityError' ? 'This kind of diagram cannot be saved as PNG — save it as SVG instead.' : `Saving the PNG failed: ${e.message}`);
  } finally {
    mermaid.initialize(mermaidConfig(theme));
  }
}
document.getElementById('lbSvg').addEventListener('click', saveDiagramSvg);
document.getElementById('lbPng').addEventListener('click', saveDiagramPng);

// ---- A picture's own text, as if the file were opened in Notepad: "</> Text" in the picture viewer.
// SVG pictures are text; other pictures (PNG, JPG…) are binary, shown the way Notepad shows them - read as
// UTF-8, or as Windows (ANSI) text when that fails - with control bytes as small symbols (␀ …) so they stay
// visible. Line numbers, invisible characters as ⟨markers⟩, read-only, with a button to copy the text.
const TEXT_PICTURE = /\.svg$/i;
const PICTURE_TEXT_MAX = 2 << 20;      // a large photo: only its first 2 MB, so the window stays responsive
const isTextPicture = img => !!img && TEXT_PICTURE.test((img.dataset.origSrc || '').split(/[?#]/)[0]);
const hasPictureFile = img => !!img && !!img.dataset.origSrc && !['web', 'missing', 'blocked'].some(c => img.classList.contains(c));
let pictureText = '';

// Bytes → text the way Notepad reads a file it is given.
function bytesAsNotepad(bytes) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { text = new TextDecoder('windows-1252').decode(bytes); }
  return text.replace(/^\uFEFF/, '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g,
    c => String.fromCharCode(c === '\x7F' ? 0x2421 : 0x2400 + c.charCodeAt(0)));
}

function appendWithMarkers(el, text) {
  let last = 0;
  for (const m of text.matchAll(INVISIBLE)) {
    el.append(text.slice(last, m.index));
    const mark = document.createElement('span');
    mark.className = 'inv';
    mark.textContent = `⟨${SHORT_NAMES[m[0].codePointAt(0)] || uPlus(m[0].codePointAt(0))}⟩`;
    el.append(mark);
    last = m.index + m[0].length;
  }
  el.append(text.slice(last) || (last ? '' : ' '));
}

async function showPictureText(img) {
  if (!hasPictureFile(img)) return;
  const svg = isTextPicture(img);
  let text, total = 0, shown = 0;
  try {
    // Binary pictures: only the first part of a large file (the app hands out pieces on request).
    const res = await fetch(img.currentSrc || img.src, svg ? { cache: 'no-store' }
      : { cache: 'no-store', headers: { Range: `bytes=0-${PICTURE_TEXT_MAX - 1}` } });
    if (!res.ok) throw new Error(res.status === 404 ? 'file not found' : `error ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer()).subarray(0, svg ? undefined : PICTURE_TEXT_MAX);
    shown = bytes.length;
    total = +((res.headers.get('Content-Range') || '').split('/')[1]) || shown;
    text = svg ? new TextDecoder('utf-8').decode(bytes) : bytesAsNotepad(bytes);
  } catch (e) { showToast(`Could not read the picture's text: ${e.message}`); return; }
  pictureText = text;
  const lines = text.replace(/\r\n|\r/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const frag = document.createDocumentFragment();
  lines.slice(0, SRC_MAX_LINES).forEach((l, i) => {
    const row = document.createElement('div');
    row.className = 'sl';
    row.dataset.n = i + 1;
    const st = document.createElement('span');
    st.className = 'st';
    appendWithMarkers(st, l);
    row.append(st);
    frag.append(row);
  });
  const body = document.getElementById('tvBody');
  body.replaceChildren(frag);
  if (lines.length > SRC_MAX_LINES) {
    const more = document.createElement('div');
    more.className = 'src-more';
    more.textContent = `… ${fmt(lines.length - SRC_MAX_LINES)} more lines not shown`;
    body.append(more);
  }
  document.getElementById('tvTitle').textContent = imageFile(img) || 'Picture';
  document.getElementById('tvInfo').textContent =
    `${plural(lines.length, 'line')} · ${fmt(charCount(text))} characters · ` +
    (svg ? 'SVG picture (text)' : `binary picture shown as text, as Notepad would${shown < total ? ` — first ${fmt(shown)} of ${fmt(total)} bytes` : ''}`) +
    ' — read-only';
  const dlg = document.getElementById('textView');
  dlg.showModal();
  body.scrollTop = 0;
}

document.getElementById('lbText').addEventListener('click', () => showPictureText(lbImages[lbIndex]));
document.getElementById('tvClose').addEventListener('click', () => document.getElementById('textView').close());
document.getElementById('tvCopy').addEventListener('click', async () => {
  showToast(await copyToClipboard(pictureText) ? 'Copied the picture’s text.' : 'Could not copy the text.');
});

// Pictures open in the viewer one after another: ‹ › buttons and the ← → keys.
const lbPos = document.getElementById('lbPos');
let lbImages = [], lbIndex = -1;

function openImage(img) {
  lbImages = [...output.querySelectorAll('img.zoomable')];
  lbIndex = Math.max(0, lbImages.indexOf(img));
  showLightboxImage();
}

function showLightboxImage() {
  const img = lbImages[lbIndex];
  if (!img) return;
  const copy = new Image();
  copy.src = img.currentSrc || img.src;
  copy.alt = img.alt;
  // Vector pictures, and pictures that don't say how big they are (e.g. an SVG with only a viewBox), keep
  // the shape they have in the document, drawn large enough to stay sharp when zoomed.
  let w = img.naturalWidth, h = img.naturalHeight;
  const svg = /\.svgz?$/i.test((img.dataset.origSrc || '').split(/[?#]/)[0]) || /^data:image\/svg/i.test(copy.src);
  if (svg || !w || !h) {
    const r = img.getBoundingClientRect();
    const rw = r.width || w || 300, rh = r.height || h || 150;
    const k = Math.max(1, 1600 / Math.max(rw, rh));
    w = rw * k;
    h = rh * k;
  }
  copy.width = Math.round(w);
  copy.height = Math.round(h);
  const many = lbImages.length > 1;
  document.getElementById('lbPrev').hidden = document.getElementById('lbNext').hidden = !many;
  document.getElementById('lbSvg').hidden = document.getElementById('lbPng').hidden = true;
  document.getElementById('lbText').hidden = !hasPictureFile(img);
  lbDiagram = null;
  lbPos.textContent = many ? `${lbIndex + 1} / ${lbImages.length}` : '';
  openLightbox(copy, w, h, imageLabel(img), false);
}

function stepLightbox(dir) {
  if (lbIndex < 0 || lbImages.length < 2) return;
  lbIndex = (lbIndex + dir + lbImages.length) % lbImages.length;
  showLightboxImage();
}
document.getElementById('lbPrev').addEventListener('click', () => stepLightbox(-1));
document.getElementById('lbNext').addEventListener('click', () => stepLightbox(1));

function closeLightbox() {
  lightbox.hidden = true;
  lbItem.replaceChildren();
  const last = lbIndex >= 0 ? lbImages[lbIndex] : null;
  if (last && last.isConnected) last.scrollIntoView({ block: 'center' });
  lbIndex = -1;
  if (lb.returnFocus && lb.returnFocus.focus) lb.returnFocus.focus();
}

function applyLightbox() {
  lbItem.style.transform = `translate(${lb.x}px, ${lb.y}px) scale(${lb.scale})`;
  lbLevel.textContent = Math.round(lb.scale * 100) + '%';
}

// Whole figure visible and centred. Small pictures are enlarged up to 3×.
function fitLightbox() {
  const pad = lbItem.classList.contains('diagram') ? 24 : 0;
  const sw = lbStage.clientWidth, sh = lbStage.clientHeight;
  lb.fit = Math.min(3, (sw * 0.94) / (lb.w + pad), (sh * 0.94) / (lb.h + pad));
  lb.scale = lb.fit;
  lb.x = (sw - (lb.w + pad) * lb.scale) / 2;
  lb.y = (sh - (lb.h + pad) * lb.scale) / 2;
  applyLightbox();
}

// Zoom keeping the point under the cursor (or the centre) in place.
function zoomLightbox(factor, cx = lbStage.clientWidth / 2, cy = lbStage.clientHeight / 2) {
  const next = Math.min(20, Math.max(0.05, lb.scale * factor));
  lb.x = cx - (cx - lb.x) * (next / lb.scale);
  lb.y = cy - (cy - lb.y) * (next / lb.scale);
  lb.scale = next;
  applyLightbox();
}

lbStage.addEventListener('wheel', ev => {
  ev.preventDefault();
  const r = lbStage.getBoundingClientRect();
  zoomLightbox(Math.exp(-ev.deltaY * 0.0015), ev.clientX - r.left, ev.clientY - r.top);
}, { passive: false });

let drag = null;
lbStage.addEventListener('pointerdown', ev => {
  drag = { id: ev.pointerId, x: ev.clientX - lb.x, y: ev.clientY - lb.y };
  lbStage.setPointerCapture(ev.pointerId);
  lbStage.classList.add('dragging');
});
lbStage.addEventListener('pointermove', ev => {
  if (!drag || ev.pointerId !== drag.id) return;
  lb.x = ev.clientX - drag.x;
  lb.y = ev.clientY - drag.y;
  applyLightbox();
});
const endDrag = () => { drag = null; lbStage.classList.remove('dragging'); };
lbStage.addEventListener('pointerup', endDrag);
lbStage.addEventListener('pointercancel', endDrag);
lbStage.addEventListener('dblclick', ev => {
  const r = lbStage.getBoundingClientRect();
  zoomLightbox(2, ev.clientX - r.left, ev.clientY - r.top);
});
document.getElementById('lbIn').addEventListener('click', () => zoomLightbox(1.25));
document.getElementById('lbOut').addEventListener('click', () => zoomLightbox(0.8));
lbLevel.addEventListener('click', fitLightbox);
document.getElementById('lbClose').addEventListener('click', closeLightbox);
window.addEventListener('resize', () => { if (!lightbox.hidden) fitLightbox(); });

// Images (not inside links, so badges still work as links) and diagrams open in the viewer.
function markZoomable(root) {
  root.querySelectorAll('img').forEach(img => {
    if (!img.closest('a') && !img.classList.contains('missing') && !img.classList.contains('web') && !img.classList.contains('blocked')) {
      img.classList.add('zoomable');
      img.title = img.title || 'Click to enlarge';
    }
  });
  root.querySelectorAll('pre.mermaid').forEach(pre => pre.classList.toggle('zoomable', !!pre.querySelector('svg')));
}

output.addEventListener('click', ev => {
  const math = ev.target.closest('.katex');
  if (math && !ev.target.closest('a') && window.getSelection().isCollapsed) {
    const tex = math.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
    if (tex) {
      copyToClipboard(tex).then(ok => showToast(ok
        ? `Copied the LaTeX: ${tex.length > 70 ? tex.slice(0, 70) + '…' : tex}` : 'Could not copy the LaTeX.'));
      return;
    }
  }
  const img = ev.target.closest('img.zoomable');
  if (img) {
    openImage(img);
    return;
  }
  const pre = ev.target.closest('pre.mermaid.zoomable');
  const svg = pre && pre.querySelector('svg');
  if (svg) {
    const copy = svg.cloneNode(true);
    const vb = svg.viewBox.baseVal;
    const w = vb && vb.width ? vb.width : svg.getBoundingClientRect().width;
    const h = vb && vb.height ? vb.height : svg.getBoundingClientRect().height;
    copy.removeAttribute('style');
    copy.setAttribute('width', w);
    copy.setAttribute('height', h);
    lbImages = [];
    lbIndex = -1;
    lbDiagram = pre;
    document.getElementById('lbPrev').hidden = document.getElementById('lbNext').hidden = true;
    document.getElementById('lbSvg').hidden = document.getElementById('lbPng').hidden = false;
    document.getElementById('lbText').hidden = true;
    lbPos.textContent = '';
    openLightbox(copy, w, h, 'Diagram', true);
  }
});

// ---------------------------------------------------------------- keyboard
document.addEventListener('keydown', ev => {
  if (!lightbox.hidden && !document.querySelector('dialog[open]')) {
    if (ev.key === 'Escape') closeLightbox();
    else if (ev.key === '+' || ev.key === '=') zoomLightbox(1.25);
    else if (ev.key === '-' || ev.key === '_') zoomLightbox(0.8);
    else if (ev.key === '0') fitLightbox();
    else if (ev.key === 'ArrowLeft' || ev.key === 'PageUp') stepLightbox(-1);
    else if (ev.key === 'ArrowRight' || ev.key === 'PageDown' || ev.key === ' ') stepLightbox(1);
    else return;
    ev.preventDefault();
    return;
  }
  const mod = ev.ctrlKey || ev.metaKey;
  if (mod && !ev.shiftKey && ev.key.toLowerCase() === 'f') { ev.preventDefault(); openFind(); }
  else if (mod && !ev.shiftKey && ev.key.toLowerCase() === 'h') {
    ev.preventDefault(); openFind(); if (folderFindMode) setFolderFindMode(false); if (!replaceMode) setReplaceMode(true); replaceInput.focus();
  }
  else if (mod && !ev.shiftKey && ev.key.toLowerCase() === 'z' && undoStack.length &&
           !/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) { ev.preventDefault(); undoEdit(); }
  else if (ev.key === 'F3') { ev.preventDefault(); if (findBar.hidden) openFind(); else stepFind(ev.shiftKey ? -1 : 1); }
  else if (ev.key === 'Escape' && !findBar.hidden && !document.querySelector('dialog[open]')) closeFind();
  else if (mod && !ev.shiftKey && ev.key.toLowerCase() === 'b') { ev.preventDefault(); toggleSidebar(); }
  else if (ev.altKey && !mod && ev.key === 'ArrowLeft') { ev.preventDefault(); goBack(); }
  else if (ev.altKey && !mod && ev.key === 'ArrowRight') { ev.preventDefault(); goForward(); }
  else if (mod && ev.shiftKey && ev.key.toLowerCase() === 'o') { ev.preventDefault(); toggleToc(); }
  else if (mod && ev.shiftKey && ev.key.toLowerCase() === 'g') { ev.preventDefault(); toggleImages(); }
  else if (mod && ev.shiftKey && ev.key.toLowerCase() === 'l') { ev.preventDefault(); toggleLinks(); }
  else if (mod && ev.shiftKey && ev.key.toLowerCase() === 'u') { ev.preventDefault(); toggleSource(); }
  else if (mod && ev.shiftKey && ev.key.toLowerCase() === 'h') { ev.preventDefault(); toggleHidden(); }
  else if (mod && ev.shiftKey && ev.key.toLowerCase() === 'b') { ev.preventDefault(); togglePictures(); }
  else if (ev.key === 'Escape' && 'tocOpen' in document.documentElement.dataset) {
    delete document.documentElement.dataset.tocOpen;
    updateTocButton();
  }
  else if (ev.key === 'Escape' && 'imgsOpen' in document.documentElement.dataset && !document.querySelector('dialog[open]')) closeImages();
  else if (ev.key === 'Escape' && 'linksOpen' in document.documentElement.dataset && !document.querySelector('dialog[open]')) closeLinks();
  else if (ev.key === 'Escape' && srcIsOpen() && !document.querySelector('dialog[open]')) closeSource();
});

// ---------------------------------------------------------------- export as a web page
// One self-contained .html file: the document as shown (light theme), with its pictures, math fonts and
// diagrams embedded. No scripts, and a security policy in the file that forbids them; web pictures are
// left out (external pictures are never fetched by the document preview).
const toDataURL = blob => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

async function inlineKatexCss() {
  const css = await (await fetch('lib/katex/katex.min.css')).text();
  const fonts = new Map();
  for (const m of css.matchAll(/url\((fonts\/[^)]+\.woff2)\)/g)) {
    if (!fonts.has(m[1])) fonts.set(m[1], await toDataURL(await (await fetch('lib/katex/' + m[1])).blob()));
  }
  return css.replace(/,\s*url\(fonts\/[^)]+\.(woff|ttf)\)\s*format\("[^"]+"\)/g, '')
            .replace(/url\((fonts\/[^)]+\.woff2)\)/g, (all, f) => `url(${fonts.get(f)})`);
}

async function exportHtml() {
  if (!currentPath) return;
  const base = currentPath.split('/').pop().replace(MD_RE, '');
  const dark = isDark();
  showToast('Preparing the web page…');
  try {
    if (dark) await renderDiagrams(output, 'default');
    const clone = output.cloneNode(true);
    if (dark) await renderDiagrams(output);
    clone.querySelectorAll('.code-copy, .hc-badge, .print-toc, .table-bar').forEach(e => e.remove());
    let pictures = 0, left = 0;
    for (const img of clone.querySelectorAll('img')) {
      const src = img.getAttribute('src');
      if (!src || img.classList.contains('web') || img.classList.contains('missing')) {
        const note = document.createElement('span');
        note.textContent = `[picture not included: ${img.dataset.webSrc || img.dataset.origSrc || img.alt || ''}]`;
        img.replaceWith(note);
        left++;
        continue;
      }
      try { img.src = await toDataURL(await (await fetch(src)).blob()); img.removeAttribute('srcset'); pictures++; }
      catch { img.remove(); left++; }
    }
    clone.querySelectorAll('video, audio').forEach(m => {
      const note = document.createElement('span');
      note.textContent = `[${m.tagName.toLowerCase()} not included: ${m.dataset.origSrc || ''}]`;
      m.replaceWith(note);
    });
    clone.querySelectorAll('a').forEach(a => {
      if (a.dataset.origHref && !a.classList.contains('link-disabled')) a.setAttribute('href', a.dataset.origHref);
      a.removeAttribute('target');
    });
    clone.querySelectorAll('*').forEach(el => {
      for (const attr of [...el.attributes]) if (attr.name.startsWith('data-')) el.removeAttribute(attr.name);
      el.classList.remove('zoomable', 'img-flash', 'link-broken');
      if (/^(Click to enlarge|Click to copy the LaTeX)$/.test(el.getAttribute('title') || '')) el.removeAttribute('title');
    });

    let katexCss = '', hlCss = '';
    try { katexCss = await inlineKatexCss(); } catch { }
    try { hlCss = await (await fetch('lib/highlight/styles/github.min.css')).text(); } catch { }
    const appCss = document.querySelector('head style').textContent;
    const html = `<!DOCTYPE html>
<html lang="${document.documentElement.lang || 'en'}" data-theme="light">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="ReadSafe Viewer">
<title>${esc(base)}</title>
<style>${katexCss}</style>
<style>${hlCss}</style>
<style>${appCss}</style>
<style>
html, body { height: auto !important; overflow: visible !important; display: block !important; background: #fff; }
body > .markdown-body { contain: none; max-width: 980px; margin: 0 auto; padding: 2rem 2rem 4rem; }
.code-copy { display: none !important; }
</style>
</head>
<body>
<article class="markdown-body">
${clone.innerHTML}
</article>
</body>
</html>
`;
    const saved = await saveFileAs(new Blob([html], { type: 'text/html;charset=utf-8' }), base + '.html',
      { description: 'Web page', accept: { 'text/html': ['.html', '.htm'] } });
    if (saved) showToast(`Saved “${saved}” — one file with ${plural(pictures, 'picture')}, no scripts.` +
      (left ? ` ${plural(left, 'web or missing picture')} left out.` : ''));
  } catch (e) { showToast(`Saving the web page failed: ${e.message}`); }
}

// ---------------------------------------------------------------- PDF
const pdfBtn = document.getElementById('pdfBtn');
pdfBtn.addEventListener('click', async () => {
  if (!currentPath) return;
  pdfBtn.disabled = true;
  const oldTitle = document.title;
  const dark = isDark();
  try {
    // Wait for every figure to finish loading so none are blank in the PDF.
    await Promise.all([...output.querySelectorAll('img')].map(img =>
      img.complete ? null : new Promise(r => { img.onload = img.onerror = r; })));
    if (dark) await renderDiagrams(output, 'default');
    // The browser uses the page title as the suggested PDF file name.
    const name = currentPath.split('/').pop().replace(MD_RE, '');
    document.title = name;
    const contents = addPrintContents();
    // File name at the top of every page, "page / pages" at the bottom.
    const css = s => '"' + s.replace(/[\\"]/g, m => '\\' + m).replace(/[\r\n]/g, ' ') + '"';
    const pageStyle = document.createElement('style');
    pageStyle.textContent = `@page { margin: 16mm 14mm 18mm;
      @top-center { content: ${css(name)}; font: 9pt system-ui, sans-serif; color: #666; }
      @bottom-center { content: counter(page) " / " counter(pages); font: 9pt system-ui, sans-serif; color: #666; } }`;
    document.head.append(pageStyle);
    let done = false;
    const cleanup = async () => {
      if (done) return;
      done = true;
      contents?.remove();
      pageStyle.remove();
      document.title = oldTitle;
      if (dark) await renderDiagrams(output);
      pdfBtn.disabled = false;
    };
    window.addEventListener('afterprint', cleanup, { once: true });
    window.print();
  } catch (e) {
    document.title = oldTitle;
    pdfBtn.disabled = false;
    showToast(`Printing failed: ${e.message}`);
  }
});

// A contents page at the start of the PDF (documents with 3 or more headings), with links to each part.
function addPrintContents() {
  const heads = [...output.querySelectorAll('h1[id], h2[id], h3[id]')];
  if (heads.length < 3) return null;
  const top = Math.min(...heads.map(h => +h.tagName[1]));
  const nav = document.createElement('nav');
  nav.className = 'print-toc';
  const title = document.createElement('div');
  title.className = 'print-toc-title';
  title.textContent = 'Contents';
  const ol = document.createElement('ol');
  for (const h of heads) {
    const li = document.createElement('li');
    li.style.setProperty('--lvl', +h.tagName[1] - top);
    const a = document.createElement('a');
    a.href = '#' + h.id;
    a.textContent = h.textContent.trim();
    li.append(a);
    ol.append(li);
  }
  nav.append(title, ol);
  output.prepend(nav);
  return nav;
}

// ---------------------------------------------------------------- inputs
picker.addEventListener('change', () => {
  loadEntries([...picker.files].map(f => ({ path: f.webkitRelativePath || f.name, file: f })));
  picker.value = '';
});
filePicker.addEventListener('change', () => {
  loadEntries([...filePicker.files].map(f => ({ path: f.name, file: f })));
  filePicker.value = '';
});
filter.addEventListener('input', buildList);

// Drag & drop a folder (or files) anywhere on the page.
let dragDepth = 0;
document.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', async e => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const items = [...(e.dataTransfer.items || [])].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  const out = [];
  if (items.length) {
    for (const it of items) await walk(it, '', out);
  } else {
    for (const f of e.dataTransfer.files) out.push({ path: f.name, file: f });
  }
  if (out.length) loadEntries(out);
});

async function walk(entry, prefix, out) {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    out.push({ path: prefix + entry.name, file });
  } else if (entry.isDirectory) {
    if (/^(node_modules|\.git)$/i.test(entry.name)) return;
    const reader = entry.createReader();
    let batch;
    do {
      batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      for (const child of batch) await walk(child, prefix + entry.name + '/', out);
    } while (batch.length);
  }
}

// ---------------------------------------------------------------- About
// Every library is bundled with the app (lib folder; marked next to the page). Versions are the bundled
// copies' versions; the "running" version is read from the library itself where it reports one.
const LIBRARIES = [
  { name: 'marked', version: '18.1.1', use: 'Markdown → HTML', match: /marked/i,
    loaded: () => typeof window.marked?.Marked === 'function' },
  { name: 'KaTeX', version: '0.19.1', use: 'Math equations', match: /katex/i,
    loaded: () => typeof window.katex?.renderToString === 'function', actual: () => window.katex?.version },
  { name: 'highlight.js', version: '11.12.0', use: 'Code colouring', match: /highlight/i,
    loaded: () => typeof window.hljs?.highlightElement === 'function', actual: () => window.hljs?.versionString },
  { name: 'Mermaid', version: '12.2.0', use: 'Diagrams (```mermaid)', match: /mermaid/i,
    loaded: () => typeof window.mermaid?.render === 'function' }
];

const APP_EXE = 'ReadSafeViewer.exe';
let appInfo = null;   // set by initApp() inside the app

// The browser showing the page when it was opened directly (inside the app, the WebView2 Runtime version is used).
function browserName() {
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  const b = brands.find(x => !/not.?a.?brand/i.test(x.brand) && x.brand !== 'Chromium') || brands.find(x => x.brand === 'Chromium');
  if (b) return `${b.brand} ${b.version}`;
  const m = /(Edg|Firefox|Chrome|Safari)\/([\d.]+)/.exec(navigator.userAgent);
  return m ? `${m[1] === 'Edg' ? 'Microsoft Edge' : m[1]} ${m[2]}` : 'Web browser';
}

// "Built with": what the app is made from, with live versions/availability where they can be detected.
function builtWith() {
  const feature = (name, use, ok) => `${ok ? '✓' : '✗'} ${name} — ${use}`;
  return [
    { name: 'Windows app', detail: appInfo ? `${APP_EXE} ${appInfo.version}` : `${APP_EXE} (not used — page opened directly)`,
      use: 'Opens .md files from Explorer and hands the document folder to the viewer window — no network port',
      items: ['C# 5, compiled with csc.exe from .NET Framework 4 (included with Windows)' + (appInfo && appInfo.runtime ? ` — runtime ${appInfo.runtime}` : ''),
              'WebView2 control (Microsoft.Web.WebView2 SDK) — every request is answered inside the program',
              'Windows Forms for the app window and native message boxes'] },
    { name: 'Window',
      detail: appInfo && appInfo.webview2Runtime ? `WebView2 Runtime ${appInfo.webview2Runtime}` : browserName(),
      use: appInfo ? 'The Edge engine embedded in the program’s own window (WebView2 Runtime)' : 'The browser this page is open in',
      items: appInfo && appInfo.webview2Sdk ? [`WebView2 SDK ${appInfo.webview2Sdk} (Microsoft.Web.WebView2) — built into ${APP_EXE}`] : [] },
    { name: 'Installer', detail: 'PowerShell 5.1 scripts',
      use: 'Build, install and uninstall for the current user — no admin rights',
      items: ['build.ps1 — compiles the app, packs the page and libraries into ReadSafeViewer.Content.dll, signs both (Authenticode) and makes the icon (System.Drawing)',
              'install.ps1 / Uninstall.exe — per-user .md file association (HKCU registry), Start menu shortcuts, Settings › Apps entry'] },
    { name: 'Viewer', detail: 'HTML, CSS and JavaScript (viewer.html + viewer.js), no frameworks',
      use: 'Renders, counts, inspects, finds and exports',
      items: [
        feature('Intl.Segmenter', 'word and sentence counts in any language', typeof Intl !== 'undefined' && !!Intl.Segmenter),
        feature('CSS Custom Highlight API', 'Find highlights without changing the document', canHighlight),
        feature('File System Access API', 'Save As dialog for Export and Save', !!window.showSaveFilePicker),
        feature('TextDecoder', 'reading UTF-8, UTF-16 and Windows-1252 files', typeof TextDecoder === 'function'),
        feature('Clipboard API', 'Copy clean', !!(navigator.clipboard && navigator.clipboard.writeText)),
        feature('DOMParser + Content-Security-Policy', 'preview-only safety: documents never run code', typeof DOMParser === 'function'),
        feature('Fetch', 'loading documents from the app', typeof fetch === 'function')
      ] },
    { name: 'Made using', detail: 'AI coding assistants',
      use: 'Who made it',
      items: ['Created by Shaimaa Soltan',
              'Original viewer: made using GPT-5 (as noted in the footer)',
              'This version: extended and tested with Claude Code (Anthropic)'] }
  ];
}

function renderBuiltWith() {
  const list = document.getElementById('toolList');
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  list.replaceChildren();
  for (const t of builtWith()) {
    const card = el('div', 'lib');
    const head = el('div', 'lib-head');
    head.append(el('span', 'lib-name', t.name), el('span', 'lib-use', t.detail));
    card.append(head, el('div', 'tool-use', t.use));
    if (t.items.length) {
      const ul = el('ul', 'lib-src tool-items');
      for (const i of t.items) {
        const li = el('li', i.startsWith('✗') ? 'bad' : i.startsWith('✓') ? 'ok-item' : '', i);
        ul.appendChild(li);
      }
      card.append(ul);
    }
    list.appendChild(card);
  }
}

function showAbout() {
  renderBuiltWith();
  const files = [...document.querySelectorAll('script[src], link[rel="stylesheet"][href]')]
    .map(el => el.getAttribute('src') || el.getAttribute('href'));
  const list = document.getElementById('libList');
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  list.replaceChildren();
  for (const lib of LIBRARIES) {
    const actual = lib.actual && lib.actual();
    const ok = lib.loaded();
    const card = el('div', 'lib');
    const head = el('div', 'lib-head');
    head.append(
      el('span', 'lib-name', `${lib.name} ${actual && actual !== lib.version ? `${lib.version} (running ${actual})` : lib.version}`),
      el('span', 'lib-use', lib.use),
      el('span', ok ? 'ok' : 'bad', ok ? '✓ loaded' : '✗ not loaded'));
    const src = el('ul', 'lib-src');
    const where = appInfo?.signature ? `inside the signed ${appInfo.signature.content}` : 'bundled';
    for (const f of files.filter(u => lib.match.test(u))) src.appendChild(el('li', '', `${f} (${where})`));
    card.append(head, src);
    list.appendChild(card);
  }
  // Details of the app, when the page runs inside it.
  const appSection = document.getElementById('appSection');
  appSection.hidden = !appInfo;
  document.getElementById('appSectionNote').hidden = !!appInfo;
  if (appInfo) {
    const dl = document.getElementById('appInfo');
    dl.replaceChildren();
    const wv = appInfo.webview2Runtime
      ? `Runtime ${appInfo.webview2Runtime}` + (appInfo.webview2Sdk ? ` · SDK ${appInfo.webview2Sdk}` : '')
      : 'Runtime version not reported';
    const rows = [
      ['Version', `${appInfo.name} ${appInfo.version}`],
      ['Installed in', appInfo.installDir],
      ['Can read files under', appInfo.readableFolder || '—'],
      ['File types it will read', appInfo.servedTypes],
      ['Everything else', 'Refused (programs, archives, Office files other than .xlsx, …)'],
      ['Connection', 'Private in-app address — every request is answered by the program itself; no network port'],
      ['Developer tools', 'Off (no F12 / Inspect). Documents are refused if WebView2 debugging has been switched on'],
      ['WebView2', wv]
    ];
    const sig = appInfo.signature;
    if (sig) rows.splice(2, 0, ['Signed', `Program and ${sig.content} (the page and every library — no loose script files) ` +
      `signed by “${sig.signer}”, checked at every start; WebView2 files signed by Microsoft. Certificate ${sig.thumbprint}` +
      (sig.trusted ? ' — trusted by Windows' : ' — made on this PC, not in Windows’ trusted list')]);
    for (const [k, v] of rows) dl.append(el('dt', '', k), el('dd', '', v));
    // Firewall: shown from the last check, then refreshed.
    const fwDd = el('dd');
    fwDd.id = 'fwRow';
    fillFirewallRow(fwDd);
    dl.append(el('dt', '', 'Firewall rules'), fwDd);
    fetchFirewall();
  }
  const about = document.getElementById('about');
  about.showModal();
  about.scrollTop = 0;          // start at the top (title and author), not at the focused Close button
}
document.getElementById('aboutBtn').addEventListener('click', showAbout);
document.getElementById('aboutClose').addEventListener('click', () => document.getElementById('about').close());

// ---------------------------------------------------------------- app start-up
async function initApp() {
  // Let the deferred diagram library finish loading first.
  if (document.readyState === 'loading') await new Promise(r => document.addEventListener('DOMContentLoaded', r));
  let info;
  try { info = await (await apiFetch('info')).json(); }
  catch { return; }
  appInfo = info.app || null;
  renderConnStatus();
  fetchFirewall();
  setInterval(fetchFirewall, 60000);
  showWebViewVersion();

  const file = new URLSearchParams(location.search).get('file') || info.file;
  if (!file) return;
  source = 'app';
  repoRoot = info.repoRoot || dirOf(file);
  listBase = info.dir || dirOf(file);
  mdPaths = (info.files || [])
    .sort((a, b) => depth(a) - depth(b) || isReadme(b) - isReadme(a) || a.localeCompare(b));
  updateSidebarAvailability();
  buildList();
  await openDoc(file);
  const workspace = new URLSearchParams(location.search).get('workspace');
  if (workspace) {
    try {
      const item = (await workspaceApi()).find(w => w.name === workspace && key(w.path) === key(file));
      if (item) restoreWorkspacePrefs(item.prefs);
    } catch { showToast('Workspace settings could not be restored.'); }
  }
}

// Status line under the document path.
function renderConnStatus() {
  const box = document.getElementById('connStatus');
  document.getElementById('appStatus').hidden = false;
  box.replaceChildren('🔒 Private in-app connection — no network port');
  box.title = 'This window shows documents through WebView2; nothing listens on the network';
}

// ---------------------------------------------------------------- firewall status
// Nothing listens on the network, so no firewall rules are needed; the app reports that, whether the
// block rules Setup adds for its program are in place, and whether Windows Firewall itself is on.
let firewall = null;
const firewallOk = () => !!(firewall && firewall.readable && firewall.firewallOn && (firewall.state === 'nonetwork' || firewall.state === 'blocked'));

async function fetchFirewall() {
  try { firewall = await (await apiFetch('firewall')).json(); } catch { /* app closed */ }
  renderFirewall();
}

function renderFirewall() {
  const badge = document.getElementById('fwBadge');
  if (!APP || !firewall) return;
  document.getElementById('appStatus').hidden = false;
  badge.hidden = false;
  badge.className = 'breakdown-btn ' + (firewallOk() ? 'ok' : 'bad');
  badge.textContent = `🛡 Firewall: ${firewall.readable ? firewall.label || 'status unknown' : 'status unknown'}`;
  badge.title = `${firewall.summary}. ${firewall.detail} — click for details`;
  // Keep the About window's row current if it's open.
  const row = document.getElementById('fwRow');
  if (row) fillFirewallRow(row);
}

function fillFirewallRow(dd) {
  dd.className = firewallOk() ? 'fw-ok' : 'fw-bad';
  dd.replaceChildren();
  if (!firewall) { dd.textContent = '…'; return; }
  dd.append(`${firewallOk() ? '✓' : '✗'} ${firewall.summary}` + (firewall.readable ? (firewall.firewallOn ? ' · Windows Firewall on' : ' · Windows Firewall OFF') : ''));
  const detail = document.createElement('span');
  detail.className = 'fw-detail';
  detail.textContent = firewall.detail + (firewall.rules && firewall.rules.length ? ` Rules: ${firewall.rules.join(', ')}.` : '');
  dd.append(detail);
}
document.getElementById('fwBadge').addEventListener('click', () => showAbout());

// The header's WebView2 tag: the engine's version. Windows keeps the engine up to date (Microsoft Edge Update);
// the bundled SDK files are pinned and change only with a new signed build, so the viewer never checks online.
let webViewTag = null;
function showWebViewVersion() {
  if (!webViewTag || !appInfo) return;
  if (appInfo.webview2Runtime) webViewTag.textContent = `WebView2 ${appInfo.webview2Runtime}`;
  webViewTag.title = [
    appInfo.webview2Runtime && `WebView2 Runtime ${appInfo.webview2Runtime}: the browser engine. Windows updates it automatically, with its security fixes.`,
    appInfo.webview2Sdk && `Bundled WebView2 SDK ${appInfo.webview2Sdk}: pinned by SHA-256 and signed with the program; it changes only with a new build.`,
    'Click for what this PC can tell about updates.'
  ].filter(Boolean).join('\n');
}

// Clicking the tag: what this PC can tell about the engine and the SDK, with advice. Everything is read locally
// (<token>/webview2); the only way out is the Microsoft link, which asks first like every web link.
const RUNTIME_STALE_DAYS = 45;     // Microsoft ships a new engine about every 4 weeks
const BUILD_OLD_DAYS = 120;        // after this, suggest looking for a newer version of the app
const BUILDS_PER_RELEASE = 60;     // engine build numbers grow by roughly this much per 4-weekly release
const SDK_BEHIND_RELEASES = 3;     // the app's SDK this many engine releases behind → ask for an app update
const daysSince = iso => { const t = Date.parse(iso || ''); return Number.isNaN(t) ? null : Math.floor((Date.now() - t) / 864e5); };
const dateOf = iso => new Date(iso).toLocaleDateString();
const buildOf = v => { const n = parseInt(String(v || '').split('.')[2], 10); return Number.isNaN(n) ? null : n; };
const versionGreater = (a, b) => {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

async function showWebViewStatus() {
  let s;
  try { s = await (await apiFetch('webview2', { cache: 'no-store' })).json(); }
  catch { s = { runtime: appInfo?.webview2Runtime, sdk: appInfo?.webview2Sdk }; }
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  const section = (title, facts, advice) => {
    const sec = el('section');
    sec.append(el('h3', '', title), el('p', 'facts', facts.filter(Boolean).join(' · ')));
    for (const [kind, text, link] of advice) {
      const p = el('p', 'advice ' + kind, text);
      if (link) {
        const a = el('a', '', link.text);
        a.href = link.href; a.target = '_blank'; a.rel = 'noopener noreferrer';
        p.append(' ', a);
      }
      sec.append(p);
    }
    return sec;
  };

  // The engine: Windows updates it; advise only when it looks stuck or older than what the app was built with.
  const runtimeAge = daysSince(s.runtimeInstalled);
  const engine = [];
  if (!s.runtime) engine.push(['warn', 'The WebView2 Runtime version could not be read. Repair it in Settings › Apps, or install it from Microsoft:',
    { text: 'WebView2 Runtime download', href: 'https://developer.microsoft.com/microsoft-edge/webview2/' }]);
  else if (runtimeAge === null) engine.push(['info', 'Windows keeps the engine up to date automatically; nothing to do.']);
  else if (runtimeAge <= RUNTIME_STALE_DAYS) engine.push(['ok', `✓ Updated ${runtimeAge === 0 ? 'today' : `${runtimeAge} day${runtimeAge === 1 ? '' : 's'} ago`}. Windows keeps it up to date automatically; nothing to do.`]);
  else engine.push(['warn', `⚠ Not updated for ${runtimeAge} days, while Microsoft releases a new engine about every 4 weeks - its security fixes may be missing. ` +
    'Run Windows Update and restart the viewer. If the version stays the same, reinstall the Evergreen Runtime from Microsoft:',
    { text: 'WebView2 Runtime download', href: 'https://developer.microsoft.com/microsoft-edge/webview2/' }]);
  // Windows has no WebView2 SDK of its own (every app ships its own copy); what this PC has is the engine, and an
  // SDK release is numbered after the engine build it first needs. So the engine's build number is this PC's side
  // of the comparison: lower than the app's SDK build → update the engine; far higher → the app's SDK is behind.
  const rb = buildOf(s.runtime), sb = buildOf(s.sdk);
  const releasesBehind = rb !== null && sb !== null ? Math.round((rb - sb) / BUILDS_PER_RELEASE) : null;
  // Microsoft publishes an SDK before the matching engine reaches every PC, so a recently updated engine that is
  // still older than the SDK is normal and only noted; it is a warning only when the engine has also stopped updating.
  if (rb !== null && sb !== null) engine.push(rb >= sb
    ? ['ok', `✓ Compatible: the engine (build ${rb}) is at least as new as the SDK the app was built with (build ${sb}).`]
    : runtimeAge === null || runtimeAge <= RUNTIME_STALE_DAYS
      ? ['info', `The engine (build ${rb}) is a little older than the SDK the app was built with (build ${sb}). Microsoft publishes a new SDK ` +
          'before the matching engine reaches Windows; it usually arrives within a few weeks. Nothing is needed now - the viewer works with this engine.']
      : ['warn', `⚠ The engine (build ${rb}) is older than the SDK the app was built with (build ${sb}) and is not updating; some features may be off. Update the engine with Windows Update.`]);

  // The SDK: only a new build of the app changes it.
  const buildAge = daysSince(s.built);
  const app = [];
  if (s.devSdkLatest && s.sdk && versionGreater(s.devSdkLatest, s.sdk))
    app.push(['warn', `⚠ Check-Updates.cmd on this PC found SDK ${s.devSdkLatest}${s.devChecked ? ` (${dateOf(s.devChecked)})` : ''}. ` +
      'Run app\\Setup Scripts\\cmd\\Update-WebView2-SDK.cmd (it replaces the three DLLs and their SHA-256 pins), then Install.cmd.']);
  else if (releasesBehind !== null && releasesBehind >= SDK_BEHIND_RELEASES)
    app.push(['warn', `⚠ The app's SDK (build ${sb}) is about ${releasesBehind} engine releases behind the WebView2 engine on this PC (build ${rb}). ` +
      'It still works, but ask whoever provides Markdown Viewer for a version with a newer SDK - a new version is the only way the SDK is updated. (Developer: run Check-Updates.cmd.)']);
  else if (buildAge !== null && buildAge > BUILD_OLD_DAYS)
    app.push(['warn', `⚠ This build is ${buildAge} days old. Check whether a newer version of Markdown Viewer is available from whoever provides it - ` +
      'a new version is the only way the SDK is updated. (Developer: run Check-Updates.cmd.)']);
  else app.push(['ok', `✓ Nothing to do${releasesBehind !== null && releasesBehind > 0 ? ` - the app's SDK is within ${releasesBehind} engine release${releasesBehind === 1 ? '' : 's'} of this PC's engine` : ''}. ` +
    'The SDK changes only with a new version of the app; check for one every few months. (Developer: run Check-Updates.cmd every month or two.)']);

  // Always say what was read from the Check-Updates.cmd record, so a missing reminder can be explained.
  const recordState = !s.devRecord ? 'not reported by the program'
    : s.devRecord === 'missing' ? 'not on this PC (normal, except on the PC that builds the app)'
    : !s.devRecord.startsWith('read') ? s.devRecord
    : [s.devRecord,
       s.devChecked ? `last check ${dateOf(s.devChecked)}` : 'no check date',
       s.devSdkLatest ? `SDK ${s.devSdkLatest} listed (${s.sdk && versionGreater(s.devSdkLatest, s.sdk) ? 'newer than' : 'not newer than'} ${s.sdk || 'this build'})` : 'no newer SDK listed'
      ].join('; ');
  const sdkSection = section('WebView2 SDK - built into this app', [
    s.sdk ? `Version ${s.sdk}` : 'Version unknown',
    s.app && `Markdown Viewer ${s.app}`,
    s.built && `built ${dateOf(s.built)}`,
    'pinned by SHA-256'], app);
  // This PC's side: Windows has no SDK of its own, so the engine's build is what the app's SDK is compared with.
  if (rb !== null && sb !== null)
    sdkSection.querySelector('.facts').after(el('p', 'facts',
      `On this PC: WebView2 engine build ${rb} · in this app: SDK build ${sb} · ` +
      (rb < sb ? 'the engine is older' : releasesBehind > 0 ? `the SDK is about ${releasesBehind} engine release${releasesBehind === 1 ? '' : 's'} behind` : 'same release')));
  sdkSection.append(el('p', 'facts', `Check-Updates.cmd record${s.devRecordPath ? ` (${s.devRecordPath})` : ''}: ${recordState}`));
  document.getElementById('wvBody').replaceChildren(
    section('WebView2 Runtime - the browser engine', [
      s.runtime ? `Version ${s.runtime}` : 'Version unknown',
      s.runtimeInstalled && `installed on this PC ${dateOf(s.runtimeInstalled)}`,
      'updated by Windows'], engine),
    sdkSection);
  const dlg = document.getElementById('wvDlg');
  if (!dlg.open) dlg.showModal();
}
document.getElementById('wvClose').addEventListener('click', () => document.getElementById('wvDlg').close());

if (APP) initApp();

// The app's name tag in the header.
{
  const tag = document.createElement(APP ? 'button' : 'span');
  tag.className = 'app-tag';
  tag.textContent = 'WebView2';
  tag.title = 'Own window, bundled libraries, no network port';
  if (APP) {
    tag.type = 'button';
    tag.addEventListener('click', showWebViewStatus);
  }
  webViewTag = tag;
  document.querySelector('header h1').append(' ', tag);
}

// Opened directly in a browser (not inside the app): say what's missing and how to get it.
if (!APP) {
  const note = document.getElementById('standaloneNote');
  let dismissed = false;
  try { dismissed = localStorage.getItem('mdv-standalone-note') === 'hidden'; } catch {}
  note.hidden = dismissed;
  document.getElementById('standaloneClose').addEventListener('click', () => {
    note.hidden = true;
    try { localStorage.setItem('mdv-standalone-note', 'hidden'); } catch {}
  });
}

/* Desktop speech uses the private native adapter, never browser speech services. */
const speechEl = id => document.getElementById('speech' + id);
const speechSession = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
let speechRun = 0, speechIndex = 0, speechParts = [], speechState = 'idle', speechMark = null, speechTimer;
const speechApi = async (action, values = {}) => {
  const r = await apiFetch('speech?' + new URLSearchParams({ action, session: speechSession, ...values }));
  if (!r.ok) throw new Error('Desktop speech request failed (' + r.status + '). Rebuild and reinstall ReadSafe Viewer.');
  const data = await r.json(); if (data.ok === false) throw new Error(data.error || 'Desktop speech unavailable.');
  return data;
};
function updateReadAloudAvailability() {
  const id = typeOf(currentPath)?.id;
  document.getElementById('readAloudBtn').disabled = !APP || !['md','text','eml','pdf'].includes(id);
}
function stopReadAloud(hide = false) {
  ++speechRun; clearTimeout(speechTimer); speechState = 'idle'; speechParts = []; speechIndex = 0;
  speechMark?.classList.remove('speech-current'); speechMark = null;
  if (APP) speechApi('stop').catch(() => {});
  if (hide) document.getElementById('speechPanel').hidden = true;
  speechEl('Status').textContent = 'Stopped.';
}
function cleanSpeech(s) {
  return s.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim();
}
async function collectSpeech() {
  const parts = [], add = (text, node, page = null) => {
    const clean = cleanSpeech(text || '');
    for (let i = 0; i < clean.length && parts.length < 2000; i += 1200)
      parts.push({ text: clean.slice(i, i + 1200), node, page });
  };
  if (typeOf(currentPath)?.id === 'pdf') {
    const doc = pdfSession?.speechDoc;
    if (!doc) return parts;
    for (let i = 1; i <= Math.min(doc.numPages, 300) && parts.length < 2000; i++) {
      const page = await doc.getPage(i); add(await pdfPageText(page), null, i);
    }
    return parts;
  }
  if (typeOf(currentPath)?.id === 'email' || typeOf(currentPath)?.id === 'eml') {
    add(output.querySelector('.email-body-text')?.textContent, output.querySelector('.email-body-text')); return parts;
  }
  const blocks = [...output.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6')];
  if (typeOf(currentPath)?.id === 'text') {
    for (const line of (currentSource || '').split(/\n\s*\n/)) add(line, null);
  } else for (const node of blocks) {
    if (node.closest('pre, code, [hidden], script, style') || node.querySelector('p, li')) continue;
    const clone = node.cloneNode(true);
    clone.querySelectorAll('pre,code,script,style,[hidden],.hidden-char').forEach(n => n.remove());
    add(clone.textContent, node);
  }
  return parts;
}
async function playSpeech(index, resume = false) {
  clearTimeout(speechTimer); const run = ++speechRun;
  try {
    if (!speechParts.length) {
      speechEl('Status').textContent = 'Preparing text…';
      const parts = await collectSpeech(); if (run !== speechRun) return;
      speechParts = parts;
      if (!parts.length) { speechEl('Status').textContent = 'No readable text found.'; return; }
      const node = window.getSelection()?.anchorNode;
      if (node) { const at = parts.findIndex(p => p.node?.contains(node)); if (at >= 0) index = at; }
    }
    if (index < 0 || index >= speechParts.length) { stopReadAloud(); return; }
    speechIndex = index;
    speechMark?.classList.remove('speech-current'); speechMark = speechParts[index].node;
    if (speechMark) { speechMark.classList.add('speech-current'); speechMark.scrollIntoView({ block: 'nearest' }); }
    if (speechParts[index].page) pdfSession?.showSpeechPage?.(speechParts[index].page);
    if (resume) await speechApi('resume');
    else await speechApi('play', { voice: speechEl('Voice').value, rate: speechEl('Rate').value, text: speechParts[index].text });
    if (run !== speechRun) { speechApi('stop').catch(() => {}); return; }
    speechState = 'playing'; speechEl('Status').textContent = 'Reading ' + (index + 1) + ' / ' + speechParts.length;
    const poll = async () => {
      if (run !== speechRun || speechState !== 'playing') return;
      try {
        const result = await speechApi('state'); if (run !== speechRun) return;
        if (result.done) { if (index + 1 < speechParts.length) await playSpeech(index + 1); else stopReadAloud(); }
        else speechTimer = setTimeout(poll, 350);
      } catch (e) { stopReadAloud(); speechEl('Status').textContent = e.message; }
    };
    speechTimer = setTimeout(poll, 350);
  } catch (e) { speechState = 'idle'; speechEl('Status').textContent = e.message; }
}
document.getElementById('readAloudBtn').addEventListener('click', async () => {
  const panel = document.getElementById('speechPanel'); panel.hidden = !panel.hidden;
  if (panel.hidden) { stopReadAloud(); return; }
  try {
    const data = await speechApi('voices'), voices = data.voices || [], select = speechEl('Voice');
    select.replaceChildren();
    for (const v of voices) select.append(new Option(v.name + ' · ' + v.culture, v.name));
    const lang = /[\u0600-\u06ff]/.test(currentSource || '') ? 'ar' : 'en';
    const match = voices.find(v => v.culture.toLowerCase().startsWith(lang));
    if (match) select.value = match.name;
    speechEl('Play').disabled = !voices.length;
    speechEl('Status').textContent = !voices.length ? 'No desktop voice installed. Add a voice in Windows Settings → Time & language → Speech.' :
      !match ? 'No matching voice found. Select a voice or add one in Windows Speech settings.' : 'Ready. Select text to start at its paragraph.';
  } catch (e) { speechEl('Status').textContent = e.message; }
});
for (let r = -5; r <= 5; r++) speechEl('Rate').append(new Option(r === 0 ? 'Normal' : (r > 0 ? '+' : '') + r, String(r), r === 0, r === 0));
speechEl('Play').addEventListener('click', async () => {
  if (speechState === 'paused') { await playSpeech(speechIndex, true); }
  else { if (speechState === 'playing') stopReadAloud(); await playSpeech(speechIndex); }
});
speechEl('Pause').addEventListener('click', async () => {
  if (speechState !== 'playing') return;
  clearTimeout(speechTimer); ++speechRun; speechState = 'paused';
  try { await speechApi('pause'); speechEl('Status').textContent = 'Paused.'; }
  catch (e) { speechEl('Status').textContent = e.message; }
});
speechEl('Stop').addEventListener('click', () => stopReadAloud());
speechEl('Prev').addEventListener('click', () => { if (speechParts.length) playSpeech(Math.max(0, speechIndex - 1)); });
speechEl('Next').addEventListener('click', () => { if (speechParts.length) playSpeech(Math.min(speechParts.length - 1, speechIndex + 1)); });
window.addEventListener('pagehide', () => stopReadAloud(true));