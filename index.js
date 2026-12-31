(() => {
    'use strict';

    const EXT_KEY = 'moss-quote-tts';
    const DRAWER_ID = 'moss_quote_tts_settings_drawer';
    const SELECTION_BAR_ID = 'moss_tts_selection_bar';
    const QUICK_WRAP_ID = 'moss_tts_quick_wrap';
    const MAX_CACHE_ITEMS = 60;
    const DEFAULT_API_BASE = 'https://api.moss.cn';

    const DEFAULT_SETTINGS = {
        enabled: true,
        apiBase: DEFAULT_API_BASE,
        apiKey: '',
        model: 'moss-tts-2.0-pro-preview',
        language: 'Chinese',
        responseFormat: 'mp3',
        voiceId: '',
        voiceName: '',
        enableQuoteButtons: true,
        enableSelectionButton: true,
        includeUserMessages: false,
        quoteCnDouble: true,
        quoteAsciiDouble: true,
        quoteCorner: true,
        minLength: 1,
        stripOuterQuotes: true,
        showQuickPill: true,
        quickPillPos: null, // 桌面端位置 { left, top } | null
        quickPillPosMobile: null, // 手机端位置 { left, top } | null
        voiceSource: 'all', // 'all' | 'private' | 'public'
        voiceFilterLang: 'zh-CN', // 'zh-CN' | '' | 'ja-JP' | 'en-US'
        favoriteVoices: [], // [{ id, name, visibility }]
        cachedVoices: [], // 最近一次拉取的音色列表，仅存轻量字段便于离线快切
    };

    const QUOTE_PAIRS = [
        { key: 'quoteCnDouble', open: '“', close: '”' },
        { key: 'quoteAsciiDouble', open: '"', close: '"' },
        { key: 'quoteCorner', open: '「', close: '」' },
        { key: 'quoteCorner', open: '『', close: '』' },
        { key: 'quoteAsciiDouble', open: '＂', close: '＂' },
    ];

    const SKIP_ELEMENT_SELECTOR = [
        'script', 'style', 'noscript', 'textarea', 'input', 'select', 'button',
        'code', 'pre', 'rt', 'rp',
        '.moss-tts-btn',
        '.st-banner', '.nsfw-banner', '.st-calendar-overlay', '.st-right',
        '.mes_reasoning', '.reasoning_content',
    ].join(',');

    // 运行时状态
    const audioCache = new Map(); // cacheKey -> { url, size }
    let audioEl = null;
    let activeAbort = null;
    let activeState = { status: 'idle', cacheKey: '', text: '', btn: null, previewUrl: '' };
    let lastPlayed = { rawText: '', text: '', voiceId: '', btn: null };
    let selectionTimer = null;
    let currentSelectedText = '';
    let scanTimer = null;
    let voicesState = {
        loading: false,
        items: [],
        privateCursor: null,
        privateHasMore: false,
        publicCursor: null,
        publicHasMore: false,
        lastKeyword: '',
        lastSource: '',
        lastLang: '',
        error: '',
    };

    // ==================== 基础工具 ====================

    const getCtx = () => window.SillyTavern?.getContext?.() ?? null;

    function getSettings() {
        const ctx = getCtx();
        if (!ctx?.extensionSettings) {
            return { ...DEFAULT_SETTINGS };
        }
        if (!ctx.extensionSettings[EXT_KEY] || typeof ctx.extensionSettings[EXT_KEY] !== 'object') {
            ctx.extensionSettings[EXT_KEY] = {};
        }
        const s = ctx.extensionSettings[EXT_KEY];
        for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
            if (s[k] === undefined) {
                s[k] = Array.isArray(v) ? [...v] : v;
            }
        }
        if (!Array.isArray(s.favoriteVoices)) s.favoriteVoices = [];
        if (!Array.isArray(s.cachedVoices)) s.cachedVoices = [];
        return s;
    }

    function saveSettings() {
        try {
            const ctx = getCtx();
            ctx?.saveSettingsDebounced?.();
        } catch (err) {
            console.warn('[MOSS-TTS] saveSettings failed:', err);
        }
    }

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, (m) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[m]));
    }

    function notify(type, message, title = 'MOSS 引号配音') {
        try {
            if (window.toastr && typeof window.toastr[type] === 'function') {
                window.toastr[type](message, title, { timeOut: type === 'error' ? 5000 : 2800 });
                return;
            }
        } catch { /* fallback below */ }
        console[type === 'error' ? 'error' : 'log'](`[${title}] ${message}`);
    }

    function getApiBase() {
        const raw = String(getSettings().apiBase || DEFAULT_API_BASE).trim();
        return (raw || DEFAULT_API_BASE).replace(/\/+$/, '');
    }

    function normalizeForSpeech(rawText) {
        let t = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
        if (!t) return '';
        const s = getSettings();
        if (s.stripOuterQuotes && t.length >= 2) {
            const pairs = [['“', '”'], ['"', '"'], ['「', '」'], ['『', '』'], ['«', '»'], ['＂', '＂']];
            for (const [o, c] of pairs) {
                if (t.startsWith(o) && t.endsWith(c)) {
                    t = t.slice(1, -1).trim();
                    break;
                }
            }
        }
        return t.replace(/[ \t\n]+/g, ' ').trim();
    }

    function buildCacheKey(text, voiceId) {
        const s = getSettings();
        const lang = s.model === 'moss-tts-1.0-pro' ? '' : (s.language || '');
        return `${s.model}|${lang}|${s.responseFormat}|${voiceId}|${text}`;
    }

    function cacheGet(key) {
        if (!audioCache.has(key)) return null;
        const entry = audioCache.get(key);
        // LRU touch
        audioCache.delete(key);
        audioCache.set(key, entry);
        return entry.url;
    }

    function cacheSet(key, blob) {
        const url = URL.createObjectURL(blob);
        if (audioCache.has(key)) {
            URL.revokeObjectURL(audioCache.get(key).url);
            audioCache.delete(key);
        }
        audioCache.set(key, { url, size: blob.size });
        while (audioCache.size > MAX_CACHE_ITEMS) {
            const oldestKey = audioCache.keys().next().value;
            const oldest = audioCache.get(oldestKey);
            if (oldest?.url) URL.revokeObjectURL(oldest.url);
            audioCache.delete(oldestKey);
        }
        return url;
    }

    function clearCache() {
        for (const entry of audioCache.values()) {
            if (entry?.url) URL.revokeObjectURL(entry.url);
        }
        audioCache.clear();
        updateCacheStats();
        scanAllMessages();
    }

    function lookupVoiceName(voiceId) {
        const s = getSettings();
        if (!voiceId) return '';
        if (voiceId === s.voiceId && s.voiceName) return s.voiceName;
        const fav = s.favoriteVoices.find(v => v.id === voiceId);
        if (fav?.name) return fav.name;
        const cached = s.cachedVoices.find(v => v.id === voiceId);
        if (cached?.name) return cached.name;
        const live = voicesState.items.find(v => v.id === voiceId);
        if (live?.name) return live.name;
        return '';
    }

    function getDisplayVoiceName(voiceId) {
        if (!voiceId) return '未选音色';
        const name = lookupVoiceName(voiceId);
        if (name) return name;
        return voiceId.length > 14 ? `${voiceId.slice(0, 12)}…` : voiceId;
    }

    function getSwitchableVoices() {
        const s = getSettings();
        const map = new Map();
        const push = (v, isFav = false) => {
            if (!v?.id) return;
            if (!map.has(v.id)) {
                map.set(v.id, {
                    id: v.id,
                    name: v.name || v.id,
                    visibility: v.visibility || '',
                    isFav,
                });
            } else if (isFav) {
                map.get(v.id).isFav = true;
            }
        };
        for (const v of s.favoriteVoices) push(v, true);
        if (s.voiceId && !map.has(s.voiceId)) {
            push({ id: s.voiceId, name: s.voiceName || s.voiceId, visibility: '' }, false);
        }
        const liveOrCached = voicesState.items.length ? voicesState.items : s.cachedVoices;
        for (const v of liveOrCached.slice(0, 80)) push(v, false);
        return Array.from(map.values());
    }

    function setActiveVoice(id, name = '') {
        const s = getSettings();
        const cleanId = String(id || '').trim();
        const resolvedName = cleanId ? (name || lookupVoiceName(cleanId)) : '';
        s.voiceId = cleanId;
        s.voiceName = resolvedName === cleanId ? '' : resolvedName;
        saveSettings();
        refreshAllVoiceUI();
        // 切换音色后更新缓存标记外观
        refreshButtonCachedStates();
    }

    function toggleFavoriteVoice(voice) {
        const s = getSettings();
        const id = String(voice?.id || '').trim();
        if (!id) return;
        const idx = s.favoriteVoices.findIndex(v => v.id === id);
        if (idx >= 0) {
            s.favoriteVoices.splice(idx, 1);
            notify('info', `已取消收藏：${voice.name || id}`);
        } else {
            s.favoriteVoices.push({
                id,
                name: voice.name || id,
                visibility: voice.visibility || '',
            });
            notify('success', `已加入常用音色：${voice.name || id}`);
        }
        saveSettings();
        refreshAllVoiceUI();
        renderVoiceResults();
    }

    // ==================== MOSS API 请求 ====================

    async function parseApiError(res) {
        const ct = res.headers.get('content-type') || '';
        let detail = '';
        try {
            if (ct.includes('application/json')) {
                const j = await res.json();
                detail = j?.error?.message || j?.message || j?.error?.code || JSON.stringify(j);
            } else {
                detail = (await res.text()).slice(0, 200);
            }
        } catch { /* ignore */ }
        if (res.status === 401) return `API Key 无效或未填写（401）${detail ? `：${detail}` : ''}`;
        if (res.status === 403) return `无权限访问该资源（403）${detail ? `：${detail}` : ''}`;
        if (res.status === 404) return `音色或接口不存在（404）${detail ? `：${detail}` : ''}`;
        if (res.status === 429) return `请求过于频繁或超过并发上限（429）${detail ? `：${detail}` : ''}`;
        return `HTTP ${res.status}${detail ? `：${detail}` : ''}`;
    }

    function getAudioElement() {
        if (!audioEl) {
            audioEl = new Audio();
            audioEl.preload = 'auto';
            audioEl.addEventListener('ended', () => {
                if (activeState.status === 'playing' || activeState.status === 'preview') {
                    resetPlaybackUI();
                }
            });
            audioEl.addEventListener('error', () => {
                if (activeState.status === 'playing' || activeState.status === 'preview') {
                    const msg = '音频播放失败，请检查返回格式或音色链接是否有效。';
                    if (activeState.btn) setButtonVisual(activeState.btn, 'error');
                    notify('error', msg);
                    resetPlaybackUI(false);
                }
            });
        }
        return audioEl;
    }

    function setButtonVisual(btn, state) {
        if (!btn || !btn.isConnected) return;
        const idleLabel = btn.dataset.idleLabel || '';
        btn.classList.remove('is-loading', 'is-playing', 'is-error');
        if (state === 'loading') {
            btn.classList.add('is-loading');
            btn.textContent = idleLabel ? '合成中…' : '⏳';
            btn.title = '正在合成语音（点击取消）';
        } else if (state === 'playing') {
            btn.classList.add('is-playing');
            btn.textContent = idleLabel ? '■ 停止' : '■';
            btn.title = '播放中（点击停止）';
        } else if (state === 'error') {
            btn.classList.add('is-error');
            btn.textContent = idleLabel ? '重试' : '!';
            btn.title = '上次合成失败（点击重试）';
        } else {
            btn.textContent = idleLabel || '🔊';
            btn.title = idleLabel
                ? '使用当前音色测试连接与合成'
                : (btn.classList.contains('is-cached') ? '播放这段配音（已缓存，不扣费）' : '使用 MOSS 配音播放');
        }
    }

    function resetPlaybackUI(clearError = true) {
        if (activeState.btn && (clearError || !activeState.btn.classList.contains('is-error'))) {
            setButtonVisual(activeState.btn, 'idle');
        }
        activeState = { status: 'idle', cacheKey: '', text: '', btn: null, previewUrl: '' };
        refreshQuickPillStatus();
    }

    function stopPlayback() {
        if (activeAbort) {
            try { activeAbort.abort(); } catch { /* ignore */ }
            activeAbort = null;
        }
        const a = getAudioElement();
        try {
            a.pause();
            a.currentTime = 0;
        } catch { /* ignore */ }
        resetPlaybackUI();
    }

    async function requestSpeechBlob(text, voiceId, signal) {
        const s = getSettings();
        const body = {
            model: s.model || 'moss-tts-2.0-pro-preview',
            input: text,
            voice_id: voiceId,
            response_format: s.responseFormat || 'mp3',
            delivery_method: 'audio',
        };
        if (body.model !== 'moss-tts-1.0-pro' && s.language) {
            body.language = s.language;
        }
        const res = await fetch(`${getApiBase()}/v1/audio/speech`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${s.apiKey.trim()}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            signal,
        });
        if (!res.ok) {
            throw new Error(await parseApiError(res));
        }
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('application/json')) {
            const j = await res.json().catch(() => ({}));
            throw new Error(j?.error?.message || j?.message || '接口返回了 JSON 而非音频二进制');
        }
        const blob = await res.blob();
        if (!blob || blob.size === 0) {
            throw new Error('接口返回了空音频');
        }
        return blob;
    }

    function syncInlineRerollForBtn(btn, isCached) {
        if (!btn || !btn.isConnected) return;
        const group = btn.closest('.moss-tts-group');
        const rerollBtn = group?.querySelector('.moss-tts-reroll-btn');
        if (rerollBtn) {
            rerollBtn.hidden = !isCached;
        }
    }

    async function playText(rawText, { btn = null, voiceId = '', forceRefresh = false } = {}) {
        const s = getSettings();
        const text = normalizeForSpeech(rawText);
        if (!text) {
            notify('warning', '没有可配音的文本内容。');
            return;
        }
        const useVoiceId = String(voiceId || s.voiceId || '').trim();
        const cacheKey = buildCacheKey(text, useVoiceId);

        // 若正在播/合成同一条且非重roll，则切换为停止/取消
        if (!forceRefresh
            && (activeState.status === 'playing' || activeState.status === 'loading')
            && activeState.cacheKey === cacheKey
            && activeState.btn === btn) {
            stopPlayback();
            return;
        }

        if (!s.apiKey.trim()) {
            notify('warning', '请先在「扩展 → MOSS 引号配音」填入 MOSS API Key。');
            return;
        }
        if (!useVoiceId) {
            notify('warning', '请先选择一个音色或填入 voice_id。');
            return;
        }

        stopPlayback();
        lastPlayed = { rawText: String(rawText ?? ''), text, voiceId: useVoiceId, btn };

        const a = getAudioElement();
        let audioUrl = forceRefresh ? null : cacheGet(cacheKey);
        if (!audioUrl) {
            const controller = new AbortController();
            activeAbort = controller;
            activeState = { status: 'loading', cacheKey, text, btn, previewUrl: '' };
            setButtonVisual(btn, 'loading');
            refreshQuickPillStatus();
            try {
                const blob = await requestSpeechBlob(text, useVoiceId, controller.signal);
                if (activeAbort !== controller) return;
                audioUrl = cacheSet(cacheKey, blob);
                updateCacheStats();
                if (btn) {
                    btn.classList.add('is-cached');
                    syncInlineRerollForBtn(btn, true);
                }
                refreshButtonCachedStates();
                if (forceRefresh) {
                    notify('success', '已重新生成配音');
                }
            } catch (err) {
                if (err?.name === 'AbortError') return;
                if (activeAbort === controller) activeAbort = null;
                setButtonVisual(btn, 'error');
                notify('error', `${forceRefresh ? '重新生成失败' : '配音失败'}：${err?.message || err}`);
                activeState = { status: 'idle', cacheKey: '', text: '', btn: null, previewUrl: '' };
                refreshQuickPillStatus();
                return;
            } finally {
                if (activeAbort === controller) activeAbort = null;
            }
        } else if (btn) {
            btn.classList.add('is-cached');
            syncInlineRerollForBtn(btn, true);
        }

        activeState = { status: 'playing', cacheKey, text, btn, previewUrl: '' };
        setButtonVisual(btn, 'playing');
        refreshQuickPillStatus();
        try {
            a.src = audioUrl;
            await a.play();
        } catch (err) {
            const msg = err?.name === 'NotAllowedError'
                ? '浏览器拦截了自动播放，请再点一次播放按钮（音频已缓存，不会重复扣费）。'
                : `音频播放失败：${err?.message || err}`;
            notify('warning', msg);
            resetPlaybackUI();
        }
    }

    async function playPreviewUrl(url) {
        if (!url) return;
        if (activeState.status === 'preview' && activeState.previewUrl === url) {
            stopPlayback();
            return;
        }
        stopPlayback();
        const a = getAudioElement();
        activeState = { status: 'preview', cacheKey: '', text: '音色试听', btn: null, previewUrl: url };
        refreshQuickPillStatus();
        try {
            a.src = url;
            await a.play();
        } catch (err) {
            notify('warning', `试听失败：${err?.message || err}`);
            resetPlaybackUI();
        }
    }

    function normalizeVoiceItem(item, fallbackVisibility) {
        const id = String(item?.id || item?.voice_id || '').trim();
        const name = String(item?.name || item?.voice_name || id || '未命名音色').trim();
        const preview = item?.preview_audio_url || item?.display_assets?.preview_audio_url || item?.audio_sample_url || '';
        const vis = item?.visibility || fallbackVisibility || 'public';
        const tags = [];
        if (item?.gender) tags.push(String(item.gender));
        if (item?.language) tags.push(String(item.language));
        if (item?.accent) tags.push(String(item.accent));
        if (item?.age_range) tags.push(String(item.age_range));
        if (Array.isArray(item?.style_tags)) tags.push(...item.style_tags.slice(0, 2).map(String));
        return { id, name, visibility: vis, previewUrl: preview, tags };
    }

    async function fetchVoicePage(kind, { keyword = '', language = '', after = '' } = {}) {
        const s = getSettings();
        const params = new URLSearchParams();
        params.set('limit', '100');
        if (keyword) params.set('keyword', keyword);
        if (kind === 'public' && language) params.set('language', language);
        if (after) params.set('after', after);
        const path = kind === 'private' ? '/v1/audio/voices/private' : '/v1/audio/voices/public';
        const res = await fetch(`${getApiBase()}${path}?${params.toString()}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${s.apiKey.trim()}`,
            },
        });
        if (!res.ok) {
            throw new Error(await parseApiError(res));
        }
        const json = await res.json();
        const list = Array.isArray(json?.data) ? json.data : [];
        return {
            items: list.map(item => normalizeVoiceItem(item, kind)).filter(v => v.id),
            hasMore: Boolean(json?.has_more),
            nextCursor: json?.next_cursor || null,
        };
    }

    async function loadVoices({ append = false } = {}) {
        const s = getSettings();
        if (!s.apiKey.trim()) {
            notify('warning', '请先填入 MOSS API Key 再拉取音色列表。');
            return;
        }
        if (voicesState.loading) return;

        const keywordInput = document.getElementById('moss_tts_voice_keyword');
        const keyword = append ? voicesState.lastKeyword : String(keywordInput?.value || '').trim();
        const source = append ? voicesState.lastSource : (s.voiceSource || 'all');
        const language = append ? voicesState.lastLang : (s.voiceFilterLang || '');

        voicesState.loading = true;
        voicesState.error = '';
        if (!append) {
            voicesState.items = [];
            voicesState.privateCursor = null;
            voicesState.privateHasMore = false;
            voicesState.publicCursor = null;
            voicesState.publicHasMore = false;
            voicesState.lastKeyword = keyword;
            voicesState.lastSource = source;
            voicesState.lastLang = language;
        }
        renderVoiceResults();

        try {
            const added = [];
            const errors = [];

            const wantPrivate = (source === 'all' || source === 'private')
                && (!append || (voicesState.privateHasMore && voicesState.privateCursor));
            const wantPublic = (source === 'all' || source === 'public')
                && (!append || (voicesState.publicHasMore && voicesState.publicCursor));

            const tasks = [];
            if (wantPrivate) {
                tasks.push(
                    fetchVoicePage('private', { keyword, after: append ? voicesState.privateCursor : '' })
                        .then(r => {
                            voicesState.privateHasMore = r.hasMore;
                            voicesState.privateCursor = r.nextCursor;
                            added.push(...r.items);
                        })
                        .catch(e => errors.push(`私有音色：${e.message || e}`)),
                );
            }
            if (wantPublic) {
                tasks.push(
                    fetchVoicePage('public', { keyword, language, after: append ? voicesState.publicCursor : '' })
                        .then(r => {
                            voicesState.publicHasMore = r.hasMore;
                            voicesState.publicCursor = r.nextCursor;
                            added.push(...r.items);
                        })
                        .catch(e => errors.push(`公开音色：${e.message || e}`)),
                );
            }
            await Promise.all(tasks);

            // 去重合并（私有排在前面）
            const seen = new Set(voicesState.items.map(v => v.id));
            const merged = [...voicesState.items];
            added.sort((a, b) => (a.visibility === 'private' ? -1 : 1) - (b.visibility === 'private' ? -1 : 1));
            for (const item of added) {
                if (!seen.has(item.id)) {
                    seen.add(item.id);
                    merged.push(item);
                }
            }
            voicesState.items = merged;

            // 保存轻量缓存方便下次刷新页面直接快切
            s.cachedVoices = merged.slice(0, 120).map(v => ({
                id: v.id,
                name: v.name,
                visibility: v.visibility,
            }));
            saveSettings();

            if (errors.length && merged.length === 0) {
                voicesState.error = errors.join('；');
                notify('error', voicesState.error);
            } else if (errors.length) {
                notify('warning', `部分拉取失败：${errors.join('；')}`);
            } else {
                notify('success', `已获取 ${merged.length} 个音色`);
            }
        } finally {
            voicesState.loading = false;
            renderVoiceResults();
            refreshAllVoiceUI();
        }
    }

    // ==================== A: 引号内联播放按钮注入 ====================

    function getEnabledQuotePairs() {
        const s = getSettings();
        return QUOTE_PAIRS.filter(p => s[p.key]);
    }

    function createInlineButton(text) {
        const s = getSettings();
        const group = document.createElement('span');
        group.className = 'moss-tts-group';

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'moss-tts-btn';
        btn.dataset.mossText = text;
        btn.setAttribute('aria-label', '播放这段对话配音');
        const isCached = Boolean(s.voiceId && audioCache.has(buildCacheKey(normalizeForSpeech(text), s.voiceId)));
        if (isCached) btn.classList.add('is-cached');
        setButtonVisual(btn, 'idle');
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            playText(btn.dataset.mossText, { btn });
        });

        const rerollBtn = document.createElement('button');
        rerollBtn.type = 'button';
        rerollBtn.className = 'moss-tts-reroll-btn';
        rerollBtn.textContent = '↻';
        rerollBtn.title = '重新生成这段配音（忽略缓存，会重新调用 API）';
        rerollBtn.setAttribute('aria-label', '重新生成配音');
        rerollBtn.hidden = !isCached;
        rerollBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            playText(btn.dataset.mossText, { btn, forceRefresh: true });
        });

        group.append(btn, rerollBtn);
        return group;
    }

    function shouldSkipNode(node) {
        const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        if (!el) return true;
        return Boolean(el.closest(SKIP_ELEMENT_SELECTOR));
    }

    function matchesEnabledPair(text, pairs) {
        const trimmed = String(text || '').trim();
        if (trimmed.length < 2) return null;
        for (const p of pairs) {
            if (trimmed.startsWith(p.open) && trimmed.endsWith(p.close)) {
                return p;
            }
        }
        return null;
    }

    function scanMessageElement(mesEl) {
        if (!mesEl) return;
        const mesText = mesEl.querySelector('.mes_text');
        if (!mesText) return;

        // 清理旧按钮组并合并拆分过的文本节点
        const oldItems = mesText.querySelectorAll('.moss-tts-group, .moss-tts-btn, .moss-tts-reroll-btn');
        if (oldItems.length) {
            const parents = new Set();
            oldItems.forEach(b => {
                if (b.parentElement) parents.add(b.parentElement);
                b.remove();
            });
            parents.forEach(p => {
                try { p.normalize(); } catch { /* ignore */ }
            });
        }

        const s = getSettings();
        if (!s.enabled || !s.enableQuoteButtons) return;
        if (mesEl.getAttribute('is_user') === 'true' && !s.includeUserMessages) return;

        const pairs = getEnabledQuotePairs();
        if (!pairs.length) return;
        const minLen = Math.max(1, Number(s.minLength) || 1);

        // 1. 优先处理 SillyTavern 原生包裹的 <q> 元素
        const qElements = Array.from(mesText.querySelectorAll('q'));
        for (const qEl of qElements) {
            if (shouldSkipNode(qEl)) continue;
            const raw = qEl.textContent || '';
            const pair = matchesEnabledPair(raw, pairs);
            // 若 <q> 没有首尾引号字符（罕见），视为双引号
            if (!pair && !s.quoteAsciiDouble && !s.quoteCnDouble) continue;
            if (!pair) {
                const startsQuote = /^[“"「『＂«]/.test(raw.trim());
                if (startsQuote) continue; // 该引号类型已被用户关闭
            }
            const clean = normalizeForSpeech(raw);
            if (clean.length < minLen) continue;
            const btn = createInlineButton(raw);
            qEl.after(btn);
        }

        // 2. 处理不在 <q> 里的裸文本节点中的引号（例如自定义 HTML / 未被 <q> 包裹的中文引号）
        const openMap = new Map(pairs.map(p => [p.open, p.close]));
        const walker = document.createTreeWalker(mesText, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
                if (node.parentElement?.closest('q')) return NodeFilter.FILTER_REJECT;
                if (shouldSkipNode(node)) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
            },
        });

        const textNodes = [];
        let cur;
        while ((cur = walker.nextNode())) textNodes.push(cur);

        for (const node of textNodes) {
            const val = node.nodeValue;
            const matches = [];
            let i = 0;
            while (i < val.length) {
                const ch = val[i];
                if (openMap.has(ch)) {
                    const closeCh = openMap.get(ch);
                    const endIdx = val.indexOf(closeCh, i + 1);
                    if (endIdx > i) {
                        const raw = val.slice(i, endIdx + 1);
                        const clean = normalizeForSpeech(raw);
                        if (clean.length >= minLen) {
                            matches.push({ end: endIdx + 1, raw });
                        }
                        i = endIdx + 1;
                        continue;
                    }
                }
                i++;
            }
            if (!matches.length) continue;

            // 从后往前拆分插入按钮，避免偏移错位
            let tailNode = node;
            for (let m = matches.length - 1; m >= 0; m--) {
                const { end, raw } = matches[m];
                const afterNode = tailNode.splitText(end);
                const btn = createInlineButton(raw);
                afterNode.before(btn);
            }
        }
    }

    function scanAllMessages() {
        const chat = document.getElementById('chat');
        if (!chat) return;
        chat.querySelectorAll('.mes').forEach(scanMessageElement);
    }

    function scheduleScanAll(delay = 80) {
        if (scanTimer) clearTimeout(scanTimer);
        scanTimer = setTimeout(() => {
            scanTimer = null;
            scanAllMessages();
        }, delay);
    }

    function refreshButtonCachedStates() {
        const s = getSettings();
        document.querySelectorAll('.moss-tts-btn').forEach(btn => {
            const text = normalizeForSpeech(btn.dataset.mossText || '');
            const isCached = Boolean(s.voiceId && text && audioCache.has(buildCacheKey(text, s.voiceId)));
            btn.classList.toggle('is-cached', isCached);
            syncInlineRerollForBtn(btn, isCached);
            if (!btn.classList.contains('is-playing')
                && !btn.classList.contains('is-loading')
                && !btn.classList.contains('is-error')) {
                setButtonVisual(btn, 'idle');
            }
        });
    }

    // ==================== C: 划词悬浮配音条 ====================

    function refreshSelectionRerollState() {
        const bar = document.getElementById(SELECTION_BAR_ID);
        if (!bar) return;
        const rerollBtn = bar.querySelector('.moss-tts-sel-reroll');
        const selVoice = bar.querySelector('.moss-tts-sel-voice');
        if (!rerollBtn) return;
        const clean = normalizeForSpeech(currentSelectedText);
        const vid = String(selVoice?.value || getSettings().voiceId || '').trim();
        rerollBtn.hidden = !(clean && vid && audioCache.has(buildCacheKey(clean, vid)));
    }

    function isMobileViewport() {
        try {
            const w = window.visualViewport?.width || window.innerWidth;
            return w <= 768 || (window.matchMedia('(pointer: coarse)').matches && w <= 950);
        } catch {
            return window.innerWidth <= 768;
        }
    }

    function getViewportRect() {
        const vv = window.visualViewport;
        if (vv && vv.width > 0 && vv.height > 0) {
            return {
                left: vv.offsetLeft || 0,
                top: vv.offsetTop || 0,
                width: vv.width,
                height: vv.height,
            };
        }
        return {
            left: 0,
            top: 0,
            width: window.innerWidth || document.documentElement.clientWidth || 360,
            height: window.innerHeight || document.documentElement.clientHeight || 640,
        };
    }

    function getSelectionBoundingRect(range) {
        try {
            const rect = range.getBoundingClientRect();
            if (rect && (rect.width > 0 || rect.height > 0)) return rect;
            const rects = Array.from(range.getClientRects?.() || []).filter(r => r.width > 0 || r.height > 0);
            if (!rects.length) return null;
            let left = rects[0].left;
            let top = rects[0].top;
            let right = rects[0].right;
            let bottom = rects[0].bottom;
            for (let i = 1; i < rects.length; i++) {
                left = Math.min(left, rects[i].left);
                top = Math.min(top, rects[i].top);
                right = Math.max(right, rects[i].right);
                bottom = Math.max(bottom, rects[i].bottom);
            }
            return { left, top, right, bottom, width: right - left, height: bottom - top };
        } catch {
            return null;
        }
    }

    function isSelectionInsideChatText(sel, range) {
        const toEl = (n) => (n ? (n.nodeType === Node.ELEMENT_NODE ? n : n.parentElement) : null);
        const candidates = [
            toEl(range?.commonAncestorContainer),
            toEl(range?.startContainer),
            toEl(range?.endContainer),
            toEl(sel?.anchorNode),
            toEl(sel?.focusNode),
        ].filter(Boolean);

        // 若任一端落在输入框或插件本身浮条中，则不弹出
        if (candidates.some(el => el.closest('input, textarea, .moss-tts-selection-bar, .moss-tts-quick-wrap'))) {
            return false;
        }
        return candidates.some(el => el.closest('#chat .mes_text'));
    }

    function getMobileBottomAnchorY(vp) {
        let anchorY = vp.top + vp.height - 82;
        const sendForm = document.getElementById('send_form');
        if (sendForm) {
            const r = sendForm.getBoundingClientRect();
            if (r.height > 0 && r.top > vp.top + 120 && r.top < vp.top + vp.height + 10) {
                anchorY = r.top;
            }
        }
        const qrBar = document.getElementById('qr--bar');
        if (qrBar) {
            const qr = qrBar.getBoundingClientRect();
            if (qr.height > 0 && qr.height < 140 && qr.top > vp.top + 120 && qr.bottom <= anchorY + 12 && qr.top < anchorY) {
                anchorY = qr.top;
            }
        }
        return anchorY;
    }

    function positionQuickPopover(pill, pop) {
        if (!pill || !pop || pop.hidden) return;
        const vp = getViewportRect();
        const pr = pill.getBoundingClientRect();
        const margin = 8;
        const popW = Math.min(290, Math.max(220, vp.width - margin * 2));
        pop.style.width = `${Math.round(popW)}px`;

        const popH = Math.min(pop.scrollHeight || 260, 360, vp.height - margin * 2);
        let left = pr.right - popW;
        left = Math.max(vp.left + margin, Math.min(vp.left + vp.width - popW - margin, left));

        let top = pr.top - popH - 8;
        if (top < vp.top + margin) {
            top = pr.bottom + 8;
        }
        if (top + popH > vp.top + vp.height - margin) {
            top = Math.max(vp.top + margin, vp.top + vp.height - popH - margin);
        }
        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = `${Math.round(top)}px`;
        pop.style.right = 'auto';
        pop.style.bottom = 'auto';
    }

    function applyQuickPillPosition(wrap) {
        if (!wrap) return;
        const s = getSettings();
        const mobile = isMobileViewport();
        const pos = mobile ? s.quickPillPosMobile : s.quickPillPos;
        const vp = getViewportRect();
        const pill = wrap.querySelector('.moss-tts-quick-pill');
        const pop = wrap.querySelector('.moss-tts-quick-popover');

        // SillyTavern 给 <html> 加了 transform/perspective 且 mobile 下 html 高度可能为 0，
        // 不能使用 bottom 定位（否则会飞出屏幕上方），一律用显式 left/top 像素坐标定位
        wrap.style.right = 'auto';
        wrap.style.bottom = 'auto';

        const rect = (pill || wrap).getBoundingClientRect();
        const pw = rect.width > 20 ? rect.width : 116;
        const ph = rect.height > 20 ? rect.height : 34;
        const margin = mobile ? 10 : 18;

        let targetLeft;
        let targetTop;
        if (!pos || !Number.isFinite(pos.left) || !Number.isFinite(pos.top)) {
            const anchorY = getMobileBottomAnchorY(vp);
            targetLeft = vp.left + vp.width - pw - margin;
            targetTop = anchorY - ph - 12;
        } else {
            targetLeft = pos.left;
            targetTop = pos.top;
        }

        const clampedLeft = Math.max(vp.left + 8, Math.min(vp.left + vp.width - pw - 8, targetLeft));
        const clampedTop = Math.max(vp.top + 8, Math.min(vp.top + vp.height - ph - 8, targetTop));
        wrap.style.left = `${Math.round(clampedLeft)}px`;
        wrap.style.top = `${Math.round(clampedTop)}px`;
        if (pop && !pop.hidden) positionQuickPopover(pill, pop);
    }

    function ensureSelectionBar() {
        let bar = document.getElementById(SELECTION_BAR_ID);
        if (bar) return bar;
        bar = document.createElement('div');
        bar.id = SELECTION_BAR_ID;
        bar.className = 'moss-tts-selection-bar';
        bar.hidden = true;
        bar.innerHTML = `
            <button type="button" class="moss-tts-sel-play" title="配音所选文本">🔊 配音</button>
            <button type="button" class="moss-tts-sel-reroll" hidden title="忽略缓存重新生成配音（会重新调用 API）">↻ 重roll</button>
            <select class="moss-tts-sel-voice" title="切换配音音色"></select>
        `;
        document.body.appendChild(bar);

        const playBtn = bar.querySelector('.moss-tts-sel-play');
        const rerollBtn = bar.querySelector('.moss-tts-sel-reroll');
        const selVoice = bar.querySelector('.moss-tts-sel-voice');

        const preventBlur = (e) => {
            if (e.target === selVoice) return;
            e.preventDefault();
            e.stopPropagation();
        };
        bar.addEventListener('mousedown', preventBlur);
        bar.addEventListener('pointerdown', (e) => {
            if (e.target === selVoice) return;
            e.stopPropagation();
            if (e.pointerType !== 'touch') e.preventDefault();
        });
        bar.addEventListener('touchstart', (e) => {
            e.stopPropagation();
        }, { passive: true });

        playBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const text = currentSelectedText;
            if (!text) return;
            playText(text, { voiceId: selVoice.value || getSettings().voiceId });
            hideSelectionBar();
        });

        rerollBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const text = currentSelectedText;
            if (!text) return;
            playText(text, { voiceId: selVoice.value || getSettings().voiceId, forceRefresh: true });
            hideSelectionBar();
        });

        selVoice.addEventListener('change', () => {
            const opt = selVoice.selectedOptions?.[0];
            setActiveVoice(selVoice.value, opt?.dataset?.name || '');
            refreshSelectionRerollState();
        });

        return bar;
    }

    function hideSelectionBar() {
        const bar = document.getElementById(SELECTION_BAR_ID);
        if (bar) bar.hidden = true;
    }

    function handleSelectionUpdate() {
        const existingBar = document.getElementById(SELECTION_BAR_ID);
        if (existingBar && !existingBar.hidden) {
            const selVoice = existingBar.querySelector('.moss-tts-sel-voice');
            if (selVoice && document.activeElement === selVoice) {
                return;
            }
        }
        const s = getSettings();
        if (!s.enabled || !s.enableSelectionButton) {
            hideSelectionBar();
            return;
        }
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
            hideSelectionBar();
            return;
        }
        const text = String(sel.toString() || '').trim();
        if (!text) {
            hideSelectionBar();
            return;
        }
        const range = sel.getRangeAt(0);
        if (!isSelectionInsideChatText(sel, range)) {
            hideSelectionBar();
            return;
        }

        const vp = getViewportRect();
        currentSelectedText = text;
        const bar = ensureSelectionBar();
        refreshVoiceSelectElement(bar.querySelector('.moss-tts-sel-voice'));
        refreshSelectionRerollState();

        const mobile = isMobileViewport();
        bar.classList.toggle('is-mobile-dock', mobile);
        bar.hidden = false;

        if (mobile) {
            // 手机端 Chrome 自带「复制/分享」悬浮条常在选区正上方、拖拽手柄在正下方；
            // 一律用显式 left/top 像素坐标居中停靠在输入栏/胶囊上方（避免 html height:0 导致 bottom 飞出屏幕）
            bar.style.right = 'auto';
            bar.style.bottom = 'auto';
            bar.style.transform = 'none';
            const bw = bar.offsetWidth || 220;
            const bh = bar.offsetHeight || 46;
            const anchorY = getMobileBottomAnchorY(vp);
            const left = Math.max(vp.left + 8, Math.min(vp.left + vp.width - bw - 8, vp.left + (vp.width - bw) / 2));
            const top = Math.max(vp.top + 8, Math.min(vp.top + vp.height - bh - 8, anchorY - bh - 56));
            bar.style.left = `${Math.round(left)}px`;
            bar.style.top = `${Math.round(top)}px`;
            return;
        }

        const rect = getSelectionBoundingRect(range);
        if (!rect) {
            hideSelectionBar();
            return;
        }
        bar.style.transform = 'none';
        bar.style.bottom = 'auto';
        const bw = bar.offsetWidth || 200;
        const bh = bar.offsetHeight || 38;
        let left = rect.left + rect.width / 2 - bw / 2;
        left = Math.max(vp.left + 8, Math.min(vp.left + vp.width - bw - 8, left));
        let top = rect.top - bh - 10;
        if (top < vp.top + 8) {
            top = Math.min(vp.top + vp.height - bh - 8, rect.bottom + 10);
        }
        bar.style.left = `${Math.round(left)}px`;
        bar.style.top = `${Math.round(top)}px`;
    }

    function scheduleSelectionCheck(delay = 120) {
        if (selectionTimer) clearTimeout(selectionTimer);
        selectionTimer = setTimeout(() => {
            selectionTimer = null;
            handleSelectionUpdate();
        }, delay);
    }

    // ==================== 悬浮快捷音色切换胶囊 ====================

    function ensureQuickPill() {
        let wrap = document.getElementById(QUICK_WRAP_ID);
        if (wrap) return wrap;
        wrap = document.createElement('div');
        wrap.id = QUICK_WRAP_ID;
        wrap.className = 'moss-tts-quick-wrap';
        wrap.innerHTML = `
            <div class="moss-tts-quick-popover" hidden>
                <div class="moss-tts-pop-title">
                    <span>切换 MOSS 音色</span>
                    <button type="button" class="menu_button moss-tts-btn-sm moss-tts-pop-refresh" title="从 MOSS 拉取最新音色列表">刷新列表</button>
                </div>
                <button type="button" class="menu_button moss-tts-btn-sm moss-tts-pop-reroll" hidden title="重新生成上一句配音（忽略缓存）">↻ 重roll 上一句</button>
                <div class="moss-tts-pop-list"></div>
                <div class="moss-tts-row">
                    <input type="text" class="text_pole moss-tts-pop-id" placeholder="直接粘贴 voice_id" />
                    <button type="button" class="menu_button moss-tts-btn-sm moss-tts-pop-apply">应用</button>
                </div>
            </div>
            <div class="moss-tts-quick-pill" title="点击切换音色；拖动可移动位置">
                <span class="moss-tts-quick-icon">🎤</span>
                <span class="moss-tts-quick-label">未选音色</span>
                <button type="button" class="moss-tts-quick-stop" hidden title="停止播放">■ 停止</button>
            </div>
        `;
        document.body.appendChild(wrap);

        const pill = wrap.querySelector('.moss-tts-quick-pill');
        const pop = wrap.querySelector('.moss-tts-quick-popover');
        const stopBtn = wrap.querySelector('.moss-tts-quick-stop');
        const refreshBtn = wrap.querySelector('.moss-tts-pop-refresh');
        const popRerollBtn = wrap.querySelector('.moss-tts-pop-reroll');
        const idInput = wrap.querySelector('.moss-tts-pop-id');
        const applyBtn = wrap.querySelector('.moss-tts-pop-apply');

        // 恢复位置（桌面端与手机端分开存储，并用真实可视区钳制）
        applyQuickPillPosition(wrap);

        // 拖动逻辑
        let dragging = false;
        let moved = false;
        let startX = 0;
        let startY = 0;
        let originLeft = 0;
        let originTop = 0;
        pill.addEventListener('pointerdown', (e) => {
            if (e.target === stopBtn) return;
            dragging = true;
            moved = false;
            startX = e.clientX;
            startY = e.clientY;
            const r = pill.getBoundingClientRect();
            originLeft = r.left;
            originTop = r.top;
            pill.setPointerCapture?.(e.pointerId);
        });
        pill.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (!moved && Math.hypot(dx, dy) < 6) return;
            moved = true;
            const vp = getViewportRect();
            const r = pill.getBoundingClientRect();
            const newLeft = Math.max(vp.left + 8, Math.min(vp.left + vp.width - r.width - 8, originLeft + dx));
            const newTop = Math.max(vp.top + 8, Math.min(vp.top + vp.height - r.height - 8, originTop + dy));
            wrap.style.right = 'auto';
            wrap.style.bottom = 'auto';
            wrap.style.left = `${Math.round(newLeft)}px`;
            wrap.style.top = `${Math.round(newTop)}px`;
            if (!pop.hidden) positionQuickPopover(pill, pop);
        });
        const finishDrag = () => {
            if (!dragging) return;
            dragging = false;
            if (moved) {
                const r = pill.getBoundingClientRect();
                const posObj = { left: Math.round(r.left), top: Math.round(r.top) };
                if (isMobileViewport()) {
                    getSettings().quickPillPosMobile = posObj;
                } else {
                    getSettings().quickPillPos = posObj;
                }
                saveSettings();
            } else {
                const nextHidden = !pop.hidden;
                pop.hidden = nextHidden;
                if (!nextHidden) {
                    idInput.value = getSettings().voiceId || '';
                    renderQuickPopoverList();
                    positionQuickPopover(pill, pop);
                }
            }
        };
        pill.addEventListener('pointerup', finishDrag);
        pill.addEventListener('pointercancel', () => { dragging = false; });

        stopBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            stopPlayback();
        });

        refreshBtn.addEventListener('click', () => {
            loadVoices({ append: false });
        });

        popRerollBtn.addEventListener('click', () => {
            if (!lastPlayed.rawText) return;
            const liveBtn = lastPlayed.btn && lastPlayed.btn.isConnected ? lastPlayed.btn : null;
            pop.hidden = true;
            playText(lastPlayed.rawText, {
                btn: liveBtn,
                voiceId: lastPlayed.voiceId || getSettings().voiceId,
                forceRefresh: true,
            });
        });

        applyBtn.addEventListener('click', () => {
            const v = idInput.value.trim();
            if (!v) return;
            setActiveVoice(v, '');
            pop.hidden = true;
            notify('success', `已切换音色 ID：${v}`);
        });

        // 点外部收起弹窗（同时兼容桌面与触摸）
        const closeIfOutside = (e) => {
            if (!pop.hidden && !wrap.contains(e.target)) {
                pop.hidden = true;
            }
        };
        document.addEventListener('pointerdown', closeIfOutside);
        document.addEventListener('mousedown', closeIfOutside);

        return wrap;
    }

    function renderQuickPopoverList() {
        const wrap = document.getElementById(QUICK_WRAP_ID);
        if (!wrap) return;
        const listEl = wrap.querySelector('.moss-tts-pop-list');
        const s = getSettings();
        const voices = getSwitchableVoices();
        if (!voices.length) {
            listEl.innerHTML = `<div class="moss-tts-pop-empty">暂无可用音色。请先在「扩展 → MOSS 引号配音」填入 API Key 并拉取音色列表，或在下方直接粘贴 voice_id。</div>`;
            return;
        }
        listEl.innerHTML = voices.map(v => `
            <button type="button" class="moss-tts-pop-item ${v.id === s.voiceId ? 'is-active' : ''}" data-id="${esc(v.id)}" data-name="${esc(v.name)}">
                <span class="moss-tts-pop-item-name">${v.isFav ? '★ ' : ''}${esc(v.name)}</span>
                ${v.visibility ? `<span class="moss-tts-badge ${v.visibility === 'private' ? 'is-private' : 'is-public'}">${v.visibility === 'private' ? '私' : '公'}</span>` : ''}
            </button>
        `).join('');
        listEl.querySelectorAll('.moss-tts-pop-item').forEach(item => {
            item.addEventListener('click', () => {
                setActiveVoice(item.dataset.id, item.dataset.name);
                wrap.querySelector('.moss-tts-quick-popover').hidden = true;
            });
        });
    }

    function refreshQuickPillStatus() {
        const s = getSettings();
        const wrap = ensureQuickPill();
        wrap.hidden = !s.enabled || !s.showQuickPill;
        const pill = wrap.querySelector('.moss-tts-quick-pill');
        const icon = wrap.querySelector('.moss-tts-quick-icon');
        const label = wrap.querySelector('.moss-tts-quick-label');
        const stopBtn = wrap.querySelector('.moss-tts-quick-stop');
        const popRerollBtn = wrap.querySelector('.moss-tts-pop-reroll');
        if (popRerollBtn) {
            if (lastPlayed.text) {
                popRerollBtn.hidden = false;
                const snippet = lastPlayed.text.length > 14 ? `${lastPlayed.text.slice(0, 14)}…` : lastPlayed.text;
                popRerollBtn.textContent = `↻ 重roll 上一句（${snippet}）`;
                popRerollBtn.title = `忽略缓存重新生成：${lastPlayed.text}`;
            } else {
                popRerollBtn.hidden = true;
            }
        }

        const isBusy = activeState.status === 'playing' || activeState.status === 'loading' || activeState.status === 'preview';
        pill.classList.toggle('is-playing', isBusy);
        stopBtn.hidden = !isBusy;
        if (activeState.status === 'loading') {
            icon.textContent = '⏳';
            label.textContent = '合成中…';
        } else if (activeState.status === 'preview') {
            icon.textContent = '🎵';
            label.textContent = '试听音色';
        } else {
            icon.textContent = '🎤';
            label.textContent = getDisplayVoiceName(s.voiceId);
        }
        if (!wrap.hidden) {
            requestAnimationFrame(() => applyQuickPillPosition(wrap));
        }
    }

    function refreshVoiceSelectElement(sel) {
        if (!sel) return;
        const s = getSettings();
        const voices = getSwitchableVoices();
        const current = s.voiceId;
        if (!voices.length) {
            sel.innerHTML = `<option value="">未选音色</option>`;
            return;
        }
        sel.innerHTML = voices.map(v => {
            const prefix = v.isFav ? '★ ' : '';
            const tag = v.visibility === 'private' ? ' [私]' : '';
            return `<option value="${esc(v.id)}" data-name="${esc(v.name)}" ${v.id === current ? 'selected' : ''}>${esc(prefix + v.name + tag)}</option>`;
        }).join('');
    }

    function refreshAllVoiceUI() {
        const s = getSettings();
        const idInput = document.getElementById('moss_tts_voice_id');
        if (idInput && document.activeElement !== idInput) {
            idInput.value = s.voiceId || '';
        }
        const curName = document.getElementById('moss_tts_current_voice_name');
        if (curName) {
            curName.textContent = getDisplayVoiceName(s.voiceId);
        }
        renderFavoriteChips();
        refreshQuickPillStatus();
        renderQuickPopoverList();
        const bar = document.getElementById(SELECTION_BAR_ID);
        if (bar) refreshVoiceSelectElement(bar.querySelector('.moss-tts-sel-voice'));
    }

    // ==================== 设置抽屉 UI ====================

    function renderFavoriteChips() {
        const host = document.getElementById('moss_tts_fav_chips');
        if (!host) return;
        const s = getSettings();
        if (!s.favoriteVoices.length) {
            host.innerHTML = `<span class="moss-tts-tip">暂无常用音色，可在下方音色列表点「★ 收藏」。</span>`;
            return;
        }
        host.innerHTML = s.favoriteVoices.map(v => `
            <span class="moss-tts-fav-chip ${v.id === s.voiceId ? 'is-active' : ''}" data-id="${esc(v.id)}" data-name="${esc(v.name)}" title="${esc(v.id)}">
                <span>${esc(v.name || v.id)}</span>
                <span class="moss-tts-fav-chip-del" data-del="${esc(v.id)}" title="移除收藏">✕</span>
            </span>
        `).join('');
        host.querySelectorAll('.moss-tts-fav-chip').forEach(chip => {
            chip.addEventListener('click', (e) => {
                const delId = e.target?.dataset?.del;
                if (delId) {
                    e.stopPropagation();
                    const idx = s.favoriteVoices.findIndex(v => v.id === delId);
                    if (idx >= 0) s.favoriteVoices.splice(idx, 1);
                    saveSettings();
                    refreshAllVoiceUI();
                    renderVoiceResults();
                    return;
                }
                setActiveVoice(chip.dataset.id, chip.dataset.name);
            });
        });
    }

    function renderVoiceResults() {
        const listEl = document.getElementById('moss_tts_voice_list');
        const statusEl = document.getElementById('moss_tts_voice_status');
        const moreBtn = document.getElementById('moss_tts_voice_more');
        if (!listEl) return;

        const s = getSettings();
        if (voicesState.loading && voicesState.items.length === 0) {
            if (statusEl) statusEl.textContent = '正在拉取音色列表…';
            listEl.innerHTML = '';
            if (moreBtn) moreBtn.hidden = true;
            return;
        }

        const hasMore = (voicesState.privateHasMore && Boolean(voicesState.privateCursor))
            || (voicesState.publicHasMore && Boolean(voicesState.publicCursor));
        if (moreBtn) {
            moreBtn.hidden = !hasMore;
            moreBtn.disabled = voicesState.loading;
            moreBtn.textContent = voicesState.loading ? '加载中…' : '加载更多';
        }

        if (voicesState.error) {
            if (statusEl) statusEl.textContent = `拉取失败：${voicesState.error}`;
            listEl.innerHTML = '';
            return;
        }

        if (!voicesState.items.length) {
            if (statusEl) statusEl.textContent = '尚未拉取列表，或当前筛选下无结果。';
            listEl.innerHTML = '';
            return;
        }

        if (statusEl) {
            statusEl.textContent = `共加载 ${voicesState.items.length} 个音色${hasMore ? '（还有更多）' : ''}`;
        }

        listEl.innerHTML = voicesState.items.map(v => {
            const isActive = v.id === s.voiceId;
            const isFav = s.favoriteVoices.some(f => f.id === v.id);
            const visLabel = v.visibility === 'private' ? '私有' : '公开';
            const visClass = v.visibility === 'private' ? 'is-private' : 'is-public';
            return `
                <div class="moss-tts-voice-card ${isActive ? 'is-active' : ''}">
                    <div class="moss-tts-voice-head">
                        <span class="moss-tts-voice-name" title="${esc(v.name)}">${esc(v.name)}</span>
                        <span class="moss-tts-badge ${visClass}">${visLabel}</span>
                    </div>
                    ${v.tags.length ? `<div class="moss-tts-voice-meta">${v.tags.map(t => `<span class="moss-tts-badge">${esc(t)}</span>`).join('')}</div>` : ''}
                    <div class="moss-tts-voice-id">${esc(v.id)}</div>
                    <div class="moss-tts-voice-actions">
                        <button type="button" class="menu_button moss-act-use" data-id="${esc(v.id)}" data-name="${esc(v.name)}">${isActive ? '✓ 当前使用' : '设为当前'}</button>
                        <button type="button" class="menu_button moss-act-fav" data-id="${esc(v.id)}" data-name="${esc(v.name)}" data-vis="${esc(v.visibility)}">${isFav ? '★ 已收藏' : '☆ 收藏'}</button>
                        ${v.previewUrl ? `<button type="button" class="menu_button moss-act-preview" data-url="${esc(v.previewUrl)}">▶ 试听</button>` : ''}
                    </div>
                </div>
            `;
        }).join('');

        listEl.querySelectorAll('.moss-act-use').forEach(btn => {
            btn.addEventListener('click', () => {
                setActiveVoice(btn.dataset.id, btn.dataset.name);
                renderVoiceResults();
            });
        });
        listEl.querySelectorAll('.moss-act-fav').forEach(btn => {
            btn.addEventListener('click', () => {
                toggleFavoriteVoice({
                    id: btn.dataset.id,
                    name: btn.dataset.name,
                    visibility: btn.dataset.vis,
                });
            });
        });
        listEl.querySelectorAll('.moss-act-preview').forEach(btn => {
            btn.addEventListener('click', () => {
                playPreviewUrl(btn.dataset.url);
            });
        });
    }

    function updateCacheStats() {
        const el = document.getElementById('moss_tts_cache_stats');
        if (el) {
            el.textContent = `当前已缓存 ${audioCache.size} 条（最多 ${MAX_CACHE_ITEMS} 条，切换音色/模型独立缓存）`;
        }
    }

    function initSettingsDrawer() {
        if (document.getElementById(DRAWER_ID)) return;
        const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!host) return;

        const s = getSettings();
        const drawer = document.createElement('div');
        drawer.className = 'extension_container';
        drawer.id = DRAWER_ID;
        drawer.innerHTML = `
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>MOSS 引号配音</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <div class="moss-tts-settings">
                        <div class="moss-tts-check-group">
                            <label class="checkbox_label">
                                <input id="moss_tts_enabled" type="checkbox">
                                <span>启用插件</span>
                            </label>
                            <label class="checkbox_label">
                                <input id="moss_tts_quick_pill_toggle" type="checkbox">
                                <span>悬浮音色切换胶囊</span>
                            </label>
                        </div>

                        <div class="moss-tts-divider"></div>

                        <div class="moss-tts-field">
                            <label for="moss_tts_api_base">API 地址</label>
                            <input id="moss_tts_api_base" type="text" class="text_pole" placeholder="https://api.moss.cn">
                        </div>

                        <div class="moss-tts-field">
                            <label for="moss_tts_api_key">MOSS API Key（无需登录账号，在 platform.moss.cn 控制台创建后粘贴）</label>
                            <div class="moss-tts-row">
                                <input id="moss_tts_api_key" type="password" class="text_pole" placeholder="sk-... / Bearer Key">
                                <button type="button" id="moss_tts_key_toggle" class="menu_button moss-tts-btn-sm">显示</button>
                            </div>
                        </div>

                        <div class="moss-tts-grid2">
                            <div class="moss-tts-field">
                                <label for="moss_tts_model">模型</label>
                                <select id="moss_tts_model" class="text_pole">
                                    <option value="moss-tts-2.0-pro-preview">moss-tts-2.0-pro-preview（推荐，¥0.20/万字）</option>
                                    <option value="moss-tts-2.0-flash-preview">moss-tts-2.0-flash-preview（¥0.20/万字）</option>
                                    <option value="moss-tts-1.5-flash">moss-tts-1.5-flash（¥2/万字）</option>
                                    <option value="moss-tts-1.0-pro">moss-tts-1.0-pro（¥2/万字）</option>
                                </select>
                            </div>
                            <div class="moss-tts-field">
                                <label for="moss_tts_language">朗读语言</label>
                                <select id="moss_tts_language" class="text_pole">
                                    <option value="Chinese">Chinese（中文，Pro 推荐显式选）</option>
                                    <option value="">自动判断（仅 2.0 Flash / 1.5 Flash）</option>
                                    <option value="Japanese">Japanese（日语）</option>
                                    <option value="English">English（英语）</option>
                                    <option value="Cantonese">Cantonese（粤语，1.5 Flash）</option>
                                </select>
                            </div>
                        </div>

                        <div class="moss-tts-grid2">
                            <div class="moss-tts-field">
                                <label for="moss_tts_format">音频格式</label>
                                <select id="moss_tts_format" class="text_pole">
                                    <option value="mp3">mp3（推荐）</option>
                                    <option value="wav">wav</option>
                                    <option value="opus">opus</option>
                                    <option value="aac">aac</option>
                                    <option value="flac">flac</option>
                                </select>
                            </div>
                            <div class="moss-tts-field">
                                <label for="moss_tts_min_len">最短朗读字符数</label>
                                <input id="moss_tts_min_len" type="number" min="1" max="50" class="text_pole">
                            </div>
                        </div>

                        <div class="moss-tts-divider"></div>

                        <div class="moss-tts-section-title">
                            <span>触发方式（A + C）</span>
                        </div>
                        <div class="moss-tts-check-group">
                            <label class="checkbox_label">
                                <input id="moss_tts_opt_quote_btn" type="checkbox">
                                <span>引号旁加播放按钮 (A)</span>
                            </label>
                            <label class="checkbox_label">
                                <input id="moss_tts_opt_selection_btn" type="checkbox">
                                <span>划词悬浮配音 (C)</span>
                            </label>
                            <label class="checkbox_label">
                                <input id="moss_tts_opt_user_msg" type="checkbox">
                                <span>也给用户消息加按钮</span>
                            </label>
                            <label class="checkbox_label">
                                <input id="moss_tts_opt_strip_quotes" type="checkbox">
                                <span>朗读时去掉外层引号</span>
                            </label>
                        </div>
                        <div class="moss-tts-check-group">
                            <label class="checkbox_label">
                                <input id="moss_tts_q_cn" type="checkbox">
                                <span>“……”</span>
                            </label>
                            <label class="checkbox_label">
                                <input id="moss_tts_q_ascii" type="checkbox">
                                <span>"……"</span>
                            </label>
                            <label class="checkbox_label">
                                <input id="moss_tts_q_corner" type="checkbox">
                                <span>「……」/『……』</span>
                            </label>
                        </div>

                        <div class="moss-tts-divider"></div>

                        <div class="moss-tts-section-title">
                            <span>当前音色：<span id="moss_tts_current_voice_name" style="font-weight:400;opacity:0.85;">未选音色</span></span>
                            <button type="button" id="moss_tts_test_btn" class="menu_button moss-tts-btn-sm" data-idle-label="测试播放">测试播放</button>
                        </div>
                        <div class="moss-tts-row">
                            <input id="moss_tts_voice_id" type="text" class="text_pole" placeholder="在此输入或从下方列表选择 voice_id">
                        </div>

                        <div class="moss-tts-field">
                            <label>常用 / 收藏音色（点击快速切换）</label>
                            <div id="moss_tts_fav_chips" class="moss-tts-fav-chips"></div>
                        </div>

                        <div class="moss-tts-divider"></div>

                        <div class="moss-tts-section-title">
                            <span>拉取音色列表</span>
                        </div>
                        <div class="moss-tts-row">
                            <select id="moss_tts_voice_source" class="text_pole">
                                <option value="all">私有 + 公开</option>
                                <option value="private">仅私有音色</option>
                                <option value="public">仅公开音色</option>
                            </select>
                            <select id="moss_tts_voice_filter_lang" class="text_pole">
                                <option value="zh-CN">公开筛选：中文</option>
                                <option value="">公开筛选：全部语种</option>
                                <option value="ja-JP">公开筛选：日语</option>
                                <option value="en-US">公开筛选：英语</option>
                            </select>
                        </div>
                        <div class="moss-tts-row">
                            <input id="moss_tts_voice_keyword" type="text" class="text_pole" placeholder="搜索音色名或 voice_id（可选）">
                            <button type="button" id="moss_tts_voice_fetch" class="menu_button moss-tts-btn-sm">拉取音色</button>
                        </div>
                        <div id="moss_tts_voice_status" class="moss-tts-status-line">填入 API Key 后点击「拉取音色」即可获取音色列表。</div>
                        <div id="moss_tts_voice_list" class="moss-tts-voice-list"></div>
                        <button type="button" id="moss_tts_voice_more" class="menu_button moss-tts-btn-sm" hidden>加载更多</button>

                        <div class="moss-tts-divider"></div>

                        <div class="moss-tts-row">
                            <button type="button" id="moss_tts_clear_cache" class="menu_button moss-tts-btn-sm">清除音频缓存</button>
                            <button type="button" id="moss_tts_rescan" class="menu_button moss-tts-btn-sm">重新扫描按钮</button>
                            <button type="button" id="moss_tts_reset_pill" class="menu_button moss-tts-btn-sm">重置悬浮窗位置</button>
                        </div>
                        <div id="moss_tts_cache_stats" class="moss-tts-tip"></div>
                        <div class="moss-tts-tip">提示：API Key 仅保存在酒馆本地扩展设置中；同一句在同一音色下只合成一次，重复点击直接播缓存不扣费。</div>
                    </div>
                </div>
            </div>
        `;
        host.appendChild(drawer);

        // 绑定控件初始值与事件
        const bindCheck = (id, key, after) => {
            const el = drawer.querySelector(`#${id}`);
            el.checked = Boolean(s[key]);
            el.addEventListener('change', () => {
                s[key] = el.checked;
                saveSettings();
                if (after) after();
            });
        };
        const bindValue = (id, key, { transform = v => v, after } = {}) => {
            const el = drawer.querySelector(`#${id}`);
            el.value = s[key] ?? '';
            const handler = () => {
                s[key] = transform(el.value);
                saveSettings();
                if (after) after();
            };
            el.addEventListener('input', handler);
            el.addEventListener('change', handler);
        };

        bindCheck('moss_tts_enabled', 'enabled', () => {
            scheduleScanAll(0);
            refreshQuickPillStatus();
            if (!s.enabled) hideSelectionBar();
        });
        bindCheck('moss_tts_quick_pill_toggle', 'showQuickPill', refreshQuickPillStatus);
        bindValue('moss_tts_api_base', 'apiBase', { transform: v => String(v).trim() });
        bindValue('moss_tts_api_key', 'apiKey', { transform: v => String(v).trim() });
        bindValue('moss_tts_model', 'model', { after: refreshButtonCachedStates });
        bindValue('moss_tts_language', 'language', { after: refreshButtonCachedStates });
        bindValue('moss_tts_format', 'responseFormat', { after: refreshButtonCachedStates });
        bindValue('moss_tts_min_len', 'minLength', {
            transform: v => Math.max(1, Math.min(50, parseInt(v, 10) || 1)),
            after: () => scheduleScanAll(0),
        });
        bindValue('moss_tts_voice_source', 'voiceSource');
        bindValue('moss_tts_voice_filter_lang', 'voiceFilterLang');

        const voiceIdInput = drawer.querySelector('#moss_tts_voice_id');
        voiceIdInput.value = s.voiceId || '';
        voiceIdInput.addEventListener('change', () => {
            setActiveVoice(voiceIdInput.value.trim(), '');
            renderVoiceResults();
        });

        bindCheck('moss_tts_opt_quote_btn', 'enableQuoteButtons', () => scheduleScanAll(0));
        bindCheck('moss_tts_opt_selection_btn', 'enableSelectionButton', () => {
            if (!s.enableSelectionButton) hideSelectionBar();
        });
        bindCheck('moss_tts_opt_user_msg', 'includeUserMessages', () => scheduleScanAll(0));
        bindCheck('moss_tts_opt_strip_quotes', 'stripOuterQuotes', refreshButtonCachedStates);
        bindCheck('moss_tts_q_cn', 'quoteCnDouble', () => scheduleScanAll(0));
        bindCheck('moss_tts_q_ascii', 'quoteAsciiDouble', () => scheduleScanAll(0));
        bindCheck('moss_tts_q_corner', 'quoteCorner', () => scheduleScanAll(0));

        const keyInput = drawer.querySelector('#moss_tts_api_key');
        const keyToggle = drawer.querySelector('#moss_tts_key_toggle');
        keyToggle.addEventListener('click', () => {
            const show = keyInput.type === 'password';
            keyInput.type = show ? 'text' : 'password';
            keyToggle.textContent = show ? '隐藏' : '显示';
        });

        drawer.querySelector('#moss_tts_test_btn').addEventListener('click', (e) => {
            playText('你好，MOSS 配音连接正常。', { btn: e.currentTarget });
        });
        drawer.querySelector('#moss_tts_voice_fetch').addEventListener('click', () => loadVoices({ append: false }));
        drawer.querySelector('#moss_tts_voice_more').addEventListener('click', () => loadVoices({ append: true }));
        drawer.querySelector('#moss_tts_voice_keyword').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                loadVoices({ append: false });
            }
        });
        drawer.querySelector('#moss_tts_clear_cache').addEventListener('click', () => {
            clearCache();
            notify('info', '已清除本地音频缓存。');
        });
        drawer.querySelector('#moss_tts_rescan').addEventListener('click', () => {
            scanAllMessages();
            notify('info', '已重新扫描当前对话的引号按钮。');
        });
        drawer.querySelector('#moss_tts_reset_pill').addEventListener('click', () => {
            s.quickPillPos = null;
            s.quickPillPosMobile = null;
            s.showQuickPill = true;
            const toggle = drawer.querySelector('#moss_tts_quick_pill_toggle');
            if (toggle) toggle.checked = true;
            saveSettings();
            refreshQuickPillStatus();
            applyQuickPillPosition(ensureQuickPill());
            notify('info', '已重置悬浮窗位置到默认角落。');
        });

        updateCacheStats();
        refreshAllVoiceUI();
        renderVoiceResults();
    }

    // ==================== 事件绑定与启动 ====================

    function bindEvents() {
        const ctx = getCtx();
        const es = ctx?.eventSource;
        const et = ctx?.eventTypes || ctx?.event_types;
        if (es && et) {
            const scanById = (mesId) => {
                setTimeout(() => {
                    const el = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
                    if (el) scanMessageElement(el);
                    else scheduleScanAll(50);
                }, 40);
            };
            if (et.CHARACTER_MESSAGE_RENDERED) es.on(et.CHARACTER_MESSAGE_RENDERED, scanById);
            if (et.USER_MESSAGE_RENDERED) es.on(et.USER_MESSAGE_RENDERED, scanById);
            if (et.MESSAGE_UPDATED) es.on(et.MESSAGE_UPDATED, scanById);
            if (et.MESSAGE_EDITED) es.on(et.MESSAGE_EDITED, scanById);
            if (et.MESSAGE_SWIPED) es.on(et.MESSAGE_SWIPED, scanById);
            if (et.MORE_MESSAGES_LOADED) es.on(et.MORE_MESSAGES_LOADED, () => scheduleScanAll(120));
            if (et.CHAT_CHANGED) {
                es.on(et.CHAT_CHANGED, () => {
                    stopPlayback();
                    hideSelectionBar();
                    scheduleScanAll(180);
                });
            }
        }

        // 划词监听（桌面 mouseup + 手机 selectionchange / touchend）
        document.addEventListener('mouseup', () => scheduleSelectionCheck(60));
        document.addEventListener('touchend', () => scheduleSelectionCheck(260), { passive: true });
        document.addEventListener('pointerup', (e) => {
            if (e.pointerType === 'touch') scheduleSelectionCheck(260);
        }, { passive: true });
        document.addEventListener('selectionchange', () => scheduleSelectionCheck(220));
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                hideSelectionBar();
                stopPlayback();
            }
        });
        const onScrollAdjust = () => {
            if (isMobileViewport()) {
                // 手机端拖动选字手柄容易触发微小滚动：重新校验而非立刻隐藏
                scheduleSelectionCheck(160);
            } else {
                hideSelectionBar();
            }
        };
        window.addEventListener('scroll', onScrollAdjust, { passive: true });
        document.getElementById('chat')?.addEventListener('scroll', onScrollAdjust, { passive: true });
        const onViewportChange = () => {
            const wrap = document.getElementById(QUICK_WRAP_ID);
            if (wrap && !wrap.hidden) applyQuickPillPosition(wrap);
            if (isMobileViewport()) {
                scheduleSelectionCheck(120);
            } else {
                hideSelectionBar();
            }
        };
        window.addEventListener('resize', onViewportChange, { passive: true });
        window.addEventListener('orientationchange', onViewportChange, { passive: true });
        window.visualViewport?.addEventListener('resize', onViewportChange, { passive: true });
        window.visualViewport?.addEventListener('scroll', onViewportChange, { passive: true });
    }

    function bootstrap(retries = 0) {
        const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!host || !getCtx()) {
            if (retries < 60) {
                setTimeout(() => bootstrap(retries + 1), 250);
            } else {
                console.warn('[MOSS-TTS] 未检测到 SillyTavern 扩展容器或上下文，初始化中止');
            }
            return;
        }
        try {
            getSettings();
            initSettingsDrawer();
            ensureQuickPill();
            refreshQuickPillStatus();
            bindEvents();
            scheduleScanAll(400);
            // 监听底部输入栏尺寸变化（例如快捷回复栏延迟加载或输入框多行增高）
            const sendForm = document.getElementById('send_form');
            if (sendForm && typeof ResizeObserver === 'function') {
                const ro = new ResizeObserver(() => {
                    const wrap = document.getElementById(QUICK_WRAP_ID);
                    if (wrap && !wrap.hidden) applyQuickPillPosition(wrap);
                });
                ro.observe(sendForm);
            }
            // 等输入栏与快捷回复栏布局完成后再校准一次悬浮胶囊位置
            setTimeout(() => {
                const wrap = document.getElementById(QUICK_WRAP_ID);
                if (wrap && !wrap.hidden) applyQuickPillPosition(wrap);
            }, 600);
            setTimeout(() => {
                const wrap = document.getElementById(QUICK_WRAP_ID);
                if (wrap && !wrap.hidden) applyQuickPillPosition(wrap);
            }, 1800);
            console.log('%c[MOSS-TTS]', 'color:#e18a24;font-weight:bold', 'MOSS 引号配音插件已加载');
        } catch (err) {
            console.error('[MOSS-TTS] 初始化失败:', err);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => bootstrap(0));
    } else {
        bootstrap(0);
    }
})();
