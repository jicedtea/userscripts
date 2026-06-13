// ==UserScript==
// @name         YouTube Playlist Sort by Name
// @namespace    https://github.com/tea/yt-playlist-sort
// @version      1.0.0
// @description  Thêm nút sắp xếp video trong playlist của bạn theo tên (A→Z / Z→A)
// @match        https://www.youtube.com/playlist*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    // Với @grant none, script chạy trong page context nên truy cập trực tiếp ytcfg của trang.
    const w = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
    const ORIGIN = 'https://www.youtube.com';

    // ---------- Tiện ích xác thực (giống cách YouTube tự gọi API nội bộ) ----------

    function getCookie(name) {
        const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
        return m ? m[1] : null;
    }

    async function sha1Hex(str) {
        const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(str));
        return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
    }

    // YouTube xác thực ghi bằng header SAPISIDHASH = "<ts>_<sha1(ts SAPISID origin)>"
    async function authHeader() {
        const sapisid = getCookie('SAPISID') || getCookie('__Secure-3PAPISID');
        const ts = Math.floor(Date.now() / 1000);
        const hash = await sha1Hex(`${ts} ${sapisid} ${ORIGIN}`);
        return `SAPISIDHASH ${ts}_${hash}`;
    }

    function ytcfg(key) {
        return (w.ytcfg && typeof w.ytcfg.get === 'function') ? w.ytcfg.get(key) : undefined;
    }

    async function innertube(endpoint, body) {
        const apiKey = ytcfg('INNERTUBE_API_KEY');
        const context = ytcfg('INNERTUBE_CONTEXT');
        if (!apiKey || !context) throw new Error('Không đọc được cấu hình YouTube (ytcfg).');

        const url = `${ORIGIN}/youtubei/v1/${endpoint}?key=${apiKey}&prettyPrint=false`;
        const res = await fetch(url, {
            method: 'POST',
            credentials: 'include',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': await authHeader(),
                'X-Origin': ORIGIN,
                'X-Goog-AuthUser': '0',
            },
            body: JSON.stringify({ context, ...body }),
        });
        if (!res.ok) throw new Error(`${endpoint}: HTTP ${res.status}`);
        return res.json();
    }

    // ---------- Lấy toàn bộ video trong playlist (duyệt đệ quy + phân trang) ----------

    function collectVideos(obj, out) {
        if (!obj || typeof obj !== 'object') return;
        if (obj.playlistVideoRenderer) {
            const r = obj.playlistVideoRenderer;
            // setVideoId là ID riêng của video TRONG playlist (khác videoId), bắt buộc để di chuyển.
            if (r.setVideoId && r.videoId) {
                const t = r.title || {};
                const title = t.simpleText
                    || (t.runs ? t.runs.map(x => x.text).join('') : '')
                    || '';
                out.push({ videoId: r.videoId, setVideoId: r.setVideoId, title });
            }
        }
        for (const k in obj) collectVideos(obj[k], out);
    }

    function findContinuation(obj) {
        if (!obj || typeof obj !== 'object') return null;
        if (obj.continuationItemRenderer) {
            const tok = obj.continuationItemRenderer
                ?.continuationEndpoint?.continuationCommand?.token;
            if (tok) return tok;
        }
        for (const k in obj) {
            const r = findContinuation(obj[k]);
            if (r) return r;
        }
        return null;
    }

    async function fetchAllItems(playlistId) {
        const items = [];
        let resp = await innertube('browse', { browseId: 'VL' + playlistId });
        while (true) {
            collectVideos(resp, items);
            const token = findContinuation(resp);
            if (!token) break;
            resp = await innertube('browse', { continuation: token });
        }
        // Khử trùng lặp theo setVideoId, giữ nguyên thứ tự gặp đầu tiên
        const seen = new Set();
        return items.filter(it => (seen.has(it.setVideoId) ? false : seen.add(it.setVideoId)));
    }

    // ---------- Sắp xếp ----------

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    async function sortPlaylist(reverse) {
        const playlistId = new URLSearchParams(location.search).get('list');
        if (!playlistId) return;

        try {
            setBusy(true);
            setStatus('Đang tải danh sách video…');
            const items = await fetchAllItems(playlistId);
            if (!items.length) {
                setBusy(false);
                setStatus('Không tìm thấy video, hoặc đây không phải playlist bạn sở hữu.');
                return;
            }

            const sorted = [...items].sort((a, b) =>
                a.title.localeCompare(b.title, 'vi', { numeric: true, sensitivity: 'base' })
            );
            if (reverse) sorted.reverse();

            const ok = confirm(
                `Tìm thấy ${items.length} video.\n` +
                `Sắp xếp lại theo tên ${reverse ? '(Z → A)' : '(A → Z)'}?`
            );
            if (!ok) { setBusy(false); setStatus(''); return; }

            // Mỗi action: đặt video i ngay SAU video i-1 (theo thứ tự đã sort).
            // Chỉ cần n-1 lệnh: video đầu tự động về đầu danh sách.
            const actions = [];
            for (let i = 1; i < sorted.length; i++) {
                actions.push({
                    action: 'ACTION_MOVE_VIDEO_AFTER',
                    setVideoId: sorted[i].setVideoId,
                    movedSetVideoIdPredecessor: sorted[i - 1].setVideoId,
                });
            }

            const BATCH = 50;
            for (let i = 0; i < actions.length; i += BATCH) {
                const batch = actions.slice(i, i + BATCH);
                await innertube('browse/edit_playlist', { playlistId, actions: batch });
                setStatus(`Đang sắp xếp… ${Math.min(i + BATCH, actions.length)}/${actions.length}`);
                await sleep(300);
            }

            setStatus('Xong! Đang tải lại trang…');
            setTimeout(() => location.reload(), 1500);
        } catch (e) {
            console.error('[YT Playlist Sort]', e);
            setBusy(false);
            setStatus('Lỗi: ' + e.message + ' (xem Console để biết chi tiết).');
        }
    }

    // ---------- Giao diện ----------

    const buttons = [];
    let statusEl = null, textEl = null, spinnerEl = null;

    function setStatus(text) {
        if (!statusEl) return;
        textEl.textContent = text;
        // Rỗng và không quay -> ẩn hẳn để không chừa khoảng trống dưới 2 nút
        const visible = !!text || spinnerEl.style.display !== 'none';
        statusEl.style.display = visible ? 'flex' : 'none';
    }

    // Đang chạy: hiện spinner và khóa mờ 2 nút
    function setBusy(busy) {
        if (spinnerEl) spinnerEl.style.display = busy ? 'inline-block' : 'none';
        buttons.forEach(b => {
            b.disabled = busy;
            b.style.opacity = busy ? '0.5' : '1';
            b.style.cursor = busy ? 'default' : 'pointer';
        });
        if (statusEl && busy) statusEl.style.display = 'flex';
    }

    function makeButton(label, onClick) {
        const b = document.createElement('button');
        b.textContent = label;
        b.style.cssText =
            'cursor:pointer;border:none;border-radius:18px;padding:8px 14px;' +
            'font:500 13px Roboto,Arial,sans-serif;background:#065fd4;color:#fff;';
        b.addEventListener('click', () => {
            if (b.disabled) return;
            b.blur();
            onClick();
        });
        buttons.push(b);
        return b;
    }

    function injectPanel() {
        if (document.getElementById('yt-sort-panel')) return;
        if (!new URLSearchParams(location.search).get('list')) return;

        // CSS cho spinner (chèn một lần)
        if (!document.getElementById('yt-sort-style')) {
            const st = document.createElement('style');
            st.id = 'yt-sort-style';
            st.textContent =
                '@keyframes yt-sort-spin{to{transform:rotate(360deg)}}' +
                '.yt-sort-spinner{width:14px;height:14px;border-radius:50%;' +
                'border:2px solid rgba(128,128,128,.35);border-top-color:#065fd4;' +
                'animation:yt-sort-spin .7s linear infinite;flex:0 0 auto;}';
            document.head.appendChild(st);
        }

        const panel = document.createElement('div');
        panel.id = 'yt-sort-panel';
        panel.style.cssText =
            'position:fixed;right:16px;bottom:16px;z-index:9999;display:flex;' +
            'flex-direction:column;gap:8px;align-items:flex-end;' +
            'background:var(--yt-spec-base-background,#0f0f0f);' +
            'border:1px solid rgba(128,128,128,.3);border-radius:12px;padding:12px;' +
            'box-shadow:0 2px 8px rgba(0,0,0,.4);max-width:240px;';

        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:8px;';
        row.appendChild(makeButton('Tên A → Z', () => sortPlaylist(false)));
        row.appendChild(makeButton('Z → A', () => sortPlaylist(true)));

        // Dòng trạng thái: spinner + chữ
        statusEl = document.createElement('div');
        statusEl.style.cssText =
            'display:none;align-items:center;gap:8px;' +
            'font:12px Roboto,Arial,sans-serif;color:var(--yt-spec-text-secondary,#aaa);' +
            'text-align:right;';

        spinnerEl = document.createElement('span');
        spinnerEl.className = 'yt-sort-spinner';
        spinnerEl.style.display = 'none';

        textEl = document.createElement('span');

        statusEl.appendChild(spinnerEl);
        statusEl.appendChild(textEl);

        panel.appendChild(row);
        panel.appendChild(statusEl);
        document.body.appendChild(panel);
    }

    function removePanel() {
        const p = document.getElementById('yt-sort-panel');
        if (p) p.remove();
        statusEl = textEl = spinnerEl = null;
        buttons.length = 0;
    }

    function refresh() {
        if (new URLSearchParams(location.search).get('list')) injectPanel();
        else removePanel();
    }

    // YouTube là SPA: lắng nghe điều hướng nội bộ để gắn/gỡ panel.
    window.addEventListener('yt-navigate-finish', refresh);
    refresh();
})();
