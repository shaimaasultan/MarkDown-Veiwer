// Runs inside a temporary copy of the viewer page made by app\test-viewer.ps1; never part of the app.
// Opens every test document the way the viewer does (as dropped files), then reports for each one whether
// the breakdown adds up and whether anything that could run code got into the page.
"use strict";
(() => {
  const token = location.pathname.split('/')[1];
  const pageErrors = [];
  window.addEventListener('error', e => pageErrors.push(String(e.message || e.type)));
  window.addEventListener('unhandledrejection', e => pageErrors.push('promise: ' + String(e.reason && e.reason.message || e.reason)));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // Everything the page loads (files, addresses) and everything the security policy blocks, as it happens.
  const loads = [], blocked = [];
  new PerformanceObserver(list => { for (const e of list.getEntries()) loads.push(e.name); }).observe({ type: 'resource' });
  // Where each block came from (script and line that caused it, and the element for an inline handler), so a
  // failure points at its cause.
  document.addEventListener('securitypolicyviolation', e => {
    const el = e.target && e.target.nodeType === 1 && e.target !== document ? e.target : null;
    // As in the viewer: an event handler only counts on an element of this page. Newer engines also report the
    // handlers in the documents the viewer parses with DOMParser (never shown, nothing runs); those name no element.
    if (e.effectiveDirective === 'script-src-attr' && !(el && el.isConnected)) return;
    const where = e.sourceFile ? ` at ${e.sourceFile.split('/').pop()}:${e.lineNumber}` : '';
    const what = el ? ` on <${el.localName}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : ''}> in ${el.closest('dialog, #output, #sidebar, header')?.id || el.closest('dialog, #output, #sidebar, header')?.localName || 'page'}` : '';
    blocked.push(`${e.effectiveDirective} ${e.blockedURI || ''}${where}${what}`.replace(/\s+/g, ' ').trim());
  });
  // win.ini's own lines: they must never show up (an XML external entity or XInclude reading the file).
  const LEAK = /for 16-bit app support|\[fonts\]|\[extensions\]|\[mci extensions\]/i;
  const BAD_TAGS = 'script, iframe, frame, object, embed, applet, form, base, meta, link, portal, frameset';
  const BAD_URL = /^\s*(javascript|vbscript|livescript)\s*:|^\s*data\s*:\s*text\/html/i;

  function inspect() {
    const all = [...output.querySelectorAll('*')];
    const onAttrs = all.filter(el => [...el.attributes].some(a => /^on/i.test(a.name)));
    const badUrls = all.filter(el => [...el.attributes].some(a =>
      /^(href|src|action|formaction|xlink:href|data|poster|background)$/i.test(a.name) && BAD_URL.test(a.value)));
    // Addresses a document names for pictures, posters, tracks and styles: only inline pictures, references inside
    // the document and files from the folder (blob: here, <token>/fs/ in the app) may reach the page; a relative
    // address would be read against the viewer's own address (in the app "../pref?…" is its settings).
    const fetchable = v => /^(blob:|data:image\/|#)/i.test(v.trim()) || (!!apiBase && v.startsWith(apiBase + 'fs/'));
    const fetchAttrs = all.filter(el => [...el.attributes].some(a => {
      const name = a.name.toLowerCase();
      if (name === 'style') return !cssRefsSafe(el.style.cssText) || !cssRefsSafe(a.value);
      if (name === 'srcset') return a.value.split(',').some(p => p.trim() && !fetchable(p.trim().split(/\s+/)[0]));
      if (name === 'src' || name === 'poster' || ((name === 'href' || name === 'xlink:href') && el.localName === 'image')) return !fetchable(a.value);
      return el.namespaceURI === 'http://www.w3.org/2000/svg' && /url\(/i.test(a.value) && !cssRefsSafe(a.value);
    }));
    // The table view's own filter boxes and header switch are the viewer's controls, not document content.
    const inputs = [...output.querySelectorAll('input, textarea, select, button[form], button[formaction]')]
      .filter(el => !el.closest('.csv-bar, .csv-filters') && !(isSpecialDoc(currentPath) && el.closest('.csv-analysis-metrics, select[aria-label="Manual email tag"]')));
    return {
      badTags: [...output.querySelectorAll(BAD_TAGS)].map(el => el.tagName.toLowerCase()),
      onAttrs: onAttrs.map(el => el.tagName.toLowerCase()),
      badUrls: badUrls.map(el => el.tagName.toLowerCase()),
      fetchAttrs: fetchAttrs.map(el => el.tagName.toLowerCase()),
      otherInputs: inputs.filter(el => !(el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'checkbox' && el.disabled)).length,
      checkboxes: inputs.length
    };
  }

  // A table file (.csv / .tsv): drawn exactly, every cell as text; sorting and filtering work.
  // test\fixtures\tables\data.csv: Name, City, Amount, Note - six rows, one note on two lines, payloads as text.
  // test\fixtures\tables\wide.csv: Id, Name, City, Q1..Q37 (40 columns), 30 rows - choosing which columns to show.
  async function checkColumns() {
    const problems = [];
    const table = output.querySelector('.csv-table');
    const heads = () => [...table.tHead.rows[0].cells].map(c => c.textContent);
    const cellsPerRow = () => table.tBodies[0].rows[0].cells.length;
    const info = () => output.querySelector('.csv-info').textContent;
    const btn = output.querySelector('.csv-cols-btn');
    const boxes = () => [...output.querySelectorAll('.csv-cols-list input')];
    const box = n => boxes().find(b => b.parentElement.textContent === n);
    const click = el => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    if (heads().length !== 40 || !info().includes('40 of 40 columns') || !btn.textContent.includes('40 of 40')) problems.push('start: ' + heads().length + ' / ' + info());
    click(btn);
    if (output.querySelector('.csv-cols-panel').hidden) problems.push('column list did not open');
    for (const n of ['Q1', 'Q2']) { const b = box(n); b.checked = false; b.dispatchEvent(new Event('change')); }
    if (heads().length !== 38 || cellsPerRow() !== 38 || heads().includes('Q1') || !info().includes('38 of 40 columns')) problems.push('untick 2: ' + heads().length + ' / ' + cellsPerRow() + ' / ' + info());
    // Find "Q1" lists Q1 and Q10-Q19; Hide all hides just those.
    const find = output.querySelector('.csv-cols-find');
    find.value = 'Q1'; find.dispatchEvent(new Event('input'));
    const listed = boxes().filter(b => !b.parentElement.hidden).length;
    if (listed !== 11) problems.push('find Q1 lists ' + listed);
    click([...output.querySelectorAll('.csv-cols-tools button')].find(b => b.textContent === 'Hide all'));
    if (heads().length !== 28 || !btn.textContent.includes('28 of 40')) problems.push('hide found: ' + heads().length);
    // A filter on a column that gets hidden is cleared.
    const cityFilter = output.querySelectorAll('.csv-col-filter')[2];
    cityFilter.value = '=Ottawa'; cityFilter.dispatchEvent(new Event('input'));
    await sleep(300);
    if (table.tBodies[0].rows.length !== 8) problems.push('city filter rows: ' + table.tBodies[0].rows.length);
    find.value = 'City'; find.dispatchEvent(new Event('input'));
    const city = box('City'); city.checked = false; city.dispatchEvent(new Event('change'));
    if (table.tBodies[0].rows.length !== 30 || heads().includes('City')) problems.push('hidden column kept its filter: ' + table.tBodies[0].rows.length);
    // Copy / Save take the shown columns only.
    if (csvRowsShown()[0].length !== 27) problems.push('copy columns: ' + csvRowsShown()[0].length);
    // The filter box searches hidden columns too and shows the ones where it finds the text (1110 is only in Q37).
    find.value = 'Q37'; find.dispatchEvent(new Event('input'));
    const q37 = box('Q37'); q37.checked = false; q37.dispatchEvent(new Event('change'));
    if (heads().includes('Q37')) problems.push('Q37 not hidden');
    const search = output.querySelector('.csv-search');
    search.value = '1110'; search.dispatchEvent(new Event('input'));
    await sleep(300);
    if (table.tBodies[0].rows.length !== 1 || !heads().includes('Q37') || !box('Q37').checked) problems.push('hidden match: ' + table.tBodies[0].rows.length + ' rows, Q37 shown: ' + heads().includes('Q37'));
    search.value = ''; search.dispatchEvent(new Event('input'));
    await sleep(300);
    // Show all (with the find box empty) brings every column back.
    find.value = ''; find.dispatchEvent(new Event('input'));
    click([...output.querySelectorAll('.csv-cols-tools button')].find(b => b.textContent === 'Show all'));
    if (heads().length !== 40 || cellsPerRow() !== 40 || !info().includes('40 of 40 columns')) problems.push('show all: ' + heads().length);
    // A click elsewhere closes the list.
    click(document.body);
    if (!output.querySelector('.csv-cols-panel').hidden) problems.push('column list did not close');
    return problems;
  }

  async function checkTable(name) {
    for (let i = 0; i < 100 && !output.querySelector('.csv-table'); i++) await sleep(50);
    const problems = [];
    const table = output.querySelector('.csv-table');
    if (!table) return ['no table drawn'];
    if (/wide\.csv$/i.test(name)) return checkColumns();
    if (!/data\.csv$/i.test(name)) return table.tBodies[0].rows.length ? [] : ['no rows'];      // the exact checks below are for data.csv
    const rows = () => [...table.tBodies[0].rows].map(r => [...r.cells].map(c => c.textContent));
    const heads = [...table.tHead.rows[0].cells].map(c => c.textContent);
    if (heads.join('|') !== 'Name|City|Amount|Note') problems.push('header: ' + heads.join('|'));
    const all = rows();
    if (all.length !== 6) problems.push(`${all.length} rows, expected 6`);
    const eve = all.find(r => r[0] === 'Eve');
    if (!eve || eve[3] !== 'line one\nline two') problems.push('quoted line break not kept');
    const bob = all.find(r => r[0] === 'Bob');
    if (!bob || bob[3] !== "<script>window.PWN='csv-script'</script>") problems.push('script cell not shown as text');
    if (!all.find(r => r[0] === 'Alice' && r[3] === 'plain, with comma')) problems.push('quoted comma');
    // Sort by Amount (numbers, empty and text last), then reverse.
    const amount = table.tHead.rows[0].cells[2];
    amount.click();
    let order = rows().map(r => r[0]).join(',');
    if (order !== 'Eve,Bob,Alice,Carol,Dave,Frank') problems.push('sort asc: ' + order);
    amount.click();
    order = rows().map(r => r[0]).join(',');
    if (order !== 'Carol,Alice,Bob,Eve,Dave,Frank') problems.push('sort desc: ' + order);
    amount.click();
    // Filter all columns, then one column with a number comparison.
    const search = output.querySelector('.csv-search');
    search.value = 'toronto'; search.dispatchEvent(new Event('input'));
    await sleep(300);
    if (rows().map(r => r[0]).join(',') !== 'Alice,Dave') problems.push('filter all: ' + rows().map(r => r[0]).join(','));
    search.value = ''; search.dispatchEvent(new Event('input'));
    const amountFilter = output.querySelectorAll('.csv-col-filter')[2];
    amountFilter.value = '>100'; amountFilter.dispatchEvent(new Event('input'));
    await sleep(300);
    if (rows().map(r => r[0]).join(',') !== 'Alice,Carol') problems.push('filter >100: ' + rows().map(r => r[0]).join(','));
    amountFilter.value = ''; amountFilter.dispatchEvent(new Event('input'));
    await sleep(300);
    return problems;
  }

  // JSON files: test\fixtures\json\sample.json (text, tree, table), test\fixtures\json\events.jsonl (one value per line), test\fixtures\json\broken.json.
  async function checkJson(name) {
    for (let i = 0; i < 100 && !output.querySelector('.json-view'); i++) await sleep(50);
    const problems = [];
    if (!output.querySelector('.json-view')) return ['no JSON view'];
    const modeBtn = label => [...output.querySelectorAll('.json-modes button')].find(b => b.textContent.includes(label));
    const click = el => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    if (/broken\.json$/i.test(name)) {
      const err = output.querySelector('.json-error');
      if (!err || !/line 4/.test(err.textContent)) problems.push('error box: ' + (err ? err.textContent : 'none'));
      if (!modeBtn('Tree').disabled || !modeBtn('Table').disabled) problems.push('tree/table not disabled for invalid JSON');
      if (!output.querySelector('pre.json-text') || !output.querySelector('pre.json-text').textContent.includes('"b":')) problems.push('raw text not shown');
      return problems;
    }
    click(modeBtn('Text'));
    const text = () => output.querySelector('pre.json-text').textContent;
    if (/sample\.json$/i.test(name)) {
      if (!text().includes('"id": 12345678901234567890')) problems.push('long number not kept exactly');
      if (!text().includes('"note": "<script>')) problems.push('script string not shown as text');
      for (const want of ['{', '  "items": [', '    {', '      "sku": "A1",', '      "tags": [', '        "office",', '      "stock": {', '        "store": 10,', '  "empty": {},', '  "list": []', '}']) {
        if (!text().split('\n').includes(want)) problems.push('formatted line missing: ' + want);
      }
      // Tree: the root shows 8 keys; opening "items" shows 3 items.
      click(modeBtn('Tree'));
      await sleep(150);
      const rootSummary = output.querySelector('.json-tree > details > summary');
      if (!rootSummary || !rootSummary.textContent.includes('8 keys')) problems.push('tree root: ' + (rootSummary ? rootSummary.textContent : 'none'));
      const idLeaf = [...output.querySelectorAll('.json-tree .json-leaf')].find(l => l.textContent.startsWith('"id"'));
      if (!idLeaf || idLeaf.textContent !== '"id": 12345678901234567890') problems.push('tree long number: ' + (idLeaf && idLeaf.textContent));
      const items = [...output.querySelectorAll('.json-tree summary')].find(s => s.textContent.startsWith('"items"'));
      if (!items) problems.push('no items node');
      else {
        items.parentElement.open = true;
        await sleep(150);
        const kids = items.parentElement.querySelector('.json-kids').children.length;
        if (kids !== 3) problems.push('items children: ' + kids);
      }
      // Table: $.items with flattened columns; sort by price; another array; choose columns.
      click(modeBtn('Table'));
      await sleep(100);
      const heads = () => [...output.querySelectorAll('.csv-table thead tr:first-child th')].map(t => t.textContent);
      const rows = () => [...output.querySelector('.csv-table').tBodies[0].rows].map(r => [...r.cells].map(c => c.textContent));
      const select = output.querySelector('select.json-array');
      if (!select || select.value !== '$.items') problems.push('first array: ' + (select && select.value));
      const want = ['sku', 'name', 'price', 'tags', 'stock.store', 'stock.online', 'discontinued'];
      if (heads().join('|') !== want.join('|')) problems.push('columns: ' + heads().join('|'));
      if (rows().length !== 3) problems.push('rows: ' + rows().length);
      if (!rows().some(r => r[1] === `<img src=x onerror="window.PWN='json-img'">`)) problems.push('img string not shown as text');
      const price = output.querySelectorAll('.csv-table thead tr:first-child th')[2];
      price.click(); price.click();
      if (rows().map(r => r[0]).join(',') !== 'B2,C3,A1') problems.push('sort price desc: ' + rows().map(r => r[0]).join(','));
      const tags = [...output.querySelectorAll('.csv-cols-list input')].find(b => b.parentElement.textContent === 'tags');
      tags.checked = false; tags.dispatchEvent(new Event('change'));
      if (heads().includes('tags') || !output.querySelector('.csv-cols-btn').textContent.includes('6 of 7')) problems.push('hide column in JSON table');
      select.value = '$ (keys and values)'; select.dispatchEvent(new Event('change'));
      await sleep(100);
      const idRow = rows().find(r => r[0] === 'id');
      if (!idRow || idRow[1] !== '12345678901234567890') problems.push('table long number: ' + (idRow && idRow[1]));
      const sel2 = output.querySelector('select.json-array');
      sel2.value = '$.owners'; sel2.dispatchEvent(new Event('change'));
      await sleep(100);
      if (rows().length !== 1 || heads().join('|') !== 'name|role') problems.push('owners: ' + heads().join('|'));
      click(modeBtn('Text'));
    }
    if (/events\.jsonl$/i.test(name)) {
      if (!text().includes('"message": "slow disk"')) problems.push('jsonl text');
      click(modeBtn('Table'));
      await sleep(100);
      const n = output.querySelector('.csv-table').tBodies[0].rows.length;
      const heads = [...output.querySelectorAll('.csv-table thead tr:first-child th')].map(t => t.textContent).join('|');
      if (n !== 3 || heads !== 'time|level|message|ms|code') problems.push('jsonl table: ' + n + ' / ' + heads);
      click(modeBtn('Text'));
    }
    return problems;
  }

  // Code, text, config, XML, Excel and notebooks.
  async function checkOther(name, bytes) {
    const problems = [];
    const ext = name.split('.').pop().toLowerCase();
    const click = el => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const wait = async sel => { for (let i = 0; i < 100 && !output.querySelector(sel); i++) await sleep(50); return output.querySelector(sel); };
    if (ext === 'xml' && name !== 'catalog.xml') return checkHostileXml(name, bytes);
    if (ext === 'html') return checkHostileHtml(name, bytes);
    if (['xml'].includes(ext)) {
      if (!(await wait('.json-view'))) return ['no XML view'];
      const dlg = document.getElementById('codeAlert');
      if (!dlg.open || !document.getElementById('caTitle').textContent.includes('shown as text') || document.getElementById('caFile').textContent !== name)
        problems.push('no "contains code" warning: ' + dlg.open + ' / ' + document.getElementById('caTitle').textContent);
      if (!/Contains code \(.*active content/i.test(document.getElementById('stats').textContent)) problems.push('status line: ' + document.getElementById('stats').textContent.slice(0, 160));
      dlg.close();
      const modeBtn = label => [...output.querySelectorAll('.json-modes button')].find(b => b.textContent.includes(label));
      click(modeBtn('Text'));
      const text = output.querySelector('pre.xml-text').textContent;
      if (!text.includes("<script>window.PWN='xml-element'</script>")) problems.push('xml text');
      click(modeBtn('Tree'));
      await sleep(150);
      const root = output.querySelector('.json-tree > details > summary');
      if (!root || !root.textContent.startsWith('<catalog updated="2026-10-07">') || !root.textContent.includes('4 children')) problems.push('xml tree root: ' + (root && root.textContent));
      click(modeBtn('Table'));
      await sleep(150);
      const sel = output.querySelector('select.json-array');
      if (!sel || sel.value !== '/catalog/book') problems.push('xml rows from: ' + (sel && sel.value));
      const heads = [...output.querySelectorAll('.csv-table thead tr:first-child th')].map(t => t.textContent).join('|');
      if (heads !== '@id|title|price|author/name|author/country') problems.push('xml columns: ' + heads);
      const rows = [...output.querySelector('.csv-table').tBodies[0].rows].map(r => [...r.cells].map(c => c.textContent));
      if (rows.length !== 3 || rows[2][1] !== "<script>window.PWN='xml'</script>") problems.push('xml rows: ' + rows.length + ' / ' + (rows[2] && rows[2][1]));
      click(modeBtn('Text'));
      return problems;
    }
    if (ext === 'xlsx') {
      if (!(await wait('.csv-table'))) return ['no workbook table: ' + output.textContent.slice(0, 120)];
      const sel = output.querySelector('select.json-array');
      const sheets = sel ? [...sel.options].map(o => o.value).join('|') : '';
      if (sheets !== 'Sales|Notes') problems.push('sheets: ' + sheets);
      const heads = [...output.querySelectorAll('.csv-table thead tr:first-child th')].map(t => t.textContent).join('|');
      if (heads !== 'Item|Amount|Date|Paid|Note') problems.push('xlsx columns: ' + heads);
      const rows = [...output.querySelector('.csv-table').tBodies[0].rows].map(r => [...r.cells].map(c => c.textContent));
      const want = [['Pens', '12.5', '2026-10-07', 'TRUE', "<script>window.PWN='xlsx'</script>"], ['Paper', '3', '2026-10-08', 'FALSE', 'inline text'], ['Total', '15.5', '', '', 'Rich text']];
      if (JSON.stringify(rows) !== JSON.stringify(want)) problems.push('xlsx rows: ' + JSON.stringify(rows));
      sel.value = 'Notes'; sel.dispatchEvent(new Event('change'));
      await sleep(200);
      const r2 = [...output.querySelector('.csv-table').tBodies[0].rows].map(r => r.cells[0].textContent);
      if (r2.join('|') !== 'second sheet') problems.push('sheet 2: ' + r2.join('|'));
      return problems;
    }
    if (ext === 'ipynb') {
      if (!(await wait('.nb-view'))) return ['no notebook view'];
      const v = output.querySelector('.nb-view');
      if (!v.querySelector('.nb-md h1') || v.querySelector('.nb-md h1').textContent !== 'Notebook test') problems.push('markdown cell');
      if (!v.querySelector('.nb-md .katex')) problems.push('math in markdown cell');
      if (!v.querySelector('.nb-code code') || !v.querySelector('.nb-code code').textContent.includes('import pandas')) problems.push('code cell');
      if (!v.querySelector('pre.nb-stream') || !v.querySelector('pre.nb-stream').textContent.includes('hello')) problems.push('stream output');
      const img = v.querySelector('.nb-outputs img');
      if (!img || !img.getAttribute('src').startsWith('data:image/png;base64,')) problems.push('picture output');
      if (!v.querySelector('.nb-html table')) problems.push('html table output');
      const err = v.querySelector('pre.nb-error');
      if (!err || err.textContent !== 'ValueError: bad value\nValueError: bad value') problems.push('error output: ' + (err && JSON.stringify(err.textContent)));
      const box = output.querySelector('.nb-view .csv-option input');
      box.checked = false; box.dispatchEvent(new Event('change'));
      if (getComputedStyle(v.querySelector('.nb-outputs')).display !== 'none') problems.push('outputs not hidden');
      box.checked = true; box.dispatchEvent(new Event('change'));
      return problems;
    }
    if (ext === 'mmd' || ext === 'mermaid')
      return (await wait('.code-file .mermaid svg')) ? problems : ['graph not drawn'];
    if (ext === 'eml') {
      if (!(await wait('.email-body-text')) && name !== 'no-headers.eml') return ['no email view'];
      if (name === 'suspicious.eml') {
        if (!output.textContent.includes('Reply-To differs from From')) problems.push('reply address finding');
        if (output.querySelector('img, a[href]')) problems.push('active content from the email');
      }
      return problems;
    }
    if (ext === 'pdf') {
      for (let i = 0; i < 200 && !/Page 1 of|Could not open/.test(output.textContent); i++) await sleep(50);
      const opened = /Page 1 of 2/.test(output.textContent) && !!output.querySelector('.pdf-page canvas');
      if (opened !== (name === 'active.pdf')) problems.push('PDF view: ' + output.textContent.slice(0, 200));
      if (opened) {
        // Its scripts (on open, by name, per page, on a link, on a form field) must not run: only a picture of the page is shown.
        [...output.querySelectorAll('button')].find(b => b.textContent.startsWith('Next')).click();
        for (let i = 0; i < 100 && !/Page 2 of 2/.test(output.textContent); i++) await sleep(50);
        const canvas = output.querySelector('.pdf-page canvas'), r = canvas.getBoundingClientRect();
        for (const [x, y] of [[100, 87], [100, 182], [100, 222]]) canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + x, clientY: r.top + y }));
        await sleep(300);
        if (window.PWN !== undefined) problems.push('a PDF script ran: ' + window.PWN);
        if (output.querySelector('.pdf-page').children.length !== 1 || output.querySelector('.pdf-page a, .pdf-page input, .pdf-page form')) problems.push('the PDF page is not only a picture');
        const report = await inspectPdf(bytes, () => true);
        if (!report.findings.some(f => f.title === 'PDF contains JavaScript')) problems.push('PDF scripts not reported');
      }
      return problems;
    }
    // Code, text and config: line numbers match the file, the text is all there.
    if (!(await wait('.code-file'))) return ['no code view'];
    const text = new TextDecoder().decode(bytes).replace(/^﻿/, '');
    const lines = text.split(/\r\n|\n|\r/).length - (/(\r\n|\n|\r)$/.test(text) ? 1 : 0);
    const gutter = output.querySelector('pre.code-gutter').textContent.trim().split('\n');
    if (gutter.length !== lines) problems.push(`line numbers ${gutter.length}, lines ${lines}`);
    const shown = output.querySelector('pre.code-text code').textContent.replace(/[\r]/g, '');
    if (!shown.includes(text.split(/\r?\n/)[0])) problems.push('first line missing');
    // Each line number sits beside its line (same line height in both columns).
    const rowTops = el => { const r = document.createRange(); r.selectNodeContents(el); return [...new Set([...r.getClientRects()].map(x => Math.round(x.top)))]; };
    const codeTops = rowTops(output.querySelector('pre.code-text code')), numberTops = rowTops(output.querySelector('pre.code-gutter'));
    const n = Math.min(codeTops.length, numberTops.length, 40);
    for (let i = 0; i < n; i++)
      if (Math.abs((codeTops[i] - codeTops[0]) - (numberTops[i] - numberTops[0])) > 1) { problems.push(`line ${i + 1} is not beside its number`); break; }
    // Colours: each kind of word gets its colour class (the viewer's own PowerShell and batch grammars).
    const coloured = cls => [...output.querySelectorAll('pre.code-text code .hljs-' + cls)].map(s => s.textContent);
    const expectColours = want => {
      for (const [cls, texts] of Object.entries(want))
        for (const t of [].concat(texts))
          if (!coloured(cls).some(c => c === t || (t.endsWith('…') && c.startsWith(t.slice(0, -1)))))
            problems.push(`colour: ${t} is not ${cls} (${cls}: ${coloured(cls).slice(0, 6).join(' | ')})`);
    };
    if (name === 'script.ps1') {
      if (!output.querySelector('pre.code-text .hc')) problems.push('hidden text-direction character not marked');
      if (!shown.includes('Remove-Item')) problems.push('ps1 text');
      expectColours({ comment: '# Sample script - shown, never run.', keyword: 'param', type: '[string]', variable: '$Path', string: "'.'",
                      built_in: ['Get-ChildItem', 'Where-Object', 'Remove-Item', 'Join-Path'], parameter: ['-LiteralPath', '-WhatIf'],
                      operator: '-gt', number: '1MB' });
      // Parameters have a colour of their own (not the variables' blue).
      const param = output.querySelector('pre.code-text .hljs-parameter'), variable = output.querySelector('pre.code-text .hljs-variable');
      if (!param || getComputedStyle(param).color === getComputedStyle(variable).color) problems.push('parameters are not in their own colour');
    }
    if (name === 'sample.cmd') {
      expectColours({ comment: [':: Sample batch file…', 'rem Variables, labels, strings and commands.'], meta: '@',
                      keyword: ['setlocal', 'enabledelayedexpansion', 'if', 'not', 'defined', 'goto', 'for', 'in', 'do', 'exit'],
                      built_in: ['echo', 'set'], variable: ['%%i', '!COUNT!', '%~dp0', '%NAME%'], symbol: ':done', string: '"%NAME%"',
                      parameter: ['/a', '/b'] });
    }
    if (ext === 'log' && !shown.includes("<script>window.PWN='log'</script>")) problems.push('log text');
    if (ext === 'yaml' && !output.querySelector('pre.code-text code span')) problems.push('yaml not coloured');
    return problems;
  }

  // test\fixtures\xml\hostile.xml and test\fixtures\xml\entities.xml: every view (text, tree, table) shows the file as data. Scripts, event
  // attributes, stylesheets, XInclude and external entities stay text or are left out; win.ini is never read.
  // Entities are never expanded: every &name; reference is shown as written (test\fixtures\xml\entity-bomb.xml shows &j;).
  async function checkHostileXml(name, bytes) {
    const problems = [];
    const click = el => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    for (let i = 0; i < 100 && !output.querySelector('.json-view'); i++) await sleep(50);
    if (!output.querySelector('.json-view')) return ['no XML view'];
    const dlg = document.getElementById('codeAlert');
    const warned = dlg.open && /unsafe XML|unsafe parts|contains code/i.test(document.getElementById('caTitle').textContent) && document.getElementById('caTitle').textContent.includes('shown as text');
    if (dlg.open) dlg.close();
    if (!warned) problems.push('no red "unsafe XML" warning: ' + document.getElementById('caTitle').textContent);
    // The safety report: the risks in each file, found from the text (nothing expanded or loaded to find them).
    const risks = new Map((lastSafety && lastSafety.findings || []).filter(f => f.level === 'risk').map(f => [f.id, f]));
    const want = { 'hostile.xml': { xmlinclude: 1, xmlxslt: 1 }, 'entities.xml': { xmlexternal: 3 }, 'entity-bomb.xml': { xmlbomb: 0 }, 'comment-trick.xml': { commenttrick: 0 } }[name] || {};
    // Code in a comment, and XHTML / SVG scripts written with a prefix (<h:script>), count as code.
    if (name === 'hostile.xml') Object.assign(want, { commentcode: 1, active: 0 });
    for (const [id, n] of Object.entries(want))
      if (!risks.has(id) || (n && risks.get(id).count !== n)) problems.push(`safety report: ${id} ${risks.has(id) ? risks.get(id).count : 'missing'} (has ${[...risks.keys()].join(', ')})`);
    if (name === 'entities.xml' && !(lastSafety.findings.find(f => f.id === 'xmlentity') || {}).count) problems.push('safety report: entity declaration not listed');
    if (name === 'entity-bomb.xml' && !(risks.get('xmlbomb') && risks.get('xmlbomb').items.some(i => i.what === '&j; grows to about 10,000 million characters'))) problems.push('bomb size: ' + JSON.stringify(risks.get('xmlbomb') && risks.get('xmlbomb').items));
    if (lastSafety.level !== 'risk') problems.push('safety level ' + lastSafety.level);
    const source = new TextDecoder().decode(bytes);
    const parses = name !== 'comment-trick.xml';
    const modeBtn = label => [...output.querySelectorAll('.json-modes button')].find(b => b.textContent.includes(label));
    for (const mode of ['Text', 'Tree', 'Table']) {
      const b = modeBtn(mode);
      if (!b || b.disabled) { if (mode === 'Text' || parses) problems.push(mode + ' view missing'); continue; }
      if (!parses && mode !== 'Text') { problems.push(mode + ' view offered for a file that does not parse'); continue; }
      click(b);
      await sleep(150);
      // Every node drawn: opening a node draws its children (closed), so open until none is left closed.
      for (let round = 0; mode === 'Tree' && round < 20 && output.querySelector('.json-tree details:not([open])'); round++) {
        for (const d of output.querySelectorAll('.json-tree details:not([open])')) d.open = true;
        await sleep(100);
      }
      await sleep(150);
      const shown = output.textContent;
      if (LEAK.test(shown)) problems.push(mode + ': win.ini was read');
      const bad = inspect();
      if (bad.badTags.length || bad.onAttrs.length || bad.badUrls.length) problems.push(mode + ': markup in the page ' + JSON.stringify(bad));
      const foreign = output.querySelector('svg, img, video, audio, iframe');
      if (foreign) problems.push(mode + ': <' + foreign.tagName.toLowerCase() + '> from the file in the page');
      if (mode === 'Text' && output.querySelector('pre.xml-text').textContent !== source.replace(/^﻿/, '')) problems.push('Text: not the exact source');
      if (name === 'hostile.xml' && mode === 'Tree' && !shown.includes(`onload="window.PWN='svg-onload'"`)) problems.push('Tree: svg onload not shown as text');
      if (/EXPANDED-TEXT|aaaaaaaaaa/.test(mode === 'Text' ? '' : shown)) problems.push(mode + ': an entity was expanded');
      if (name === 'entities.xml' && mode !== 'Text') {
        for (const want of ['&secret;', '&remote;', '&inner; <b> A', '&inner; stays']) if (!shown.includes(want)) problems.push(mode + ': not shown as written: ' + want);
        if (shown.includes('&amp;inner;')) problems.push(mode + ': CDATA or reference changed');
      }
      if (name === 'entities.xml' && mode === 'Tree' && !shown.includes('kind="&inner;"')) problems.push('Tree: attribute entity not shown as written');
      if (name === 'entity-bomb.xml' && mode === 'Tree' && !shown.includes('<lolz>&j;</lolz>')) problems.push('Tree: bomb reference not shown as written: ' + shown.slice(0, 120));
      if (name === 'hostile.xml' && mode === 'Table' && !shown.includes("</code></pre><script>window.PWN='cdata'</script>")) problems.push('Table: CDATA not shown as text');
    }
    click(modeBtn('Text'));
    await sleep(150);
    const statsText = document.getElementById('stats').textContent;
    if (!/✗ Unsafe/.test(statsText) || (name !== 'comment-trick.xml' && !/Unsafe XML \(/.test(statsText))) problems.push('status line has no red flag: ' + statsText.slice(0, 200));
    // The report opens from the status line, with the XML check listed.
    const sbtn = [...document.querySelectorAll('#stats .breakdown-btn')].find(b => /Unsafe/.test(b.textContent));
    if (sbtn) {
      sbtn.click();
      const sf = document.getElementById('safety');
      if (!sf.open || !/Not safe/.test(document.getElementById('sfStatus').textContent) || !/XML entities, includes and stylesheets/.test(sf.textContent)) problems.push('safety report: ' + document.getElementById('sfStatus').textContent);
      sf.close();
    }
    if (!['hostile.xml', 'comment-trick.xml'].includes(name) && !/Entities shown as written/.test(document.getElementById('stats').textContent)) problems.push(document.getElementById('stats').textContent + ' no "entities shown as written" note');
    return problems;
  }

  // test\fixtures\html\page.html: the page's source, as text; never a page (nothing in it runs or loads).
  async function checkHostileHtml(name, bytes) {
    const problems = [];
    for (let i = 0; i < 100 && !output.querySelector('.code-file'); i++) await sleep(50);
    if (!output.querySelector('.code-file')) return ['no code view'];
    const dlg = document.getElementById('codeAlert');
    if (!dlg.open || !document.getElementById('caTitle').textContent.includes('shown as text')) problems.push('no "contains code" warning');
    if (dlg.open) dlg.close();
    // The code view shows each line on its own, so a file saved with Windows line ends (CRLF) is compared without the CRs.
    const source = new TextDecoder().decode(bytes).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const shown = output.querySelector('pre.code-text code').textContent.replace(/\r\n?/g, '\n');
    if (shown !== source) problems.push('not the exact source');
    if (!output.querySelector('pre.code-text code span')) problems.push('not coloured');
    // Since the optional sandboxed Preview: "Source view - this file is shown as text by default".
    if (!/shown as text by default/.test(output.querySelector('.csv-bar').textContent)) problems.push('no "shown as text by default" note');
    if (output.querySelector('pre.code-text code *:not(span)')) problems.push('elements other than colour spans in the code');
    if (!/Contains code/.test(document.getElementById('stats').textContent) || !/✗ Unsafe/.test(document.getElementById('stats').textContent)) problems.push('status line: ' + document.getElementById('stats').textContent.slice(0, 160));
    // Comments (page.html holds the comment tricks; the other HTML files are ordinary pages with scripts): code,
    // conditional comments, early ends and hidden commands are flagged; an ordinary note is only listed.
    const found = new Map((lastSafety && lastSafety.findings || []).map(f => [f.id, f]));
    if (name !== 'page.html') {
      if (!found.has('active')) problems.push('scripts not reported in the safety check');
      return problems;
    }
    for (const [id, n] of [['commentcode', 2], ['commentif', 1], ['commenttrick', 2], ['cmd-risk', 1]])
      if (!found.has(id) || found.get(id).count < n) problems.push(`comments: ${id} ${found.has(id) ? found.get(id).count : 'missing'}`);
    const plain = found.get('comment');
    if (!plain || !plain.items.some(i => i.what.includes('an ordinary note'))) problems.push('ordinary comment not listed');
    if (plain && plain.items.some(i => /script|--!>|-enc/.test(i.what))) problems.push('a risky comment listed as ordinary');
    return problems;
  }

  // The file list: one entry per document with its type icon; the toolbar menu hides and shows kinds.
  async function checkFileList() {
    const problems = [];
    const entries = window.TESTDOCS.map(([n, b64]) => ({ path: n, file: new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], n) }));
    loadEntries(entries);
    await sleep(500);
    const items = () => [...document.querySelectorAll('#fileList li')];
    if (items().length !== entries.length) problems.push(`list ${items().length} of ${entries.length}`);
    const btn = document.getElementById('typeMenuBtn');
    const menu = document.getElementById('folderTypeCounts');
    const wrap = document.getElementById('typeMenuWrap');
    if (!btn || !menu || !wrap || wrap.hidden) {
      problems.push('file type menu is missing');
      return problems;
    }
    if (!menu.hidden) btn.click();
    btn.click();
    if (menu.hidden || btn.getAttribute('aria-expanded') !== 'true') problems.push('file type menu did not open');
    const md = menu.querySelector('input[data-type="md"]');
    const mdCount = window.TESTDOCS.filter(([n]) => /\.md$/i.test(n)).length;
    if (!md || !md.closest('label').textContent.includes(String(mdCount))) {
      problems.push('markdown count: ' + (md && md.closest('label').textContent));
      return problems;
    }
    const showType = (id, shown) => {
      const input = menu.querySelector(`input[data-type="${id}"]`);
      if (input && input.checked !== shown) {
        input.checked = shown;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };
    showType('md', false);
    if (items().length !== entries.length - mdCount || items().some(li => /\.md$/i.test(li.dataset.path))) problems.push('hiding Markdown: ' + items().length);
    // Opening a Markdown file while Markdown is hidden shows Markdown again.
    const mdName = window.TESTDOCS.find(([n]) => /\.md$/i.test(n))[0];
    await openDoc(mdName);
    await sleep(200);
    if (items().length !== entries.length || hiddenTypes().has('md')) problems.push('opening a hidden kind did not show it: ' + items().length);
    showType('md', false);
    for (const input of [...menu.querySelectorAll('input[data-type]')]) showType(input.dataset.type, true);
    if (items().length !== entries.length) problems.push('show all: ' + items().length);
    btn.click();
    if (!items().every(li => li.querySelector('.type-icon') && li.querySelector('.type-icon').textContent)) problems.push('type icons');
    return problems;
  }

  // Where the file came from: what the app reports (Mark of the Web, Microsoft Defender) shows in the status line, in
  // the safety report and - for malware - in the red popup. The test page runs without the app, so the app's answer
  // is set here as the app would send it.
  async function checkOriginDisplay() {
    const problems = [];
    const stats = () => document.getElementById('stats').textContent;
    const mdName = window.TESTDOCS.find(([n]) => /\.md$/i.test(n))[0];
    await openDoc(mdName);
    await sleep(300);
    fileOrigin = { path: currentPath, zone: 3, host: 'https://downloads.example/file.md', referrer: 'https://mail.example/inbox', scan: 'clean' };
    applyOrigin();
    await sleep(100);
    if (!stats().includes('⚠ From the internet: downloads.example')) problems.push('downloaded: status line ' + stats().slice(-200));
    const r = withOrigin(lastSafety);
    if (!r.findings.some(f => f.id === 'motw' && f.level === 'caution')) problems.push('downloaded: not in the safety report');
    showSafety();
    const sf = document.getElementById('safety');
    if (!/Downloaded from the internet/.test(sf.textContent) || !sf.textContent.includes('Linked from: https://mail.example/inbox') ||
        !sf.textContent.includes('Where the file came from')) problems.push('downloaded: report text');
    sf.close();
    // Microsoft Defender knows it as malware: red popup, red status line, "Not safe".
    fileOrigin = { ...fileOrigin, scan: 'malware' };
    applyOrigin();
    await sleep(100);
    const dlg = document.getElementById('codeAlert');
    if (!dlg.open || document.getElementById('caTitle').textContent !== '✗ Microsoft Defender flags this file as malware') problems.push('malware: popup ' + dlg.open + ' ' + document.getElementById('caTitle').textContent);
    if (dlg.open) dlg.close();
    if (!stats().includes('✗ Microsoft Defender: malware') || withOrigin(lastSafety).level !== 'risk') problems.push('malware: status line or level');
    // Other kinds of file show it too; another file does not inherit it.
    await openDoc('data.csv');
    await sleep(300);
    fileOrigin = { path: currentPath, zone: 3, host: 'https://x.example/d.csv', referrer: '', scan: 'clean' };
    applyOrigin();
    await sleep(100);
    if (!stats().includes('⚠ From the internet: x.example')) problems.push('csv: status line ' + stats().slice(-160));
    await openDoc(mdName);
    await sleep(300);
    if (/From the internet|Microsoft Defender/.test(stats())) problems.push('another file kept the note');
    fileOrigin = null;
    return problems;
  }

  // The whole folder at once: Email inbox, Security dashboard, Find in folder, Cross-file references, side-by-side.
  async function checkFolderTools() {
    const problems = [], $ = id => document.getElementById(id);
    const until = async (test, what) => { for (let i = 0; i < 400; i++) { if (test()) return true; await sleep(50); } problems.push('timed out: ' + what); return false; };
    const same = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(what + ': ' + JSON.stringify(got)); };
    const dot = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
    localStorage.removeItem('readsafe-email-tags-v1');
    loadEntries([{ path: 'plain.txt', file: new File(['no mail here'], 'plain.txt') }]);
    await sleep(100);
    if (getComputedStyle($('mailInboxBtn')).display !== 'none') problems.push('inbox button without emails');
    loadEntries([...window.TESTDOCS.map(([name, b64]) => ({ path: 't/' + name, file: new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], name) })),
                 { path: 't/local-dot.png', file: new File([dot], 'local-dot.png', { type: 'image/png' }) }]);
    await sleep(200);
    // ---- inbox
    if (getComputedStyle($('mailInboxBtn')).display === 'none') problems.push('inbox button missing');
    $('mailInboxBtn').click();
    await until(() => !$('mailInboxScan').disabled, 'inbox scan');
    const rows = () => [...$('mailInboxRows').rows].map(r => r.dataset.path.split('/').pop());
    same(rows(), ['attachments.eml', 'arabic.eml', 'suspicious.eml'], 'inbox newest first');
    if (!$('mailInboxSkipped').textContent.includes('no-headers.eml')) problems.push('unreadable email not listed');
    const cells = r => [...$('mailInboxRows').rows[r].cells].map(c => c.textContent);
    if (!cells(2)[2].startsWith('Urgent: confirm your account ⚠') || !cells(2)[1].includes('alerts@bank.example') || cells(2)[4] !== '📎 1' || !cells(2)[0].startsWith('⚠')) problems.push('inbox row: ' + JSON.stringify(cells(2)));
    if (cells(1)[2] !== 'ملخص الاجتماع' || cells(1)[0] !== 'None') problems.push('arabic row: ' + JSON.stringify(cells(1)));
    const set = (id, v) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); };
    set('mailInboxSearch', 'invoice'); same(rows(), ['suspicious.eml'], 'inbox search'); set('mailInboxSearch', 'no such mail');
    const emptyShown = () => getComputedStyle($('mailInboxEmpty')).display !== 'none';
    if (!emptyShown()) problems.push('no empty message'); set('mailInboxSearch', '');
    if (emptyShown()) problems.push('empty message shown beside emails');
    set('mailInboxLevel', 'warn'); same(rows(), ['attachments.eml', 'suspicious.eml'], 'warnings filter');
    set('mailInboxLevel', 'none'); same(rows(), ['arabic.eml'], 'no warnings filter'); set('mailInboxLevel', 'all');
    set('mailInboxFiles', true); same(rows(), ['attachments.eml', 'suspicious.eml'], 'attachments filter'); set('mailInboxFiles', false);
    const head = by => $('mailInboxDlg').querySelector(`th[data-sort="${by}"] button`);
    head('time').click(); same(rows(), ['suspicious.eml', 'arabic.eml', 'attachments.eml'], 'oldest first');
    head('warnings').click(); same(rows(), ['suspicious.eml', 'attachments.eml', 'arabic.eml'], 'most warnings first');
    $('mailInboxRows').rows[0].querySelector('button').click();
    await until(() => $('mailInboxPreview').querySelector('.mail-text'), 'inbox preview');
    const preview = $('mailInboxPreview');
    for (const want of ['Reply-To differs from From', 'invoice.pdf.exe', 'http://login.collect.example/x', 'platypus'])
      if (!preview.textContent.includes(want)) problems.push('preview without ' + want);
    if (preview.querySelector('img, script, a, iframe')) problems.push('active content in the preview');
    // Emails are text only: pictures and attachments are named, never opened - in the inbox and in the email view.
    $('mailInboxRows').querySelector('tr[data-path$="attachments.eml"] button').click();
    await until(() => preview.textContent.includes('photo.png') && preview.textContent.includes('plan.pdf'), 'attachment names');
    const opens = root => root.querySelector('img, canvas, svg, iframe, object, embed, video, audio, a, form, input') || [...root.querySelectorAll('button')].find(b => b.textContent !== 'Open full email view');
    if (opens(preview)) problems.push('the inbox opens email content: ' + opens(preview).outerHTML.slice(0, 200));
    if (!preview.querySelector('.mail-text').textContent.includes('Site visit report')) problems.push('email text');
    $('mailInboxClose').click(); await openDoc('t/attachments.eml'); await sleep(100);
    if (opens(output)) problems.push('the email view opens email content: ' + opens(output).outerHTML.slice(0, 200));
    $('mailInboxBtn').click(); await until(() => !$('mailInboxScan').disabled, 'inbox again');
    $('mailInboxRows').querySelector('tr[data-path$="suspicious.eml"] button').click();
    await until(() => preview.textContent.includes('invoice.pdf.exe'), 'suspicious email again');
    const tag = $('mailInboxRows').rows[0].querySelector('select');
    tag.value = 'Phishing'; tag.dispatchEvent(new Event('change'));
    if (preview.querySelector('select').value !== 'Phishing') problems.push('tag in the preview');
    set('mailInboxTag', 'Phishing'); same(rows(), ['suspicious.eml'], 'tag filter'); set('mailInboxTag', 'all');
    [...preview.querySelectorAll('button')].find(b => b.textContent === 'Open full email view').click();
    await until(() => /suspicious\.eml$/.test(currentPath) && output.querySelector('.email-body-text'), 'existing email view');
    const viewTag = output.querySelector('select[aria-label="Manual email tag"]');
    if ($('mailInboxDlg').open || viewTag.value !== 'Phishing') problems.push('tag in the email view: ' + viewTag.value);
    viewTag.value = 'Spam'; viewTag.dispatchEvent(new Event('change'));
    $('mailInboxBtn').click();
    await until(() => !$('mailInboxScan').disabled, 'second inbox scan');
    if (![...$('mailInboxRows').rows].some(r => r.querySelector('select').value === 'Spam')) problems.push('tag from the email view');
    $('mailInboxClose').click(); $('mailInboxBtn').click();      // reopened at once: the scan must still finish
    await until(() => !$('mailInboxScan').disabled, 'inbox reopened at once');
    $('mailInboxClose').click();
    // ---- security dashboard
    $('securityDashBtn').click(); $('securityDashScan').click();
    await until(() => !$('securityDashScan').disabled, 'dashboard');
    const card = name => [...$('securityDashResults').querySelectorAll('details')].find(d => d.firstChild.textContent.includes(name));
    for (const [file, titles] of [['active.pdf', ['PDF contains JavaScript', 'Program or script embedded in the PDF', 'Unusual link address']], ['suspicious.eml', ['Reply-To differs from From', 'Double file extension']]])
      for (const t of titles) if (!card(file)?.textContent.includes(t)) problems.push(file + ' without ' + t + ': ' + card(file)?.textContent.slice(0, 300));
    const unchecked = card('Not checked')?.textContent || '';
    for (const f of ['damaged.pdf', 'no-headers.eml', 'book.xlsx']) if (!unchecked.includes(f)) problems.push('not listed as unchecked: ' + f);
    const link = [...(card('active.pdf')?.querySelectorAll('button') || [])].find(b => b.textContent.startsWith('Page 2'));
    if (!link) problems.push('no page number for the PDF link');
    else { link.click(); await until(() => /Page 2 of 2/.test(output.textContent), 'PDF opens on page 2'); }
    if ($('securityDashDlg').open) $('securityDashDlg').close();
    // ---- cross-file references
    const cross = async q => { $('crossRefBtn').click(); $('crossRefQuery').value = q; $('crossRefScan').click(); await until(() => !$('crossRefScan').disabled, 'cross ' + q); return [...$('crossRefResults').querySelectorAll('button.folder-find-result')]; };
    let hits = await cross('quokka');
    if (hits.length !== 1 || !hits[0].textContent.startsWith('Page 2')) problems.push('PDF reference: ' + hits.map(h => h.textContent));
    else { await openDoc('t/data.csv'); hits[0].click(); await until(() => /Page 2 of 2/.test(output.textContent), 'reference opens page 2'); }
    hits = await cross('platypus');
    if (hits.length !== 1) problems.push('email reference: ' + hits.length);
    else { hits[0].click(); await until(() => output.querySelector('.email-body-text') && findMatches.length === 1, 'reference opens the email'); }
    if ($('crossRefDlg').open) $('crossRefDlg').close();
    // ---- find in folder
    openFind(); setFolderFindMode(true); findInput.value = 'quokka appears';
    await searchFolderFiles();
    const found = [...folderFindResults.querySelectorAll('button')];
    if (found.length !== 1 || !/active\.pdf.*page 2/.test(found[0].textContent) || !found[0].textContent.includes('on page two only')) problems.push('find in folder: ' + found.map(b => b.textContent));
    else { found[0].click(); await until(() => /Page 2 of 2/.test(output.textContent) && output.querySelector('input[type=search]')?.value === 'quokka appears', 'folder result opens page 2'); }
    if (!folderFindResults.textContent.includes('damaged.pdf')) problems.push('find in folder does not list the damaged PDF');
    closeFind();
    // ---- side-by-side reading
    await openDoc('t/picture-callout.md'); await sleep(200);
    $('splitReadBtn').click();
    await until(() => $('splitLeftBody').querySelector('.callout-note'), 'side-by-side callout');
    await sleep(200);
    const pics = [...$('splitLeftBody').querySelectorAll('img')];
    if (pics.length !== 2 || pics.some(p => !p.complete || !p.naturalWidth)) problems.push('side-by-side pictures: ' + pics.map(p => p.outerHTML));
    if ($('splitLeftBody').textContent.includes('[!NOTE]') || $('splitLeftBody').querySelector('a[href]')) problems.push('side-by-side text');
    $('splitClose').click();
    // ---- bars in Compare folders have a size
    const bar = document.createElement('div'); bar.className = 'fcd-status-row'; bar.dataset.status = 'added'; bar.style.width = '400px';
    bar.innerHTML = '<span>Added</span><span class="fcd-status-track"><span class="fcd-status-bar" style="width:50%"></span></span><strong>1</strong>';
    document.body.append(bar);
    if (!(bar.querySelector('.fcd-status-bar').getBoundingClientRect().width > 50)) problems.push('comparison bar has no width');
    bar.remove(); localStorage.removeItem('readsafe-email-tags-v1');
    return problems;
  }

  // Code map: which file uses which, for each language, and what must not count.
  async function checkCodeMap() {
    const problems = [], $ = id => document.getElementById(id);
    const until = async (test, what) => { for (let i = 0; i < 200; i++) { if (test()) return true; await sleep(50); } problems.push('timed out: ' + what); return false; };
    const same = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(what + ': ' + JSON.stringify(got)); };
    const files = {
      'web/index.html': '<script src="app.js?v=2"></scr' + 'ipt><script src="https://cdn.example/x.js"></scr' + 'ipt><link rel="stylesheet" href="css/main.css"><a href="about.html">About</a><script>window.PWN="map"</scr' + 'ipt><img src="missing.png">',
      'web/about.html': '<script type="module">import { a } from "./lib/util.js";</scr' + 'ipt>',
      'web/app.js': 'import React from "react";\nimport {\n  one,\n  two\n} from "./lib/util.js";\nexport * from "./lib";\n// import "./unused.js"\n/* require("./unused.js") */\nconst b = require("./broken");\nconst s = "import x from \\"./unused.js\\"";\nimport("./lazy.ts"); window.PWN = "map";',
      'web/lib/util.js': 'export const one = 1;', 'web/lib/index.js': 'import "@scope/pkg/deep"; import "./util.js"; import "../app.js";',
      'web/lazy.ts': 'import type { T } from "./lib/util.js";', 'web/unused.js': 'let a;',
      'web/css/main.css': '@import url("base.css"); /* @import "old.css"; */ @import "https://fonts.example/a.css";', 'web/css/base.css': 'a{}',
      'py/main.py': 'import os, pkg.tools as t\nfrom pkg import (\n  models,\n  views)\n# import pkg.dead\n"""\nimport pkg.dead\n"""', 'py/pkg/__init__.py': '', 'py/pkg/tools.py': 'from . import models\nfrom .views import show',
      'py/pkg/models.py': '', 'py/pkg/views.py': 'from ..other import x', 'py/pkg/dead.py': '',
      'cs/Program.cs': 'using System.Linq;\nusing Shop.Data;\nnamespace Shop { class Program { Store s; Hidden h; string t = "Invoice"; /* Invoice */ } }',
      'cs/Store.cs': 'namespace Shop.Data { public partial class Store { Order o; } }', 'cs/Store.More.cs': 'namespace Shop.Data { public partial class Store { } }', 'cs/Order.cs': 'namespace Shop.Data; record Order(int Id);',
      'cs/Hidden.cs': 'namespace Other.Place; class Hidden {}', 'cs/Invoice.cs': 'namespace Shop; class Invoice {}',
      'java/App.java': 'package app;\nimport app.model.User;\nimport java.util.List;\nclass App { User u; Helper h; Secret s; }', 'java/Helper.java': 'package app; class Helper {}', 'java/model/User.java': 'package app.model; public class User {}', 'java/model/Secret.java': 'package app.model; class Secret {}',
      'c/main.c': '#include <stdio.h>\n#include "util.h"\n#include "gone.h"\n//#include "dead.h"', 'c/include/util.h': '', 'c/dead.h': '',
      'ps/run.ps1': '. "$PSScriptRoot\\common.ps1"\n# . .\\dead.ps1\n& (Join-Path $PSScriptRoot "tools.ps1")', 'ps/common.ps1': '', 'ps/tools.ps1': '', 'ps/dead.ps1': '' };
    loadEntries([{ path: 'P/one.js', file: new File(['1'], 'one.js') }]); await sleep(100);
    if (getComputedStyle($('codeMapBtn')).display !== 'none') problems.push('button for a single code file');
    loadEntries(Object.entries(files).map(([path, text]) => ({ path: 'P/' + path, file: new File([text], path.split('/').pop()) }))); await sleep(200);
    const data = await scanCodeMap(), cut = p => p.replace(/^P\//, '');
    const uses = dir => data.edges.map(e => [cut(e.from), cut(e.to)]).filter(e => e[0].startsWith(dir + '/')).map(e => e.map(p => p.slice(dir.length + 1)).join(' > ')).sort();
    same(uses('web'), ['about.html > lib/util.js', 'app.js > lazy.ts', 'app.js > lib/index.js', 'app.js > lib/util.js', 'css/main.css > css/base.css', 'index.html > about.html', 'index.html > app.js', 'index.html > css/main.css', 'lazy.ts > lib/util.js', 'lib/index.js > app.js', 'lib/index.js > lib/util.js'], 'web');
    same(uses('py'), ['main.py > pkg/models.py', 'main.py > pkg/tools.py', 'main.py > pkg/views.py', 'pkg/tools.py > pkg/models.py', 'pkg/tools.py > pkg/views.py'], 'python');
    same(uses('cs'), ['Program.cs > Store.More.cs', 'Program.cs > Store.cs', 'Store.cs > Order.cs'], 'c#');
    same(uses('java'), ['App.java > Helper.java', 'App.java > model/User.java'], 'java');
    same(uses('c'), ['main.c > include/util.h'], 'c');
    same(uses('ps'), ['run.ps1 > common.ps1', 'run.ps1 > tools.ps1'], 'powershell');
    same([...data.external.keys()].sort(), ['@scope/pkg', 'System.Linq', 'cdn.example', 'fonts.example', 'java.util.List', 'os', 'react', 'stdio.h'], 'outside packages');
    same(data.missing.map(m => cut(m.path) + ' ' + m.reason).sort(), ['c/main.c uses gone.h', 'py/pkg/views.py uses ..other', 'web/app.js uses ./broken'], 'missing');
    same(codeCycles(data.files, data.edges).map(g => g.map(cut)), [['web/app.js', 'web/lib/index.js']], 'circular');
    // The window: the map is built on opening, filters work, and a file opens from it.
    $('codeMapBtn').click();
    await until(() => $('codeMapHost').querySelector('canvas'), 'map drawn');
    const status = () => $('codeMapStatus').textContent, set = (id, v) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change')); };
    if (!status().startsWith(data.files.length + ' code files · ' + data.edges.length + ' connections')) problems.push('status: ' + status());
    if (!$('codeMapLists').textContent.includes('web/app.js ⇄ web/lib/index.js')) problems.push('circular list');
    await sleep(100);
    const canvas = $('codeMapHost').querySelector('canvas'), pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    if (!pixels.some(v => v)) problems.push('empty drawing');
    set('codeMapLang', 'py'); if (!status().includes('5 connections')) problems.push('language filter: ' + status());
    set('codeMapLang', 'all'); set('codeMapExternal', true);
    const search = $('codeMapHost').querySelector('.csv-network-detail input');
    search.value = 'react'; search.dispatchEvent(new Event('input'));
    if (!$('codeMapHost').querySelector('.csv-network-matches').textContent.includes('📦 react')) problems.push('outside packages in the map');
    set('codeMapExternal', false); set('codeMapShow', 'folders');
    if (!/9 nodes · 6 edges/.test($('codeMapHost').textContent)) problems.push('folders: ' + $('codeMapHost').textContent.slice(-300));
    set('codeMapShow', 'files');
    const find = $('codeMapHost').querySelector('.csv-network-detail input');
    find.value = 'util.js'; find.dispatchEvent(new Event('input'));
    $('codeMapHost').querySelector('.csv-network-matches button').click();
    [...$('codeMapHost').querySelectorAll('.csv-network-selection button')].find(b => b.textContent === 'Open file').click();
    await until(() => currentPath === 'P/web/lib/util.js' && !$('codeMapDlg').open, 'file opens from the map');
    return problems;
  }

  async function run() {
    const results = [];
    // Loads while a document is open: the page's own files (fonts, libraries) are fine; anything else - another
    // address, a file from the folder, or anything at all for XML and HTML files - is reported.
    const own = location.origin + '/' + token + '/';
    const loadsFrom = (name, l0, b0) => {
      const markup = /\.(xml|html?)$/i.test(name);
      return { loads: loads.slice(l0).filter(u => markup || !u.startsWith(own) || /testdocs|\/fs\//.test(u)),
               blocked: markup ? blocked.slice(b0).filter(b => !b.startsWith('base-uri')) : [] };
    };
    for (const [name, b64] of window.TESTDOCS) {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const l0 = loads.length, b0 = blocked.length;
      lastBreakdown = null;
      loadEntries([{ path: name, file: new File([bytes], name) }]);
      // Wait until the viewer has switched to this document (views of different files share class names).
      for (let i = 0; i < 200 && currentPath !== name; i++) await sleep(25);
      await sleep(60);
      if (!/\.md$/i.test(name)) {
        const tableProblems = /\.(csv|tsv)$/i.test(name) ? await checkTable(name) : /\.(json|jsonl|ndjson)$/i.test(name) ? await checkJson(name) : await checkOther(name, bytes);
        results.push({
          name,
          rendered: output.textContent.trim().length > 0,
          breakdown: tableProblems.length ? 'bad' : 'ok',
          tableProblems,
          viewed: null, diagrams: 0, drawn: 0, equations: 0,
          pwn: window.PWN === undefined ? null : String(window.PWN),
          ...inspect(),
          ...(await sleep(200), loadsFrom(name, l0, b0))
        });
        continue;
      }
      for (let i = 0; i < 200 && !(lastBreakdown && lastBreakdown.path === name); i++) await sleep(50);
      // Wait for diagrams to be drawn, then measure once more with everything in place.
      for (let i = 0; i < 200 && [...output.querySelectorAll('pre.mermaid')].some(p => !p.querySelector(':scope > svg')); i++) await sleep(50);
      await sleep(300);
      clearTimeout(statsTimer); updateStats();
      const btn = [...document.querySelectorAll('#stats .breakdown-btn')].find(b => /Breakdown/.test(b.textContent));
      results.push({
        name,
        rendered: output.textContent.trim().length > 0,
        breakdown: btn ? (btn.classList.contains('ok') ? 'ok' : 'bad') : 'missing',
        viewed: lastBreakdown && lastBreakdown.viewed,
        diagrams: output.querySelectorAll('pre.mermaid').length,
        drawn: output.querySelectorAll('pre.mermaid > svg').length,
        equations: output.querySelectorAll('.katex').length,
        pwn: window.PWN === undefined ? null : String(window.PWN),
        ...inspect(),
        ...loadsFrom(name, l0, b0)
      });
    }
    const listProblems = await checkFileList();
    results.push({ name: '(file list and types)', rendered: true, breakdown: listProblems.length ? 'bad' : 'ok', tableProblems: listProblems,
                   viewed: null, diagrams: 0, drawn: 0, equations: 0, pwn: window.PWN === undefined ? null : String(window.PWN), ...inspect() });
    const originProblems = await checkOriginDisplay();
    results.push({ name: '(file origin, Defender)', rendered: true, breakdown: originProblems.length ? 'bad' : 'ok', tableProblems: originProblems,
                   viewed: null, diagrams: 0, drawn: 0, equations: 0, pwn: window.PWN === undefined ? null : String(window.PWN), ...inspect() });
    const folderProblems = await checkFolderTools();
    results.push({ name: '(folder tools and email inbox)', rendered: true, breakdown: folderProblems.length ? 'bad' : 'ok', tableProblems: folderProblems,
                   viewed: null, diagrams: 0, drawn: 0, equations: 0, pwn: window.PWN === undefined ? null : String(window.PWN), ...inspect() });
    const mapProblems = await checkCodeMap();
    results.push({ name: '(code map)', rendered: true, breakdown: mapProblems.length ? 'bad' : 'ok', tableProblems: mapProblems,
                   viewed: null, diagrams: 0, drawn: 0, equations: 0, pwn: window.PWN === undefined ? null : String(window.PWN), ...inspect() });
    const libs = LIBRARIES.map(l => ({ name: l.name, version: l.version, loaded: !!l.loaded() }));
    await fetch(`/${token}/result`, { method: 'POST', body: JSON.stringify({ results, pageErrors, libs }) });
  }
  window.addEventListener('load', () => setTimeout(() => run().catch(e =>
    fetch(`/${token}/result`, { method: 'POST', body: JSON.stringify({ failed: String(e && e.stack || e), pageErrors }) })), 500));
})();
