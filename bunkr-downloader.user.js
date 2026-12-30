// ==UserScript==
// @name         Bunkr Album Downloader (Custom)
// @namespace    https://bunkr-dl-custom
// @version      8.5
// @description  Resolves CDN links via API with auto-discovery for sign domain. Streams files straight to a chosen folder (verified, resumable, no overwrites); falls back to a dl.bunkr.cr tab on browsers without folder access.
// @author       Mudaczok (modified)
// @license      MIT
// @match        https://bunkr.cr/a/*
// @match        https://bunkr.si/a/*
// @match        https://bunkr.la/a/*
// @match        https://bunkr.ac/a/*
// @match        https://bunkr.fi/a/*
// @match        https://bunkr.black/a/*
// @match        https://bunkr.cat/a/*
// @match        https://bunkr.media/a/*
// @match        https://bunkr.pk/a/*
// @match        https://bunkr.red/a/*
// @match        https://bunkr.site/a/*
// @match        https://bunkr.to/a/*
// @match        https://bunkrr.su/a/*
// @match        https://dl.bunkr.cr/*
// @connect      *
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        unsafeWindow
// @run-at       document-end
// ==/UserScript==

(function () {
    'use strict';

    const K_JOB  = 'bkdl_job';
    const K_DONE = 'bkdl_done';
    const K_SKIP = 'bkdl_skip_downloaded';
    const K_LIST = 'bkdl_downloaded_slugs';
    const K_TAB  = 'bkdl_force_tab_mode';
    const K_SIGN = 'bkdl_sign_origin';

    const DEFAULT_SIGN_ORIGIN = 'https://sign-1sze5u7f.cdn.cr';

    const DELAY_DISK_MS   = 300;      // delay between files in folder mode
    const DELAY_TAB_MS    = 1500;     // delay between files in tab mode
    const API_TIMEOUT     = 20000;    // API requests
    const CONNECT_MS      = 300000;   // wait for first server response (5 min)
    const IDLE_MS         = 15000;    // single-stream mode: restart the stream if no data for 15 s
    const CHUNK_BYTES     = 16 * 1024 * 1024;  // chunk mode: 16 MB per request
    const CHUNK_IDLE_MS   = 15000;    // chunk mode: retry the chunk if no data for 15 s
    const MAX_RETRY       = 8;        // max consecutive failures with NO progress
    const AFTER_CLICK_MS  = 7000;     // tab mode: keep the tab open after the download starts
    const FILE_TIMEOUT_MS = 60000;    // tab mode: max wait for the worker signal
    const MAX_SCAN_TRIES  = 20;       // max attempts to scan files on album load

    // Language: English or Turkish
    const TR = /^tr/i.test(navigator.language || '');
    const T = (tr, en) => (TR ? tr : en);

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    /* =====================================================================
       WORKER (tab mode): dl.bunkr.cr tab. Triggers the CDN link from this
       origin so the browser sends Referer: https://dl.bunkr.cr/.
       ===================================================================== */
    if (location.hostname === 'dl.bunkr.cr') {
        if (location.hash !== '#bkdl') return;
        const job = GM_getValue(K_JOB, null);
        if (!job || !job.active || !job.url) return;

        const a = document.createElement('a');
        a.href = job.url;
        a.download = job.name || '';
        a.referrerPolicy = 'origin';
        a.rel = 'noopener';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();

        setTimeout(() => {
            GM_setValue(K_DONE, { id: job.id, ok: true, t: Date.now() });
            try { window.close(); } catch (_) {}
        }, AFTER_CLICK_MS);
        return;
    }

    /* =====================================================================
       MASTER: album page
       ===================================================================== */
    const state = {
        queue: [], done: 0, failed: 0, total: 0, skipped: 0,
        paused: false, aborted: false, running: false,
        currentTab: null, currentReq: null, runId: 0,
        mode: null,                 // 'disk' | 'tab'
        debug: false,
        forceTab: !!GM_getValue(K_TAB, false),
        skipDownloaded: !!GM_getValue(K_SKIP, false),
        downloadedSet: new Set((() => { try { const a = GM_getValue(K_LIST, []); return Array.isArray(a) ? a : []; } catch (_) { return []; } })()),
    };
    let dirHandle = null;
    let signOrigin = GM_getValue(K_SIGN, DEFAULT_SIGN_ORIGIN) || DEFAULT_SIGN_ORIGIN;
    const persist = () => { try { GM_setValue(K_LIST, [...state.downloadedSet]); } catch (_) {} };

    const css = `
    #bkdl-panel{position:fixed;bottom:22px;right:22px;z-index:99999;width:340px;background:#0d0d0d;
      border:1px solid #222;border-radius:14px;box-shadow:0 8px 40px rgba(0,0,0,.8);
      font-family:system-ui,sans-serif;color:#e0e0e0;overflow:hidden;}
    #bkdl-header{display:flex;justify-content:space-between;align-items:center;padding:12px 16px;
      border-bottom:1px solid #1a1a1a;cursor:pointer;user-select:none;font-size:13px;font-weight:700;color:#fff;}
    #bkdl-body{padding:13px 16px 15px;}
    #bkdl-info{font-size:12px;color:#999;margin-bottom:10px;line-height:1.6;}
    #bkdl-info b{color:#fff;}
    #bkdl-bar-wrap{background:#181818;border-radius:6px;height:6px;margin-bottom:11px;overflow:hidden;}
    #bkdl-bar{height:100%;width:0%;background:linear-gradient(90deg,#3b82f6,#8b5cf6);transition:width .3s;}
    #bkdl-status{font-size:11px;color:#777;margin-bottom:11px;min-height:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
    #bkdl-opts{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-size:11px;color:#999;}
    #bkdl-opts label{display:flex;gap:6px;align-items:center;cursor:pointer;}
    #bkdl-clear{font-size:10px;color:#555;cursor:pointer;text-decoration:underline;}
    #bkdl-tabrow,#bkdl-dbg{display:flex;gap:6px;align-items:center;font-size:11px;color:#666;margin-bottom:8px;cursor:pointer;}
    #bkdl-dbg{margin-bottom:11px;}
    #bkdl-btns{display:flex;gap:7px;}
    .bkdl-btn{flex:1;padding:9px 0;border:none;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;}
    .bkdl-btn:disabled{opacity:.35;cursor:not-allowed;}
    #bkdl-start{background:#3b82f6;color:#fff;}
    #bkdl-pause{background:#181818;color:#bbb;border:1px solid #2a2a2a;}
    #bkdl-stop{background:#181818;color:#f87171;border:1px solid #3a1010;}
    #bkdl-export{background:#181818;color:#a78bfa;border:1px solid #2d2257;flex:none;padding:9px 13px;}
    #bkdl-log{margin-top:10px;background:#060606;border:1px solid #181818;border-radius:8px;max-height:160px;
      overflow-y:auto;font-size:11px;font-family:monospace;padding:8px 10px;display:none;}
    #bkdl-log p{margin:2px 0;color:#555;} #bkdl-log p.ok{color:#4ade80;}
    #bkdl-log p.err{color:#f87171;} #bkdl-log p.inf{color:#60a5fa;}
    `;

    const $ = id => document.getElementById(id);

    function buildPanel() {
        const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
        const p = document.createElement('div');
        p.id = 'bkdl-panel';
        p.innerHTML = `
          <div id="bkdl-header"><span>⬇ Bunkr Album Downloader</span><span id="bkdl-tog">▾</span></div>
          <div id="bkdl-body">
            <div id="bkdl-info">Scanning files…</div>
            <div id="bkdl-bar-wrap"><div id="bkdl-bar"></div></div>
            <div id="bkdl-status">Ready</div>
            <div id="bkdl-opts">
              <label><input type="checkbox" id="bkdl-skip"> skip downloaded files</label>
              <span id="bkdl-clear">clear list</span>
            </div>
            <label id="bkdl-tabrow"><input type="checkbox" id="bkdl-tabchk"> ${T('sekme modu (klasör seçmeden)', 'tab mode (no folder picker)')}</label>
            <label id="bkdl-dbg"><input type="checkbox" id="bkdl-dbgchk"> debug log</label>
            <div id="bkdl-btns">
              <button class="bkdl-btn" id="bkdl-start">▶ Download All</button>
              <button class="bkdl-btn" id="bkdl-pause" disabled>⏸</button>
              <button class="bkdl-btn" id="bkdl-stop" disabled>✕</button>
              <button class="bkdl-btn" id="bkdl-export">🔗 URL</button>
            </div>
            <div id="bkdl-log"></div>
          </div>`;
        document.body.appendChild(p);

        let col = false;
        $('bkdl-header').onclick = () => {
            col = !col;
            $('bkdl-body').style.display = col ? 'none' : '';
            $('bkdl-tog').textContent = col ? '▸' : '▾';
        };
        $('bkdl-skip').checked = state.skipDownloaded;
        $('bkdl-skip').onchange = e => { state.skipDownloaded = e.target.checked; GM_setValue(K_SKIP, state.skipDownloaded); };
        $('bkdl-tabchk').checked = state.forceTab;
        $('bkdl-tabchk').onchange = e => {
            state.forceTab = e.target.checked; GM_setValue(K_TAB, state.forceTab);
            if (!state.running) state.mode = null;           // re-select the mode on the next start
        };
        $('bkdl-dbgchk').onchange = e => { state.debug = e.target.checked; };
        $('bkdl-clear').onclick = () => {
            if (!confirm(T(`${state.downloadedSet.size} kayıt silinsin mi?`, `Delete ${state.downloadedSet.size} saved entries?`))) return;
            state.downloadedSet = new Set(); persist(); setStatus(T('Liste temizlendi', 'List cleared'));
        };
        $('bkdl-start').onclick  = startDownload;
        $('bkdl-pause').onclick  = togglePause;
        $('bkdl-stop').onclick   = stopDownload;
        $('bkdl-export').onclick = exportLinks;
    }

    function log(msg, type = '') {
        if (type === 'dbg' && !state.debug) return;
        const el = $('bkdl-log');
        const p = document.createElement('p');
        if (type) p.className = type;
        p.textContent = msg;
        el.appendChild(p);
        el.scrollTop = el.scrollHeight;
    }
    function setStatus(t) { $('bkdl-status').textContent = t; }
    function updateUI() {
        const pct = state.total ? Math.round((state.done + state.failed + state.skipped) / state.total * 100) : 0;
        $('bkdl-info').innerHTML =
            `Total: <b>${state.total}</b> &nbsp;✓ <b>${state.done}</b> &nbsp;✗ <b style="color:#f87171">${state.failed}</b>` +
            (state.skipped ? ` &nbsp;⏭ <b style="color:#facc15">${state.skipped}</b>` : '');
        $('bkdl-bar').style.width = pct + '%';
    }

    function scanFiles() {
        const seen = new Set(), files = [];
        for (const a of document.querySelectorAll('a[href*="/f/"]')) {
            try {
                const url = new URL(a.href);
                if (!url.pathname.startsWith('/f/') || seen.has(url.pathname)) continue;
                seen.add(url.pathname);
                const slug = url.pathname.split('/').pop();
                let name = a.getAttribute('title') || '';
                if (!name) { const img = a.querySelector('img'); name = img ? (img.alt || '') : ''; }
                if (!name) { const sp = a.querySelector('p,span'); name = sp ? sp.textContent.trim() : ''; }
                files.push({ filePageURL: a.href, slug, name: name || slug });
            } catch (_) {}
        }
        return files;
    }

    /* ---------- API steps ---------- */
    function gmFetch(opts) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                timeout: API_TIMEOUT,
                ...opts,
                onload:    r  => resolve(r),
                onerror:   () => reject(new Error('Network error: ' + opts.url)),
                ontimeout: () => reject(new Error('Timeout: ' + opts.url)),
            });
        });
    }

    function findFileObj(obj, depth = 0) {
        if (depth > 12 || !obj || typeof obj !== 'object') return null;
        if (Array.isArray(obj)) {
            for (const v of obj) { const r = findFileObj(v, depth + 1); if (r) return r; }
            return null;
        }
        const hasNumId = obj.id && /^\d{5,12}$/.test(String(obj.id));
        const hasName  = obj.name || obj.filename || obj.original;
        if (hasNumId && hasName) return { id: String(obj.id), name: obj.name || obj.filename || obj.original };
        for (const v of Object.values(obj)) { const r = findFileObj(v, depth + 1); if (r) return r; }
        return null;
    }

    async function getNumericId(item) {
        const res  = await gmFetch({
            method: 'GET', url: item.filePageURL,
            headers: { 'User-Agent': navigator.userAgent, 'Referer': window.location.href },
        });
        const html = res.responseText;

        const ndm = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
        if (ndm) {
            try {
                const nd = JSON.parse(ndm[1]);
                const pp = nd?.props?.pageProps || {};
                for (const k of ['file', 'media', 'item', 'data', 'video', 'image']) {
                    if (pp[k]?.id) {
                        return { numId: String(pp[k].id), fname: pp[k].name || pp[k].filename || pp[k].original || item.name };
                    }
                }
                if (pp.id) return { numId: String(pp.id), fname: pp.name || item.name };
                const found = findFileObj(nd);
                if (found) return { numId: String(found.id), fname: found.name || item.name };
            } catch (e) { log(`  ND err: ${e.message}`, 'dbg'); }
        }

        const dlm = html.match(/dl\.bunkr\.cr\/file\/(\d+)/i);
        if (dlm) return { numId: dlm[1], fname: item.name };

        const ids = [...html.matchAll(/"id"\s*:\s*(\d{5,12})/g)];
        if (ids.length) return { numId: ids[ids.length - 1][1], fname: item.name };

        throw new Error(T('Sayısal ID bulunamadı', 'Numeric ID not found'));
    }

    async function callMainAPI(numId) {
        const res = await gmFetch({
            method: 'POST',
            url: 'https://dl.bunkr.cr/api/_001_v2',
            headers: {
                'Content-Type': 'application/json',
                'Origin': 'https://dl.bunkr.cr',
                'Referer': 'https://dl.bunkr.cr/',
                'User-Agent': navigator.userAgent,
            },
            data: JSON.stringify({ id: numId }),
        });
        log(`  API ${res.status}: ${res.responseText.slice(0, 120)}`, 'dbg');
        if (res.status < 200 || res.status >= 300) throw new Error(`API ${res.status}`);

        let json;
        try { json = JSON.parse(res.responseText); } catch (_) { throw new Error(T('API JSON hatası', 'API JSON error')); }
        if (!json?.mediafiles || !json?.path) throw new Error(T('API yanıtı eksik', 'Incomplete API response'));

        return { cdnBase: json.mediafiles.replace(/\/$/, ''), filePath: json.path, original: json.original || '' };
    }

    // Attempts to extract the current sign-*.cdn.cr origin from dl.bunkr.cr HTML or its JS bundles
    async function discoverSignOrigin(numId) {
        const headers = { 'Referer': 'https://dl.bunkr.cr/', 'User-Agent': navigator.userAgent };
        const extract = text => {
            const m = text.match(/https:\/\/[a-z0-9-]+\.cdn\.cr(?=\/sign)/i) ||
                      text.match(/https:\/\/sign-[a-z0-9-]+\.cdn\.cr/i);
            return m ? m[0].replace(/\/$/, '') : null;
        };

        try {
            const pageRes = await gmFetch({ method: 'GET', url: `https://dl.bunkr.cr/file/${numId}`, headers });
            const html = pageRes.responseText || '';
            let found = extract(html);
            if (found) return found;

            const scripts = [...html.matchAll(/<script[^>]+src=["']([^"']+\.js(?:\?[^"']*)?)["']/gi)]
                .map(m => m[1])
                .filter(s => s.startsWith('/') || s.includes('dl.bunkr.cr'));

            for (const src of scripts.slice(0, 10)) {
                const jsUrl = src.startsWith('http') ? src : `https://dl.bunkr.cr${src.startsWith('/') ? '' : '/'}${src}`;
                try {
                    const jsRes = await gmFetch({ method: 'GET', url: jsUrl, headers });
                    found = extract(jsRes.responseText || '');
                    if (found) return found;
                } catch (_) {}
            }
        } catch (e) {
            log(`  Sign discovery err: ${e.message}`, 'dbg');
        }
        return null;
    }

    async function getSignedToken(filePath, numId) {
        const reqSign = origin => gmFetch({
            method: 'GET',
            url: `${origin}/sign?path=${encodeURIComponent(filePath)}`,
            headers: { 'Origin': 'https://dl.bunkr.cr', 'Referer': 'https://dl.bunkr.cr/', 'User-Agent': navigator.userAgent },
        });

        let res = await reqSign(signOrigin);
        log(`  SIGN ${res.status} (${signOrigin}): ${res.responseText.slice(0, 120)}`, 'dbg');

        if ((res.status === 403 || res.status === 404) && numId) {
            log(`  ⟳ Sign ${res.status}, searching for new sign domain…`, 'inf');
            const freshOrigin = await discoverSignOrigin(numId);
            if (freshOrigin && freshOrigin !== signOrigin) {
                signOrigin = freshOrigin;
                try { GM_setValue(K_SIGN, signOrigin); } catch (_) {}
                log(`  ✓ New sign domain: ${signOrigin}`, 'ok');
                res = await reqSign(signOrigin);
                log(`  SIGN ${res.status} (${signOrigin}): ${res.responseText.slice(0, 120)}`, 'dbg');
            }
        }

        if (res.status < 200 || res.status >= 300) throw new Error(`Sign ${res.status}`);

        let json;
        try { json = JSON.parse(res.responseText); } catch (_) { throw new Error(T('Sign JSON hatası', 'Sign JSON error')); }
        if (!json?.token || !json?.ex) throw new Error(T('Sign yanıtı eksik', 'Incomplete sign response'));
        return { token: json.token, ex: json.ex };
    }

    async function resolveFile(item) {
        const { numId, fname } = await getNumericId(item);
        const { cdnBase, filePath, original } = await callMainAPI(numId);
        const { token, ex } = await getSignedToken(filePath, numId);
        const n = original || fname || item.name;
        return { cdnURL: `${cdnBase}${filePath}?n=${encodeURIComponent(n)}&token=${token}&ex=${ex}`, fname: n };
    }

    /* ---------- File name ---------- */
    function safeName(s, fallback) {
        let n = String(s || '')
            .normalize('NFC')
            .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')  // control / invisible characters
            .replace(/[\\/:*?"<>|]/g, '_')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/[. ]+$/, '');                                   // trailing dot/space is not allowed on Windows
        if (!n || n === '.' || n === '..') n = fallback || 'bunkr_file';
        if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) n = '_' + n;
        if (n.length > 150) {                                         // shorten while keeping the extension
            const m = /(\.[A-Za-z0-9]{1,8})$/.exec(n);
            const ext = m ? m[1] : '';
            n = n.slice(0, 150 - ext.length) + ext;
        }
        return n;
    }

    async function fileExists(dir, name) {
        try {
            await dir.getFileHandle(name, { create: false });
            return true;
        } catch (_) {
            return false;
        }
    }

    // Prevents overwriting existing files with the same name in the target folder
    async function createUniqueFileHandle(dir, baseName, slug) {
        const m = /^(.*?)(\.[A-Za-z0-9]{1,8})$/.exec(baseName);
        const stem = m ? m[1] : baseName;
        const ext  = m ? m[2] : '';

        let candidate = baseName;
        if (await fileExists(dir, candidate)) {
            const withSlug = slug ? safeName(`${stem}_${slug}${ext}`, baseName) : null;
            if (withSlug && !(await fileExists(dir, withSlug))) {
                candidate = withSlug;
            } else {
                for (let i = 1; i < 1000; i++) {
                    const numbered = safeName(`${stem} (${i})${ext}`, baseName);
                    if (!(await fileExists(dir, numbered))) {
                        candidate = numbered;
                        break;
                    }
                }
            }
            if (candidate !== baseName) {
                log(`  ${T('Dosya zaten var, yeni isim', 'File exists, saving as')}: ${candidate}`, 'inf');
            }
        }

        try {
            const fh = await dir.getFileHandle(candidate, { create: true });
            return { fh, name: candidate };
        } catch (_) {
            const alt = safeName((slug || 'bunkr_file') + ext, 'bunkr_file');
            log(`  ${T('İsim reddedildi, yeni isim', 'Name rejected, using')}: ${alt}`, 'inf');
            const fh = await dir.getFileHandle(alt, { create: true });
            return { fh, name: alt };
        }
    }

    /* =====================================================================
       MODE 1 — FOLDER: write the stream straight to disk, verify the size,
       and resume with Range after a drop or stall.
       ===================================================================== */
    function getPicker() {
        try { if (typeof window.showDirectoryPicker === 'function') return window.showDirectoryPicker.bind(window); } catch (_) {}
        try { if (typeof unsafeWindow !== 'undefined' && typeof unsafeWindow.showDirectoryPicker === 'function') return unsafeWindow.showDirectoryPicker.bind(unsafeWindow); } catch (_) {}
        return null;
    }

    const mb = n => (n / 1048576).toFixed(1);

    // Response headers are not readable in stream mode (status=0, empty headers) →
    // get the file size and Range support up front with a separate request.
    async function probeSize(url) {
        const base = { 'Referer': 'https://dl.bunkr.cr/', 'Origin': 'https://dl.bunkr.cr', 'User-Agent': navigator.userAgent };
        try {
            const r = await gmFetch({ method: 'HEAD', url, headers: base });
            const h = r.responseHeaders || '';
            const cl = /content-length:\s*(\d+)/i.exec(h);
            if (r.status >= 200 && r.status < 300 && cl && +cl[1] > 0) {
                return { total: +cl[1], ranges: /accept-ranges:\s*bytes/i.test(h) ? true : null };
            }
        } catch (_) {}
        try {
            const r = await gmFetch({ method: 'GET', url, headers: { ...base, Range: 'bytes=0-0' }, responseType: 'arraybuffer', timeout: 15000 });
            const cr = /content-range:\s*bytes\s+\d+-\d+\/(\d+)/i.exec(r.responseHeaders || '');
            if (r.status === 206 && cr) return { total: +cr[1], ranges: true };
        } catch (_) {}
        return { total: 0, ranges: null };
    }

    async function resetFile(w, ctx) {
        await w.write({ type: 'seek', position: 0 });
        await w.truncate(0);
        ctx.written = 0;
    }

    // One HTTP attempt: writes to disk starting at ctx.written.
    function streamInto(url, w, ctx, name) {
        return new Promise((resolve, reject) => {
            let timer = null, settled = false;
            const fail = e => {
                if (settled) return;
                settled = true; clearTimeout(timer); ctx.dead = true;
                try { ctx.req && ctx.req.abort(); } catch (_) {}
                reject(e);
            };
            const ok = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); };
            const arm = (ms, msg) => { clearTimeout(timer); timer = setTimeout(() => fail(new Error(msg)), ms); };
            const idleMsg = T('Veri akışı durdu (timeout)', 'Data stream stalled (timeout)');

            arm(CONNECT_MS, T('Sunucu yanıt vermedi (timeout)', 'Server did not respond (timeout)'));

            const offset = ctx.written;
            const headers = {
                'Referer': 'https://dl.bunkr.cr/',
                'Origin':  'https://dl.bunkr.cr',
                'User-Agent': navigator.userAgent,
            };
            if (offset > 0) headers['Range'] = `bytes=${offset}-`;

            ctx.req = GM_xmlhttpRequest({
                method: 'GET', url, headers,
                responseType: 'stream', fetch: true,
                onreadystatechange: r => {                       // opportunistically read the status if available
                    if (r && r.readyState >= 2 && r.status) ctx.status = r.status;
                },
                onloadstart: async r => {
                    ctx.busy = true;
                    try {
                        const st = r.status || ctx.status || 0;
                        if (st && (st < 200 || st >= 300)) {
                            const he = new Error('HTTP ' + st);
                            he.fatal = (st === 404 || st === 410);
                            throw he;
                        }
                        log(`  GET status=${st || '?'} from=${offset} total=${ctx.total || '?'}`, 'dbg');

                        if (!r.response || typeof r.response.getReader !== 'function') {
                            const e = new Error('stream unsupported'); e.code = 'NOSTREAM'; throw e;
                        }
                        const reader = r.response.getReader();
                        arm(IDLE_MS, idleMsg);

                        for (;;) {
                            if (ctx.total && ctx.written >= ctx.total) break;          // size reached → don't wait for the stream to close
                            while (state.paused && !ctx.dead && !state.aborted) { arm(IDLE_MS, idleMsg); await sleep(300); }   // pause
                            if (ctx.dead || state.aborted) throw new Error(T('İptal edildi', 'Cancelled'));
                            const { done, value } = await reader.read();
                            if (done) break;
                            if (ctx.dead || state.aborted) throw new Error(T('İptal edildi', 'Cancelled'));
                            arm(IDLE_MS, idleMsg);
                            await w.write(value);
                            ctx.written += value.length;
                            const pctTxt = ctx.total ? ` ${Math.round(ctx.written / ctx.total * 100)}% (${mb(ctx.written)}/${mb(ctx.total)} MB)` : ` ${mb(ctx.written)} MB`;
                            if (!state.paused) setStatus(`↓ ${name}${pctTxt}`);
                        }
                        try { reader.cancel(); } catch (_) {}
                        ok();
                        try { ctx.req && ctx.req.abort(); } catch (_) {}               // release the connection
                    } catch (e) {
                        fail(e);
                    } finally {
                        ctx.busy = false;
                    }
                },
                onerror:   () => fail(new Error('Network error')),
                ontimeout: () => fail(new Error('Timeout')),
                onabort:   () => fail(new Error(T('İptal edildi', 'Cancelled'))),
            });
            state.currentReq = ctx.req;
        });
    }

    // Chunk mode: download the file with 16 MB Range requests. No long-lived
    // single stream; a stalled chunk is retried on its own. No stream support needed.
    function fetchRange(url, start, end, onProg) {
        return new Promise((resolve, reject) => {
            const want = end - start + 1;
            let timer = null, settled = false, req = null;
            const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
            const arm = () => {
                clearTimeout(timer);
                timer = setTimeout(() => {
                    try { req && req.abort(); } catch (_) {}
                    finish(reject, new Error(T('Veri akışı durdu (timeout)', 'Data stream stalled (timeout)')));
                }, CHUNK_IDLE_MS);
            };
            arm();
            req = GM_xmlhttpRequest({
                method: 'GET', url, responseType: 'arraybuffer',
                headers: {
                    'Referer': 'https://dl.bunkr.cr/',
                    'Origin':  'https://dl.bunkr.cr',
                    'User-Agent': navigator.userAgent,
                    'Range': `bytes=${start}-${end}`,
                },
                onprogress: e => { arm(); if (onProg && e && e.loaded) onProg(e.loaded); },
                onload: r => {
                    // Some servers answer 200 (not 206) when the range covers the whole file; accept that if the body is exactly what we asked for
                    const wholeFileOk = (r.status === 200 && start === 0 && r.response && r.response.byteLength === want);
                    if (r.status !== 206 && !wholeFileOk) {
                        const he = new Error('HTTP ' + r.status);
                        he.noRange = (r.status === 200);                       // server ignored Range
                        he.fatal   = (r.status === 404 || r.status === 410);
                        return finish(reject, he);
                    }
                    const buf = r.response;
                    if (!buf || buf.byteLength !== want) {
                        return finish(reject, new Error(T(`Parça boyutu hatalı ${buf ? buf.byteLength : 0}/${want}`, `Bad chunk size ${buf ? buf.byteLength : 0}/${want}`)));
                    }
                    finish(resolve, buf);
                },
                onerror:   () => finish(reject, new Error('Network error')),
                ontimeout: () => finish(reject, new Error('Timeout')),
                onabort:   () => finish(reject, new Error(T('İptal edildi', 'Cancelled'))),
            });
            state.currentReq = req;
        });
    }

    async function downloadChunked(item, w, ctx, name) {
        const t0 = Date.now(), base = ctx.written;
        while (ctx.written < ctx.total) {
            if (state.aborted) throw new Error(T('İptal edildi', 'Cancelled'));
            while (state.paused && !state.aborted) await sleep(300);          // pause: wait between chunks
            if (state.aborted) throw new Error(T('İptal edildi', 'Cancelled'));
            const start = ctx.written;
            const end   = Math.min(start + CHUNK_BYTES, ctx.total) - 1;
            let buf = null;

            for (let attempt = 0; ; attempt++) {
                try {
                    buf = await fetchRange(ctx.url, start, end, loaded => {
                        const cur = start + loaded;
                        const sp  = (cur - base) / Math.max(1, (Date.now() - t0) / 1000) / 1048576;
                        if (!state.paused) setStatus(`↓ ${name} ${Math.round(cur / ctx.total * 100)}% (${mb(cur)}/${mb(ctx.total)} MB) ${sp.toFixed(1)} MB/s`);
                    });
                    break;
                } catch (e) {
                    if (e.noRange || e.fatal || state.aborted || attempt >= MAX_RETRY) throw e;
                    log(`  ⟳ ${T('Parça yeniden deneniyor', 'Retrying chunk')} ${attempt + 1}/${MAX_RETRY} @${mb(start)} MB — ${e.message}`, 'inf');
                    await sleep(Math.min(500 * (attempt + 1), 5000));
                    if (state.aborted) throw e;
                    if (attempt >= 1 || /HTTP 40[13]/.test(e.message)) {                // first retry reuses the same link, later ones refresh the token
                        try { ctx.url = (await resolveFile(item)).cdnURL; } catch (_) {}
                    }
                }
            }
            await w.write({ type: 'write', position: start, data: buf });
            ctx.written = end + 1;
            log(`  chunk ${mb(start)}–${mb(end + 1)} MB ok`, 'dbg');
        }
    }

    async function downloadToDisk(item, firstUrl, fname) {
        const baseName = safeName(fname, item.slug);
        const { fh, name } = await createUniqueFileHandle(dirHandle, baseName, item.slug);
        const w = await fh.createWritable();
        const ctx = { written: 0, total: 0, ranges: null, dead: false, req: null, busy: false, status: 0 };
        let url = firstUrl;

        try {
            const probe = await probeSize(url);
            ctx.total = probe.total; ctx.ranges = probe.ranges;
            log(`  ${T('boyut', 'size')}: ${ctx.total ? mb(ctx.total) + ' MB' : '?'}  range: ${ctx.ranges === null ? '?' : ctx.ranges}`, 'inf');

            // Chunk mode first (size known and Range supported)
            if (ctx.total && ctx.ranges !== false) {
                ctx.url = url;
                try {
                    await downloadChunked(item, w, ctx, name);
                } catch (e) {
                    if (!e.noRange) throw e;
                    await resetFile(w, ctx);
                    ctx.ranges = false;
                    log('  ' + T('Sunucu Range desteklemiyor, tek akış moduna geçildi', 'Server ignored Range, falling back to single stream'), 'inf');
                }
                url = ctx.url || url;
            }

            let fails = 0, lastW = ctx.written;
            for (let attempt = 0; ; attempt++) {
                ctx.dead = false;

                // Safe-resume rule: resume only if the size is known and Range wasn't rejected, otherwise restart from 0
                if (ctx.written > 0 && !(ctx.total && ctx.ranges !== false)) {
                    await resetFile(w, ctx);
                    log('  ' + T('Güvenli devam edilemiyor, dosya baştan başlıyor', 'Cannot resume safely, restarting file'), 'inf');
                }
                if (ctx.total && ctx.written === ctx.total) break;               // already complete

                try {
                    await streamInto(url, w, ctx, name);
                    if (ctx.total && ctx.written !== ctx.total) {
                        if (ctx.written > ctx.total) {                            // server ignored Range and resent from the start
                            await resetFile(w, ctx);
                            ctx.ranges = false;
                        }
                        throw new Error(T(`Eksik veri ${ctx.written}/${ctx.total}`, `Incomplete data ${ctx.written}/${ctx.total}`));
                    }
                    break;
                } catch (e) {
                    ctx.req = null;
                    if (ctx.written > lastW) { fails = 0; lastW = ctx.written; }       // reset the failure counter if progress was made
                    fails++;
                    if (e.code === 'NOSTREAM' || e.fatal || state.aborted || fails > MAX_RETRY) throw e;

                    log(`  ⟳ ${T('Yeniden deneme', 'Retry')} ${fails}/${MAX_RETRY} — ${e.message} (${mb(ctx.written)} MB)`, 'inf');
                    const lim = Date.now() + 5000;                         // let the old read loop finish
                    while (ctx.busy && Date.now() < lim) await sleep(100);
                    await sleep(Math.min(500 * fails, 5000));
                    if (state.aborted) throw e;
                    if (fails >= 2 || /HTTP 40[13]/.test(e.message)) {             // first retry reuses the same link, later ones refresh the token
                        try { url = (await resolveFile(item)).cdnURL; } catch (_) {}
                    }
                }
            }

            await w.close();
            const size = (await fh.getFile()).size;                        // actual size on disk
            if (ctx.total && size !== ctx.total) throw new Error(T(`Eksik dosya: ${size}/${ctx.total}`, `Incomplete file: ${size}/${ctx.total}`));
            if (!size) throw new Error(T('Boş dosya', 'Empty file'));
            return size;
        } catch (e) {
            ctx.dead = true;
            try { ctx.req && ctx.req.abort(); } catch (_) {}
            try { await w.abort(); } catch (_) {}
            try { await dirHandle.removeEntry(name); } catch (_) {}
            throw e;
        } finally {
            state.currentReq = null;
        }
    }

    /* =====================================================================
       MODE 2 — TAB: the browser's own downloader, triggered from a dl.bunkr.cr tab
       (for browsers without folder access; no verification)
       ===================================================================== */
    function waitDone(id) {
        return new Promise(resolve => {
            let finished = false, listener, poll, to;
            const end = r => {
                if (finished) return;
                finished = true;
                try { GM_removeValueChangeListener(listener); } catch (_) {}
                clearInterval(poll); clearTimeout(to);
                resolve(r);
            };
            const check = v => { if (v && v.id === id) end(v); };
            try { listener = GM_addValueChangeListener(K_DONE, (_n, _o, v) => check(v)); } catch (_) {}
            poll = setInterval(() => { if (state.aborted) return end({ ok: false, msg: 'cancelled' }); check(GM_getValue(K_DONE, null)); }, 700);
            to = setTimeout(() => end({ ok: false, msg: T('worker sinyali gelmedi (timeout)', 'worker signal not received (timeout)') }), FILE_TIMEOUT_MS);
        });
    }

    async function downloadViaWorker(cdnURL, fname, slug) {
        const id = Date.now() + '_' + Math.random().toString(36).slice(2);
        GM_setValue(K_DONE, null);
        GM_setValue(K_JOB, { id, active: true, url: cdnURL, name: safeName(fname, slug), t: Date.now() });

        // robots.txt is only used as "some page on the dl.bunkr.cr origin"
        state.currentTab = GM_openInTab('https://dl.bunkr.cr/robots.txt#bkdl', { active: false, insert: true, setParent: true });

        const res = await waitDone(id);
        GM_setValue(K_JOB, { id, active: false, t: Date.now() });
        try { state.currentTab && state.currentTab.close(); } catch (_) {}
        state.currentTab = null;

        if (!res.ok) throw new Error(res.msg || T('indirme başlatılamadı', 'could not start download'));
    }

    /* ---------- Queue ---------- */
    async function downloadFile(item, cdnURL, fname) {
        if (state.mode === 'disk') {
            try {
                return await downloadToDisk(item, cdnURL, fname);
            } catch (e) {
                if (e.code !== 'NOSTREAM') throw e;
                state.mode = 'tab';
                log(T('⚠ Bu userscript yöneticisi akış okumayı desteklemiyor, sekme moduna geçildi',
                      '⚠ This userscript manager has no stream support, switching to tab mode'), 'err');
            }
        }
        await downloadViaWorker(cdnURL, fname, item.slug);
        return null;
    }

    async function processQueue(myId) {
        while (state.queue.length > 0 && !state.aborted && myId === state.runId) {
            if (state.paused) { await sleep(400); continue; }

            const item = state.queue.shift();
            try {
                setStatus(`⟳ ${item.name}`);
                log(`→ ${item.name}`, 'inf');
                const { cdnURL, fname } = await resolveFile(item);
                if (state.aborted) break;
                log(`  ↓ ${fname}`, 'inf');
                const size = await downloadFile(item, cdnURL, fname);
                if (myId !== state.runId) break;
                state.downloadedSet.add(item.slug); persist();
                state.done++;
                log(size
                    ? `✓ ${fname} (${mb(size)} MB, ${T('doğrulandı', 'verified')})`
                    : `✓ ${fname} (${T('tarayıcıya gönderildi', 'sent to browser')})`, 'ok');
            } catch (e) {
                if (state.aborted || myId !== state.runId) break;
                state.failed++;
                log(`✗ ${item.name} — ${e.message}`, 'err');
            } finally {
                updateUI();
            }

            if (state.queue.length > 0 && !state.aborted) await sleep(state.mode === 'disk' ? DELAY_DISK_MS : DELAY_TAB_MS);
        }

        if (myId !== state.runId) return;                      // forcibly stopped old loop, don't touch the UI
        state.running = false;
        GM_setValue(K_JOB, null);
        if (!state.aborted) {
            setStatus(`✅ Done — ${state.done} ok, ${state.failed} failed` + (state.skipped ? `, ${state.skipped} skipped` : ''));
            $('bkdl-bar').style.background = '#4ade80';
        }
        $('bkdl-start').disabled = false;
        $('bkdl-pause').disabled = true;
        $('bkdl-stop').disabled  = true;
    }

    // Picks the working mode: folder (if available) or tab. Returns false to cancel the start.
    async function chooseMode() {
        if (state.mode === 'disk' && dirHandle) return true;
        if (state.mode === 'tab') return true;

        if (state.forceTab) { state.mode = 'tab'; log(T('Mod: sekme (elle seçildi)', 'Mode: tab (manual)'), 'inf'); return true; }

        const picker = getPicker();
        if (!picker) {
            state.mode = 'tab';
            log(T('Bu tarayıcı klasör yazmayı desteklemiyor (Firefox/Safari vb.) — sekme moduyla devam ediliyor',
                  'This browser has no folder-write support (Firefox/Safari etc.) — continuing in tab mode'), 'inf');
            return true;
        }
        try {
            dirHandle = await picker({ mode: 'readwrite' });
            state.mode = 'disk';
            log(T('Mod: klasör (doğrulamalı)', 'Mode: folder (verified)'), 'inf');
            return true;
        } catch (e) {
            if (e && e.name === 'AbortError') {                    // user closed the picker
                setStatus(T('Klasör seçilmedi — tekrar dene veya "sekme modu"nu işaretle', 'No folder selected — try again or tick "tab mode"'));
                return false;
            }
            state.mode = 'tab';                                    // permission/security error → fallback mode
            log(T(`Klasör izni alınamadı (${e && e.name}) — sekme moduyla devam ediliyor. İpucu: Downloads/Masaüstü kökü yerine alt klasör seç.`,
                  `Folder access failed (${e && e.name}) — continuing in tab mode. Tip: pick a sub-folder, not Downloads/Desktop itself.`), 'err');
            return true;
        }
    }

    async function startDownload() {
        if (state.running) return;

        const all = scanFiles();
        if (!all.length) { setStatus('⚠ No files found!'); return; }

        $('bkdl-log').style.display = 'block';
        $('bkdl-log').innerHTML = '';

        if (!(await chooseMode())) return;

        let files = all, skipped = 0;
        if (state.skipDownloaded) {
            files = all.filter(f => !state.downloadedSet.has(f.slug));
            skipped = all.length - files.length;
        }

        Object.assign(state, {
            queue: [...files], total: all.length, done: 0, failed: 0,
            skipped, paused: false, aborted: false,
        });

        if (!files.length) { setStatus(T('Tüm dosyalar zaten indirilmiş ✓', 'All files already downloaded ✓')); updateUI(); return; }

        state.running = true;
        $('bkdl-bar').style.background = 'linear-gradient(90deg,#3b82f6,#8b5cf6)';
        $('bkdl-start').disabled = true;
        $('bkdl-pause').disabled = false;
        $('bkdl-stop').disabled  = false;
        updateUI();
        log(`${files.length} files queued` + (skipped ? ` (${skipped} ${T('atlandı', 'skipped')})` : ''), 'inf');
        $('bkdl-pause').textContent = '⏸';
        processQueue(++state.runId);
    }

    function togglePause() {
        state.paused = !state.paused;
        $('bkdl-pause').textContent = state.paused ? '▶' : '⏸';
        setStatus(state.paused ? '⏸ Paused' : '▶ Resuming…');
    }

    function stopDownload() {
        state.aborted = true; state.queue = [];
        GM_setValue(K_JOB, null);
        try { state.currentReq && state.currentReq.abort(); } catch (_) {}
        try { state.currentTab && state.currentTab.close(); } catch (_) {}
        state.paused = false;
        $('bkdl-pause').textContent = '⏸';
        setStatus('✕ Cancelled');
        $('bkdl-pause').disabled = true;
        $('bkdl-stop').disabled  = true;
        // Start re-enables when the loop ends on its own; force-release if it hasn't within 8 s
        const id = state.runId;
        setTimeout(() => {
            if (state.running && state.aborted && state.runId === id) {
                state.runId++;
                state.running = false;
                $('bkdl-start').disabled = false;
            }
        }, 8000);
    }

    function exportLinks() {
        const files = scanFiles();
        if (!files.length) { alert('No files found!'); return; }
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([files.map(f => f.filePageURL).join('\n')], { type: 'text/plain' }));
        a.download = 'bunkr-links.txt';
        a.click();
        URL.revokeObjectURL(a.href);
    }

    function init() {
        buildPanel();
        let tries = 0;
        const scan = () => {
            const files = scanFiles();
            if (files.length) {
                const already = state.skipDownloaded ? files.filter(f => state.downloadedSet.has(f.slug)).length : 0;
                $('bkdl-info').innerHTML = `<b>${files.length}</b> files ready` +
                    (already ? ` &nbsp;(<span style="color:#facc15">${already} ${T('zaten indirilmiş', 'already downloaded')}</span>)` : '');
            } else if (++tries < MAX_SCAN_TRIES) {
                $('bkdl-info').textContent = 'Loading…';
                setTimeout(scan, 1500);
            } else {
                $('bkdl-info').textContent = 'No files found';
            }
        };
        setTimeout(scan, 1000);
    }

    init();
})();
