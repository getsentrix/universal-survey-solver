// ==UserScript==
// @name         Universal Survey Solver (Gemini)
// @namespace    http://tampermonkey.net/
// @version      1.1.100
// @license      MIT
// @description  Enterprise survey solver with Auto-Farm mode, matrix batching, and custom widget support, powered by Google Gemini API
// @homepageURL  https://greasyfork.org/en/scripts/607189-universal-survey-solver-gemini
// @supportURL   https://greasyfork.org/en/scripts/607189-universal-survey-solver-gemini/feedback
// @updateURL    https://update.greasyfork.org/scripts/607189/Universal%20Survey%20Solver%20(Gemini).meta.js
// @downloadURL  https://update.greasyfork.org/scripts/607189/Universal%20Survey%20Solver%20(Gemini).user.js
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_openInTab
// @grant        window.close
// @grant        GM_registerMenuCommand
// @grant        GM_download
// @grant        GM_notification
// @grant        unsafeWindow
// @connect      generativelanguage.googleapis.com
// @connect      update.greasyfork.org
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const GM_KEY_CAPTCHA_LOCKOUT = '__gt_captcha_lockout_v1';
    const isSubFrame = (() => {
        try { return window.top !== window.self; } catch (e) { return true; }
    })();
    if (isSubFrame) {
        const frameUrl = `${location.hostname}${location.pathname}`;
        if (/recaptcha/i.test(frameUrl)) {
            // Passive read-only watcher inside reCAPTCHA bframe to detect "Try again later" (rc-doscaptcha) lockout immediately
            if (/\/bframe(?:$|\/)/i.test(location.pathname) && typeof GM_setValue === 'function') {
                let lastNotifiedAt = 0;
                const checkDosCaptcha = () => {
                    try {
                        const header = document.querySelector('.rc-doscaptcha-header, .rc-doscaptcha-body');
                        if (!header) return false;
                        const r = header.getBoundingClientRect();
                        const st = window.getComputedStyle(header);
                        if (st.display === 'none' || st.visibility === 'hidden' || r.width <= 0 || r.height <= 0) return false;
                        const txt = (header.innerText || header.textContent || '').trim();
                        if (/try again later|automated queries|can'?t process your request/i.test(txt)) {
                            const now = Date.now();
                            if (now - lastNotifiedAt > 4000) {
                                lastNotifiedAt = now;
                                GM_setValue(GM_KEY_CAPTCHA_LOCKOUT, JSON.stringify({ ts: now, reason: 'doscaptcha' }));
                            }
                            return true;
                        }
                    } catch (e) {}
                    return false;
                };
                if (!checkDosCaptcha()) {
                    try {
                        const obs = new MutationObserver(() => { checkDosCaptcha(); });
                        obs.observe(document.documentElement || document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
                    } catch (e) {}
                }
            }
            return;
        }
        if (/hcaptcha|turnstile|arkoselabs|funcaptcha|challenges\.cloudflare|doubleclick|googlesyndication|googletagmanager|google-analytics|stripe\.com|paypal\.com|accounts\.google|youtube\.com\/embed/i.test(frameUrl)) {
            return;
        }
        if (window.innerWidth < 360 || window.innerHeight < 260) {
            return;
        }
    }

    // Bare <frameset> wrapper documents (e.g. Ipsos surveys) have no real <body>; yield to the main child <frame>
    const isTopFramesetDoc = !isSubFrame && (
        document.body?.tagName === 'FRAMESET' ||
        (Boolean(document.querySelector('frameset')) && !document.querySelector('body'))
    );
    if (isTopFramesetDoc) {
        return;
    }

    let isFramesetMainChild = false;
    if (isSubFrame) {
        try {
            const topDoc = window.top.document;
            if (topDoc && window.top.location.origin === location.origin) {
                const topIsFrameset = topDoc.body?.tagName === 'FRAMESET' ||
                    (Boolean(topDoc.querySelector('frameset')) && !topDoc.querySelector('body'));
                if (topIsFrameset) {
                    // Top <frameset> yielded, so this main child <frame> is the single active survey instance
                    isFramesetMainChild = true;
                } else {
                    // Normal same-origin top page already pierces same-origin iframes via collectDocumentRoots()
                    return;
                }
            }
        } catch (e) {
            // Cross-origin subframe: allowed to activate independently when it contains survey questions
        }
    }

    // open https://aistudio.google.com/api-keys and create an API key. Paste it below (or save via Setup Page / Tampermonkey menu so updates keep your key).
    const API_KEY = '';
    // Replace with the URL where you upload index.html (e.g. your GitHub Pages URL):
    const WELCOME_PAGE_URL = 'https://getsentrix.github.io/universal-survey-solver/';
    const GREASYFORK_SCRIPT_URL = 'https://greasyfork.org/en/scripts/607189-universal-survey-solver-gemini';
    const GREASYFORK_META_URL = 'https://update.greasyfork.org/scripts/607189/Universal%20Survey%20Solver%20(Gemini).meta.js';
    const GREASYFORK_USERJS_URL = 'https://update.greasyfork.org/scripts/607189/Universal%20Survey%20Solver%20(Gemini).user.js';
    const SCRIPT_VERSION = (typeof GM_info !== 'undefined' && GM_info?.script?.version) ? String(GM_info.script.version) : '1.1.100';
    const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // Strictly <= 1 check per 24h per Greasy Fork rules

    const MODEL_NAME = 'gemma-4-26b-a4b-it';
    const FALLBACK_MODELS = ['gemma-4-31b-it', 'gemini-3.5-flash-lite'];
    // Speed presets: 'fast', 'balanced' (human-calibrated default), 'human' (slower pacing)
    const SPEED_MODE = 'balanced';
    const REQUEST_TIMEOUT_MS = 12000;

    const GM_KEY_API = '__gt_gemini_api_key_v1';
    const GM_KEY_INSTALLED = '__gt_welcome_shown_v1';
    const GM_KEY_LAST_UPDATE_CHECK = '__gt_last_update_check_v1';
    const GM_KEY_LAST_REMOTE_VERSION = '__gt_last_remote_version_v1';
    const GM_KEY_PROFILE = '__gt_persona_profile_v1';
    const GM_KEY_AF_STATE = '__gt_af_state_v1';
    const GM_KEY_AF_HANDOFF = '__gt_af_handoff_v1';
    const GM_KEY_TRUE_AUTO = '__gt_true_auto_v1';
    const GM_KEY_PAUSE_ON_CAPTCHA = '__gt_pause_on_captcha_v1';
    const GM_KEY_RECENT_SURVEYS = '__gt_recent_surveys_v1';
    const GM_KEY_SESSION_MEM = '__gt_session_memory_v1';
    const GM_KEY_ACTIVE_LOCK = '__gt_active_tab_lock_v1';
    const GM_KEY_VISIBLE_TAB = '__gt_visible_chrome_tab_v1';
    const GM_KEY_SELF_HEAL_LOGS = '__gt_self_heal_logs_v1';
    const GM_KEY_SELF_HEAL_TRY = '__gt_self_heal_try_v1';
    const GM_KEY_GLOBAL_KILL = '__gt_global_kill_v1';
    const GM_KEY_GAIN_WALL_ALIVE = '__gt_gain_wall_alive_v1';
    const GM_KEY_CLOSE_SURVEY_TABS = '__gt_close_survey_tabs_v1';
    const GM_KEY_GAIN_WALL_RESUME = '__gt_gain_wall_resume_v1';
    const GM_KEY_REDIRECT_TRAIL = '__gt_redirect_trail_v1';
    const GM_KEY_REROUTE_STREAK = '__gt_reroute_streak_v1';
    const GM_KEY_SCREENOUT_COOLDOWN = '__gt_screenout_cooldown_v1';
    const GM_KEY_PROVIDER_HEALTH = '__gt_provider_health_v1';
    const GM_KEY_LAST_PICKED_PROVIDER = '__gt_last_picked_provider_v1';
    const GM_KEY_MODEL_COOLDOWNS = '__gt_model_cooldowns_v1';
    const MAX_CONSECUTIVE_REROUTES = 2;
    const AF_STATE_TTL_MS = 25 * 60 * 1000;
    const AF_HANDOFF_TTL_MS = 120 * 1000;
    const ACTIVE_LOCK_TTL_MS = 12 * 1000;
    const selfHealTriedSigs = new Set();
    const TAB_BOOTED_AT = Date.now();
    const TAB_ID = (() => {
        try {
            let id = sessionStorage.getItem('__gt_tab_id_v1');
            if (!id) {
                id = `tab_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
                sessionStorage.setItem('__gt_tab_id_v1', id);
            }
            return id;
        } catch (e) {
            return `tab_${Math.random().toString(36).slice(2, 10)}`;
        }
    })();
    let registeredUpdateMenuVersion = '';

    // Private per-DOM-node tracking in WeakSet/WeakMap so host pages cannot inspect custom attributes
    const touchedElements = new WeakSet();
    const selectedChoiceKeys = new WeakMap();
    const startedVideoTargets = new WeakSet();
    const validationRetryCounts = new WeakMap();

    function gmGet(key, fallback) {
        try {
            if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
        } catch (e) {}
        return fallback;
    }

    function gmSet(key, val) {
        try {
            if (typeof GM_setValue === 'function') GM_setValue(key, val);
        } catch (e) {}
    }

    function getActiveApiKey() {
        const stored = String(gmGet(GM_KEY_API, '') || '').trim();
        if (stored) return stored;
        return String(API_KEY || '').trim();
    }

    function maskApiKey(key) {
        const k = String(key || '').trim();
        if (!k) return '';
        if (k.length <= 10) return '••••••••';
        return `${k.slice(0, 6)}••••••${k.slice(-4)}`;
    }

    function openExternalTab(url) {
        if (!url) return;
        try {
            if (typeof GM_openInTab === 'function') {
                GM_openInTab(url, { active: true, insert: true, setParent: true });
                return;
            }
        } catch (e) {}
        try { window.open(url, '_blank', 'noopener,noreferrer'); } catch (e) {}
    }

    function isConfiguredWelcomeUrl(url) {
        return /^https?:\/\//i.test(url || '') && !/YOUR-USERNAME|YOUR-REPO/i.test(url || '');
    }

    function isOnWelcomePage() {
        if (!isConfiguredWelcomeUrl(WELCOME_PAGE_URL)) return false;
        try {
            const target = new URL(WELCOME_PAGE_URL);
            if (location.origin !== target.origin) return false;
            const normTargetPath = target.pathname.replace(/\/index\.html?$/i, '').replace(/\/+$/, '');
            const normHerePath = location.pathname.replace(/\/index\.html?$/i, '').replace(/\/+$/, '');
            return normHerePath === normTargetPath || normHerePath === '/surveysolverjs' || normHerePath === '/universal-survey-solver';
        } catch (e) {
            return false;
        }
    }

    function compareSemver(a, b) {
        const pa = String(a || '0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
        const pb = String(b || '0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
        const len = Math.max(pa.length, pb.length);
        for (let i = 0; i < len; i++) {
            const da = pa[i] || 0;
            const db = pb[i] || 0;
            if (da > db) return 1;
            if (da < db) return -1;
        }
        return 0;
    }

    function checkForScriptUpdate(manual = false) {
        const now = Date.now();
        const lastCheck = Number(gmGet(GM_KEY_LAST_UPDATE_CHECK, 0)) || 0;
        if (!manual && (now - lastCheck) < UPDATE_CHECK_INTERVAL_MS) return;
        gmSet(GM_KEY_LAST_UPDATE_CHECK, now);

        const emitUpdateStatus = (payload) => {
            window.dispatchEvent(new CustomEvent('gt:update-status', { detail: payload }));
        };

        if (manual) {
            emitUpdateStatus({ checking: true, currentVersion: SCRIPT_VERSION, installUrl: GREASYFORK_USERJS_URL });
            if (hudElement && !isProcessing && !autoFarmActive) {
                updateHUD('Checking updates...', 'info', 4000);
            }
        }

        const requestUrl = manual ? `${GREASYFORK_META_URL}?_=${now}` : GREASYFORK_META_URL;

        try {
            GM_xmlhttpRequest({
                method: 'GET',
                url: requestUrl,
                nocache: true,
                headers: {
                    'Cache-Control': 'no-cache, no-store, max-age=0',
                    Pragma: 'no-cache'
                },
                timeout: 8000,
                onload: (res) => {
                    if (res.status < 200 || res.status >= 300) {
                        emitUpdateStatus({ checking: false, error: `HTTP ${res.status}`, currentVersion: SCRIPT_VERSION, installUrl: GREASYFORK_USERJS_URL });
                        if (manual) {
                            if (hudElement) updateHUD(`Update check failed (${res.status})`, 'error', 3500);
                            else if (!isOnWelcomePage()) window.alert(`Update check failed (HTTP ${res.status}).`);
                        }
                        return;
                    }
                    const m = (res.responseText || '').match(/\/\/\s*@version\s+([^\s]+)/i);
                    const remoteVersion = m ? m[1].trim() : '';
                    if (!remoteVersion) {
                        emitUpdateStatus({ checking: false, error: 'Missing version', currentVersion: SCRIPT_VERSION, installUrl: GREASYFORK_USERJS_URL });
                        if (manual) {
                            if (hudElement) updateHUD('Could not read version', 'error', 3500);
                            else if (!isOnWelcomePage()) window.alert('Could not read latest version from Greasy Fork.');
                        }
                        return;
                    }
                    gmSet(GM_KEY_LAST_REMOTE_VERSION, remoteVersion);
                    const hasUpdate = compareSemver(remoteVersion, SCRIPT_VERSION) > 0;
                    emitUpdateStatus({
                        checking: false,
                        currentVersion: SCRIPT_VERSION,
                        remoteVersion,
                        hasUpdate,
                        installUrl: GREASYFORK_USERJS_URL
                    });

                    if (hasUpdate) {
                        emitUpdateStatus({
                            checking: false,
                            currentVersion: SCRIPT_VERSION,
                            remoteVersion,
                            hasUpdate: true,
                            installUrl: GREASYFORK_USERJS_URL
                        });
                    } else if (manual) {
                        emitUpdateStatus({
                            checking: false,
                            currentVersion: SCRIPT_VERSION,
                            remoteVersion,
                            hasUpdate: false,
                            installUrl: GREASYFORK_USERJS_URL
                        });
                    }
                },
                onerror: () => {
                    emitUpdateStatus({ checking: false, error: 'Network error', currentVersion: SCRIPT_VERSION, installUrl: GREASYFORK_USERJS_URL });
                    if (manual) {
                        if (hudElement) updateHUD('Update check failed', 'error', 3500);
                        else if (!isOnWelcomePage()) window.alert('Network error checking Greasy Fork for updates.');
                    }
                },
                ontimeout: () => {
                    emitUpdateStatus({ checking: false, error: 'Timeout', currentVersion: SCRIPT_VERSION, installUrl: GREASYFORK_USERJS_URL });
                    if (manual) {
                        if (hudElement) updateHUD('Update check timed out', 'error', 3500);
                        else if (!isOnWelcomePage()) window.alert('Timed out checking Greasy Fork for updates.');
                    }
                }
            });
        } catch (e) {}
    }

    const MONTH_NAMES_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

    function parseDobParts(dobStr) {
        const m = String(dobStr || '').trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
        if (!m) return null;
        const year = parseInt(m[1], 10);
        const month = parseInt(m[2], 10);
        const day = parseInt(m[3], 10);
        if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
        const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        return { year, month, day, iso };
    }

    function computeAgeFromDob(dobStr) {
        const parts = parseDobParts(dobStr);
        if (!parts) return null;
        const now = new Date();
        let age = now.getFullYear() - parts.year;
        const curMo = now.getMonth() + 1;
        const curDay = now.getDate();
        if (curMo < parts.month || (curMo === parts.month && curDay < parts.day)) age--;
        return (age >= 0 && age <= 120) ? age : null;
    }

    function normalizePersonaProfile(raw) {
        const src = (raw && typeof raw === 'object') ? raw : {};
        const fields = ['name', 'email', 'dob', 'age', 'gender', 'zip', 'location', 'job', 'income', 'household', 'politics', 'notes'];
        const out = {};
        for (const k of fields) {
            out[k] = String(src[k] || '').replace(/\s+/g, ' ').trim().slice(0, 140);
        }
        const parsedDob = parseDobParts(out.dob);
        if (parsedDob) {
            out.dob = parsedDob.iso;
            const exactAge = computeAgeFromDob(out.dob);
            if (exactAge !== null) out.age = String(exactAge);
        } else {
            out.dob = '';
        }
        return out;
    }

    function getSavedPersonaProfile() {
        try {
            const raw = gmGet(GM_KEY_PROFILE, '');
            if (!raw) return {};
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return normalizePersonaProfile(parsed);
        } catch (e) {
            return {};
        }
    }

    function compressPersonaProfile(p = getSavedPersonaProfile()) {
        if (!p || typeof p !== 'object') return '';
        const parts = [];
        if (p.name) parts.push(p.name);
        const parsedDob = parseDobParts(p.dob);
        if (parsedDob) {
            const exactAge = computeAgeFromDob(parsedDob.iso);
            const ageTag = exactAge !== null ? `, ${exactAge}yo` : '';
            parts.push(`DOB ${parsedDob.iso}${ageTag}`);
        } else if (p.age) {
            parts.push(`${p.age}yo`);
        }
        if (p.gender) parts.push(p.gender);
        if (p.zip || p.location) parts.push([p.zip, p.location].filter(Boolean).join(' '));
        if (p.job) parts.push(p.job);
        if (p.income) parts.push(p.income);
        if (p.household) parts.push(p.household);
        if (p.politics) parts.push(p.politics);
        if (p.email) parts.push(p.email);
        if (p.notes) parts.push(p.notes);
        return parts.join(' | ');
    }

    function readSessionMemory() {
        try {
            const raw = gmGet(GM_KEY_SESSION_MEM, '');
            if (!raw) return [];
            const store = typeof raw === 'string' ? JSON.parse(raw) : raw;
            const entry = (store && Array.isArray(store.items)) ? store : (store && store[location.origin]);
            if (!entry || !Array.isArray(entry.items)) return [];
            if (Date.now() - (entry.ts || 0) > AF_STATE_TTL_MS) return [];
            return entry.items;
        } catch (e) {
            return [];
        }
    }

    function recordSessionAnswer(questionText, answerText) {
        const q = String(questionText || '').replace(/\s+/g, ' ').trim().slice(0, 44);
        const a = String(answerText || '').replace(/\s+/g, ' ').trim().slice(0, 34);
        if (!q || !a || q.length < 3) return;
        clearRedirectTrail();
        clearRerouteStreak();
        try {
            const prev = readSessionMemory();
            const filtered = prev.filter(it => it.q !== q);
            filtered.push({ q, a });
            gmSet(GM_KEY_SESSION_MEM, JSON.stringify({ ts: Date.now(), items: filtered.slice(-10) }));
            if (filtered.length >= 4) { clearScreenoutCooldown(); recordProviderOutcome(false, true); }
        } catch (e) {}
    }

    function clearSessionMemory() {
        try {
            gmSet(GM_KEY_SESSION_MEM, '');
        } catch (e) {}
    }

    function recordRedirectHopAndCheckLoop() {
        try {
            const now = Date.now();
            const key = `${location.origin}${location.pathname}${location.search}`.toLowerCase();
            const raw = gmGet(GM_KEY_REDIRECT_TRAIL, '');
            const parsed = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
            const recent = Array.isArray(parsed)
                ? parsed.filter(h => h && h.key && (now - (h.ts || 0)) <= 15000)
                : [];
            recent.push({ key, ts: now });
            const trimmed = recent.slice(-12);
            gmSet(GM_KEY_REDIRECT_TRAIL, JSON.stringify(trimmed));
            const hitsOnCurrent = trimmed.filter(h => h.key === key).length;
            return hitsOnCurrent >= 4;
        } catch (e) {
            return false;
        }
    }

    function clearRedirectTrail() {
        try {
            gmSet(GM_KEY_REDIRECT_TRAIL, '');
        } catch (e) {}
    }

    function getRerouteStreakCount() {
        try {
            const raw = gmGet(GM_KEY_REROUTE_STREAK, '');
            if (!raw) return 0;
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!parsed || (Date.now() - (parsed.ts || 0)) > 10 * 60 * 1000) return 0;
            return Number(parsed.count) || 0;
        } catch (e) {
            return 0;
        }
    }

    function incrementRerouteStreak() {
        const next = getRerouteStreakCount() + 1;
        try { gmSet(GM_KEY_REROUTE_STREAK, JSON.stringify({ count: next, ts: Date.now() })); } catch (e) {}
        return next;
    }

    function clearRerouteStreak() {
        try { gmSet(GM_KEY_REROUTE_STREAK, ''); } catch (e) {}
    }

    function readScreenoutCooldownState() {
        try {
            const raw = gmGet(GM_KEY_SCREENOUT_COOLDOWN, '');
            if (!raw) return { until: 0, streak: 0, ts: 0 };
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!parsed || (Date.now() - (parsed.ts || 0)) > 15 * 60 * 1000) {
                return { until: 0, streak: 0, ts: 0 };
            }
            return {
                until: Number(parsed.until) || 0,
                streak: Number(parsed.streak) || 0,
                ts: Number(parsed.ts) || 0
            };
        } catch (e) {
            return { until: 0, streak: 0, ts: 0 };
        }
    }

    function readProviderHealthMap() {
        try {
            const raw = gmGet(GM_KEY_PROVIDER_HEALTH, '');
            if (!raw) return {};
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!parsed || typeof parsed !== 'object') return {};
            const now = Date.now();
            const cleaned = {};
            for (const [k, v] of Object.entries(parsed)) {
                if (v && (now - (v.ts || 0)) <= 30 * 60 * 1000) cleaned[k] = v;
            }
            return cleaned;
        } catch (e) {
            return {};
        }
    }

    function isProviderInTimeout(providerKey) {
        if (!providerKey) return false;
        const map = readProviderHealthMap();
        const entry = map[providerKey];
        return Boolean(entry && (entry.blockedUntil || 0) > Date.now());
    }

    function markLastPickedProvider(providerKey) {
        if (!providerKey) return;
        try {
            gmSet(GM_KEY_LAST_PICKED_PROVIDER, JSON.stringify({ provider: String(providerKey).toLowerCase(), ts: Date.now() }));
        } catch (e) {}
    }

    function readLastPickedProvider() {
        try {
            const raw = gmGet(GM_KEY_LAST_PICKED_PROVIDER, '');
            if (!raw) return '';
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!parsed || !parsed.provider || (Date.now() - (parsed.ts || 0)) > 15 * 60 * 1000) return '';
            return String(parsed.provider).toLowerCase();
        } catch (e) {
            return '';
        }
    }

    function recordProviderOutcome(isDeadZeroQuestion = false, succeeded = false) {
        try {
            const provider = readLastPickedProvider();
            if (!provider) return;
            const map = readProviderHealthMap();
            const now = Date.now();
            if (succeeded) {
                delete map[provider];
                gmSet(GM_KEY_PROVIDER_HEALTH, JSON.stringify(map));
                return;
            }
            if (isDeadZeroQuestion) {
                const prev = map[provider] || { deadStreak: 0, blockedUntil: 0, ts: now };
                const deadStreak = (prev.deadStreak || 0) + 1;
                // After 2 consecutive 0-question dead-router exits from a provider, put it in a 20-min timeout
                const blockedUntil = deadStreak >= 2 ? (now + 20 * 60 * 1000) : (prev.blockedUntil || 0);
                map[provider] = { deadStreak, blockedUntil, ts: now };
                gmSet(GM_KEY_PROVIDER_HEALTH, JSON.stringify(map));
            }
        } catch (e) {}
    }

    function recordScreenoutCooldown(reason = '', zeroQuestionDeadLink = false) {
        try {
            if (/finished|complete/i.test(String(reason || ''))) {
                gmSet(GM_KEY_SCREENOUT_COOLDOWN, '');
                recordProviderOutcome(false, true);
                return;
            }
            recordProviderOutcome(Boolean(zeroQuestionDeadLink), false);
            const now = Date.now();
            if (zeroQuestionDeadLink) {
                // Dead router link (0 questions shown): short 3-5s pause instead of 10-24s wasted wait
                gmSet(GM_KEY_SCREENOUT_COOLDOWN, JSON.stringify({
                    until: now + randomBetween(3000, 5000),
                    streak: 1,
                    ts: now
                }));
                return;
            }
            const prev = readScreenoutCooldownState();
            const nextStreak = Math.min(6, (prev.streak || 0) + 1);
            // 8-14s base cooldown after an in-survey screenout, scaling gently up to 22s on consecutive screenouts
            const baseMs = randomBetween(8000, 14000);
            const extraMs = nextStreak >= 3 ? Math.min(8000, (nextStreak - 2) * 2500) : 0;
            gmSet(GM_KEY_SCREENOUT_COOLDOWN, JSON.stringify({
                until: now + baseMs + extraMs,
                streak: nextStreak,
                ts: now
            }));
        } catch (e) {}
    }

    function clearScreenoutCooldown() {
        try { gmSet(GM_KEY_SCREENOUT_COOLDOWN, ''); } catch (e) {}
    }

    function buildConsistencySystemPrefix() {
        const lines = [];
        const compactProfile = compressPersonaProfile();
        if (compactProfile) {
            lines.push(`PERSONA: ${compactProfile}`);
        }
        const mem = readSessionMemory();
        if (mem.length > 0) {
            const summary = mem.slice(-6).map(it => `${it.q}=${it.a}`).join('; ');
            lines.push(`PRIOR: ${summary}`);
        }
        return lines.length > 0 ? lines.join('\n') + '\n' : '';
    }

    function registerUserscriptMenuCommands() {
        if (typeof GM_registerMenuCommand !== 'function') return;
        try {
            GM_registerMenuCommand('⚙️ Open Dashboard', () => {
                openExternalTab(isConfiguredWelcomeUrl(WELCOME_PAGE_URL) ? WELCOME_PAGE_URL : GREASYFORK_SCRIPT_URL);
            });
        } catch (e) {}
    }

    function handleFirstInstallWelcome() {
        const alreadyInstalled = Boolean(gmGet(GM_KEY_INSTALLED, false));
        if (alreadyInstalled) return;
        // Mark immediately so future reloads, parallel tabs, and script updates NEVER reopen the welcome page
        gmSet(GM_KEY_INSTALLED, true);
        if (!isOnWelcomePage() && isConfiguredWelcomeUrl(WELCOME_PAGE_URL)) {
            openExternalTab(WELCOME_PAGE_URL);
        }
    }

    function initWelcomePageBridge() {
        if (!isOnWelcomePage()) return;
        const publishStatus = () => {
            if (!isOnWelcomePage()) return;
            const storedKey = String(gmGet(GM_KEY_API, '') || '').trim();
            const cachedRemote = String(gmGet(GM_KEY_LAST_REMOTE_VERSION, '') || '').trim();
            const cachedHasUpdate = cachedRemote ? compareSemver(cachedRemote, SCRIPT_VERSION) > 0 : false;
            const profile = getSavedPersonaProfile();
            const selfHealLogs = readSelfHealLogs();
            window.dispatchEvent(new CustomEvent('gt:bridge-status', {
                detail: {
                    installed: true,
                    version: SCRIPT_VERSION,
                    hasSavedKey: storedKey.length > 0,
                    maskedKey: maskApiKey(storedKey),
                    profile,
                    compressedProfile: compressPersonaProfile(profile),
                    trueAuto: isTrueAutoEnabled(),
                    pauseOnCaptcha: isPauseOnCaptchaEnabled(),
                    selfHealLogCount: selfHealLogs.length,
                    selfHealLogText: selfHealLogs.length ? formatSelfHealLogsText(selfHealLogs) : '',
                    greasyforkUrl: GREASYFORK_SCRIPT_URL,
                    installUrl: GREASYFORK_USERJS_URL,
                    remoteVersion: cachedRemote || SCRIPT_VERSION,
                    hasUpdate: cachedHasUpdate
                }
            }));
        };

        window.addEventListener('gt:request-status', () => {
            if (!isOnWelcomePage()) return;
            publishStatus();
        });
        window.addEventListener('gt:save-api-key', (e) => {
            if (!isOnWelcomePage()) return;
            const key = String(e?.detail?.apiKey || '').trim();
            if (!key || key.length < 15) {
                window.dispatchEvent(new CustomEvent('gt:key-saved', {
                    detail: { ok: false, message: 'Please paste a valid Gemini API key.' }
                }));
                return;
            }
            gmSet(GM_KEY_API, key);
            window.dispatchEvent(new CustomEvent('gt:key-saved', {
                detail: { ok: true, maskedKey: maskApiKey(key) }
            }));
            publishStatus();
        });
        window.addEventListener('gt:clear-api-key', () => {
            if (!isOnWelcomePage()) return;
            gmSet(GM_KEY_API, '');
            publishStatus();
        });
        window.addEventListener('gt:save-profile', (e) => {
            if (!isOnWelcomePage()) return;
            const normalized = normalizePersonaProfile(e?.detail?.profile);
            const compressed = compressPersonaProfile(normalized);
            gmSet(GM_KEY_PROFILE, compressed ? JSON.stringify(normalized) : '');
            window.dispatchEvent(new CustomEvent('gt:profile-saved', {
                detail: { ok: true, compressed, profile: normalized }
            }));
            publishStatus();
        });
        window.addEventListener('gt:clear-profile', () => {
            if (!isOnWelcomePage()) return;
            gmSet(GM_KEY_PROFILE, '');
            window.dispatchEvent(new CustomEvent('gt:profile-saved', {
                detail: { ok: true, compressed: '', profile: {} }
            }));
            publishStatus();
        });
        window.addEventListener('gt:set-true-auto', (e) => {
            if (!isOnWelcomePage()) return;
            const enabled = Boolean(e?.detail?.enabled);
            setTrueAutoEnabled(enabled);
            window.dispatchEvent(new CustomEvent('gt:true-auto-saved', {
                detail: { ok: true, enabled: isTrueAutoEnabled() }
            }));
            publishStatus();
        });
        window.addEventListener('gt:set-pause-on-captcha', (e) => {
            if (!isOnWelcomePage()) return;
            const enabled = Boolean(e?.detail?.enabled);
            setPauseOnCaptchaEnabled(enabled);
            window.dispatchEvent(new CustomEvent('gt:pause-on-captcha-saved', {
                detail: { ok: true, enabled: isPauseOnCaptchaEnabled() }
            }));
            publishStatus();
        });
        window.addEventListener('gt:check-update', () => {
            if (!isOnWelcomePage()) return;
            checkForScriptUpdate(true);
        });
        window.addEventListener('gt:download-self-heal-logs', () => {
            if (!isOnWelcomePage()) return;
            exportSelfHealLogFile(false);
        });
        window.addEventListener('gt:clear-self-heal-logs', () => {
            if (!isOnWelcomePage()) return;
            try { gmSet(GM_KEY_SELF_HEAL_LOGS, '[]'); } catch (e) {}
            try { gmSet(GM_KEY_SELF_HEAL_TRY, ''); } catch (e) {}
            selfHealTriedSigs.clear();
            publishStatus();
            window.dispatchEvent(new CustomEvent('gt:self-heal-logs-cleared', { detail: { ok: true } }));
        });

        publishStatus();
    }

    const SPEED_PROFILES = {
        fast: {
            reloadResume: [420, 680],
            followupSettle: 220,
            preNextSolved: [950, 1550],
            preNextEmpty: [450, 720],
            postTransition: [300, 520],
            transitionPoll: 160,
            transitionSettle: 200,
            betweenBlocks: [110, 210],
            betweenClicks: [95, 175],
            keyDwell: [45, 82],
            typeBase: [26, 54],
            typeSpace: [45, 85],
            typeComma: [75, 130],
            typeSentence: [130, 215]
        },
        balanced: {
            reloadResume: [700, 1080],
            followupSettle: 320,
            preNextSolved: [1200, 2050],
            preNextEmpty: [680, 1100],
            postTransition: [480, 860],
            transitionPoll: 220,
            transitionSettle: 260,
            betweenBlocks: [170, 310],
            betweenClicks: [140, 280],
            keyDwell: [56, 116],
            typeBase: [52, 108],
            typeSpace: [80, 145],
            typeComma: [125, 215],
            typeSentence: [220, 380]
        },
        human: {
            reloadResume: [980, 1520],
            followupSettle: 460,
            preNextSolved: [1750, 2750],
            preNextEmpty: [950, 1550],
            postTransition: [760, 1280],
            transitionPoll: 320,
            transitionSettle: 350,
            betweenBlocks: [240, 440],
            betweenClicks: [210, 420],
            keyDwell: [68, 132],
            typeBase: [75, 165],
            typeSpace: [110, 210],
            typeComma: [185, 315],
            typeSentence: [330, 560]
        }
    };
    const SPD = SPEED_PROFILES[SPEED_MODE] || SPEED_PROFILES.balanced;

    function pickRangeDelay(val) {
        return Array.isArray(val) ? randomBetween(val[0], val[1]) : (Number(val) || 0);
    }

    // Occasional randomized 2-3s human-like pauses during Auto-Farm (set enabled: false to disable)
    const RANDOM_PAUSE = {
        enabled: true,
        minMs: 1900,
        maxMs: 3100,
        chanceBeforeSolve: 0.25,     // 25% chance to pause briefly before solving a page
        chanceBetweenBlocks: 0.18,   // 18% chance to hesitate between multi-block steps
        chanceBeforeNext: 0.30,      // 30% chance to pause before clicking Next
        chanceAfterTransition: 0.20, // 20% chance to pause after a page transition
        cooldownMs: 4500             // Minimum gap after a random pause so pauses never stack back-to-back
    };

    let cachedSelection = '';
    let hudHost = null;
    let hudElement = null;
    let statusDotEl = null;
    let statusTextEl = null;
    let solveBtnEl = null;
    let abortBtnEl = null;
    let autoBtnEl = null;
    let hideTimer = null;
    let isProcessing = false;
    let abortRequested = false;
    let autoFarmActive = false;
    let autoFarmLoopRunning = false;
    let lastSolveHadError = false;
    let lastErrorWasApiLimit = false;
    let autoFarmStartedAt = 0;
    let lastRandomPauseAt = 0;

    const activeXhrs = new Set();
    const activeSleepResolvers = new Set();

    let mouseX = window.innerWidth / 2;
    let mouseY = window.innerHeight / 2;

    window.addEventListener('mousemove', (e) => {
        if (e.isTrusted) {
            mouseX = e.clientX;
            mouseY = e.clientY;
        }
    }, { passive: true });

    // --- Origin-Scoped & Cross-Origin Redirect Auto-Farm State in Extension Storage ---
    function getSurveyIdentityKey(urlStr = location.href) {
        try {
            const u = new URL(urlStr, location.href);
            const qp = u.searchParams;
            for (const key of ['sv', 'sid', 'survey_id', 'surveyid', 'study_id', 'form_id', 'project_id']) {
                const v = (qp.get(key) || '').trim();
                if (v) return `${u.origin}|${key}=${v}`;
            }
            const path = u.pathname || '/';
            const qualtricsMatch = path.match(/\/jfe\/form\/(SV_[A-Za-z0-9_-]+)/i);
            if (qualtricsMatch) return `${u.origin}|sv=${qualtricsMatch[1]}`;
            const gformMatch = path.match(/\/forms\/d\/(?:e\/)?([^/]+)/i);
            if (gformMatch) return `${u.origin}|gform=${gformMatch[1]}`;
            const smMatch = path.match(/\/r\/([^/]+)/i);
            if (smMatch) return `${u.origin}|r=${smMatch[1]}`;
            const surveySegMatch = path.match(/\/(?:surveys?|studies)\/([^/?#]+)/i);
            if (surveySegMatch) return `${u.origin}|s=${surveySegMatch[1]}`;
            return u.origin;
        } catch (e) {
            return location.origin;
        }
    }

    function isCpxResearchHost(urlStr = location.href) {
        try {
            const u = new URL(urlStr, location.href);
            return /(?:^|\.)cpx-research\.com$/i.test(u.hostname);
        } catch (e) {
            return false;
        }
    }

    function isGainSurveyWallUrl(urlStr = location.href) {
        try {
            const u = new URL(urlStr, location.href);
            const host = u.hostname.toLowerCase();
            const path = u.pathname.toLowerCase();
            return /(?:^|\.)gain\.gg$/i.test(host) && /^\/(?:surveys(?:\/|$)|$)/i.test(path);
        } catch (e) {
            return false;
        }
    }

    function isPanelReturnOrUtilityUrl(urlStr = location.href) {
        try {
            if (isOnWelcomePage()) return true;
            if (isGainSurveyWallUrl(urlStr)) return true;
            return false;
        } catch (e) {
            return false;
        }
    }

    let tabParticipatedInAutoFarm = (() => {
        try { return sessionStorage.getItem('__gt_af_session_tab_v1') === '1'; } catch (e) { return false; }
    })();

    function markTabAsAutoFarmSession() {
        if (isGainSurveyWallUrl()) return;
        tabParticipatedInAutoFarm = true;
        try { sessionStorage.setItem('__gt_af_session_tab_v1', '1'); } catch (e) {}
    }

    function isAutoFarmSessionTab() {
        if (tabParticipatedInAutoFarm) return true;
        try { return sessionStorage.getItem('__gt_af_session_tab_v1') === '1'; } catch (e) { return false; }
    }

    function heartbeatGainWallAlive() {
        try {
            if (isSubFrame || !isGainSurveyWallUrl()) return;
            gmSet(GM_KEY_GAIN_WALL_ALIVE, JSON.stringify({ tabId: TAB_ID, ts: Date.now() }));
        } catch (e) {}
    }

    function clearGainWallAliveIfOwner() {
        try {
            if (isSubFrame || !isGainSurveyWallUrl()) return;
            const raw = gmGet(GM_KEY_GAIN_WALL_ALIVE, '');
            if (!raw) return;
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (parsed && parsed.tabId === TAB_ID) {
                gmSet(GM_KEY_GAIN_WALL_ALIVE, '');
            }
        } catch (e) {}
    }

    function hasLiveGainWallTabElsewhere() {
        try {
            const raw = gmGet(GM_KEY_GAIN_WALL_ALIVE, '');
            if (!raw) return false;
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!parsed || !parsed.tabId || parsed.tabId === TAB_ID) return false;
            // Generous 30-min TTL so Chrome background tab throttling never falsely reports Tab 1 as dead;
            // pagehide/beforeunload clears it immediately if Tab 1 is actually closed.
            return (Date.now() - (parsed.ts || 0)) < 30 * 60 * 1000;
        } catch (e) {
            return false;
        }
    }

    if (!isSubFrame && isGainSurveyWallUrl()) {
        heartbeatGainWallAlive();
        setInterval(heartbeatGainWallAlive, 10000);
    }

    let popupFallbackUntil = 0;
    let popupFallbackInstalled = false;
    function enableTabOpenPopupFallback(durationMs = 8000) {
        popupFallbackUntil = Math.max(popupFallbackUntil, Date.now() + durationMs);
        if (popupFallbackInstalled) return;
        popupFallbackInstalled = true;
        try {
            const targetWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
            const origOpen = targetWin.open;
            if (typeof origOpen !== 'function') return;
            targetWin.open = function (url, target, features) {
                let opened = null;
                try {
                    opened = origOpen.apply(this, arguments);
                } catch (e) {}
                if (!opened && url && Date.now() <= popupFallbackUntil) {
                    try {
                        const absUrl = new URL(String(url), location.href).href;
                        if (/^https?:/i.test(absUrl)) {
                            stampAutoFarmHandoff(true);
                            GM_openInTab(absUrl, { active: true, insert: true });
                            return { closed: false, focus() {}, close() {} };
                        }
                    } catch (err) {}
                }
                return opened;
            };
        } catch (e) {}
    }

    function readActiveTabLock() {
        try {
            const raw = gmGet(GM_KEY_ACTIVE_LOCK, '');
            if (!raw) return null;
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return (parsed && typeof parsed === 'object') ? parsed : null;
        } catch (e) {
            return null;
        }
    }

    function claimActiveTabLock(kind = 'survey') {
        try {
            gmSet(GM_KEY_ACTIVE_LOCK, JSON.stringify({
                tabId: TAB_ID,
                kind,
                origin: location.origin,
                ts: Date.now(),
                releasedAt: 0
            }));
        } catch (e) {}
    }

    function stampVisibleChromeTab() {
        if (document.hidden || isSubFrame) return;
        try {
            gmSet(GM_KEY_VISIBLE_TAB, JSON.stringify({ tabId: TAB_ID, ts: Date.now() }));
        } catch (e) {}
    }

    function isOtherChromeTabForeground() {
        try {
            const raw = gmGet(GM_KEY_VISIBLE_TAB, '');
            if (!raw) return false;
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return Boolean(parsed && parsed.tabId && parsed.tabId !== TAB_ID);
        } catch (e) {
            return false;
        }
    }

    function heartbeatActiveTabLock(kind = 'survey') {
        if (isOtherChromeTabForeground()) return;
        const lock = readActiveTabLock();
        if (!lock || lock.releasedAt || lock.tabId === TAB_ID || (Date.now() - (lock.ts || 0)) >= ACTIVE_LOCK_TTL_MS) {
            claimActiveTabLock(kind);
        }
    }

    function releaseActiveTabLock(clearAll = false) {
        try {
            if (clearAll) {
                gmSet(GM_KEY_ACTIVE_LOCK, '');
                return;
            }
            const lock = readActiveTabLock();
            if (lock && lock.tabId === TAB_ID) {
                gmSet(GM_KEY_ACTIVE_LOCK, JSON.stringify(Object.assign({}, lock, {
                    releasedAt: Date.now(),
                    ts: Date.now()
                })));
            }
        } catch (e) {}
    }

    function isOtherTabLockActive() {
        const lock = readActiveTabLock();
        if (!lock || !lock.tabId || lock.tabId === TAB_ID || lock.releasedAt) return false;
        return (Date.now() - (lock.ts || 0)) < ACTIVE_LOCK_TTL_MS;
    }

    function hasActiveSurveyLockElsewhere() {
        const lock = readActiveTabLock();
        if (!lock || !lock.tabId || lock.tabId === TAB_ID || lock.releasedAt) return false;
        return lock.kind === 'survey' && (Date.now() - (lock.ts || 0)) < ACTIVE_LOCK_TTL_MS;
    }

    function pauseAsOtherTab(msg = 'Paused: other tab active') {
        stopCaptchaAlert();
        abortRequested = true;
        autoFarmActive = false;
        isProcessing = false;
        for (const req of activeXhrs) {
            try { if (req && typeof req.abort === 'function') req.abort(); } catch (e) {}
        }
        activeXhrs.clear();
        for (const wake of activeSleepResolvers) {
            try { wake(); } catch (e) {}
        }
        activeSleepResolvers.clear();
        syncGUIProcessingState();
        updateHUD(msg, 'info');
    }

    function stampAutoFarmHandoff(fromOfferWall = false, force = false, extra = null) {
        try {
            if ((!force && (!autoFarmActive || abortRequested)) || isOnWelcomePage()) return;
            const payload = Object.assign({
                ts: Date.now(),
                fromOrigin: location.origin,
                fromHref: location.href,
                fromOfferWall: Boolean(fromOfferWall),
                trueAutoReturn: false,
                navigating: false,
                surveyKey: getSurveyIdentityKey()
            }, extra && typeof extra === 'object' ? extra : {});
            gmSet(GM_KEY_AF_HANDOFF, JSON.stringify(payload));
        } catch (e) {}
    }

    function clearAutoFarmHandoff() {
        try { gmSet(GM_KEY_AF_HANDOFF, ''); } catch (e) {}
    }

    function readAutoFarmHandoff() {
        try {
            const raw = gmGet(GM_KEY_AF_HANDOFF, '');
            if (!raw) return null;
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!parsed || typeof parsed !== 'object') return null;
            if (Date.now() - (parsed.ts || 0) > AF_HANDOFF_TTL_MS) {
                clearAutoFarmHandoff();
                return null;
            }
            return parsed;
        } catch (e) {
            return null;
        }
    }

    function readOriginAfStore() {
        try {
            const raw = gmGet(GM_KEY_AF_STATE, '');
            if (!raw) return {};
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return (parsed && typeof parsed === 'object') ? parsed : {};
        } catch (e) {
            return {};
        }
    }

    function writeOriginAfEntry(entry) {
        try {
            const store = readOriginAfStore();
            const now = Date.now();
            for (const k of Object.keys(store)) {
                if (!store[k] || now - (store[k].ts || 0) > AF_STATE_TTL_MS) {
                    delete store[k];
                }
            }
            if (entry) {
                store[location.origin] = Object.assign({ ts: now, surveyKey: getSurveyIdentityKey() }, entry);
            } else {
                delete store[location.origin];
            }
            gmSet(GM_KEY_AF_STATE, JSON.stringify(store));
        } catch (e) {}
    }

    function isTrueAutoEnabled() {
        const raw = gmGet(GM_KEY_TRUE_AUTO, false);
        return raw === true || raw === 'true' || raw === 1 || raw === '1';
    }

    function setTrueAutoEnabled(enabled) {
        gmSet(GM_KEY_TRUE_AUTO, Boolean(enabled));
    }

    function isPauseOnCaptchaEnabled() {
        const raw = gmGet(GM_KEY_PAUSE_ON_CAPTCHA, true);
        if (raw === false || raw === 'false' || raw === 0 || raw === '0') return false;
        return true;
    }

    function setPauseOnCaptchaEnabled(enabled) {
        gmSet(GM_KEY_PAUSE_ON_CAPTCHA, Boolean(enabled));
    }

    function detectAyetScreenoutPage(cachedRoots = null) {
        try {
            const roots = cachedRoots || collectDocumentRoots();
            const hasAyetLoading = queryAllInRoots(
                roots,
                '[class*="Loading_container"]'
            ).some(el => isElementVisible(el));
            if (hasAyetLoading) return false;

            const hasFailureStatus = queryAllInRoots(
                roots,
                '[class*="SurveyFailureStatus_container"], [class*="SurveyFailureStatus_"]'
            ).some(el => isElementVisible(el));
            if (hasFailureStatus) return true;

            const isAyetHost = /(?:^|\.)ayet(?:studios)?\./i.test(location.hostname);
            const hasAyetBrand = isAyetHost || queryAllInRoots(
                roots,
                'img[alt*="ayetstudios" i], [class*="AyetLogo" i]'
            ).length > 0;
            if (!hasAyetBrand) return false;

            const hasAyetSurveyWall = queryAllInRoots(
                roots,
                '[class*="SurveyGrid_surveyContainer"], [class*="SurveyCard_container"], [class*="SurveyCard_startButton"]'
            ).some(el => isElementVisible(el));
            if (hasAyetSurveyWall) return true;

            const bodyText = (document.body?.innerText || '').slice(0, 3000);
            if (/\b(wasn'?t\s+a\s+match\s+for\s+your\s+profile|not\s+a\s+match\s+for\s+(?:this\s+survey|your\s+profile)|you'?ve\s+earned\s+a\s+bonus|for\s+your\s+effort,\s+you\s+earned|screened\s+out|disqualified|quota\s+full|choose\s+a\s+survey\s+to\s+earn)\b/i.test(bodyText)) {
                return true;
            }
        } catch (e) {}
        return false;
    }

    function isHardBlockedNonSurveySite(urlStr = location.href) {
        try {
            const u = new URL(urlStr, location.href);
            const host = u.hostname.toLowerCase();
            const path = u.pathname.toLowerCase();
            if (isOnWelcomePage()) return true;
            // Explicitly allow Google Forms & Microsoft Forms
            if (host === 'docs.google.com' && path.startsWith('/forms/')) return false;
            if (host === 'forms.gle' || host === 'forms.office.com' || host === 'forms.microsoft.com') return false;
            if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
            return /(?:^|\.)(?:github\.com|gist\.github\.com|githubusercontent\.com|gitlab\.com|bitbucket\.org|stackoverflow\.com|stackexchange\.com|npmjs\.com|greasyfork\.org|youtube\.com|youtu\.be|twitch\.tv|netflix\.com|hulu\.com|disneyplus\.com|max\.com|spotify\.com|soundcloud\.com|reddit\.com|discord\.com|discordapp\.com|twitter\.com|x\.com|instagram\.com|tiktok\.com|facebook\.com|messenger\.com|threads\.net|pinterest\.com|snapchat\.com|linkedin\.com|whatsapp\.com|telegram\.org|wikipedia\.org|wikimedia\.org|amazon\.com|ebay\.com|walmart\.com|target\.com|bestbuy\.com|etsy\.com|aliexpress\.com|chatgpt\.com|openai\.com|claude\.ai|anthropic\.com|gemini\.google\.com|aistudio\.google\.com|mail\.google\.com|drive\.google\.com|calendar\.google\.com|docs\.google\.com|sheets\.google\.com|slides\.google\.com|maps\.google\.com|meet\.google\.com|photos\.google\.com|accounts\.google\.com|www\.google\.com|google\.com|bing\.com|duckduckgo\.com|yahoo\.com|notion\.so|figma\.com|canva\.com|slack\.com|zoom\.us|dropbox\.com|icloud\.com|apple\.com|microsoft\.com|live\.com|outlook\.com|office\.com|cloudflare\.com|vercel\.com|netlify\.com|heroku\.com|stripe\.com|paypal\.com|chase\.com|bankofamerica\.com|wellsfargo\.com|steampowered\.com|store\.steampowered\.com|roblox\.com|epicgames\.com)$/i.test(host);
        } catch (e) {
            return false;
        }
    }

    function isKnownSurveySite(urlStr = location.href) {
        try {
            const u = new URL(urlStr, location.href);
            const host = u.hostname.toLowerCase();
            const path = u.pathname.toLowerCase();
            if (isHardBlockedNonSurveySite(urlStr)) return false;
            if (isPanelReturnOrUtilityUrl(urlStr)) return true;
            if (host === 'docs.google.com' && path.startsWith('/forms/')) return true;
            if (host === 'forms.gle' || host === 'forms.office.com' || host === 'forms.microsoft.com') return true;
            if (/(?:^|\.)(?:gain\.gg|primeearn\.com|prmin\.net|primeopinion\.com|primeopinions\.com|freecash\.com|heypiggy\.com|brandedsurveys\.com|attapoll\.com|cpx-research\.com|swagbucks\.com|ayetstudios\.com|ayet\.io|bitlabs\.ai|pollfish\.com|tapresearch\.com|theoremreach\.com|inbrain\.ai|your-surveys\.com|samplicio\.us|cint\.com|purespectrum\.com|spectrumsurveys\.com|dynata\.com|toluna\.com|ipsos\.com|ipsosinteractive\.com|qualtrics\.com|surveymonkey\.com|decipherinc\.com|focusvision\.com|forsta\.com|confirmit\.com|alchemer\.com|surveygizmo\.com|typeform\.com|jotform\.com|questionpro\.com|zohopublic\.com|sogosurvey\.com|sawtoothsoftware\.com|cloudresearch\.com|prolific\.com|prolific\.co|mturk\.com|intellisurvey\.com|kantar\.com|insightexpress\.com|trayistats\.com|opinionselite\.com|lightspeedresearch\.com|nielsen\.com|harrisx\.com|yougov\.com|savanta\.com|questmindshare\.com|researchnow\.com|maruvoice\.com|medallia\.com|delighted\.com|surveyjs\.io|usamp\.com|luc\.id|lucidhq\.com|zamplia\.com|sago\.com|schlesingergroup\.com|innovatemr\.com|opinionoutpost\.com|inboxdollars\.com|mypoints\.com|qmee\.com|five-surveys\.com|fivesurveys\.com|hey-cash\.com|heycash\.com|earnhaus\.com|surveys\.com|surveylion\.com|surveyrouter\.com|surveyb\.com|researchresults\.com|voxco\.com|neburesearch\.com|checkmarket\.com|snapsurveys\.com|questionworld\.com|panelbase\.net|acop\.com|globaltestmarket\.com|lifepointspanel\.com|mysurvey\.com|valopinions\.com|valuedopinions\.com|opinionworld\.com|e-rewards\.com|epollsurveys\.com|pineconeresearch\.com|mintvine\.com|crowdology\.com|panelpolls\.com|mobrog\.com|triaba\.com|surveoo\.com|surveyeah\.com|paidviewpoint\.com)$/i.test(host)) {
                return true;
            }
            if (/^(?:surveys?|panel|research|study|studies|poll|polls|feedback|questionnaire|screener|cawi|wix)\./i.test(host)) {
                return true;
            }
            if (/(?:^|\/)(?:survey|surveys|selfserve|jfe\/form|mriweb|cawi|questionnaire|screener|survey-clk)(?:\/|$|\?)/i.test(path)) {
                return true;
            }
            return false;
        } catch (e) {
            return false;
        }
    }

    function isLikelySurveyDom(cachedRoots = null) {
        if (isHardBlockedNonSurveySite()) return false;
        if (isKnownSurveySite()) return true;
        try {
            const roots = cachedRoots || collectDocumentRoots();
            if (isOfferWallPage(roots) || detectAyetScreenoutPage(roots)) return true;

            // 1. Known survey platform DOM fingerprints (zero-token, instant)
            const platformMarker = queryAllInRoots(
                roots,
                '.QuestionOuter, .QuestionBody, .cf-question, .cm-question, .sq-atm1d-widget, .sq-ranksort, .sq-cardrating-widget, .sd-question, .qartstool, .fir-icon, #NextButton, #cm-NextButton, #btn_continue, #movenextbtn, #sg_NextButton, #survey-button, a.survey-button, [data-test-id^="ps-"], ps-question-container, [class*="SurveyFailureStatus_"], [class*="SurveyGrid_surveyContainer"], form[action*="selfserve" i], form[action*="survey" i], input[name="sGizmoNextButton"], .survey-body, .survey-section'
            ).find(el => isElementVisible(el) || el.tagName === 'FORM' || el.tagName === 'INPUT');
            if (platformMarker) return true;

            // 2. Detected question blocks + survey navigation or survey vocabulary
            const blocks = findAllQuestionBlocksOnPage(roots);
            if (blocks.length > 0) {
                const hasSurveyNext = Boolean(findNextOrSubmitButton(roots, true));
                const bodySample = (document.body?.innerText || '').slice(0, 2500);
                const hasSurveyCopy = /\b(survey|questionnaire|qualify|screened\s+out|select\s+all\s+that\s+apply|strongly\s+agree|strongly\s+disagree|somewhat\s+agree|how\s+likely\s+are\s+you|thank\s+you\s+for\s+participating|your\s+responses?\s+will\s+be\s+kept\s+confidential|this\s+study)\b/i.test(bodySample);
                if (hasSurveyNext || hasSurveyCopy) return true;
            }
        } catch (e) {}
        return false;
    }

    function isNonGainOfferWallPage(roots = null) {
        try {
            if (isGainSurveyWallUrl(location.href)) return false;
            const docRoots = roots || [document];
            if (detectAyetScreenoutPage(docRoots)) return true;

            // Never misclassify an active CPX/PrimeEarn pre-survey questionnaire as an offer wall
            const hasActivePreSurveyForm = queryAllInRoots(
                docRoots,
                'form#submitquestion, form#startSurvey, form.servay-form, [data-test-id="ps-qualification-next-button"], [data-test-id="ps-start-survey-btn"], [data-test-id="ps-question-answers-wrapper"], [data-test-id="ps-skip-question-button"], [data-test-id="ps-common-actions-button"]'
            ).some(el => isElementVisible(el));
            if (hasActivePreSurveyForm) return false;

            // CPX Research survey list wall (.point-card cards / "Choose a survey" / "#transactionmessage" screenout)
            const cpxCards = queryAllInRoots(docRoots, '.point-card[id^="survey_card_"]').filter(el => isElementVisible(el));
            if (cpxCards.length >= 1) return true;

            // PrimeEarn survey list wall (including loading/dashboard state showing Your income / Best Match / Short Surveys / Most Coins)
            const primeCards = queryAllInRoots(docRoots, '.list-item.survey-item[data-test-id^="ps-survey-"]').filter(el => isElementVisible(el));
            if (primeCards.length >= 2) return true;
            if (/(?:^|\.)primeearn\.com$/i.test(location.hostname)) {
                const wallTxt = (document.body?.innerText || '').slice(0, 1500);
                if (/\b(?:best\s+match|short\s+surveys|most\s+coins)\b/i.test(wallTxt) && /\b(?:your\s+income|coins)\b/i.test(wallTxt)) {
                    return true;
                }
            }
        } catch (e) {}
        return false;
    }

    function isOfferWallPage(roots = null) {
        try {
            if (!isGainSurveyWallUrl(location.href)) return false;
            const docRoots = roots || [document];
            if (detectAyetScreenoutPage(docRoots)) return false;
            return true;
        } catch (e) {}
        return false;
    }

    function readRecentPickedSurveys() {
        try {
            const raw = gmGet(GM_KEY_RECENT_SURVEYS, '');
            const arr = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
            if (!Array.isArray(arr)) return [];
            const now = Date.now();
            return arr.filter(it => it && it.id && (now - (it.ts || 0)) <= 5 * 60 * 1000);
        } catch (e) {
            return [];
        }
    }

    function markSurveyPicked(id) {
        if (!id) return;
        const recent = readRecentPickedSurveys().filter(it => it.id !== id);
        recent.push({ id, ts: Date.now() });
        try { gmSet(GM_KEY_RECENT_SURVEYS, JSON.stringify(recent.slice(-20))); } catch (e) {}
    }

    function findOfferWallSurveyCards(roots) {
        const seen = new Set();
        const cards = [];

        const primeCards = queryAllInRoots(roots, '.list-item.survey-item[data-test-id^="ps-survey-"]')
            .filter(el => isElementVisible(el) && !isHudElement(el));
        for (const el of primeCards) {
            if (seen.has(el)) continue;
            seen.add(el);
            const id = el.getAttribute('data-test-id') || '';
            const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
            const minM = txt.match(/\b(\d+)\s*min\b/i);
            const rewardM = txt.match(/\b(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:coins?|pts|points)\b|\$(\d+(?:\.\d+)?)/i);
            const mins = minM ? Math.max(1, parseInt(minM[1], 10)) : 12;
            const reward = rewardM ? parseFloat((rewardM[1] || rewardM[2] || '0').replace(/,/g, '')) : 0;
            const score = (reward / mins) + (/\bnew\b/i.test(txt) ? 2 : 0);
            cards.push({ el, id: id || txt.slice(0, 60), text: txt, score });
        }

        // CPX Research survey dashboard: .point-card with onclick="update_survey_details_clicked('ID')"
        if (cards.length === 0) {
            const cpxCards = queryAllInRoots(roots, '.point-card[id^="survey_card_"]')
                .filter(el => isElementVisible(el) && !isHudElement(el));
            for (const el of cpxCards) {
                if (seen.has(el)) continue;
                seen.add(el);
                const cardId = (el.id || '').replace('survey_card_', '') || '';
                const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
                const payoutEl = el.querySelector('h4');
                const payoutM = payoutEl ? (payoutEl.textContent || '').match(/\+?\s*(\d+(?:,\d{3})*)/i) : null;
                const reward = payoutM ? parseFloat(payoutM[1].replace(/,/g, '')) : 0;
                const timeEl = el.querySelector('.time h5');
                const timeM = timeEl ? (timeEl.textContent || '').match(/~?\s*(\d+)/i) : null;
                const mins = timeM ? Math.max(1, parseInt(timeM[1], 10)) : 12;
                const starCount = el.querySelectorAll('.stars-checked').length;
                const score = (reward / mins) + (starCount >= 4 ? 2 : 0);
                cards.push({ el, id: cardId || txt.slice(0, 60), text: txt, score });
            }
        }

        if (cards.length === 0) {
            const gainCards = queryAllInRoots(roots, 'a[href*="/survey-clk/"]')
                .filter(el => isElementVisible(el) && !isHudElement(el));
            for (const el of gainCards) {
                if (seen.has(el)) continue;
                seen.add(el);
                const href = el.getAttribute('href') || '';
                const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
                const minM = txt.match(/\b(\d+)\s*min\b/i);
                const mins = minM ? Math.max(1, parseInt(minM[1], 10)) : 0;
                const hrefRewardM = href.match(/\/survey-clk\/[^/]+\/[^/]+\/[^/]+\/(\d+(?:\.\d+)?)(?:[/?#]|$)/i);
                const rewardNodes = Array.from(el.querySelectorAll('[class*="coins" i], [class*="reward" i], [class*="payout" i]'));
                const rewardTxt = rewardNodes.map(n => (n.textContent || '').trim()).find(t => /^\d+(?:,\d{3})*(?:\.\d+)?$/.test(t)) || '';
                const trailingNumM = txt.replace(/\b\d+\s*min\b/ig, ' ').match(/\b(\d+(?:,\d{3})*(?:\.\d+)?)\b/);
                const rewardRaw = rewardTxt || (hrefRewardM ? hrefRewardM[1] : (trailingNumM ? trailingNumM[1] : '0'));
                const reward = parseFloat(String(rewardRaw).replace(/,/g, '')) || 0;
                const idMatch = href.match(/\/survey-clk\/([^/?#]+\/\d+)/i);
                const id = idMatch ? idMatch[1] : (href || txt.slice(0, 60));

                const providerImg = el.querySelector('img[class*="providerIcon" i], img[alt]:not([alt=""])');
                const providerImgAlt = (providerImg?.getAttribute('alt') || '').trim();
                const hrefProvM = href.match(/\/survey-clk\/([^/?#]+)/i);
                const rawProv = (providerImgAlt || (hrefProvM ? decodeURIComponent(hrefProvM[1]) : '') || '').trim().toLowerCase();
                const providerKey = rawProv.replace(/[^a-z0-9]+/g, '') || 'other';

                // Parse star rating from Lucide star SVGs (full filled star = 1, halfStarForeground = 0.5, brand-surface = 0)
                let stars = 0;
                const starSvgs = Array.from(el.querySelectorAll('svg.lucide-star, svg[class*="star" i]'));
                for (const svg of starSvgs) {
                    const cls = typeof svg.className === 'string' ? svg.className : (svg.className?.baseVal || '');
                    if (/halfStarBackground/i.test(cls)) continue;
                    const fill = (svg.getAttribute('fill') || '').trim().toLowerCase();
                    const isFilled = Boolean(fill && fill !== 'none' && fill !== 'transparent' && !fill.includes('brand-surface'));
                    if (!isFilled) continue;
                    if (/halfStarForeground/i.test(cls) || svg.closest('[class*="halfStarContainer" i]')) {
                        stars += 0.5;
                    } else {
                        stars += 1;
                    }
                }

                const effMins = mins > 0 ? mins : 12;
                const cpm = reward / effMins;
                // Brand-agnostic score driven purely by stars, coins/min, and total coins
                const score = Math.min(cpm, 180) + (stars * 20) + Math.min(reward / 50, 30);
                cards.push({ el, id, text: txt, score, cpm, isGainCard: true, providerKey, mins, stars, reward });
            }
        }

        if (cards.length === 0) {
            const genericCandidates = queryAllInRoots(
                roots,
                'a, button, [role="button"], [class*="survey" i], [class*="offer" i]'
            ).filter(el => {
                if (!isElementVisible(el) || isHudElement(el) || isInsideMediaPlayerChrome(el) || el.closest('header, nav, footer, [role="banner"], [role="navigation"]')) return false;
                const r = el.getBoundingClientRect();
                if (r.width < 110 || r.height < 42 || r.height > 230 || el.children.length > 10) return false;
                const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
                return /\b\d+\s*min\b/i.test(txt) && /\b(coins?|pts|points|usd|cents?)\b|\$\s*\d/i.test(txt) && txt.length < 140;
            });
            for (const el of genericCandidates) {
                if (cards.some(c => c.el.contains(el) || el.contains(c.el))) continue;
                const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
                const minM = txt.match(/\b(\d+)\s*min\b/i);
                const rewardM = txt.match(/\b(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:coins?|pts|points)\b|\$(\d+(?:\.\d+)?)/i);
                const mins = minM ? Math.max(1, parseInt(minM[1], 10)) : 12;
                const reward = rewardM ? parseFloat((rewardM[1] || rewardM[2] || '0').replace(/,/g, '')) : 0;
                const id = el.getAttribute('data-test-id') || el.getAttribute('data-testid') || el.getAttribute('href') || txt.slice(0, 60);
                cards.push({ el, id, text: txt, score: reward / mins });
            }
        }

        return cards;
    }

    function isExternalSurveyReferrer(refStr) {
        if (!refStr) return false;
        try {
            const refUrl = new URL(refStr);
            if (refUrl.origin === location.origin) return false;
            if (isConfiguredWelcomeUrl(WELCOME_PAGE_URL)) {
                const welcomeOrigin = new URL(WELCOME_PAGE_URL).origin;
                if (refUrl.origin === welcomeOrigin) return false;
            }
            if (/(?:^|\.)(?:google|bing|duckduckgo|yahoo|github|greasyfork)\./i.test(refUrl.hostname)) return false;
            return true;
        } catch (e) {
            return false;
        }
    }

    function readAutoFarmFlag() {
        if (isOnWelcomePage() || isHardBlockedNonSurveySite()) return false;
        const onOfferWall = isOfferWallPage();
        const trueAuto = isTrueAutoEnabled();
        const currentKey = getSurveyIdentityKey();
        const entry = readOriginAfStore()[location.origin];

        // Never resume in a tab that was backgrounded by another Chrome tab
        if (document.hidden && (isOtherChromeTabForeground() || isOtherTabLockActive())) {
            return false;
        }

        // Offer walls (gain.gg/surveys, PrimeEarn, CPX): NEVER auto-start when manually opened or refreshed.
        // Only engage True Auto when explicitly returning from a failed/CAPTCHA survey or an in-tab redirect from an active survey.
        if (onOfferWall) {
            // Always clear any stale origin-level Auto-Farm entry for offer walls so fresh visits stay manual
            if (entry) writeOriginAfEntry(null);
            if (!trueAuto) {
                clearAutoFarmHandoff();
                return false;
            }
            const handoff = readAutoFarmHandoff();
            if (!handoff || handoff.fromOfferWall) {
                return false;
            }
            const ageMs = Date.now() - (handoff.ts || 0);
            const isExplicitFailureReturn = Boolean(handoff.trueAutoReturn) && ageMs <= 30000;
            const isDirectSurveyRedirect = Boolean(handoff.navigating) &&
                handoff.fromOrigin !== location.origin &&
                ageMs <= 20000 &&
                !hasActiveSurveyLockElsewhere() &&
                isExternalSurveyReferrer(document.referrer);

            if (isExplicitFailureReturn || isDirectSurveyRedirect) {
                clearAutoFarmHandoff();
                clearSessionMemory();
                return 'redirect';
            }
            return false;
        }

        // Cross-origin redirect handoff (offer-wall -> survey or survey A -> survey B in active tab)
        const handoff = readAutoFarmHandoff();
        if (handoff && !handoff.trueAutoReturn && handoff.fromOrigin !== location.origin && (!entry || (handoff.ts || 0) >= (entry.ts || 0))) {
            const bootRoots = collectDocumentRoots();
            if (detectEndOfSurveyPage(bootRoots) && !detectSurveyFailureEndPage(bootRoots) && !isTrueAutoEnabled()) {
                clearAutoFarmHandoff();
                return false;
            }
            let navType = 'navigate';
            try {
                const navEntry = performance.getEntriesByType?.('navigation')?.[0];
                if (navEntry && navEntry.type) navType = navEntry.type;
            } catch (e) {}
            if (navType !== 'back_forward') {
                const startedFromWall = Boolean(handoff.fromOfferWall);
                clearAutoFarmHandoff();
                if (startedFromWall) {
                    clearSessionMemory();
                    clearRedirectTrail();
                }
                writeOriginAfEntry({ active: true, sig: '', count: 0, surveyKey: currentKey });
                return 'redirect';
            }
        }

        if (entry && entry.active && (Date.now() - (entry.ts || 0)) <= AF_STATE_TTL_MS) {
            if (entry.surveyKey && currentKey && entry.surveyKey !== currentKey) {
                clearSessionMemory();
                writeOriginAfEntry({ active: true, sig: '', count: 0, surveyKey: currentKey });
                return 'redirect';
            }
            return 'resume';
        }

        // True Auto safeguard: if we land on a screenout-reroute page (e.g. r.prmin.net) and True Auto is ON,
        // auto-boot even if an intermediate redirect hop consumed or dropped the cross-origin handoff token.
        if (trueAuto && !isOfferWallPage() && findScreenoutRerouteContinueLink()) {
            clearAutoFarmHandoff();
            writeOriginAfEntry({ active: true, sig: '', count: 0, surveyKey: currentKey });
            return 'redirect';
        }
        return false;
    }

    function writeAutoFarmFlag(enabled) {
        if (!enabled || isOfferWallPage()) {
            writeOriginAfEntry(null);
        } else {
            const prev = readOriginAfStore()[location.origin] || {};
            writeOriginAfEntry({ active: true, sig: prev.sig || '', count: prev.count || 0, surveyKey: getSurveyIdentityKey() });
        }
    }

    window.addEventListener('pagehide', () => {
        stopCaptchaAlert();
        clearGainWallAliveIfOwner();
        if (autoFarmActive && !abortRequested) {
            const onWall = isOfferWallPage();
            stampAutoFarmHandoff(onWall, false, { navigating: !onWall });
            releaseActiveTabLock(false);
        }
    });
    window.addEventListener('beforeunload', () => {
        clearGainWallAliveIfOwner();
        if (autoFarmActive && !abortRequested) {
            const onWall = isOfferWallPage();
            stampAutoFarmHandoff(onWall, false, { navigating: !onWall });
            releaseActiveTabLock(false);
        }
    });
    if (!isSubFrame && !document.hidden) stampVisibleChromeTab();
    window.addEventListener('focus', () => {
        stampVisibleChromeTab();
        heartbeatGainWallAlive();
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            stampVisibleChromeTab();
            heartbeatGainWallAlive();
            return;
        }
        if (autoFarmActive && !abortRequested) {
            const onWall = isOfferWallPage();
            stampAutoFarmHandoff(onWall);
            // Only pause when another Chrome tab actually took focus (switching to Discord keeps this tab running)
            setTimeout(() => {
                if (document.hidden && autoFarmActive && !abortRequested && !isOfferWallPage() && isOtherChromeTabForeground()) {
                    releaseActiveTabLock(false);
                    pauseAsOtherTab('Paused: tab in background');
                }
            }, 250);
        }
    });

    function readReloadStuckState() {
        const entry = readOriginAfStore()[location.origin];
        if (!entry || (Date.now() - (entry.ts || 0)) > AF_STATE_TTL_MS) {
            return { sig: '', count: 0 };
        }
        return { sig: String(entry.sig || ''), count: parseInt(entry.count, 10) || 0 };
    }

    function writeReloadStuckState(sig, count) {
        const prev = readOriginAfStore()[location.origin];
        const active = prev ? Boolean(prev.active) : autoFarmActive;
        if (!active && (!sig || count <= 0)) {
            writeOriginAfEntry(null);
            return;
        }
        writeOriginAfEntry({
            active,
            sig: (!sig || count <= 0) ? '' : String(sig),
            count: (!sig || count <= 0) ? 0 : count
        });
    }

    function randomBetween(minMs, maxMs) {
        return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
    }

    async function maybeRandomHumanPause(chance, label = 'Auto-Farm: pacing...', dotType = 'farming') {
        if (!RANDOM_PAUSE.enabled || abortRequested) return false;
        if (Math.random() >= chance) return false;
        const now = Date.now();
        if (now - lastRandomPauseAt < RANDOM_PAUSE.cooldownMs) return false;

        const ms = randomBetween(RANDOM_PAUSE.minMs, RANDOM_PAUSE.maxMs);
        lastRandomPauseAt = now + ms;
        updateHUD(`${label} (${(ms / 1000).toFixed(1)}s)`, dotType);
        await abortableSleep(ms);
        return true;
    }

    // --- Single-Pass Shadow DOM & Same-Origin Iframe Root Collector ---
    function collectDocumentRoots(root = document, acc = []) {
        if (!root || acc.includes(root)) return acc;
        acc.push(root);
        const nodes = root.querySelectorAll('*');
        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            if (node.shadowRoot) collectDocumentRoots(node.shadowRoot, acc);
            if (node.tagName === 'IFRAME' || node.tagName === 'FRAME') {
                try {
                    const doc = node.contentDocument;
                    if (doc && doc.documentElement) collectDocumentRoots(doc, acc);
                } catch (e) {}
            }
        }
        return acc;
    }

    function queryAllInRoots(roots, selector) {
        const results = [];
        for (let i = 0; i < roots.length; i++) {
            try {
                const found = roots[i].querySelectorAll(selector);
                for (let j = 0; j < found.length; j++) results.push(found[j]);
            } catch (e) {}
        }
        return results;
    }

    function triggerAbort(customMessage = 'Stopped', msgType = 'error') {
        stopCaptchaAlert();
        abortRequested = true;
        autoFarmActive = false;
        writeAutoFarmFlag(false);
        clearAutoFarmHandoff();
        clearRedirectTrail();
        releaseActiveTabLock(true);

        for (const req of activeXhrs) {
            try {
                if (req && typeof req.abort === 'function') req.abort();
            } catch (e) {}
        }
        activeXhrs.clear();

        for (const wake of activeSleepResolvers) {
            try { wake(); } catch (e) {}
        }
        activeSleepResolvers.clear();

        isProcessing = false;
        syncGUIProcessingState();
        updateHUD(customMessage, msgType, 2500);
    }

    function isApiRateLimitError(status, msg = '', errorStatus = '') {
        if (status === 429) return true;
        if (/RESOURCE_EXHAUSTED/i.test(String(errorStatus || ''))) return true;
        return /\b(quota|rate\s*limit|too\s*many\s*requests|resource[_\s]*exhausted|exceeded\s+your\s+current\s+quota|limit\s+exceeded)\b/i.test(String(msg || ''));
    }

    function readGlobalKillTimestamp() {
        try {
            const raw = gmGet(GM_KEY_GLOBAL_KILL, '');
            if (!raw) return 0;
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return Number(parsed?.ts) || 0;
        } catch (e) {
            return 0;
        }
    }

    function hasGlobalKillSince(sinceTs) {
        if (!sinceTs) return false;
        return readGlobalKillTimestamp() >= sinceTs;
    }

    function executeLocalHardStop(customMessage = 'Stopped: API limit') {
        stopCaptchaAlert();
        abortRequested = true;
        autoFarmActive = false;
        isProcessing = false;

        for (const req of activeXhrs) {
            try {
                if (req && typeof req.abort === 'function') req.abort();
            } catch (e) {}
        }
        activeXhrs.clear();

        for (const wake of activeSleepResolvers) {
            try { wake(); } catch (e) {}
        }
        activeSleepResolvers.clear();

        syncGUIProcessingState();
        if (hudElement || !isOnWelcomePage()) {
            updateHUD(customMessage, 'error', 0);
        }
    }

    function triggerGlobalApiLimitStop(reason = 'API limit reached') {
        lastSolveHadError = true;
        lastErrorWasApiLimit = true;
        // Wipe ALL origins' Auto-Farm state & handoffs so no tab or redirect can continue
        try { gmSet(GM_KEY_AF_STATE, '{}'); } catch (e) {}
        clearAutoFarmHandoff();
        releaseActiveTabLock(true);
        try {
            gmSet(GM_KEY_GLOBAL_KILL, JSON.stringify({
                ts: Date.now(),
                id: `${TAB_ID}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                fromTab: TAB_ID,
                reason: String(reason || 'API limit reached')
            }));
        } catch (e) {}
        executeLocalHardStop('Stopped: API limit');
    }

    function isClosableSurveyOrRouterTab() {
        if (isSubFrame || isGainSurveyWallUrl() || isHardBlockedNonSurveySite() || isOnWelcomePage()) return false;
        if (isAutoFarmSessionTab()) return true;
        if (isNonGainOfferWallPage()) return true;
        const host = location.hostname.toLowerCase();
        if (/(?:^|\.)(?:cpx-research\.com|ayetstudios\.com|ayet\.io|primeearn\.com|r\.prmin\.net|samplicio\.us|cint\.com|purespectrum\.com|spectrumsurveys\.com|dynata\.com|toluna\.com|decipherinc\.com|qualtrics\.com|questmindshare\.com|insightexpress\.com|kantar\.com|trayistats\.com|opinionselite\.com)$/i.test(host)) {
            return true;
        }
        return false;
    }

    function initGlobalKillListener() {
        try {
            if (typeof GM_addValueChangeListener === 'function') {
                GM_addValueChangeListener(GM_KEY_GLOBAL_KILL, (name, oldVal, newVal, remote) => {
                    if (!newVal) return;
                    lastErrorWasApiLimit = true;
                    if (autoFarmActive || isProcessing || activeXhrs.size > 0 || activeSleepResolvers.size > 0) {
                        executeLocalHardStop('Stopped: API limit');
                    }
                });

                // Close ALL intermediate redirect / survey tabs (e.g. Tab 2 CPX-RESEARCH) so only Tab 1 (gain.gg/surveys) remains
                GM_addValueChangeListener(GM_KEY_CLOSE_SURVEY_TABS, (name, oldVal, newVal, remote) => {
                    if (!newVal || isSubFrame) return;
                    let payload = null;
                    try { payload = typeof newVal === 'string' ? JSON.parse(newVal) : newVal; } catch (e) { return; }
                    if (!payload || !payload.ts || (Date.now() - payload.ts) > 10000) return;
                    if (payload.ts < TAB_BOOTED_AT) return;
                    if (isGainSurveyWallUrl()) return;
                    // If no gain.gg tab exists, the sender tab stays open to redirect itself in-place
                    if (!payload.hasGainWall && payload.senderTabId === TAB_ID) return;
                    if (!isClosableSurveyOrRouterTab()) return;

                    pauseAsOtherTab('Closing -> gain.gg');
                    try { window.close(); } catch (e) {}
                    setTimeout(() => { try { window.close(); } catch (e) {} }, 140);
                    setTimeout(() => { try { window.close(); } catch (e) {} }, 380);
                });

                // Wake up Tab 1 (gain.gg/surveys) when all survey tabs close so True Auto picks the next survey
                GM_addValueChangeListener(GM_KEY_GAIN_WALL_RESUME, (name, oldVal, newVal, remote) => {
                    if (!newVal || isSubFrame || !isGainSurveyWallUrl()) return;
                    if (!isTrueAutoEnabled()) return;
                    heartbeatGainWallAlive();
                    setTimeout(() => {
                        if (!isGainSurveyWallUrl() || !isTrueAutoEnabled()) return;
                        if (!autoFarmActive && !autoFarmLoopRunning && !document.hidden) {
                            startAutoFarm('redirect');
                        }
                    }, 900);
                });

                // Wake any CAPTCHA wait loop immediately when reCAPTCHA bframe reports rc-doscaptcha ("Try again later")
                GM_addValueChangeListener(GM_KEY_CAPTCHA_LOCKOUT, (name, oldVal, newVal, remote) => {
                    if (!newVal || isSubFrame) return;
                    for (const wake of activeSleepResolvers) {
                        try { wake(); } catch (e) {}
                    }
                });
            }
        } catch (e) {}
    }
    initGlobalKillListener();

    function returnToWallForTrueAuto(reason = 'Survey failed', msgType = 'error', opts = {}) {
        const onGainWall = isGainSurveyWallUrl(location.href);
        const shouldReturnToWall = isTrueAutoEnabled() && !onGainWall;
        console.warn(`[Survey Solver] True Auto exit: reason="${reason}", url="${location.href}"`);
        triggerAbort(shouldReturnToWall ? `True Auto (${reason}) -> gain.gg` : `Stopped: ${reason}`, msgType);
        if (!shouldReturnToWall) return false;
        const hadAnyAnswersInSession = readSessionMemory().length > 0;
        const isZeroQuestionDeadLink = !hadAnyAnswersInSession && !/finished|complete/i.test(String(reason || ''));
        recordScreenoutCooldown(reason, isZeroQuestionDeadLink);
        try {
            const gainWallAlreadyOpen = hasLiveGainWallTabElsewhere();
            const dashboardUrl = 'https://gain.gg/surveys';

            // Broadcast to close EVERY other open survey/redirect tab (e.g. Tab 2 CPX-RESEARCH)
            try {
                gmSet(GM_KEY_CLOSE_SURVEY_TABS, JSON.stringify({
                    ts: Date.now(),
                    nonce: Math.random().toString(36).slice(2, 8),
                    senderTabId: TAB_ID,
                    hasGainWall: gainWallAlreadyOpen,
                    reason: String(reason || 'failed')
                }));
            } catch (e) {}

            if (gainWallAlreadyOpen) {
                // Tab 1 (gain.gg/surveys) is already open: wake it up and close this tab — NEVER open a duplicate gain.gg tab!
                try {
                    gmSet(GM_KEY_GAIN_WALL_RESUME, JSON.stringify({
                        ts: Date.now(),
                        nonce: Math.random().toString(36).slice(2, 8),
                        reason: String(reason || 'failed')
                    }));
                } catch (e) {}
                try { window.close(); } catch (e) {}
                setTimeout(() => { try { window.close(); } catch (e) {} }, 150);
                setTimeout(() => { try { window.close(); } catch (e) {} }, 400);
            } else {
                // No gain.gg/surveys tab exists: all other survey tabs close themselves, and THIS single tab redirects in-place
                stampAutoFarmHandoff(false, true, { trueAutoReturn: true, reason: String(reason || 'failed') });
                setTimeout(() => {
                    try { location.href = dashboardUrl; } catch (e) {}
                }, 180);
            }
            return true;
        } catch (e) {
            return false;
        }
    }

    let captchaTitleTimer = null;
    let captchaOriginalTitle = '';

    function startCaptchaAlert() {
        try {
            if (!captchaTitleTimer) {
                captchaOriginalTitle = document.title || 'Survey';
                let flashOn = true;
                document.title = `⚠️ [CAPTCHA] ${captchaOriginalTitle}`;
                captchaTitleTimer = setInterval(() => {
                    flashOn = !flashOn;
                    document.title = flashOn ? `⚠️ [CAPTCHA] ${captchaOriginalTitle}` : captchaOriginalTitle;
                }, 1000);
            }
        } catch (e) {}

        try {
            if (typeof GM_notification === 'function') {
                GM_notification({
                    title: 'CAPTCHA Detected — Survey Solver',
                    text: 'Solve the CAPTCHA to automatically resume Auto-Farm.',
                    timeout: 8000,
                    onclick: () => { try { window.focus(); } catch (e) {} }
                });
                return;
            }
        } catch (e) {}

        try {
            if (typeof Notification === 'function' && Notification.permission === 'granted') {
                const n = new Notification('CAPTCHA Detected — Survey Solver', {
                    body: 'Solve the CAPTCHA to automatically resume Auto-Farm.'
                });
                n.onclick = () => { try { window.focus(); } catch (e) {} };
                setTimeout(() => { try { n.close(); } catch (e) {} }, 8000);
            }
        } catch (e) {}
    }

    function stopCaptchaAlert() {
        if (captchaTitleTimer) {
            clearInterval(captchaTitleTimer);
            captchaTitleTimer = null;
            if (captchaOriginalTitle) {
                try { document.title = captchaOriginalTitle; } catch (e) {}
            }
            captchaOriginalTitle = '';
        }
    }

    async function handleCaptchaEncounter() {
        // If True Auto is ON and "Pause on CAPTCHA" is OFF -> close tab & return to gain.gg/surveys
        if (isTrueAutoEnabled() && !isPauseOnCaptchaEnabled()) {
            stopCaptchaAlert();
            returnToWallForTrueAuto('CAPTCHA', 'error');
            return 'closed';
        }

        // Otherwise: pause cleanly at the CAPTCHA, alert via title flash + notification,
        // and automatically resume Auto-Farm as soon as the user solves it.
        startCaptchaAlert();
        writeAutoFarmFlag(true);
        stampAutoFarmHandoff();
        updateHUD('Paused: solve CAPTCHA', 'error');

        const startUrl = location.href;
        const encounterStartedAt = Date.now();
        let clearStreak = 0;

        const hasRecentCaptchaLockout = () => {
            try {
                const raw = gmGet(GM_KEY_CAPTCHA_LOCKOUT, '');
                if (!raw) return false;
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                const ts = Number(parsed?.ts) || 0;
                return ts >= (encounterStartedAt - 4000) && (Date.now() - ts) < 60000;
            } catch (e) {
                return false;
            }
        };

        while (autoFarmActive && !abortRequested) {
            if (hasGlobalKillSince(autoFarmStartedAt)) {
                stopCaptchaAlert();
                executeLocalHardStop('Stopped: API limit');
                return 'aborted';
            }
            // Instant exit if reCAPTCHA bframe reported "Try again later" (rc-doscaptcha)
            if (hasRecentCaptchaLockout()) {
                try { gmSet(GM_KEY_CAPTCHA_LOCKOUT, ''); } catch (e) {}
                stopCaptchaAlert();
                if (isTrueAutoEnabled()) {
                    returnToWallForTrueAuto('CAPTCHA locked out', 'error');
                    return 'closed';
                }
                triggerAbort('Stopped: CAPTCHA locked out', 'error');
                return 'aborted';
            }
            // If user toggled "Pause on CAPTCHA" OFF while True Auto is ON, honor it immediately
            if (isTrueAutoEnabled() && !isPauseOnCaptchaEnabled()) {
                stopCaptchaAlert();
                returnToWallForTrueAuto('CAPTCHA', 'error');
                return 'closed';
            }
            heartbeatActiveTabLock('survey');
            stampAutoFarmHandoff();

            await abortableSleep(700);
            if (abortRequested || !autoFarmActive) {
                stopCaptchaAlert();
                return 'aborted';
            }

            if (location.href !== startUrl) {
                stopCaptchaAlert();
                updateHUD('CAPTCHA solved: resuming...', 'farming');
                await abortableSleep(700);
                return 'resumed';
            }

            const liveRoots = collectDocumentRoots();
            const liveBlocks = findAllQuestionBlocksOnPage(liveRoots);
            const stillBlocked = detectBlockingCaptcha(liveRoots, liveBlocks.length > 0);
            if (!stillBlocked) {
                clearStreak++;
                // Require 2 consecutive clear checks (~1.4s) so checkbox -> image challenge transitions don't false-trigger
                if (clearStreak >= 2) {
                    stopCaptchaAlert();
                    updateHUD('CAPTCHA solved: resuming...', 'farming');
                    await abortableSleep(750);
                    return 'resumed';
                }
            } else {
                clearStreak = 0;
            }
        }

        stopCaptchaAlert();
        return 'aborted';
    }

    function abortableSleep(ms) {
        if (abortRequested) return Promise.resolve();
        return new Promise((resolve) => {
            let timer = null;
            const wake = () => {
                if (timer !== null) clearTimeout(timer);
                activeSleepResolvers.delete(wake);
                resolve();
            };
            activeSleepResolvers.add(wake);
            timer = setTimeout(wake, ms);
        });
    }

    function isHudElement(el) {
        if (!el || !hudHost) return false;
        if (el === hudHost) return true;
        try {
            if (hudHost.contains(el)) return true;
            const root = el.getRootNode ? el.getRootNode() : null;
            if (root && root.host && root.host === hudHost) return true;
        } catch (e) {}
        return false;
    }

    function getHudStyleCss() {
        return `
            :host {
                all: initial;
                position: fixed;
                right: 0;
                bottom: 0;
                width: 0;
                height: 0;
                overflow: visible;
                z-index: 2147483647;
                pointer-events: none;
            }
            .pill {
                position: fixed;
                bottom: 20px;
                right: 20px;
                pointer-events: auto;
                display: flex;
                align-items: center;
                gap: 6px;
                padding: 6px 8px 6px 12px;
                border-radius: 9999px;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
                font-size: 13px;
                font-weight: 500;
                line-height: 1;
                color: #ececec;
                background: rgba(33, 33, 33, 0.92);
                backdrop-filter: blur(12px);
                -webkit-backdrop-filter: blur(12px);
                box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.08);
                user-select: none;
                transition: transform 0.28s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.22s ease, padding 0.25s ease;
                max-width: calc(100vw - 16px);
                opacity: 0.96;
            }
            .pill:hover {
                opacity: 1;
                box-shadow: 0 10px 32px rgba(0, 0, 0, 0.36), 0 0 0 1px rgba(255, 255, 255, 0.14);
            }
            .pill.min {
                padding: 6px;
            }
            .pill.min .col {
                display: none !important;
            }
            .drag {
                display: inline-flex;
                align-items: center;
                gap: 8px;
                cursor: grab;
                padding-right: 4px;
            }
            .drag:active {
                cursor: grabbing;
            }
            .dot {
                width: 8px;
                height: 8px;
                border-radius: 50%;
                background-color: #10a37f;
                flex-shrink: 0;
                transition: background-color 0.25s ease, transform 0.25s ease;
            }
            .dot.working {
                background-color: #f59e0b;
                animation: p 1.2s infinite ease-in-out;
            }
            .dot.active {
                background-color: #10a37f;
            }
            .dot.farming {
                background-color: #10a37f;
                animation: p 1.4s infinite ease-in-out;
            }
            .dot.error {
                background-color: #ef4444;
            }
            .dot.info {
                background-color: #ececec;
            }
            @keyframes p {
                0%, 100% { transform: scale(1); opacity: 1; }
                50% { transform: scale(1.35); opacity: 0.55; }
            }
            .txt {
                max-width: 155px;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                color: #d4d4d4;
                font-size: 12.5px;
                letter-spacing: -0.01em;
                transition: color 0.2s ease;
            }
            .div {
                width: 1px;
                height: 16px;
                background: rgba(255, 255, 255, 0.1);
                margin: 0 2px;
            }
            .b {
                appearance: none;
                border: none;
                outline: none;
                background: rgba(255, 255, 255, 0.07);
                color: #ececec;
                font-family: inherit;
                font-size: 12px;
                font-weight: 500;
                padding: 6px 11px;
                border-radius: 9999px;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                gap: 5px;
                transition: background 0.16s ease, transform 0.12s ease, color 0.16s ease, box-shadow 0.16s ease;
            }
            .b:hover {
                background: rgba(255, 255, 255, 0.14);
            }
            .b:active {
                transform: scale(0.95);
            }
            .bp {
                background: #ececec;
                color: #171717;
                font-weight: 600;
            }
            .bp:hover {
                background: #ffffff;
            }
            .bs {
                background: rgba(239, 68, 68, 0.18);
                color: #fca5a5;
                box-shadow: inset 0 0 0 1px rgba(239, 68, 68, 0.35);
            }
            .bs:hover {
                background: rgba(239, 68, 68, 0.28);
                color: #ffffff;
            }
            .ba {
                background: rgba(16, 163, 127, 0.22);
                color: #6ee7b7;
                box-shadow: inset 0 0 0 1px rgba(16, 163, 127, 0.5);
            }
            .ba:hover {
                background: rgba(16, 163, 127, 0.32);
                color: #ffffff;
            }
            .bi {
                padding: 6px;
                width: 26px;
                height: 26px;
                justify-content: center;
                background: transparent;
                color: #9b9b9b;
            }
            .bi:hover {
                background: rgba(255, 255, 255, 0.08);
                color: #ececec;
            }
        `;
    }

    function syncGUIProcessingState() {
        if (!hudElement) return;
        const busy = isProcessing || autoFarmActive;
        if (solveBtnEl && abortBtnEl) {
            if (busy) {
                solveBtnEl.style.display = 'none';
                abortBtnEl.style.display = 'inline-flex';
            } else {
                solveBtnEl.style.display = 'inline-flex';
                abortBtnEl.style.display = 'none';
            }
        }
        if (autoBtnEl) {
            autoBtnEl.classList.toggle('ba', autoFarmActive);
            autoBtnEl.title = autoFarmActive
                ? 'Auto-Farm ON — click or press Alt+F / Alt+X to stop'
                : 'Auto-Farm: automatically solve and click Next (Alt+F)';
        }
    }

    function createHudSvg(width, height, svgAttrs, shapes) {
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('width', String(width));
        svg.setAttribute('height', String(height));
        svg.setAttribute('viewBox', '0 0 24 24');
        for (const [k, v] of Object.entries(svgAttrs)) {
            svg.setAttribute(k, v);
        }
        for (const [tag, attrs] of shapes) {
            const el = document.createElementNS(svgNS, tag);
            for (const [k, v] of Object.entries(attrs)) {
                el.setAttribute(k, v);
            }
            svg.appendChild(el);
        }
        return svg;
    }

    function createHudButton(className, title, children) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = className;
        btn.title = title;
        for (const child of children) {
            btn.appendChild(child);
        }
        return btn;
    }

    function initHUD() {
        if (hudElement) return hudElement;

        // Keep the HUD isolated from host page styles, selectors, and strict CSP checks
        hudHost = document.createElement('div');
        const shadow = hudHost.attachShadow({ mode: 'closed' });

        const style = document.createElement('style');
        style.textContent = getHudStyleCss();

        hudElement = document.createElement('div');
        hudElement.className = 'pill';

        const dragHandle = document.createElement('div');
        dragHandle.className = 'drag';
        dragHandle.title = 'Drag to move';

        statusDotEl = document.createElement('span');
        statusDotEl.className = 'dot active';

        statusTextEl = document.createElement('span');
        statusTextEl.className = 'txt col';
        statusTextEl.textContent = 'Ready';

        dragHandle.appendChild(statusDotEl);
        dragHandle.appendChild(statusTextEl);

        const divider = document.createElement('div');
        divider.className = 'div col';

        const solveLabel = document.createElement('span');
        solveLabel.textContent = 'Solve';
        solveBtnEl = createHudButton('b bp col', 'Solve question or page (Alt+A)', [
            createHudSvg(11, 11, { fill: 'currentColor' }, [['path', { d: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z' }]]),
            solveLabel
        ]);

        const stopLabel = document.createElement('span');
        stopLabel.textContent = 'Stop';
        abortBtnEl = createHudButton('b bs col', 'Stop immediately (Alt+X)', [
            createHudSvg(10, 10, { fill: 'currentColor' }, [['rect', { x: '4', y: '4', width: '16', height: '16', rx: '2' }]]),
            stopLabel
        ]);
        abortBtnEl.style.display = 'none';

        const nextLabel = document.createElement('span');
        nextLabel.textContent = 'Next';
        const nextBtnEl = createHudButton('b col', 'Click Next / Continue (Alt+S)', [
            nextLabel,
            createHudSvg(11, 11, { fill: 'none', stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, [['path', { d: 'M5 12h14M12 5l7 7-7 7' }]])
        ]);

        const autoLabel = document.createElement('span');
        autoLabel.textContent = 'Auto';
        autoBtnEl = createHudButton('b col', 'Auto-Farm: automatically solve and click Next (Alt+F)', [
            createHudSvg(11, 11, { fill: 'none', stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, [
                ['path', { d: 'M17 2l4 4-4 4' }],
                ['path', { d: 'M3 11v-1a4 4 0 0 1 4-4h14' }],
                ['path', { d: 'M7 22l-4-4 4-4' }],
                ['path', { d: 'M21 13v1a4 4 0 0 1-4 4H3' }]
            ]),
            autoLabel
        ]);

        const toggleBtnEl = createHudButton('b bi', 'Minimize / Expand', [
            createHudSvg(12, 12, { fill: 'none', stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round' }, [['path', { d: 'M6 12h12' }]])
        ]);

        hudElement.append(dragHandle, divider, solveBtnEl, abortBtnEl, nextBtnEl, autoBtnEl, toggleBtnEl);

        hudElement.addEventListener('mousedown', (e) => {
            if (e.target.closest('button')) e.preventDefault();
        });

        solveBtnEl.addEventListener('click', () => {
            if (!isProcessing && !autoFarmActive) runSolverEntry();
        });

        abortBtnEl.addEventListener('click', () => {
            triggerAbort();
        });

        nextBtnEl.addEventListener('click', () => {
            clickNextOrSubmitButton();
        });

        autoBtnEl.addEventListener('click', () => {
            toggleAutoFarm();
        });

        toggleBtnEl.addEventListener('click', () => {
            hudElement.classList.toggle('min');
        });

        let isDragging = false;
        let startX = 0, startY = 0, origRight = 20, origBottom = 20;
        dragHandle.addEventListener('mousedown', (e) => {
            isDragging = true;
            startX = e.clientX;
            startY = e.clientY;
            const rect = hudElement.getBoundingClientRect();
            origRight = window.innerWidth - rect.right;
            origBottom = window.innerHeight - rect.bottom;
            e.preventDefault();
        });
        window.addEventListener('mousemove', (e) => {
            if (!isDragging) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            hudElement.style.right = `${Math.max(8, Math.min(window.innerWidth - 60, origRight - dx))}px`;
            hudElement.style.bottom = `${Math.max(8, Math.min(window.innerHeight - 40, origBottom - dy))}px`;
        }, { passive: true });
        window.addEventListener('mouseup', () => {
            isDragging = false;
        });

        shadow.append(style, hudElement);
        document.documentElement.appendChild(hudHost);
        return hudElement;
    }

    function updateHUD(text, type = 'info', autoHideMs = 0) {
        initHUD();
        clearTimeout(hideTimer);

        if (statusDotEl) {
            statusDotEl.className = `dot ${type || 'info'}`;
        }
        if (statusTextEl) {
            statusTextEl.textContent = text;
        }
        syncGUIProcessingState();

        if (autoHideMs > 0) {
            hideTimer = setTimeout(() => {
                if (!isProcessing && !autoFarmActive && statusTextEl && statusDotEl) {
                    statusTextEl.textContent = 'Ready';
                    statusDotEl.className = 'dot active';
                }
            }, autoHideMs);
        }
    }

    function initAiStudioRateLimitBox() {
        const BOX_ID = 'gt-aistudio-inline-quota-box';
        let boxEl = null;

        function parseMetric(raw) {
            if (!raw) return null;
            const m = raw.replace(/,/g, '').match(/([\d.]+)\s*([KM])?\s*\/\s*([\d.]+)\s*([KM])?/i);
            if (!m) return null;
            const mult = (u) => (!u ? 1 : u.toUpperCase() === 'K' ? 1000 : 1000000);
            const used = parseFloat(m[1]) * mult(m[2]);
            const max = parseFloat(m[3]) * mult(m[4]);
            if (!max || isNaN(used) || isNaN(max)) return null;
            return { used, max };
        }

        function fmtNum(n) {
            if (n >= 10000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
            return Math.round(n).toLocaleString();
        }

        function getLocalDailyResetString() {
            const now = new Date();
            // Midnight Pacific Time converted directly to your local clock
            const ptParts = new Intl.DateTimeFormat('en-US', {
                timeZone: 'America/Los_Angeles',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit'
            }).formatToParts(now);

            const getPart = (type) => ptParts.find(p => p.type === type)?.value;
            const ptMidnightUtcGuess = new Date(`${getPart('year')}-${getPart('month')}-${getPart('day')}T08:00:00Z`);
            // Adjust for PDT (UTC-7) vs PST (UTC-8)
            const ptHourAtGuess = Number(new Intl.DateTimeFormat('en-US', {
                timeZone: 'America/Los_Angeles',
                hour: 'numeric',
                hour12: false
            }).format(ptMidnightUtcGuess));
            const nextPtMidnight = new Date(ptMidnightUtcGuess.getTime() + (24 - (ptHourAtGuess % 24)) * 3600000);
            if (nextPtMidnight <= now) nextPtMidnight.setTime(nextPtMidnight.getTime() + 86400000);

            const timeStr = nextPtMidnight.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
            const diffMs = Math.max(0, nextPtMidnight - now);
            const hrs = Math.floor(diffMs / 3600000);
            const mins = Math.floor((diffMs % 3600000) / 60000);
            return `Resets at ${timeStr} (in ${hrs}h ${mins}m)`;
        }

        function scrapeModels() {
            const table = document.querySelector('mat-table, table, [role="table"]');
            if (!table) return [];

            const headerRow = table.querySelector('mat-header-row, thead tr, [role="row"]');
            const headerCells = headerRow
                ? Array.from(headerRow.querySelectorAll('mat-header-cell, th, [role="columnheader"]'))
                : [];

            let idxModel = -1, idxRpm = -1, idxTpm = -1, idxRpd = -1;
            headerCells.forEach((hc, i) => {
                const label = (hc.innerText || hc.textContent || '').replace(/\s+/g, ' ').trim().toUpperCase();
                if (label.startsWith('MODEL')) idxModel = i;
                else if (label.startsWith('RPM')) idxRpm = i;
                else if (label.startsWith('TPM')) idxTpm = i;
                else if (label.startsWith('RPD')) idxRpd = i;
            });

            const rows = Array.from(table.querySelectorAll('mat-row, tbody tr, [role="row"]'));
            const results = [];

            for (const row of rows) {
                const cells = Array.from(row.querySelectorAll('mat-cell, td, [role="cell"]'));
                if (cells.length < 4) continue;

                let name = '';
                if (idxModel !== -1 && cells[idxModel]) {
                    const clone = cells[idxModel].cloneNode(true);
                    clone.querySelectorAll('mat-icon, .material-icons, .material-symbols-outlined, svg').forEach(ic => ic.remove());
                    name = (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
                } else {
                    for (const c of cells) {
                        const clone = c.cloneNode(true);
                        clone.querySelectorAll('mat-icon, .material-icons, .material-symbols-outlined, svg').forEach(ic => ic.remove());
                        const txt = (clone.innerText || clone.textContent || '').replace(/\s+/g, ' ').trim();
                        if (/^(gemma|gemini|genie|imagen|veo|embedding)/i.test(txt)) {
                            name = txt;
                            break;
                        }
                    }
                }
                if (!name || /^(model|tools|default|error|check)$/i.test(name)) continue;

                let rpm = idxRpm !== -1 ? parseMetric(cells[idxRpm]?.textContent || '') : null;
                let tpm = idxTpm !== -1 ? parseMetric(cells[idxTpm]?.textContent || '') : null;
                let rpd = idxRpd !== -1 ? parseMetric(cells[idxRpd]?.textContent || '') : null;

                if (!rpm && !tpm && !rpd) {
                    const parsed = cells.map(c => parseMetric(c.textContent || '')).filter(Boolean);
                    [rpm, tpm, rpd] = parsed;
                }

                if (!rpm && !tpm && !rpd) continue;
                const hasActivity = (rpm && rpm.used > 0) || (tpm && tpm.used > 0) || (rpd && rpd.used > 0);
                const isPrimary = /gemma 4 26b|gemma 4 31b|gemini 3\.5 flash lite/i.test(name);
                if (!hasActivity && !isPrimary) continue;

                results.push({ name, rpm, tpm, rpd });
            }
            return results;
        }

        function el(tag, styles, text) {
            const node = document.createElement(tag);
            if (styles) Object.assign(node.style, styles);
            if (text !== undefined) node.textContent = text;
            return node;
        }

        function findAnchorElement() {
            const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, div, span'));
            for (const h of headings) {
                if (h.children.length > 3) continue;
                const txt = (h.textContent || '').trim();
                if (/^Rate limits by model$/i.test(txt)) {
                    return h.closest('section, div') || h;
                }
            }
            const table = document.querySelector('mat-table, table, [role="table"]');
            return table ? table.parentElement : null;
        }

        function mountInlineBox() {
            if (boxEl && document.body.contains(boxEl)) return boxEl;
            const anchor = findAnchorElement();
            if (!anchor || !anchor.parentElement) return null;

            boxEl = el('div', {
                display: 'block',
                width: '100%',
                boxSizing: 'border-box',
                margin: '12px 0 18px 0',
                padding: '14px 16px',
                borderRadius: '12px',
                background: '#1e1f22',
                border: '1px solid rgba(255, 255, 255, 0.12)',
                color: '#e3e3e3',
                fontFamily: 'Google Sans, Roboto, -apple-system, sans-serif',
                fontSize: '12.5px'
            });
            boxEl.id = BOX_ID;
            anchor.parentElement.insertBefore(boxEl, anchor);
            return boxEl;
        }

        function render() {
            if (!location.pathname.includes('/rate-limit')) {
                if (boxEl) boxEl.style.display = 'none';
                return;
            }

            const box = mountInlineBox();
            if (!box) return;
            box.style.display = 'block';

            const models = scrapeModels();
            const resetText = getLocalDailyResetString();

            box.replaceChildren();

            const topRow = el('div', {
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '8px',
                marginBottom: '12px'
            });

            topRow.append(
                el('span', { fontWeight: '600', color: '#fff', fontSize: '14px' }, 'Survey Solver: Simplified Rate Limit'),
                el('span', { color: '#9aa0a6', fontSize: '12px' }, `No hourly or weekly cap • ${resetText}`)
            );
            box.appendChild(topRow);

            if (!models.length) {
                box.appendChild(el('div', { color: '#9aa0a6', fontSize: '12px' }, 'Reading rate limit table...'));
                return;
            }

            const grid = el('div', {
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))',
                gap: '10px'
            });

            for (const m of models) {
                const rpdMax = m.rpd ? m.rpd.max : 0;
                const rpdUsed = m.rpd ? m.rpd.used : 0;
                const rpdLeft = Math.max(0, rpdMax - rpdUsed);
                const pctUsed = rpdMax > 0 ? Math.min(100, Math.round((rpdUsed / rpdMax) * 100)) : 0;
                const barColor = pctUsed >= 85 ? '#f28b82' : (pctUsed >= 60 ? '#fdd663' : '#e8eaed');

                const card = el('div', {
                    background: 'rgba(255, 255, 255, 0.04)',
                    border: '1px solid rgba(255, 255, 255, 0.08)',
                    borderRadius: '10px',
                    padding: '11px 13px'
                });

                const head = el('div', {
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'baseline',
                    marginBottom: '7px'
                });
                head.append(
                    el('span', { fontWeight: '600', color: '#fff', fontSize: '13px' }, m.name),
                    el('span', { fontWeight: '600', color: '#e8eaed', fontSize: '12px' }, `${pctUsed}% used`)
                );

                const track = el('div', {
                    height: '6px',
                    background: 'rgba(255, 255, 255, 0.12)',
                    borderRadius: '99px',
                    overflow: 'hidden',
                    marginBottom: '8px'
                });
                track.appendChild(el('div', {
                    height: '100%',
                    width: `${pctUsed}%`,
                    background: barColor,
                    borderRadius: '99px',
                    transition: 'width 0.25s ease'
                }));

                const sub = el('div', {
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: '11.5px',
                    color: '#9aa0a6'
                });
                sub.append(
                    el('span', null, `${fmtNum(rpdLeft)} / ${fmtNum(rpdMax)} prompts left today`),
                    el('span', null, `Speed limit: ${m.rpm ? m.rpm.max : '?'}/min • ${m.tpm ? fmtNum(m.tpm.max) : '?'} tok/min`)
                );

                card.append(head, track, sub);
                grid.appendChild(card);
            }

            box.appendChild(grid);
        }

        setInterval(render, 1000);
        render();
    }

    let subFrameActivated = !isSubFrame || isFramesetMainChild;

    if (!isSubFrame) {
        registerUserscriptMenuCommands();
        handleFirstInstallWelcome();

        if (isOnWelcomePage()) {
            initWelcomePageBridge();
            checkForScriptUpdate(false);
            return;
        }

        if (location.hostname === 'aistudio.google.com') {
            initAiStudioRateLimitBox();
            return;
        }

        if (!isHardBlockedNonSurveySite()) {
            initHUD();
        }

        window.addEventListener('message', (e) => {
            if (e?.data?.__gtSurveyFrameActive && hudHost && !isProcessing && !autoFarmActive) {
                try {
                    if (findAllQuestionBlocksOnPage([document]).length === 0) {
                        hudHost.style.display = 'none';
                    }
                } catch (err) {}
            }
        });
    } else if (isFramesetMainChild) {
        if (!isHardBlockedNonSurveySite()) {
            initHUD();
        }
    } else {
        const tryActivateSubFrame = () => {
            if (subFrameActivated || isHardBlockedNonSurveySite()) return true;
            try {
                if (findAllQuestionBlocksOnPage(collectDocumentRoots()).length > 0) {
                    subFrameActivated = true;
                    initHUD();
                    try { window.top.postMessage({ __gtSurveyFrameActive: true }, '*'); } catch (e) {}
                    const resumeMode = readAutoFarmFlag();
                    if (resumeMode && !autoFarmActive && !autoFarmLoopRunning) {
                        startAutoFarm(resumeMode);
                    }
                    return true;
                }
            } catch (e) {}
            return false;
        };
        if (!tryActivateSubFrame()) {
            let subObs = null;
            try {
                subObs = new MutationObserver(() => {
                    if (tryActivateSubFrame() && subObs) subObs.disconnect();
                });
                subObs.observe(document.documentElement || document.body, { childList: true, subtree: true });
                setTimeout(() => { if (subObs) subObs.disconnect(); }, 10000);
            } catch (e) {}
        }
    }

    document.addEventListener('selectionchange', () => {
        if (isProcessing) return;
        const sel = window.getSelection();
        const text = sel ? sel.toString().trim() : '';
        if (text.length > 1) {
            cachedSelection = text;
        }
    });

    async function runSolverEntry() {
        if (isProcessing) return;
        isProcessing = true;
        abortRequested = false;
        lastErrorWasApiLimit = false;
        syncGUIProcessingState();
        try {
            await executeUniversalAction(false);
        } finally {
            cachedSelection = '';
            isProcessing = false;
            abortRequested = false;
            syncGUIProcessingState();
        }
    }

    // --- Auto-Farm Engine ---
    function toggleAutoFarm() {
        if (autoFarmActive) {
            triggerAbort('Auto-Farm off', 'info');
        } else {
            startAutoFarm(false);
        }
    }

    function startAutoFarm(resumeMode = false) {
        const isRedirect = resumeMode === 'redirect';
        const isResume = Boolean(resumeMode);
        if (!isResume) {
            clearSessionMemory();
            clearRedirectTrail();
            writeReloadStuckState('', 0);
        } else if (isRedirect) {
            writeReloadStuckState('', 0);
        }
        autoFarmActive = true;
        abortRequested = false;
        lastErrorWasApiLimit = false;
        autoFarmStartedAt = Date.now();
        markTabAsAutoFarmSession();
        claimActiveTabLock(isOfferWallPage() ? 'offerwall' : 'survey');
        writeAutoFarmFlag(true);
        stampAutoFarmHandoff(isOfferWallPage());
        syncGUIProcessingState();
        if (!autoFarmLoopRunning) {
            runAutoFarmLoop(resumeMode);
        }
    }

    function isActuallyRenderedInViewport(el) {
        if (!el) return false;
        let curr = el;
        while (curr && curr.nodeType === 1) {
            const style = window.getComputedStyle(curr);
            if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
                return false;
            }
            curr = curr.parentElement;
        }
        const r = el.getBoundingClientRect();
        if (r.width <= 10 || r.height <= 10) return false;
        // Must actually intersect the visible viewport (excludes off-screen -10000px hidden challenge frames)
        return r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
    }

    function isPassiveCaptchaBadge(el) {
        if (!el) return true;
        if (el.closest('.grecaptcha-badge')) return true;
        const src = (el.getAttribute('src') || '').toLowerCase();
        if (src.includes('size=invisible')) return true;
        const dataSize = (el.getAttribute('data-size') || '').toLowerCase();
        if (dataSize === 'invisible') return true;

        // Ignore floating fixed corner badges (e.g. reCAPTCHA v3 / Enterprise corner pill)
        const r = el.getBoundingClientRect();
        let curr = el;
        while (curr && curr.nodeType === 1 && curr !== document.body) {
            const st = window.getComputedStyle(curr);
            if (st.position === 'fixed') {
                const nearBottom = r.bottom >= window.innerHeight - 28;
                const nearSide = r.right >= window.innerWidth - 28 || r.left <= 28;
                if (nearBottom && nearSide && r.height <= 90 && r.width <= 300) {
                    return true;
                }
            }
            curr = curr.parentElement;
        }
        return false;
    }

    function hasSolvedCaptchaToken(roots, provider) {
        const selMap = {
            recaptcha: 'textarea[name="g-recaptcha-response"], textarea.g-recaptcha-response',
            hcaptcha: 'textarea[name="h-captcha-response"]',
            turnstile: 'input[name="cf-turnstile-response"]'
        };
        const sel = selMap[provider];
        if (!sel) return false;
        const fields = queryAllInRoots(roots, sel);
        return fields.some(f => (f.value || '').trim().length > 10);
    }

    // Returns null (no blocking CAPTCHA), 'overlay' (active challenge modal), or 'widget' (unsolved interactive checkbox)
    function detectBlockingCaptcha(roots, hasSurveyQuestions = false) {
        // 1. Active challenge popups / modals (bframe, hCaptcha challenge, Arkose/FunCaptcha, GeeTest)
        const overlayFrames = queryAllInRoots(
            roots,
            'iframe[src*="recaptcha" i][src*="bframe" i], iframe[src*="hcaptcha" i][src*="challenge" i], iframe[src*="arkoselabs" i], iframe[src*="funcaptcha" i], iframe[src*="geetest" i]'
        );
        for (const frame of overlayFrames) {
            if (!isActuallyRenderedInViewport(frame) || isPassiveCaptchaBadge(frame)) continue;
            const r = frame.getBoundingClientRect();
            if (r.width >= 200 && r.height >= 200) {
                return 'overlay';
            }
        }

        // 2. Interactive inline CAPTCHA widgets (v2 checkbox, hCaptcha checkbox, visible Turnstile)
        const recaptchaAnchors = queryAllInRoots(roots, 'iframe[src*="recaptcha" i][src*="anchor" i]');
        for (const frame of recaptchaAnchors) {
            if (isPassiveCaptchaBadge(frame) || !isActuallyRenderedInViewport(frame)) continue;
            const r = frame.getBoundingClientRect();
            if (r.width >= 150 && r.height >= 50 && !hasSolvedCaptchaToken(roots, 'recaptcha')) {
                return 'widget';
            }
        }

        const hcaptchaFrames = queryAllInRoots(roots, 'iframe[src*="hcaptcha" i]');
        for (const frame of hcaptchaFrames) {
            if (isPassiveCaptchaBadge(frame) || !isActuallyRenderedInViewport(frame)) continue;
            const r = frame.getBoundingClientRect();
            if (r.width >= 150 && r.height >= 50 && !hasSolvedCaptchaToken(roots, 'hcaptcha')) {
                return 'widget';
            }
        }

        const turnstileFrames = queryAllInRoots(roots, 'iframe[src*="challenges.cloudflare.com" i], iframe[src*="turnstile" i]');
        for (const frame of turnstileFrames) {
            if (isPassiveCaptchaBadge(frame) || !isActuallyRenderedInViewport(frame)) continue;
            const r = frame.getBoundingClientRect();
            if (r.width >= 150 && r.height >= 45 && !hasSolvedCaptchaToken(roots, 'turnstile')) {
                return 'widget';
            }
        }

        // 3. Image/text CAPTCHA & drag-and-drop bot-screener gates (e.g. PureSpectrum <ps-captcha>)
        const botScreenerEl = queryAllInRoots(
            roots,
            '#questionText_infoBotScreener, #BotScreenerVal, #chkNoDisplayNumber, .bot-screener, ps-captcha, img[alt*="captcha" i], [aria-label*="characters you see in the image" i], [aria-label*="text you see in the image" i]'
        ).find(el => isElementVisible(el));
        if (botScreenerEl) {
            return 'overlay';
        }
        const bodyText = (document.body?.innerText || '').slice(0, 2500);
        if (/\b(?:drag\s+each\s+number\s+into\s+the\s+boxes\s+below\s+to\s+match|match\s+the\s+target\s+sequence\s+shown\s+above\s+the\s+puzzle|moving\s+each\s+numbered\s+tile\s+into\s+its\s+matching\s+slot)\b/i.test(bodyText)) {
            return 'overlay';
        }
        if (/\b(?:please\s+)?(?:enter|type)\s+(?:the\s+)?(?:following\s+)?(?:text|characters?|letters?|numbers?|words?|code)\s+(?:that\s+)?(?:you\s+see|shown|displayed)?\s*(?:in\s+the\s+(?:image|text\s*box|box|field)|above|below)/i.test(bodyText)) {
            return 'overlay';
        }

        // 4. Text-only CAPTCHA gate check ONLY when there are no normal survey questions on the page
        if (!hasSurveyQuestions) {
            if (/\b(i['’]?m not a robot|verify you are human|complete the captcha|prove you are human|type the characters you see|please check the box below to proceed)\b/i.test(bodyText)) {
                return 'widget';
            }
        }

        return null;
    }

    function detectTimedNextDelayMs(cachedRoots = null) {
        try {
            const roots = cachedRoots || collectDocumentRoots();
            const chunks = [];
            const bodyTxt = (document.body?.innerText || '').slice(0, 4000);
            if (bodyTxt) chunks.push(bodyTxt);

            // Include disabled Next/Continue button label (e.g. "Continue (28)" or "Next (15s)")
            const disabledNext = findNextOrSubmitButton(roots, true);
            if (disabledNext) {
                const btnTxt = (disabledNext.innerText || disabledNext.value || disabledNext.getAttribute('aria-label') || '').trim();
                if (btnTxt) chunks.push(btnTxt);
            }

            const combined = chunks.join('\n').replace(/[\t\r]+/g, ' ');
            if (!combined.trim()) return 0;

            const wordNums = {
                a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5,
                ten: 10, fifteen: 15, twenty: 20, 'twenty-five': 25, thirty: 30,
                forty: 40, 'forty-five': 45, fifty: 50, sixty: 60, ninety: 90
            };
            const parseDurSec = (numStr, unitStr) => {
                const s = String(numStr || '').trim().toLowerCase();
                if (!s) return null;
                if (s.includes(':')) {
                    const p = s.split(':');
                    if (p.length === 2 && /^\d+$/.test(p[0]) && /^\d+$/.test(p[1])) {
                        return parseInt(p[0], 10) * 60 + parseInt(p[1], 10);
                    }
                    return null;
                }
                const val = /^\d+(?:\.\d+)?$/.test(s) ? parseFloat(s) : wordNums[s];
                if (val === undefined || isNaN(val)) return null;
                const u = String(unitStr || 's').trim().toLowerCase();
                return u.startsWith('m') ? Math.round(val * 60) : Math.round(val);
            };

            const dur = '(?:(\\d+:\\d{2})|(\\d+(?:\\.\\d+)?|a|an|one|two|three|four|five|ten|fifteen|twenty(?:-five)?|thirty|forty(?:-five)?|fifty|sixty|ninety)\\s*(seconds?|secs?|s|minutes?|mins?|m)\\b)';
            const patterns = [
                new RegExp(`(?:next|continue|submit|forward|proceed|arrow|button)[^.!?\\n]{0,60}?\\b(?:will\\s+)?(?:appear|show(?:\\s+up)?|be\\s+(?:enabled|available|active|shown|clickable)|enable|unlock|activate|become\\s+(?:active|available|enabled|visible))\\b[^.!?\\n]{0,35}?\\b(?:after|in)\\s+(?:about\\s+|at\\s+least\\s+)?${dur}`, 'gi'),
                new RegExp(`\\b(?:able\\s+to|can|may)\\s+(?:proceed|continue|advance|move\\s+on|click\\s+(?:next|continue))[^.!?\\n]{0,30}?\\b(?:after|in)\\s+(?:about\\s+|at\\s+least\\s+)?${dur}`, 'gi'),
                new RegExp(`\\b(?:after|in)\\s+(?:at\\s+least\\s+|a\\s+minimum\\s+of\\s+)?${dur}[^.!?\\n]{0,45}?\\b(?:next|continue|submit|proceed|advance|button|arrow|active|enabled|appear)\\b`, 'gi'),
                new RegExp(`\\b(?:please\\s+wait|must\\s+wait|wait(?:\\s+at\\s+least|\\s+for)?|spend\\s+at\\s+least|minimum\\s+of|read\\s+(?:carefully\\s+)?for(?:\\s+at\\s+least)?)\\s+${dur}`, 'gi'),
                new RegExp(`\\b${dur}\\s*(?:remaining|left)\\b`, 'gi'),
                /\b(?:next|continue|proceed|submit)\s*(?:\(\s*(\d+:\d{2}|\d+)\s*(s|sec|secs|seconds?)?\s*\)|in\s+(\d+:\d{2}|\d+)\s*(s|sec|secs|seconds?)?\b)/gi
            ];

            let bestSec = 0;
            for (let idx = 0; idx < patterns.length; idx++) {
                const rx = patterns[idx];
                let m;
                while ((m = rx.exec(combined)) !== null) {
                    let n, u;
                    if (idx === 5) {
                        n = m[1] || m[3];
                        u = m[2] || m[4] || 's';
                    } else if (m[1]) {
                        n = m[1];
                        u = '';
                    } else {
                        n = m[2];
                        u = m[3];
                    }
                    const sec = parseDurSec(n, u);
                    if (sec && sec >= 2 && sec <= 300) {
                        bestSec = Math.max(bestSec, sec);
                    }
                }
            }
            if (bestSec > 0) return bestSec * 1000;

            const videoWaitCue = /(?:next|continue|submit|forward|proceed|arrow|button)[^.!?\n]{0,60}?\b(?:appear|enable|enabled|unlock|active|available|proceed|continue)\b[^.!?\n]{0,50}?\b(?:video|clip|commercial|ad|audio)\b|\b(?:watch|view|finish)\s+(?:the\s+)?(?:entire\s+|full\s+)?(?:video|clip|commercial)\b[^.!?\n]{0,60}?\b(?:next|continue|proceed|button|appear|unlock)\b/i;
            if (videoWaitCue.test(combined)) {
                return 120000;
            }
        } catch (e) {}
        return 0;
    }

    function detectLoadingIndicatorOnPage(cachedRoots = null) {
        try {
            const roots = cachedRoots || collectDocumentRoots();
            const loaderSel = [
                '[role="progressbar"]',
                '[aria-busy="true"]',
                '.loading-indicator',
                '.loading-circle',
                '.spinner',
                '.spinner-border',
                '.spinner-grow',
                '.loader',
                '.preloader',
                '.loading-spinner',
                '.loading-overlay',
                '.page-loader',
                '.mat-spinner',
                '.mat-progress-spinner',
                '.mat-mdc-progress-spinner',
                '.p-progress-spinner',
                '.fa-spinner',
                '.fa-circle-notch',
                '.fa-spin',
                '.fa-pulse',
                '.lucide-loader',
                '.lucide-loader-2',
                '.lucide-loader-circle',
                '#working',
                '.geoloader',
                '[class*="spinner" i]',
                '[class*="preloader" i]',
                '[class*="loading-icon" i]',
                '[class*="loading_icon" i]',
                '[class*="Loading_container"]',
                '[class*="loading-indicator" i]',
                'img[src*="loading" i]',
                'img[src*="spinner" i]',
                'img[alt*="loading" i]'
            ].join(', ');

            const visibleLoader = queryAllInRoots(roots, loaderSel).find(el => {
                if (!isElementVisible(el) || isHudElement(el) || isInsideMediaPlayerChrome(el)) return false;
                if (el.closest('header, nav, footer')) return false;
                const r = el.getBoundingClientRect();
                return r.width >= 10 && r.height >= 10;
            });
            if (visibleLoader) return true;

            const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
            if (bodyText.length > 0 && bodyText.length <= 500 &&
                /\b(loading|please\s+wait|finding\s+(?:your|a)\s+(?:ideal\s+)?survey|redirecting|connecting|verifying|checking\s+(?:your|availability)|preparing\s+(?:your\s+)?survey|one\s+moment|hang\s+tight|just\s+a\s+moment|searching\s+for\s+(?:a\s+)?survey)\b/i.test(bodyText)) {
                return true;
            }
        } catch (e) {}
        return false;
    }

    function findEndOfSurveyRedirectLink(cachedRoots = null) {
        try {
            const roots = cachedRoots || collectDocumentRoots();
            const bodyText = (document.body?.innerText || '').slice(0, 2000);
            if (!/\b(not\s+redirected|redirected\s+automatically)\b/i.test(bodyText)) return null;
            return queryAllInRoots(roots, 'a[href]')
                .find(a => {
                    if (!isElementVisible(a) || isHudElement(a)) return false;
                    const txt = (a.innerText || '').replace(/\s+/g, ' ').trim();
                    return /^(?:click\s+)?here$/i.test(txt);
                }) || null;
        } catch (e) {
            return null;
        }
    }

    function detectEmailOrSmsVerificationGate(cachedRoots = null) {
        try {
            const bodyText = (document.body?.innerText || '').slice(0, 3000);
            if (/\b(email\s+verification\s+is\s+required|please\s+click\s+the\s+verify\s+button\s+to\s+verify\s+your\s+email|we\s+sent\s+a\s+(?:confirmation|verification)\s+code\s+to\s+your\s+(?:email|phone|mobile)|enter\s+(?:the\s+)?(?:6[- ]?digit|verification|confirmation)\s+code\s+(?:sent\s+to|we\s+sent)|verify\s+your\s+(?:email\s+address|phone\s+number)\s+to\s+(?:continue|proceed|qualify))\b/i.test(bodyText)) {
                return true;
            }
        } catch (e) {}
        return false;
    }

    async function dismissCookieConsentBanner(cachedRoots = null) {
        try {
            const roots = cachedRoots || collectDocumentRoots();
            const directAccept = queryAllInRoots(
                roots,
                '#onetrust-accept-btn-handler, .cky-btn-accept, [data-cky-tag="accept-button"], button[id*="accept-cookie" i], button[class*="accept-cookie" i]'
            ).find(el => isElementVisible(el) && !el.disabled && !isHudElement(el));
            if (directAccept) {
                updateHUD('Accepting cookies...', 'farming');
                await triggerNativeClick(directAccept, null, null);
                await abortableSleep(450);
                return true;
            }
            const bodyText = (document.body?.innerText || '').slice(0, 1800);
            if (/\b(customis?e\s+consent\s+preferences|we\s+use\s+cookies|cookie\s+(?:consent|preferences|settings))\b/i.test(bodyText)) {
                const acceptBtn = queryAllInRoots(roots, 'button, a[role="button"], input[type="button"], input[type="submit"]')
                    .find(el => {
                        if (!isElementVisible(el) || el.disabled || isHudElement(el)) return false;
                        const txt = (el.innerText || el.value || '').replace(/\s+/g, ' ').trim();
                        return /^(accept\s+all(?:\s+cookies)?|accept\s+cookies|allow\s+all(?:\s+cookies)?)$/i.test(txt);
                    });
                if (acceptBtn) {
                    updateHUD('Accepting cookies...', 'farming');
                    await triggerNativeClick(acceptBtn, null, null);
                    await abortableSleep(450);
                    return true;
                }
            }
        } catch (e) {}
        return false;
    }

    function detectEndOfSurveyPage(cachedRoots = null) {
        try {
            const roots = cachedRoots || collectDocumentRoots();
            const hasForwardBtn = Boolean(findNextOrSubmitButton(roots));
            if (hasForwardBtn) return false;
            if (findVideoGateOnPage(roots)) return false;
            if (detectTimedNextDelayMs(roots) > 0) return false;
            const hasActiveInputs = queryAllInRoots(
                roots,
                'input:not([type="hidden"]), select, textarea, [role="radio"], [role="checkbox"], [role="listbox"][aria-expanded], [data-testid^="option-"], .sq-atm1d-button, .sq-ranksort-card, .sq-cardrating-button, .qartstool ._rowpicker'
            ).some(el => isElementVisible(el) && !isHudElement(el) && !el.closest('[data-test-id="ps_feedback_modal"], [data-testid="ps_feedback_modal"]'));
            if (hasActiveInputs) return false;
            if (findAllQuestionBlocksOnPage(roots).length > 0) return false;
        } catch (e) {}

        const bodyText = (document.body?.innerText || '').slice(0, 3000);
        if (/\b(those\s+are\s+all\s+the\s+questions\s+we\s+have\s+for\s+you|thank\s+you\s+for\s+completing|survey\s+(?:is\s+)?complete|you\s+have\s+completed|unfortunately[,\s]+you\s+(?:did\s+not|didn['’]?t|do\s+not|don['’]?t)\s+qualify|not\s+a\s+match\s+for\s+this\s+survey|screened\s+out|quota\s+full|redirecting\s+you\s+back|your\s+response\s+has\s+been\s+recorded)\b/i.test(bodyText)) {
            return true;
        }
        if (/\bthank\s+you\s+(?:very\s+much\s+|so\s+much\s+)?for\s+(?:participating|taking|your\s+time)\b/i.test(bodyText) &&
            !/\b(will take|minutes to complete|to begin|to continue|click next|confidentiality notice|attention[- ]check)\b/i.test(bodyText)) {
            return true;
        }
        return false;
    }

    function findScreenoutRerouteContinueLink(cachedRoots = null) {
        try {
            const roots = cachedRoots || collectDocumentRoots();
            const directLink = queryAllInRoots(roots, 'a[href*="re-route=continue" i], a[href*="reroute=continue" i]')
                .find(el => isElementVisible(el) && !isHudElement(el));
            if (directLink) return directLink;

            const bodyText = (document.body?.innerText || '').slice(0, 2500);
            const hasRerouteOffer = /\b(another\s+survey\s+available|continue\s+with\s+(?:that|another)\s+survey|replacement\s+survey|same\s+reward)\b/i.test(bodyText) &&
                /\b(screened\s+(?:you\s+)?out|did\s+not\s+qualify|quota\s+full|not\s+a\s+match)\b/i.test(bodyText);
            if (!hasRerouteOffer) return null;

            return queryAllInRoots(roots, 'a.button-primary, a.btn-primary, a.button, button.button-primary, button.btn-primary, a, button')
                .find(el => {
                    if (!isElementVisible(el) || isHudElement(el)) return false;
                    const txt = (el.innerText || el.value || '').replace(/\s+/g, ' ').trim();
                    return /^(continue|yes[,\s]+continue|try\s+another\s+survey)$/i.test(txt);
                }) || null;
        } catch (e) {
            return null;
        }
    }

    function detectSurveyFailureEndPage(cachedRoots = null) {
        try {
            const roots = cachedRoots || collectDocumentRoots();
            if (detectAyetScreenoutPage(roots)) return true;

            const bodyText = (document.body?.innerText || '').slice(0, 3000);
            // Prime Surveys /qualify screenout page (may render a hidden/inline "What happened?" feedback form underneath)
            if (/\byou\s+didn['’]?t\s+qualify\s+this\s+time\b/i.test(bodyText) ||
                /\bunfortunately[,\s]+you\s+(?:didn['’]?t|did\s+not|don['’]?t|do\s+not)\s+qualify\s+for\s+this\s+survey\b/i.test(bodyText)) {
                return true;
            }

            const hasActiveInputs = queryAllInRoots(
                roots,
                'input:not([type="hidden"]), select, textarea, [role="radio"], [role="checkbox"], [role="listbox"][aria-expanded], [data-testid^="option-"], .sq-atm1d-button, .sq-ranksort-card, .sq-cardrating-button, .qartstool ._rowpicker'
            ).some(el => isElementVisible(el) && !isHudElement(el) && !el.closest('[data-test-id="ps_feedback_modal"], [data-testid="ps_feedback_modal"]'));
            if (hasActiveInputs) return false;
            if (findAllQuestionBlocksOnPage(roots).length > 0) return false;

            // Allow screenout-with-reroute pages (e.g. r.prmin.net) to click Continue up to MAX_CONSECUTIVE_REROUTES times
            if (findScreenoutRerouteContinueLink(roots) && getRerouteStreakCount() < MAX_CONSECUTIVE_REROUTES) {
                return false;
            }

            // Explicit InsightExpress / Kantar quota-full / no-surveys containers (#nosurveys, #nosurveys2)
            const noSurveyEl = queryAllInRoots(roots, '#nosurveys, #nosurveys2').find(el => isElementVisible(el));
            if (noSurveyEl) return true;

            // Explicit screenout-with-reroute pages (once reroute cap is hit) and 403 / fatal technical issue pages
            if (/\b(sorry[,\s]+this\s+survey\s+screened\s+you\s+out|screened\s+you\s+out|unfortunately[,\s]+you\s+(?:did\s+not|didn['’]?t|do\s+not|don['’]?t)\s+qualify|there\s+has\s+been\s+an\s+issue\s+with\s+this\s+survey|please\s+close\s+this\s+window\s+and\s+try\s+another\s+survey)\b/i.test(bodyText)) {
                return true;
            }
            if (findNextOrSubmitButton(roots)) return false;
            return /\b((?:wasn'?t|not)\s+a\s+match\s+for\s+(?:this\s+survey|this\s+study|your\s+profile)|study\s+wasn'?t\s+a\s+match|screened\s+out|disqualified|quota\s+full|achieved\s+its\s+desired\s+number\s+of\s+completions|reached\s+(?:its|the)\s+(?:desired|maximum|target|required)\s+number\s+of\s+(?:completions|responses|participants)|no\s+longer\s+accepting\s+(?:responses|participants)|thank\s+you\s+for\s+trying\s+to\s+participate|no\s+surveys?\s+(?:are\s+)?available|survey\s+(?:is\s+)?(?:closed|full|no\s+longer\s+available|expired|ended)|already\s+(?:taken|completed)\s+this\s+survey|not\s+eligible\s+for\s+this\s+survey|sorry[,\s]+(?:you\s+(?:do\s+not|don['’]?t|did\s+not|didn['’]?t)\s+qualify|this\s+survey\s+is\s+(?:closed|full|no\s+longer\s+available))|something\s+went\s+wrong|unable\s+to\s+continue\s+this\s+survey)\b/i.test(bodyText);
        } catch (e) {}
        return false;
    }

    function getPageSignature(roots, blocks) {
        const promptSample = blocks
            .slice(0, 4)
            .map(b => {
                const p = (b.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 220);
                const firstKey = b.choices?.[0]?.input?.name || b.choices?.[0]?.input?.id || b.rows?.[0]?.input?.name || b.element?.id || '';
                return `${b.type}:${firstKey}:${p}:${isBlockAnswered(b) ? '1' : '0'}`;
            })
            .join('|');
        const nextBtn = findNextOrSubmitButton(roots);
        const nextLabel = nextBtn ? (nextBtn.innerText || nextBtn.value || nextBtn.closest('[button-title]')?.getAttribute('button-title') || nextBtn.id || 'next').trim().slice(0, 20) : 'none';
        const bodySnippet = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 140);
        return `${location.origin}${location.pathname}${location.hash}#${blocks.length}#${nextLabel}#${promptSample || bodySnippet}`;
    }

    async function waitForPageTransition(prevSignature, maxWaitMs = 4500, prevUrl = location.href) {
        const start = Date.now();
        let domMutated = false;
        let observer = null;

        try {
            observer = new MutationObserver(() => {
                domMutated = true;
            });
            observer.observe(document.body || document.documentElement, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['style', 'class', 'disabled', 'hidden', 'aria-hidden']
            });
        } catch (e) {}

        try {
            while (!abortRequested && autoFarmActive && (Date.now() - start) < maxWaitMs) {
                await abortableSleep(SPD.transitionPoll);
                if (abortRequested || !autoFarmActive) return false;

                if (domMutated || location.href !== prevUrl) {
                    domMutated = false;
                    await abortableSleep(SPD.transitionSettle);
                    if (abortRequested || !autoFarmActive) return false;

                    const freshRoots = collectDocumentRoots();
                    const freshBlocks = findAllQuestionBlocksOnPage(freshRoots);
                    const freshSig = getPageSignature(freshRoots, freshBlocks);
                    if (freshSig !== prevSignature) return true;
                }
            }
        } finally {
            if (observer) {
                try { observer.disconnect(); } catch (e) {}
            }
        }
        return false;
    }

    const VIDEO_PLAYER_CONTAINER_SEL = [
        '.dq-videoplayer-player',
        '.video-js',
        '[class*="bc-player-" i]',
        '.video__container',
        '#sproutvideo-player-container',
        '.sproutvideo-player',
        '.jwplayer',
        '.plyr',
        '.mejs__container',
        '.mejs-container',
        '.flowplayer',
        '.wistia_embed',
        '.vidyard-player-container',
        '.kaltura-player-container',
        'mux-player',
        '[id*="videoplayer" i]',
        '[class*="videoplayer" i]',
        '[class*="video-player" i]',
        '[class*="video_player" i]',
        '[class*="video__container" i]',
        '[class*="video-container" i]',
        '[class*="video-wrapper" i]',
        '[class*="media-player" i]',
        '[data-video-id]',
        '[data-player][data-account]',
        '[role="region"][aria-label*="video player" i]'
    ].join(', ');

    const VIDEO_IFRAME_SEL = [
        'iframe[src*="sproutvideo" i]',
        'iframe[src*="vimeo" i]',
        'iframe[src*="youtube" i]',
        'iframe[src*="youtu.be" i]',
        'iframe[src*="wistia" i]',
        'iframe[src*="jwplayer" i]',
        'iframe[src*="jwpcdn" i]',
        'iframe[src*="brightcove" i]',
        'iframe[src*="vidyard" i]',
        'iframe[src*="kaltura" i]',
        'iframe[src*="dailymotion" i]',
        'iframe[src*="cloudflarestream" i]',
        'iframe[src*="videodelivery" i]',
        'iframe[src*="mediadelivery" i]',
        'iframe[src*="mux.com" i]',
        'iframe[src*="panopto" i]',
        'iframe[src*="loom.com" i]',
        'iframe[src*="twitch.tv" i]',
        'iframe[src*="video" i]',
        'iframe[title*="video" i]',
        'iframe[title*="player" i]',
        'iframe[aria-label*="video" i]'
    ].join(', ');

    function isInsideMediaPlayerChrome(el) {
        if (!el || !el.closest) return false;
        return Boolean(el.closest(
            '.video-js, .vjs-control-bar, .vjs-modal-dialog, .dq-videoplayer-player, [class*="bc-player-" i], .jwplayer, .plyr, .mejs__container, .mejs-container, .flowplayer, .wistia_embed, .video__container, #sproutvideo-player-container, .sproutvideo-player, [id*="videoplayer" i], [class*="videoplayer" i], [class*="video-player" i], [class*="video_player" i], [class*="audio-player" i], [class*="media-player" i], [role="region"][aria-label*="video player" i]'
        ));
    }

    function isVideoTelemetryInput(el) {
        if (!el) return false;
        if (isInsideMediaPlayerChrome(el)) return true;
        const qScope = el.closest('.question, .QuestionOuter, .cf-question, .cm-question, fieldset, form') || document.body;
        if (!qScope) return false;
        const hasPlayerInScope = Boolean(qScope.querySelector(`video, ${VIDEO_PLAYER_CONTAINER_SEL}, ${VIDEO_IFRAME_SEL}`));
        if (!hasPlayerInScope) return false;

        const rowLbl = extractRowLabelForInput(el) || '';
        const ariaLbl = getAriaLabelledByText(el) || el.getAttribute('aria-label') || '';
        const lblEl = findLabelForInput(el);
        const lblTxt = lblEl ? (lblEl.innerText || '').replace(/\s+/g, ' ').trim() : '';
        const idSig = `${el.id || ''} ${el.name || ''} ${el.getAttribute('aria-labelledby') || ''}`;
        const labelCandidate = (lblTxt || rowLbl || ariaLbl).replace(/\s+/g, ' ').trim();

        if (/(?:play[_-]?count|time[_-]?elapsed|elapsed[_-]?time|watch(?:ed)?[_-]?time|time[_-]?watched|percent[_-]?watched|video[_-]?(?:duration|status|time|log|count|played|completed))/i.test(idSig)) {
            return true;
        }
        if (/^(?:play\s*count|elapsed\s*time|time\s*elapsed|watch(?:ed)?\s*time|time\s*watched|video\s*duration|percent(?:age)?\s*watched|play\s*duration|pause\s*count|seek\s*count|mute\s*count|video\s*status|video\s*log)$/i.test(labelCandidate)) {
            return true;
        }
        return false;
    }

    function findPlayButtonInVideoContainer(container) {
        if (!container) return null;
        const rejectBtnRx = /\b(playback\s*rate|replay|pause|mute|unmute|fullscreen|picture|caption|subtitle|audio\s*track|chapter|seek\s*to\s*live|skip\s*backward|skip\s*forward|close|settings)\b/i;
        const isPlayButtonCandidate = (el) => {
            if (!el || !isElementVisible(el) || isHudElement(el)) return false;
            if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('vjs-hidden')) return false;
            const sig = `${el.getAttribute('title') || ''} ${el.getAttribute('aria-label') || ''} ${(el.innerText || '').replace(/\s+/g, ' ').trim()} ${typeof el.className === 'string' ? el.className : ''}`;
            if (rejectBtnRx.test(sig)) return false;
            return true;
        };

        const primarySelectors = [
            '.vjs-big-play-button',
            '.video__overlay',
            '[class*="video__overlay" i]',
            '.plyr__control--overlaid',
            '.jw-icon-display',
            '[class*="big-play" i]',
            '[class*="play-overlay" i]'
        ];
        for (const sel of primarySelectors) {
            const match = Array.from(container.querySelectorAll(sel)).find(isPlayButtonCandidate);
            if (match) return match.closest('button, [role="button"], .video__overlay, [class*="video__overlay" i]') || match;
        }

        const secondarySelectors = [
            '.vjs-play-control',
            '.jw-icon-playback',
            '[class*="play-button" i]',
            '[class*="play-btn" i]',
            '[class*="play_button" i]',
            'button[title*="play" i]',
            'button[aria-label*="play" i]',
            '[role="button"][title*="play" i]',
            '[role="button"][aria-label*="play" i]',
            '[data-testid*="play" i]',
            'svg.feather-play'
        ];
        for (const sel of secondarySelectors) {
            const match = Array.from(container.querySelectorAll(sel)).find(isPlayButtonCandidate);
            if (match) return match.closest('button, [role="button"], .video__overlay, [class*="video__overlay" i]') || match;
        }
        return null;
    }

    function findVideoGateOnPage(roots) {
        const videoCandidates = queryAllInRoots(
            roots,
            `${VIDEO_PLAYER_CONTAINER_SEL}, video, ${VIDEO_IFRAME_SEL}`
        ).filter(el => {
            if (!isElementVisible(el) || isHudElement(el)) return false;
            if (el.tagName === 'IFRAME') {
                const src = (el.getAttribute('src') || '').toLowerCase();
                if (/recaptcha|hcaptcha|turnstile|arkoselabs|funcaptcha|geetest|doubleclick|googlesyndication/i.test(src)) return false;
            }
            const r = el.getBoundingClientRect();
            return r.width >= 120 && r.height >= 70;
        });

        if (videoCandidates.length === 0) return null;

        // Prefer a real <video> element or outermost video player container
        const firstEl = videoCandidates.find(el => el.tagName === 'VIDEO') ||
            videoCandidates.find(el => el.matches(VIDEO_PLAYER_CONTAINER_SEL)) ||
            videoCandidates[0];
        const container = firstEl.closest(
            '.dq-videoplayer-player, .video-js, [class*="bc-player-" i], .video__container, #sproutvideo-player-container, .sproutvideo-player, .jwplayer, .plyr, .mejs__container, .mejs-container, .flowplayer, .wistia_embed, .vidyard-player-container, .kaltura-player-container, mux-player, [id*="videoplayer" i], [class*="videoplayer" i], [class*="video-player" i], [class*="video_player" i], [class*="video__container" i], [class*="video-container" i], [class*="video-wrapper" i], .treatment'
        ) || firstEl.parentElement || firstEl;

        const videoEl = container.querySelector('video') || (firstEl.tagName === 'VIDEO' ? firstEl : null);
        const iframe = container.querySelector('iframe') || (firstEl.tagName === 'IFRAME' ? firstEl : null);
        const progressBar = container.querySelector('.vjs-play-progress, .vjs-progress-holder[aria-valuenow], .progress__bar, [class*="progress__bar" i], [class*="play-progress" i], .jw-progress, [role="progressbar"]');
        const playTarget = findPlayButtonInVideoContainer(container);

        return { container, playTarget, videoEl, iframe, progressBar };
    }

    function parseClockSeconds(str) {
        const m = String(str || '').trim().match(/^(\d+):(\d{2})(?::(\d{2}))?$/);
        if (!m) return null;
        if (m[3] !== undefined) return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
        return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
    }

    function readVideoProgressPercent(gate) {
        if (!gate) return null;
        if (gate.videoEl) {
            if (gate.videoEl.ended) return 100;
            if (isFinite(gate.videoEl.duration) && gate.videoEl.duration > 0) {
                return Math.max(0, Math.min(100, (gate.videoEl.currentTime / gate.videoEl.duration) * 100));
            }
        }
        if (gate.progressBar) {
            const ariaNow = parseFloat(gate.progressBar.getAttribute('aria-valuenow') || '');
            if (!isNaN(ariaNow)) return Math.max(0, Math.min(100, ariaNow));
            const styleW = (gate.progressBar.getAttribute('style') || '').match(/width\s*:\s*(\d+(?:\.\d+)?)%/i);
            if (styleW && styleW[1]) return Math.max(0, Math.min(100, parseFloat(styleW[1])));
        }
        if (gate.container) {
            const curEl = gate.container.querySelector('.vjs-current-time-display, [class*="current-time" i]');
            const durEl = gate.container.querySelector('.vjs-duration-display, [class*="duration-display" i]');
            const curSec = curEl ? parseClockSeconds(curEl.textContent) : null;
            const durSec = durEl ? parseClockSeconds(durEl.textContent) : null;
            if (curSec !== null && durSec !== null && durSec > 0) {
                return Math.max(0, Math.min(100, (curSec / durSec) * 100));
            }
        }
        return null;
    }

    async function ensureVideoPlaybackStarted(gate, forceRetry = false) {
        if (!gate || !gate.container || abortRequested) return;
        if (!forceRetry && startedVideoTargets.has(gate.container)) return;
        startedVideoTargets.add(gate.container);

        updateHUD(forceRetry ? 'Retrying video play...' : 'Starting video...', 'farming');
        try { gate.container.scrollIntoView({ behavior: 'auto', block: 'center' }); } catch (e) {}

        const livePlayTarget = findPlayButtonInVideoContainer(gate.container) || gate.playTarget;
        const clickTarget = (livePlayTarget && isElementVisible(livePlayTarget))
            ? livePlayTarget
            : ((gate.videoEl && gate.videoEl.paused && !gate.videoEl.ended) ? gate.videoEl : (gate.iframe || gate.container));

        if (clickTarget && isElementVisible(clickTarget)) {
            await triggerNativeClick(clickTarget, null, null);
            await abortableSleep(180);
            if (abortRequested) return;
        }
        if (gate.videoEl && gate.videoEl.paused && !gate.videoEl.ended) {
            try {
                await gate.videoEl.play();
            } catch (e) {
                // If browser autoplay policy blocks unmuted playback, fall back to muted playback so the video finishes
                try {
                    gate.videoEl.muted = true;
                    await gate.videoEl.play();
                } catch (e2) {}
            }
        }
    }

    async function runAutoFarmLoop(resumeMode = false) {
        if (autoFarmLoopRunning) return;
        autoFarmLoopRunning = true;

        try {
            const isRedirect = resumeMode === 'redirect';
            const isResume = Boolean(resumeMode);
            if (isRedirect) {
                updateHUD('Redirected: Auto-Farm...', 'farming');
                await abortableSleep(randomBetween(SPD.reloadResume[0], SPD.reloadResume[1]));
                if (abortRequested || !autoFarmActive) return;
                if (!isOfferWallPage()) {
                    const bootRoots = collectDocumentRoots();
                    const bootBlocks = findAllQuestionBlocksOnPage(bootRoots);
                    const bootNext = findNextOrSubmitButton(bootRoots);
                    if (bootBlocks.length > 0 || bootNext) {
                        clearRedirectTrail();
                    } else if (recordRedirectHopAndCheckLoop()) {
                        clearRedirectTrail();
                        clearSessionMemory();
                        if (isTrueAutoEnabled()) {
                            returnToWallForTrueAuto('redirect loop', 'error', { force: true, closeTab: true });
                        } else {
                            triggerAbort('Stopped: redirect loop', 'error');
                        }
                        return;
                    }
                }
            } else if (isResume) {
                updateHUD('Auto-Farm resuming...', 'farming');
                await abortableSleep(randomBetween(SPD.reloadResume[0], SPD.reloadResume[1]));
            } else {
                updateHUD('Auto-Farm active', 'farming');
            }

            const persistedStuck = (isResume && !isRedirect) ? readReloadStuckState() : { sig: '', count: 0 };
            if (!isResume || isRedirect) writeReloadStuckState('', 0);
            let currentLoopSurveyKey = getSurveyIdentityKey();
            let lastStuckSignature = persistedStuck.sig;
            let sameSignatureClicks = persistedStuck.count;
            let emptyIdleTicks = 0;
            let loadingWaitTicks = 0;
            let gainWallScanPass = 0;
            let pageEnteredAt = Date.now();

            while (autoFarmActive && !abortRequested) {
                if (hasGlobalKillSince(autoFarmStartedAt)) {
                    executeLocalHardStop('Stopped: API limit');
                    return;
                }
                const onOfferWallNow = isOfferWallPage();
                if (isOtherTabLockActive()) {
                    if (onOfferWallNow && isTrueAutoEnabled() && hasActiveSurveyLockElsewhere()) {
                        heartbeatGainWallAlive();
                        updateHUD('Standby: survey active', 'info');
                        await abortableSleep(1500);
                        continue;
                    }
                    pauseAsOtherTab();
                    return;
                }
                if (document.hidden && isOtherChromeTabForeground()) {
                    if (onOfferWallNow && isTrueAutoEnabled()) {
                        heartbeatGainWallAlive();
                        updateHUD('Standby: survey tab open', 'info');
                        await abortableSleep(1500);
                        continue;
                    }
                    releaseActiveTabLock(false);
                    pauseAsOtherTab('Paused: tab in background');
                    return;
                }
                heartbeatActiveTabLock(onOfferWallNow ? 'offerwall' : 'survey');
                if (onOfferWallNow) heartbeatGainWallAlive();

                const liveSurveyKey = getSurveyIdentityKey();
                if (liveSurveyKey !== currentLoopSurveyKey) {
                    currentLoopSurveyKey = liveSurveyKey;
                    lastStuckSignature = '';
                    sameSignatureClicks = 0;
                    emptyIdleTicks = 0;
                    loadingWaitTicks = 0;
                    lastRandomPauseAt = 0;
                    pageEnteredAt = Date.now();
                    if (isOfferWallPage()) {
                        clearSessionMemory();
                        clearRedirectTrail();
                    }
                    writeReloadStuckState('', 0);
                    updateHUD('New survey: Auto-Farm...', 'farming');
                    await abortableSleep(randomBetween(SPD.reloadResume[0], SPD.reloadResume[1]));
                    continue;
                }

                // Refresh cross-origin handoff token while active and inspect page blocks
                stampAutoFarmHandoff();
                const roots = collectDocumentRoots();

                // Non-gain.gg offer walls (CPX Research wall, AyeT screenout wall, PrimeEarn wall):
                // NEVER True Auto from them; close this tab and return to gain.gg/surveys!
                if (isNonGainOfferWallPage(roots)) {
                    clearSessionMemory();
                    writeReloadStuckState('', 0);
                    if (isTrueAutoEnabled()) {
                        returnToWallForTrueAuto('partner wall', 'info', { force: true, closeTab: true });
                    } else {
                        triggerAbort('Stopped on partner survey wall', 'info');
                    }
                    return;
                }

                // Screenout-with-reroute handler (e.g. r.prmin.net "Continue" for same-reward replacement survey)
                const rerouteContinueLink = findScreenoutRerouteContinueLink(roots);
                if (rerouteContinueLink && getRerouteStreakCount() < MAX_CONSECUTIVE_REROUTES) {
                    const attemptNum = incrementRerouteStreak();
                    clearSessionMemory();
                    clearRedirectTrail();
                    writeReloadStuckState('', 0);
                    writeAutoFarmFlag(true);
                    stampAutoFarmHandoff(false, true, { navigating: true });
                    updateHUD(`Rerouting (${attemptNum}/${MAX_CONSECUTIVE_REROUTES})...`, 'farming');
                    await abortableSleep(randomBetween(550, 950));
                    if (abortRequested || !autoFarmActive) return;
                    const prevRerouteUrl = location.href;
                    await triggerNativeClick(rerouteContinueLink, null, null);
                    await abortableSleep(2200);
                    if (abortRequested || !autoFarmActive) return;
                    if (location.href === prevRerouteUrl && rerouteContinueLink.href && /^https?:/i.test(rerouteContinueLink.href)) {
                        location.href = rerouteContinueLink.href;
                        await abortableSleep(1500);
                    }
                    continue;
                }

                // Screenout / 403 / fatal error check (double-checked after 1.1s so mid-render SPA pages never close prematurely)
                if (detectSurveyFailureEndPage(roots)) {
                    await abortableSleep(1100);
                    if (abortRequested || !autoFarmActive) return;
                    const confirmRoots = collectDocumentRoots();
                    if (detectSurveyFailureEndPage(confirmRoots) && findAllQuestionBlocksOnPage(confirmRoots).length === 0) {
                        clearSessionMemory();
                        writeReloadStuckState('', 0);
                        returnToWallForTrueAuto('screened out', 'info', { force: true, closeTab: true });
                        return;
                    }
                    continue;
                }

                // Exit cleanly on email/SMS OTP verification gates (e.g. FlashSurveys PII 6-digit code)
                if (!onOfferWallNow && detectEmailOrSmsVerificationGate(roots)) {
                    clearSessionMemory();
                    writeReloadStuckState('', 0);
                    if (isTrueAutoEnabled()) {
                        returnToWallForTrueAuto('email verification', 'info', { force: true, closeTab: true });
                    } else {
                        triggerAbort('Paused: email verification', 'error');
                    }
                    return;
                }

                // Dismiss blocking cookie consent modals (e.g. PureSpectrum CookieYes "Accept All") before solving
                if (!onOfferWallNow && await dismissCookieConsentBanner(roots)) {
                    if (abortRequested || !autoFarmActive) return;
                    continue;
                }

                // Dismiss blocking PrimeEarn feedback modal ("What happened?") when visible on return
                const feedbackModalOpen = queryAllInRoots(roots, '[data-test-id="ps_feedback_modal"], [data-testid="ps_feedback_modal"]')
                    .some(el => isElementVisible(el));
                if (feedbackModalOpen && !document.hidden) {
                    const modalCloseBtn = queryAllInRoots(roots, '[data-test-id="ps_feedback_modal"] [data-test-id="close-modal-button"], [data-test-id="close-modal-button"], [data-testid="close-modal-button"]')
                        .find(el => isElementVisible(el) && !isHudElement(el));
                    if (modalCloseBtn && isTrueAutoEnabled()) {
                        updateHUD('Closing feedback modal...', 'farming');
                        await triggerNativeClick(modalCloseBtn, null, null);
                        await abortableSleep(500);
                        continue;
                    }
                }

                // Offer-wall / survey-list guard (e.g. PrimeEarn, gain.gg/surveys)
                if (isOfferWallPage(roots)) {
                    if (!isTrueAutoEnabled()) {
                        triggerAbort('Stopped on survey list (True Auto off)', 'info');
                        return;
                    }

                    // Dismiss post-survey feedback/rating modal if blocking offer cards
                    const closeModalBtn = queryAllInRoots(roots, '[data-test-id="close-modal-button"], [data-testid="close-modal-button"]')
                        .find(el => isElementVisible(el) && !isHudElement(el));
                    if (closeModalBtn) {
                        updateHUD('Closing modal...', 'farming');
                        await triggerNativeClick(closeModalBtn, null, null);
                        await abortableSleep(500);
                        continue;
                    }

                    // Honor brief post-screenout cooldown so routers don't flag rapid-fire retries as bot loops
                    const cdState = readScreenoutCooldownState();
                    if (cdState.until > Date.now()) {
                        while (!abortRequested && autoFarmActive && isOfferWallPage()) {
                            const remMs = cdState.until - Date.now();
                            if (remMs <= 0) break;
                            heartbeatGainWallAlive();
                            heartbeatActiveTabLock('offerwall');
                            updateHUD(`Cooldown (${Math.ceil(remMs / 1000)}s)...`, 'info');
                            await abortableSleep(Math.min(1000, remMs));
                        }
                        if (abortRequested || !autoFarmActive) return;
                        continue;
                    }

                    let cards = findOfferWallSurveyCards(roots);
                    if (cards.length === 0) {
                        // Pagination skeleton placeholders may still be loading — wait briefly before advancing
                        await abortableSleep(900);
                        if (abortRequested || !autoFarmActive) return;
                        cards = findOfferWallSurveyCards(collectDocumentRoots());
                    }
                    if (cards.length > 0) {
                        const recentIds = new Set(readRecentPickedSurveys().map(it => it.id));
                        const isGainWall = cards.some(c => c.isGainCard);
                        let available = [];
                        if (isGainWall) {
                            const unpickedAll = cards.filter(c => !recentIds.has(c.id));
                            // Still respect automatic 20-min dead-router timeout for any provider that dies twice with 0 questions
                            const pool = unpickedAll.filter(c => !isProviderInTimeout(c.providerKey));

                            // Pass 0: Best overall by stars, coins, and time (3.5★+, 3-20m, >=200c, >=25c/m) — brand-agnostic
                            const tier0 = pool.filter(c =>
                                (c.stars || 0) >= 3.5 &&
                                c.mins >= 3 && c.mins <= 20 &&
                                c.reward >= 200 &&
                                (c.cpm || 0) >= 25
                            );
                            if (tier0.length > 0) {
                                available = tier0;
                            } else if (gainWallScanPass >= 1) {
                                // Pass 1: Solid value (2.5★+ OR unrated high-pay >=300c & >=35c/m; 2-25m, >=150c, >=15c/m)
                                const tier1 = pool.filter(c =>
                                    ((c.stars || 0) >= 2.5 || ((c.stars || 0) === 0 && c.reward >= 300 && (c.cpm || 0) >= 35)) &&
                                    c.mins >= 2 && c.mins <= 25 &&
                                    c.reward >= 150 &&
                                    (c.cpm || 0) >= 15
                                );
                                if (tier1.length > 0) {
                                    available = tier1;
                                } else if (gainWallScanPass >= 2) {
                                    // Pass 2: Broad reasonable window (1-30m, >=100c), then any healthy unpicked card
                                    const tier2 = pool.filter(c => c.mins >= 1 && c.mins <= 30 && c.reward >= 100);
                                    available = tier2.length > 0 ? tier2 : (pool.length > 0 ? pool : unpickedAll);
                                }
                            }
                        } else {
                            available = cards.filter(c => !recentIds.has(c.id));
                            if (available.length === 0) available = cards;
                        }

                        if (isGainWall && available.length === 0) {
                            const nextPageBtn = queryAllInRoots(roots, '[class*="pagination" i] button[aria-label*="Next page" i], button[aria-label="Next page"]')
                                .find(b => isElementVisible(b) && !b.disabled && !isHudElement(b));
                            if (nextPageBtn) {
                                const pageInd = queryAllInRoots(roots, '[class*="pageIndicator" i]').find(el => isElementVisible(el))?.textContent?.trim() || '';
                                const passLabel = gainWallScanPass === 0 ? '3.5★+ top' : (gainWallScanPass === 1 ? '2.5★+ good' : 'all');
                                updateHUD(pageInd ? `Scanning ${passLabel} (${pageInd})...` : `Scanning ${passLabel}...`, 'farming');
                                await triggerNativeClick(nextPageBtn, null, null);
                                await abortableSleep(randomBetween(700, 1100));
                                continue;
                            }
                            // Reached last page — rewind to page 1 and relax stars/coins/time tier (0 -> 1 -> 2)
                            if (gainWallScanPass < 2) {
                                gainWallScanPass++;
                                updateHUD(gainWallScanPass === 1 ? 'Rewinding (2.5★+ tier)...' : 'Rewinding (all tier)...', 'farming');
                            } else {
                                gainWallScanPass = 0;
                                updateHUD('No eligible surveys; waiting...', 'info');
                                await abortableSleep(15000);
                                if (abortRequested || !autoFarmActive) return;
                            }
                            for (let backStep = 0; backStep < 14; backStep++) {
                                const backRoots = collectDocumentRoots();
                                const prevPageBtn = queryAllInRoots(backRoots, '[class*="pagination" i] button[aria-label*="Previous page" i], button[aria-label="Previous page"]')
                                    .find(b => isElementVisible(b) && !b.disabled && !isHudElement(b));
                                if (!prevPageBtn) break;
                                await triggerNativeClick(prevPageBtn, null, null);
                                await abortableSleep(260);
                                if (abortRequested || !autoFarmActive) return;
                            }
                            continue;
                        }

                        // Rank purely by stars, coins, and time (no brand/provider preference)
                        available.sort((a, b) => {
                            if (b.score !== a.score) return b.score - a.score;
                            if ((b.stars || 0) !== (a.stars || 0)) return (b.stars || 0) - (a.stars || 0);
                            if ((b.cpm || 0) !== (a.cpm || 0)) return (b.cpm || 0) - (a.cpm || 0);
                            return (b.reward || 0) - (a.reward || 0);
                        });
                        gainWallScanPass = 0;
                        const chosen = available[0];
                        markSurveyPicked(chosen.id);
                        if (chosen.providerKey) markLastPickedProvider(chosen.providerKey);
                        const starTag = chosen.stars ? `${chosen.stars}★ ` : '';
                        const pickTag = chosen.isGainCard
                            ? `${starTag}${Math.round(chosen.reward || 0)}c/${chosen.mins || '?'}m`
                            : 'survey';
                        updateHUD(`Picking ${pickTag}...`, 'farming');
                        await abortableSleep(randomBetween(700, 1200));
                        if (abortRequested || !autoFarmActive) return;
                        if (document.hidden || isOtherTabLockActive()) continue;
                        writeAutoFarmFlag(true);
                        stampAutoFarmHandoff(true);
                        enableTabOpenPopupFallback(8000);
                        await triggerNativeClick(chosen.el, null, null);
                        await abortableSleep(2000);
                        if (abortRequested || !autoFarmActive) return;

                        // Wait in standby while the opened survey tab is active/open; only resume if it closes & focus returns
                        while (autoFarmActive && !abortRequested && isOfferWallPage()) {
                            heartbeatGainWallAlive();
                            if (hasGlobalKillSince(autoFarmStartedAt)) {
                                executeLocalHardStop('Stopped: API limit');
                                return;
                            }
                            if (!isTrueAutoEnabled()) {
                                triggerAbort('Stopped on survey list (True Auto off)', 'info');
                                return;
                            }
                            if (document.hidden || hasActiveSurveyLockElsewhere()) {
                                updateHUD('Standby: survey active', 'info');
                                await abortableSleep(1500);
                                continue;
                            }
                            if (isOtherTabLockActive()) {
                                pauseAsOtherTab();
                                return;
                            }
                            // Confirm no newly opened survey tab is still booting before picking another
                            await abortableSleep(1800);
                            if (abortRequested || !autoFarmActive) return;
                            if (document.hidden || hasActiveSurveyLockElsewhere()) continue;
                            claimActiveTabLock('offerwall');
                            break;
                        }
                        continue;
                    }
                }

                const initialBlocks = findAllQuestionBlocksOnPage(roots);

                // 1. Safety halt only on an active blocking CAPTCHA (ignores passive v3/invisible badges)
                const preCaptcha = detectBlockingCaptcha(roots, initialBlocks.length > 0);
                if (preCaptcha === 'overlay' || (preCaptcha === 'widget' && initialBlocks.length === 0)) {
                    const outcome = await handleCaptchaEncounter();
                    if (outcome === 'resumed') continue;
                    return;
                }

                // 2. Solve all unanswered questions (including progressively revealed follow-ups & multi-item carousels)
                let progressivePass = 0;
                let solvedAnyOnPage = false;
                let aiHandledOnPage = false;
                let lastProgressiveSig = '';
                let sameProgressiveCount = 0;

                while (autoFarmActive && !abortRequested && progressivePass < 50) {
                    const passRoots = progressivePass === 0 ? roots : collectDocumentRoots();
                    const blocks = progressivePass === 0 ? initialBlocks : findAllQuestionBlocksOnPage(passRoots);
                    const unanswered = blocks.filter(b => !isBlockAnswered(b));

                    if (unanswered.length === 0) {
                        const preNextUncertainty = progressivePass === 0 ? assessDetectionUncertainty(passRoots, blocks) : null;
                        if (!preNextUncertainty || !preNextUncertainty.uncertain) break;
                    }

                    const passSig = `${getPageSignature(passRoots, blocks)}|u:${unanswered.map(b => (b.prompt || '').slice(-80)).join('^').slice(0, 160)}`;
                    if (passSig === lastProgressiveSig) {
                        sameProgressiveCount++;
                        if (sameProgressiveCount >= 2) break;
                    } else {
                        lastProgressiveSig = passSig;
                        sameProgressiveCount = 0;
                    }

                    if (progressivePass === 0) {
                        if (isCpxResearchHost()) {
                            const cpxReadMs = randomBetween(1400, 2300);
                            updateHUD('CPX: reading...', 'farming');
                            await abortableSleep(cpxReadMs);
                            if (abortRequested || !autoFarmActive) return;
                        } else {
                            await maybeRandomHumanPause(RANDOM_PAUSE.chanceBeforeSolve, 'Auto-Farm: reading...', 'farming');
                            if (abortRequested || !autoFarmActive) return;
                        }
                    }

                    isProcessing = true;
                    syncGUIProcessingState();
                    const res = await executeUniversalAction(true);
                    isProcessing = false;
                    syncGUIProcessingState();

                    if (abortRequested || !autoFarmActive) return;

                    if (res && res.hadError) {
                        if (lastErrorWasApiLimit) return;
                        triggerAbort('Stopped: API error', 'error');
                        return;
                    }

                    if (res && res.solved > 0) {
                        solvedAnyOnPage = true;
                        if (res.aiSolved) {
                            aiHandledOnPage = true;
                            break;
                        }
                    } else {
                        break;
                    }

                    progressivePass++;
                    await abortableSleep(SPD.followupSettle);
                    if (abortRequested || !autoFarmActive) return;

                    // Carousels (e.g. Confirmit .cf-carousel) animate 350-750ms between items; wait briefly if transitioning
                    const hasActiveCarousel = passRoots.some(r => r.querySelector('.cf-carousel, [class*="carousel" i]'));
                    if (hasActiveCarousel) {
                        for (let cPoll = 0; cPoll < 4; cPoll++) {
                            const checkRoots = collectDocumentRoots();
                            const checkBlocks = findAllQuestionBlocksOnPage(checkRoots);
                            const checkSig = `${getPageSignature(checkRoots, checkBlocks)}|u:${checkBlocks.filter(b => !isBlockAnswered(b)).map(b => (b.prompt || '').slice(-80)).join('^').slice(0, 160)}`;
                            if (checkBlocks.some(b => !isBlockAnswered(b)) && checkSig !== passSig) break;
                            await abortableSleep(180);
                            if (abortRequested || !autoFarmActive) return;
                        }
                    }
                }

                if (abortRequested || !autoFarmActive) return;

                // 3. Re-evaluate page state after blurring active inputs cleanly
                const activeField = document.activeElement;
                if (activeField && !isHudElement(activeField) && (activeField.tagName === 'INPUT' || activeField.tagName === 'TEXTAREA' || activeField.isContentEditable)) {
                    try { activeField.blur(); } catch (e) {}
                    await abortableSleep(160);
                    if (abortRequested || !autoFarmActive) return;
                }

                let postRoots = collectDocumentRoots();
                let postBlocks = findAllQuestionBlocksOnPage(postRoots);
                const postCaptcha = detectBlockingCaptcha(postRoots, postBlocks.length > 0);
                if (postCaptcha) {
                    const outcome = await handleCaptchaEncounter();
                    if (outcome === 'resumed') continue;
                    return;
                }

                const hasExclusiveOptOutSibling = (blk, allList) => {
                    if (!blk || blk.type !== 'choices' || !blk.prompt) return false;
                    const normP = blk.prompt.replace(/\s+/g, ' ').trim().toLowerCase();
                    return allList.some(other =>
                        other !== blk &&
                        other.type === 'choices' &&
                        (other.prompt || '').replace(/\s+/g, ' ').trim().toLowerCase() === normP &&
                        other.choices.some(c =>
                            ((c.input && c.input.checked) || isChoiceMarkedSelected(c, other.prompt)) &&
                            ((c.input && isNoAnswerOptOutToggle(c.input)) || /\b(none\s+of\s+(?:the\s+above|these)|i\s+have\s+not\s+(?:played|used|purchased|done)\s+any|not\s+applicable|prefer\s+not\s+to)\b/i.test(c.text || ''))
                        )
                    );
                };
                let stillUnanswered = aiHandledOnPage ? [] : postBlocks.filter(b => !isBlockAnswered(b) && !hasExclusiveOptOutSibling(b, postBlocks));
                if (stillUnanswered.length > 0) {
                    await abortableSleep(400);
                    if (abortRequested || !autoFarmActive) return;
                    isProcessing = true;
                    syncGUIProcessingState();
                    let retryRes = null;
                    try {
                        retryRes = await executeUniversalAction(true);
                    } finally {
                        isProcessing = false;
                        syncGUIProcessingState();
                    }
                    if (abortRequested || !autoFarmActive) return;
                    if (retryRes && retryRes.hadError) {
                        if (lastErrorWasApiLimit) return;
                        triggerAbort('Stopped: API error', 'error');
                        return;
                    }
                    if (retryRes && retryRes.solved > 0) solvedAnyOnPage = true;
                    if (retryRes && retryRes.aiSolved) aiHandledOnPage = true;
                    postRoots = collectDocumentRoots();
                    postBlocks = findAllQuestionBlocksOnPage(postRoots);
                    stillUnanswered = aiHandledOnPage ? [] : postBlocks.filter(b => !isBlockAnswered(b) && !hasExclusiveOptOutSibling(b, postBlocks));
                }
                let nextBtn = findNextOrSubmitButton(postRoots);
                const videoGate = stillUnanswered.length === 0 ? findVideoGateOnPage(postRoots) : null;

                // Watch video gate (click to start, retry play if still paused at 0%, wait until video completes / Next unlocks)
                if (videoGate && !nextBtn) {
                    await ensureVideoPlaybackStarted(videoGate);
                    if (abortRequested || !autoFarmActive) return;

                    const videoWaitStart = Date.now();
                    let lastPlayRetryAt = videoWaitStart;
                    let playRetryCount = 0;
                    const maxVideoWaitMs = 6 * 60 * 1000;
                    while (!abortRequested && autoFarmActive && (Date.now() - videoWaitStart) < maxVideoWaitMs) {
                        if (hasGlobalKillSince(autoFarmStartedAt)) {
                            executeLocalHardStop('Stopped: API limit');
                            return;
                        }
                        if (getSurveyIdentityKey() !== currentLoopSurveyKey) break;
                        heartbeatActiveTabLock('survey');
                        stampAutoFarmHandoff();
                        postRoots = collectDocumentRoots();
                        nextBtn = findNextOrSubmitButton(postRoots);
                        if (nextBtn) {
                            await abortableSleep(randomBetween(320, 560));
                            if (abortRequested || !autoFarmActive) return;
                            postRoots = collectDocumentRoots();
                            nextBtn = findNextOrSubmitButton(postRoots);
                            if (nextBtn) break;
                        }

                        const liveGate = findVideoGateOnPage(postRoots) || videoGate;
                        const pct = readVideoProgressPercent(liveGate);
                        const videoEnded = Boolean(liveGate.videoEl?.ended) || (pct !== null && pct >= 99);
                        const isStillPausedAtStart = !videoEnded && (
                            (liveGate.videoEl && liveGate.videoEl.paused && (liveGate.videoEl.currentTime || 0) < 0.5) ||
                            (liveGate.container?.classList?.contains('vjs-paused') && (!pct || pct < 1))
                        );

                        if (isStillPausedAtStart && playRetryCount < 3 && (Date.now() - lastPlayRetryAt) >= 3000) {
                            playRetryCount++;
                            lastPlayRetryAt = Date.now();
                            await ensureVideoPlaybackStarted(liveGate, true);
                            if (abortRequested || !autoFarmActive) return;
                        } else if (videoEnded) {
                            updateHUD('Video done, waiting Next...', 'farming');
                        } else if (pct !== null && pct > 0) {
                            updateHUD(`Watching video (${Math.round(pct)}%)...`, 'farming');
                        } else {
                            updateHUD('Watching video...', 'farming');
                        }

                        await abortableSleep(750);
                    }
                    if (abortRequested || !autoFarmActive) return;
                    if (getSurveyIdentityKey() !== currentLoopSurveyKey) continue;
                    postBlocks = findAllQuestionBlocksOnPage(postRoots);
                }

                // If Next is disabled or delayed by a page timer (e.g. "Next button will appear after 30 seconds"), wait dynamically
                const needsUndetectedAnswer = postBlocks.length === 0 && /\b(please select (?:an )?answer|select an option to continue|please answer)\b/i.test((document.body?.innerText || '').slice(0, 2000));
                const timedDelayMs = (!nextBtn && stillUnanswered.length === 0 && !needsUndetectedAnswer) ? detectTimedNextDelayMs(postRoots) : 0;
                const hasDisabledNext = !nextBtn && Boolean(findNextOrSubmitButton(postRoots, true));
                if (!nextBtn && stillUnanswered.length === 0 && !needsUndetectedAnswer && (hasDisabledNext || timedDelayMs > 0)) {
                    const waitCapMs = timedDelayMs > 0
                        ? Math.min(315000, Math.max(15000, timedDelayMs + 8000))
                        : 15000;
                    const unlockStart = Date.now();
                    let revealedNewQuestion = false;
                    while (!abortRequested && autoFarmActive && (Date.now() - unlockStart) < waitCapMs) {
                        if (hasGlobalKillSince(autoFarmStartedAt)) {
                            executeLocalHardStop('Stopped: API limit');
                            return;
                        }
                        if (getSurveyIdentityKey() !== currentLoopSurveyKey) break;
                        heartbeatActiveTabLock('survey');
                        stampAutoFarmHandoff();

                        postRoots = collectDocumentRoots();
                        nextBtn = findNextOrSubmitButton(postRoots);
                        if (nextBtn) break;

                        const liveBlocks = findAllQuestionBlocksOnPage(postRoots);
                        if (liveBlocks.some(b => !isBlockAnswered(b))) {
                            revealedNewQuestion = true;
                            break;
                        }

                        const liveVideo = findVideoGateOnPage(postRoots);
                        if (liveVideo && !startedVideoTargets.has(liveVideo.container)) {
                            await ensureVideoPlaybackStarted(liveVideo);
                            if (abortRequested || !autoFarmActive) return;
                        }

                        const remSec = Math.max(1, Math.ceil((waitCapMs - (Date.now() - unlockStart)) / 1000));
                        updateHUD(timedDelayMs > 0 ? `Waiting for Next (~${remSec}s)...` : 'Waiting for Next...', 'farming');
                        await abortableSleep(500);
                    }
                    if (abortRequested || !autoFarmActive) return;
                    if (getSurveyIdentityKey() !== currentLoopSurveyKey || revealedNewQuestion) continue;
                    postRoots = collectDocumentRoots();
                    postBlocks = findAllQuestionBlocksOnPage(postRoots);
                    nextBtn = findNextOrSubmitButton(postRoots);
                }

                // If nothing to solve and no Next button, check for screenout/failure, end screen, or brief SPA loading state
                if (postBlocks.length === 0 && !nextBtn) {
                    if (detectSurveyFailureEndPage(postRoots)) {
                        clearSessionMemory();
                        returnToWallForTrueAuto('screened out', 'info');
                        return;
                    }
                    if (detectEndOfSurveyPage(postRoots)) {
                        const redirLink = findEndOfSurveyRedirectLink(postRoots);
                        if (redirLink) {
                            updateHUD('Clicking redirect link...', 'active');
                            await triggerNativeClick(redirLink, null, null);
                            await abortableSleep(2000);
                            if (abortRequested || !autoFarmActive) return;
                        }
                        clearSessionMemory();
                        if (isTrueAutoEnabled() && !isOfferWallPage(postRoots)) {
                            updateHUD('Finished: returning to gain.gg...', 'active');
                            await abortableSleep(2200);
                            if (abortRequested || !autoFarmActive) return;
                            returnToWallForTrueAuto('survey finished', 'active', { force: true, closeTab: true });
                            return;
                        }
                        triggerAbort('Auto-Farm finished', 'active');
                        return;
                    }
                    if (detectLoadingIndicatorOnPage(postRoots)) {
                        loadingWaitTicks++;
                        if (loadingWaitTicks >= 60) {
                            loadingWaitTicks = 0;
                            if (isTrueAutoEnabled() && !isOfferWallPage(postRoots)) {
                                returnToWallForTrueAuto('loading timeout', 'error');
                            } else {
                                triggerAbort('Farm stopped: loading timeout', 'info');
                            }
                            return;
                        }
                        const elapsedSec = Math.round(loadingWaitTicks * 1.5);
                        updateHUD(`Loading... (${elapsedSec}s)`, 'farming');
                        await abortableSleep(1500);
                        continue;
                    }
                    loadingWaitTicks = 0;
                    emptyIdleTicks++;
                    if (emptyIdleTicks === 3 && !isOfferWallPage(postRoots) && !isCpxResearchHost()) {
                        const healSig = getPageSignature(postRoots, postBlocks);
                        const rescued = await attemptLastResortAiNavigation('waiting_for_page', postRoots, postBlocks, healSig);
                        if (abortRequested || !autoFarmActive) return;
                        if (rescued) {
                            emptyIdleTicks = 0;
                            continue;
                        }
                    }
                    if (emptyIdleTicks >= 8) {
                        if (isTrueAutoEnabled() && !isOfferWallPage(postRoots)) {
                            returnToWallForTrueAuto('no page / failed', 'error');
                        } else {
                            triggerAbort('Farm stopped: no page', 'info');
                        }
                        return;
                    }
                    updateHUD('Waiting for page...', 'farming');
                    await abortableSleep(1500);
                    continue;
                }
                emptyIdleTicks = 0;
                loadingWaitTicks = 0;

                // Advance incomplete Confirmit carousels (.cf-carousel) via next arrow / paging dot before clicking page Next
                if (stillUnanswered.length === 0) {
                    const carouselStepTarget = postRoots
                        .flatMap(r => Array.from(r.querySelectorAll('.cf-carousel')))
                        .filter(car => isElementVisible(car) && !isHudElement(car))
                        .map(car => {
                            const incompleteDot = car.querySelector('.cf-carousel__paging-item:not(.cf-carousel__paging-item--complete)');
                            if (!incompleteDot) return null;
                            const nextArrow = car.querySelector('.cf-carousel__navigation-button--next[role="button"]:not([aria-hidden="true"]):not([aria-disabled="true"]):not(.cf-carousel__navigation-button--disabled)');
                            const currentDot = car.querySelector('.cf-carousel__paging-item--current');
                            const nextDot = currentDot?.nextElementSibling;
                            if (nextArrow && isElementVisible(nextArrow) && nextDot && !nextDot.classList.contains('cf-carousel__paging-item--complete')) {
                                return nextArrow;
                            }
                            return isElementVisible(incompleteDot) ? incompleteDot : (nextArrow && isElementVisible(nextArrow) ? nextArrow : null);
                        })
                        .find(Boolean);
                    if (carouselStepTarget) {
                        updateHUD('Carousel: next item...', 'farming');
                        await triggerNativeClick(carouselStepTarget, null, null);
                        await abortableSleep(480);
                        if (abortRequested || !autoFarmActive) return;
                        continue;
                    }
                }

                if (!nextBtn) {
                    if (detectSurveyFailureEndPage(postRoots)) {
                        clearSessionMemory();
                        returnToWallForTrueAuto('screened out', 'info');
                        return;
                    }
                    if (detectEndOfSurveyPage(postRoots)) {
                        clearSessionMemory();
                        if (isTrueAutoEnabled() && !isOfferWallPage()) { returnToWallForTrueAuto('survey finished', 'active', { force: true, closeTab: true }); } else { triggerAbort('Auto-Farm finished', 'active'); }
                        return;
                    }

                    // Auto-advancing single-choice/chat UIs (e.g. Quest Mindshare) transition without a Next button
                    if (solvedAnyOnPage && stillUnanswered.length === 0) {
                        updateHUD('Waiting for next question...', 'farming');
                        const autoAdvStart = Date.now();
                        let nextAppeared = false;
                        while (!abortRequested && autoFarmActive && (Date.now() - autoAdvStart) < 4500) {
                            await abortableSleep(250);
                            if (abortRequested || !autoFarmActive) return;
                            if (getSurveyIdentityKey() !== currentLoopSurveyKey) {
                                nextAppeared = true;
                                break;
                            }
                            const advRoots = collectDocumentRoots();
                            nextBtn = findNextOrSubmitButton(advRoots);
                            if (nextBtn) {
                                postRoots = advRoots;
                                postBlocks = findAllQuestionBlocksOnPage(advRoots);
                                break;
                            }
                            const advBlocks = findAllQuestionBlocksOnPage(advRoots);
                            if (advBlocks.some(b => !isBlockAnswered(b)) || advBlocks.length === 0) {
                                nextAppeared = true;
                                break;
                            }
                            if (detectEndOfSurveyPage(advRoots)) {
                                clearSessionMemory();
                                if (isTrueAutoEnabled() && !isOfferWallPage()) { returnToWallForTrueAuto('survey finished', 'active', { force: true, closeTab: true }); } else { triggerAbort('Auto-Farm finished', 'active'); }
                                return;
                            }
                        }
                        if (nextAppeared) {
                            await abortableSleep(SPD.followupSettle);
                            continue;
                        }
                    }

                    if (!nextBtn) {
                        if (detectEndOfSurveyPage(postRoots)) {
                            clearSessionMemory();
                            if (isTrueAutoEnabled() && !isOfferWallPage()) { returnToWallForTrueAuto('survey finished', 'active', { force: true, closeTab: true }); } else { triggerAbort('Auto-Farm finished', 'active'); }
                            return;
                        }
                        // Chat-style single-input flows (e.g., Quest Mindshare) submit on Enter when no Next button exists
                        const enterTarget = postBlocks.length === 1 && postBlocks[0]?.type === 'text' && postBlocks[0]?.input?.tagName === 'INPUT' && isElementVisible(postBlocks[0].input)
                            ? postBlocks[0].input
                            : null;
                        if (enterTarget && (enterTarget.value || '').trim().length > 0) {
                            const preEnterSig = getPageSignature(postRoots, postBlocks);
                            try {
                                enterTarget.focus({ preventScroll: true });
                                const evInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
                                enterTarget.dispatchEvent(new KeyboardEvent('keydown', evInit));
                                enterTarget.dispatchEvent(new KeyboardEvent('keypress', evInit));
                                enterTarget.dispatchEvent(new KeyboardEvent('keyup', evInit));
                            } catch (e) {}
                            const transitioned = await waitForPageTransition(preEnterSig, 1800, location.href);
                            if (abortRequested || !autoFarmActive) return;
                            if (transitioned) continue;
                        }
                        const healSig = getPageSignature(postRoots, postBlocks);
                        const rescued = await attemptLastResortAiNavigation('no_next_button', postRoots, postBlocks, healSig);
                        if (abortRequested || !autoFarmActive) return;
                        if (rescued) continue;
                        if (isTrueAutoEnabled() && !isOfferWallPage(postRoots)) {
                            returnToWallForTrueAuto('no Next', 'error');
                        } else {
                            triggerAbort('Farm paused: no Next', 'info');
                        }
                        return;
                    }
                }

                // Never blindly click Next when detected required blocks remain unanswered
                if (stillUnanswered.length > 0) {
                    const healSig = getPageSignature(postRoots, postBlocks);
                    const rescued = await attemptLastResortAiNavigation('unanswered_field', postRoots, postBlocks, healSig);
                    if (abortRequested || !autoFarmActive) return;
                    if (rescued) continue;
                    writeReloadStuckState('', 0);
                    if (isTrueAutoEnabled() && !isOfferWallPage(postRoots)) {
                        returnToWallForTrueAuto('unanswered field', 'error');
                    } else {
                        triggerAbort('Paused: unanswered field', 'error');
                    }
                    return;
                }

                // Never spam Next when a visible validation error is on the page and standard rules solved nothing
                const sigBeforeClick = getPageSignature(postRoots, postBlocks);
                const validationAlertTextRx = /\b(required|wrong\s+format|please\s+(?:enter|select|answer|provide|choose|complete|specify)|must\s+(?:be|enter|select|answer)|invalid|valid\s+number|error|at\s+least|at\s+most|no\s+more\s+than|maximum|minimum|too\s+(?:long|short)|cannot\s+be\s+(?:blank|empty)|answer\s+this|missing\s+response)\b/i;
                const hasBlockingValidationAlert = !solvedAnyOnPage && !aiHandledOnPage && postBlocks.length > 0 && Boolean(
                    queryAllInRoots(postRoots, '[role="alert"], .survey-error, .question-error, .hasError, .invalid-feedback, [aria-invalid="true"]')
                        .find(el => {
                            if (!isElementVisible(el) || isHudElement(el) || isHiddenOrPromptInjectionElement(el)) return false;
                            if (el.getAttribute('aria-invalid') === 'true') return true;
                            const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
                            return txt.length > 4 && txt.length < 300 && validationAlertTextRx.test(txt);
                        })
                );
                if (hasBlockingValidationAlert) {
                    const rescued = await attemptLastResortAiNavigation('validation_error_before_next', postRoots, postBlocks, sigBeforeClick);
                    if (abortRequested || !autoFarmActive) return;
                    if (rescued) {
                        lastStuckSignature = '';
                        sameSignatureClicks = 0;
                        writeReloadStuckState('', 0);
                        continue;
                    }
                    writeReloadStuckState('', 0);
                    if (isTrueAutoEnabled() && !isOfferWallPage(postRoots)) {
                        returnToWallForTrueAuto('validation error', 'error');
                    } else {
                        triggerAbort('Paused: validation error', 'error');
                    }
                    return;
                }

                // Guard against infinite retry loops on validation-blocked pages (persists across full page reloads)
                const maxSameSigAttempts = (stillUnanswered.length > 0 || postBlocks.length === 0) ? 2 : 3;
                if (!solvedAnyOnPage && sigBeforeClick === lastStuckSignature) {
                    sameSignatureClicks++;
                    if (sameSignatureClicks >= maxSameSigAttempts) {
                        const rescued = await attemptLastResortAiNavigation('stuck_retry_limit', postRoots, postBlocks, sigBeforeClick);
                        if (abortRequested || !autoFarmActive) return;
                        if (rescued) {
                            lastStuckSignature = '';
                            sameSignatureClicks = 0;
                            writeReloadStuckState('', 0);
                            continue;
                        }
                        writeReloadStuckState('', 0);
                        if (isTrueAutoEnabled() && !isOfferWallPage(postRoots)) {
                            returnToWallForTrueAuto(stillUnanswered.length > 0 ? 'unanswered field' : 'stuck', 'error');
                        } else {
                            triggerAbort(
                                stillUnanswered.length > 0 ? 'Paused: unanswered field' : 'Farm paused: stuck',
                                'error'
                            );
                        }
                        return;
                    }
                } else {
                    lastStuckSignature = sigBeforeClick;
                    sameSignatureClicks = 1;
                }
                writeReloadStuckState(lastStuckSignature, sameSignatureClicks);

                // 4. Guaranteed settle break + minimum human page dwell floor (prevents _ptime speeder screenouts)
                const isHeavyGridPage = postBlocks.some(b => ['matrix_grid', 'card_rating', 'rank_sort', 'number_grid'].includes(b.type)) || postBlocks.length >= 3;
                const minPageDwellMs = isHeavyGridPage
                    ? randomBetween(6000, 8500)
                    : (solvedAnyOnPage ? randomBetween(3500, 5200) : randomBetween(1800, 2800));
                if (isCpxResearchHost()) {
                    const cpxNextMs = solvedAnyOnPage ? randomBetween(2200, 3600) : randomBetween(1300, 2100);
                    updateHUD('CPX: pacing...', 'farming');
                    await abortableSleep(cpxNextMs);
                    if (abortRequested || !autoFarmActive) return;
                } else {
                    const didRandomPause = await maybeRandomHumanPause(RANDOM_PAUSE.chanceBeforeNext, 'Auto-Farm: pausing...', 'farming');
                    if (abortRequested || !autoFarmActive) return;
                    if (!didRandomPause) {
                        const useSolvedBreak = solvedAnyOnPage || sameSignatureClicks > 1;
                        const preNextRange = useSolvedBreak ? SPD.preNextSolved : SPD.preNextEmpty;
                        const preNextDelay = randomBetween(preNextRange[0], preNextRange[1]);
                        updateHUD('Auto-Farm: Next...', 'farming');
                        await abortableSleep(preNextDelay);
                        if (abortRequested || !autoFarmActive) return;
                    }
                }
                const elapsedOnPage = Date.now() - pageEnteredAt;
                if (elapsedOnPage < minPageDwellMs) {
                    const remainDwell = minPageDwellMs - elapsedOnPage;
                    updateHUD(`Pacing (${(remainDwell / 1000).toFixed(1)}s)...`, 'farming');
                    await abortableSleep(remainDwell);
                    if (abortRequested || !autoFarmActive) return;
                }

                if (isOtherTabLockActive()) {
                    pauseAsOtherTab();
                    return;
                }
                const prevPageUrl = location.href;
                stampAutoFarmHandoff();
                const clickRoots = collectDocumentRoots();
                const clicked = await clickNextOrSubmitButton(true, clickRoots);
                if (!clicked) {
                    triggerAbort('Farm paused: no Next', 'info');
                    return;
                }

                // 5. Wait for either full page reload (ends script naturally) or SPA DOM transition
                const changed = await waitForPageTransition(sigBeforeClick, 4500, prevPageUrl);
                if (abortRequested || !autoFarmActive) return;

                if (changed) {
                    lastStuckSignature = '';
                    sameSignatureClicks = 0;
                    pageEnteredAt = Date.now();
                    writeReloadStuckState('', 0);
                    const didPostPause = await maybeRandomHumanPause(RANDOM_PAUSE.chanceAfterTransition, 'Auto-Farm: pausing...', 'farming');
                    if (abortRequested || !autoFarmActive) return;
                    if (!didPostPause) {
                        await abortableSleep(randomBetween(SPD.postTransition[0], SPD.postTransition[1]));
                    }
                } else {
                    await abortableSleep(350);
                }
            }
        } finally {
            autoFarmLoopRunning = false;
            isProcessing = false;
            syncGUIProcessingState();
        }
    }

    document.addEventListener('keydown', async (e) => {
        if (e.repeat) return;

        // Emergency instant abort + stop Auto-Farm (Alt+X)
        if (e.altKey && (e.key === 'x' || e.key === 'X')) {
            e.preventDefault();
            triggerAbort();
            return;
        }

        // Toggle Auto-Farm mode (Alt+F)
        if (e.altKey && (e.key === 'f' || e.key === 'F')) {
            e.preventDefault();
            toggleAutoFarm();
            return;
        }

        // Next / Continue button hotkey (Alt+S)
        if (e.altKey && (e.key === 's' || e.key === 'S')) {
            e.preventDefault();
            clickNextOrSubmitButton();
            return;
        }

        // Primary Universal Solver hotkey (Alt+A)
        if (e.altKey && (e.key === 'a' || e.key === 'A')) {
            e.preventDefault();
            if (!autoFarmActive) await runSolverEntry();
        }
    });

    function findNextOrSubmitButton(cachedRoots = null, includeDisabled = false) {
        const roots = cachedRoots || collectDocumentRoots();
        const rawCandidates = queryAllInRoots(
            roots,
            '#btn_continue, #NextButton, #survey-button, a.survey-button, #ctl00_Content_btnContinue, input[id$="_btnContinue" i], input[name$="$btnContinue" i], #cm-NextButton, #movenextbtn, #movesubmitbtn, #sg_NextButton, #sg_SubmitButton, input[name="sGizmoNextButton"], input[name="sGizmoSubmitButton"], .sg-next-button, .sg-submit-button, .cf-navigation-next, .cf-navigation__button, .cm-navigation-next-button, #submitQuestion, #next, .NextButton, [data-test-id="ps-qualification-next-button"] button, [data-test-id="ps-start-survey-btn"] button, [data-test-id="ps-common-actions-button"], [data-testid="confirm-selection"], [data-testid="submit-text"], [data-testid*="confirm" i][tabindex="0"], [data-testid*="next" i][tabindex="0"], [data-testid*="continue" i][tabindex="0"], [data-testid*="submit" i][tabindex="0"], input[type="submit"], button[type="submit"], input[type="button"], input[type="image"], button, a[role="button"], [role="button"], a.btn, a.button, a[class*="button" i], a[id*="submit" i], a[id*="next" i], a[id*="continue" i], a[class*="next" i], a[class*="continue" i]'
        );

        const knownForwardIds = /^(next\d*|continue|submit|submitOk|btn_continue|btnAccept|acceptBtn|NextButton|cm-NextButton|movenextbtn|movesubmitbtn|sg_NextButton|sg_SubmitButton|sGizmoNextButton|sGizmoSubmitButton|submitQuestion\d*|submitButton|submitBtn|submit_btn|btnSubmit|next_button|forwardbutton|btnNext|nextBtn|next-button|continue-button|submit-button|continue_btn|next_btn|ps-qualification-next-button|ps-start-survey-btn|ps-common-actions-button|confirm-selection|submit-text|complete-btn|survey-button|ctl00_Content_btnContinue|btnContinue)$/i;
        const nextWordRx = /^(next|continue|submit|proceed|forward|participate|take\s*(?:the\s*)?survey(?:\s*now)?|go\s*to\s*(?:the\s*)?survey(?:\s*now)?|launch\s*(?:the\s*)?survey(?:\s*now)?|enter\s*(?:the\s*)?survey(?:\s*now)?|next\s*page|next\s*question|save\s*(?:&|and)\s*continue|start|start\s*(?:the\s*)?survey(?:\s*now)?|begin(?:\s*(?:the\s*)?survey(?:\s*now)?)?|get\s*started|let'?s\s*go|accept|agree|agree\s*(?:&|and)\s*continue|accept\s*(?:&|and)\s*continue|i\s*agree|i\s*accept|finish|complete|done|confirm|confirm\s*(?:my\s*)?selections?|send)$/i;
        const forwardArrowOnlyRx = /^(?:[>>»›→➜➔▶▸►➡❯❱⇒⇨⟶⟹]+|->+)$/;
        const backArrowOnlyRx = /^(?:[<<«‹←◀◂◄⬅❮❰⇐⇦↩↶⟵⟸]+|<-+)$/;
        const rejectTextRx = /\b(back|goback|go\s*back|step\s*back|previous|prev|return|prior|earlier|undo|cancel|exit|logout|log\s*out|close|disagree|decline|no\s*thanks|skip\s*survey|skip\s*question|can'?t\s*answer|quit|reset|clear|privacy|terms|cookie|help|support|contact\s*(?:form\s*)?owner|edit\s*(?:this\s*)?form|arrow_back(?:_ios(?:_new)?)?|navigate_before|chevron_left|keyboard_arrow_left|arrow_left|west)\b/i;
        const rejectAttrWordRx = /\b(back|goback|go\s*back|prev|previous|cancel|exit|close|logout|reset|clear|undo|return|skip\s*question|arrow\s*left|chevron\s*left|angle\s*left|caret\s*left|icon\s*left|p\s*btn\s*icon\s*left)\b/i;
        const rejectAttrCompactRx = /(?:^|[\s_-])(?:moveprev(?:btn)?|moveback(?:btn)?|goback|backbtn|prevbtn|previousbtn|btnback|btnprev|GeGHKb|X5DuWc|CHu7sb|FqYDPb)(?:$|[\s_-])/i;
        const forwardAttrRx = /(?:^|[\s_-])(btn_continue|btnContinue|ctl00_Content_btnContinue|continue|nextbutton|next[-_]?button|next[-_]?btn|continue[-_]?btn|submit[-_]?btn|submitquestion\d*|submitbutton|start[-_]?survey[-_]?btn|survey[-_]?button|cf[-_]?navigation[-_]?next|cm[-_]?navigation[-_]?next[-_]?button|cm[-_]?nextbutton|movenext|nextpage|chevron[-_]?right|arrow[-_]?right|feather-arrow-right|forward|next\d*)(?:$|[\s_-])/i;
        const splitAttrWords = (s) => String(s || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
        const isLeftPointingSvg = (btn) => {
            if (btn.querySelector('.p-btn-icon--left, [class*="arrow-left" i], [class*="chevron-left" i], [class*="angle-left" i], [class*="caret-left" i], [data-icon*="left" i], [data-icon*="back" i]')) return true;
            const polys = btn.querySelectorAll('svg polyline[points], svg polygon[points]');
            for (const poly of polys) {
                const nums = (poly.getAttribute('points') || '').trim().split(/[\s,]+/).map(Number).filter(n => !Number.isNaN(n));
                if (nums.length === 6) {
                    const [x0, , x1, , x2] = nums;
                    if (x1 < x0 - 1 && x1 < x2 - 1) return true;
                }
            }
            return false;
        };

        // Unwrap any container down to its real clickable control and deduplicate
        const seen = new Set();
        const unique = [];
        for (const el of rawCandidates) {
            let candidate = el;
            const tag = candidate.tagName;
            if (tag !== 'BUTTON' && tag !== 'INPUT' && tag !== 'A') {
                const innerNative = candidate.querySelector('input[type="submit"], button[type="submit"], button, input[type="button"], a[role="button"], a.btn');
                if (innerNative && isElementVisible(innerNative)) {
                    candidate = innerNative;
                }
            }
            if (seen.has(candidate)) continue;
            seen.add(candidate);
            if (!isElementVisible(candidate)) continue;
            const isSurveyNavButton = candidate.matches('.cf-navigation-next, .cf-navigation__button, .cm-navigation-next-button') || Boolean(candidate.closest('.cf-navigation, .cf-page__navigation, .cm-survey-navigation, .cm-navigation-buttons, [role="form"], form'));
            if (candidate.closest('header, nav, [role="banner"], .bootstrap-select') || isHudElement(candidate) || isInsideMediaPlayerChrome(candidate)) continue;
            if (candidate.closest('[role="navigation"]') && !isSurveyNavButton) continue;
            if (candidate.classList.contains('dropdown-toggle') || candidate.getAttribute('data-toggle') === 'dropdown' || candidate.getAttribute('data-bs-toggle') === 'dropdown') continue;
            if (!includeDisabled && (candidate.disabled || candidate.getAttribute('aria-disabled') === 'true' || candidate.classList.contains('disabled') || candidate.classList.contains('is-disabled') || candidate.classList.contains('p-disabled') || candidate.classList.contains('p-btn--disabled'))) continue;
            unique.push(candidate);
        }

        let bestBtn = null;
        let bestScore = 0;

        for (const btn of unique) {
            const tag = btn.tagName;
            const btnType = (btn.getAttribute('type') || btn.type || '').toLowerCase();
            const rawActionHost = btn.closest('.common-actions, [button-title]') || btn.parentElement?.closest('[data-test-id]');
            const hostControlCount = rawActionHost ? rawActionHost.querySelectorAll('button, input[type="submit"], input[type="button"], input[type="image"], [role="button"], a.btn').length : 0;
            const actionHost = (rawActionHost && hostControlCount <= 1) ? rawActionHost : null;
            const hostTitle = (actionHost?.getAttribute('button-title') || '').trim();
            const hostTestId = (actionHost?.getAttribute('data-test-id') || '').trim();
            const hostClass = typeof actionHost?.className === 'string' ? actionHost.className : '';
            const rawLabel = (
                (tag === 'INPUT' ? btn.value : btn.innerText) ||
                btn.value ||
                btn.innerText ||
                btn.getAttribute('aria-label') ||
                btn.title ||
                btn.alt ||
                hostTitle ||
                ''
            ).replace(/\s+/g, ' ').trim();
            const normalized = rawLabel.replace(/^[\s«»‹›<>→←⬅➡❯❮←→➜➔▶▸►•·\-–—]+|[\s«»‹›<>→←⬅➡❯❮←→➜➔▶▸►•·\-–—!]+$/g, '').trim();
            const childMeta = Array.from(btn.querySelectorAll('svg, i, span, img')).map(ch => {
                const imgSrcName = (ch.getAttribute('src') || '').split('/').pop().split('?')[0];
                return `${ch.getAttribute('aria-label') || ''} ${ch.getAttribute('title') || ''} ${ch.getAttribute('alt') || ''} ${ch.getAttribute('data-icon') || ''} ${imgSrcName} ${typeof ch.className === 'string' ? ch.className : ''}`;
            }).join(' ');
            const selfSrcName = (tag === 'INPUT' && btnType === 'image') ? (btn.getAttribute('src') || '').split('/').pop().split('?')[0] : '';
            const fullTextForReject = [
                rawLabel,
                normalized,
                btn.innerText,
                btn.textContent,
                btn.value,
                btn.getAttribute('aria-label'),
                btn.title,
                btn.alt,
                hostTitle
            ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
            const onclickAttr = (btn.getAttribute('onclick') || '').replace(/\b(?:return|__doPostBack|doPostBack|postBack)\b/gi, ' ');
            const attrSig = `${btn.id || ''} ${btn.name || ''} ${btn.value || ''} ${selfSrcName} ${btn.getAttribute('aria-label') || ''} ${btn.title || ''} ${btn.getAttribute('data-test-id') || ''} ${btn.getAttribute('data-testid') || ''} ${btn.getAttribute('data-action') || ''} ${btn.getAttribute('data-direction') || ''} ${btn.getAttribute('data-nav') || ''} ${btn.getAttribute('jsname') || ''} ${onclickAttr} ${typeof btn.className === 'string' ? btn.className : ''} ${childMeta} ${hostTestId} ${hostClass}`;
            const splitAttrSig = splitAttrWords(attrSig);

            if (
                rejectTextRx.test(fullTextForReject) ||
                rejectAttrCompactRx.test(attrSig) ||
                rejectAttrWordRx.test(splitAttrSig) ||
                backArrowOnlyRx.test(rawLabel) ||
                isLeftPointingSvg(btn)
            ) {
                continue;
            }
            if ((/[«←‹⬅❮❰⇐⇦⟵⟸]/.test(rawLabel) || /<-/.test(rawLabel)) && !(/[»→›➜➔➡❯❱⇒⇨⟶⟹]/.test(rawLabel) || /->/.test(rawLabel))) {
                continue;
            }
            // Skip choice cards with role="button" (e.g. CloudResearch Sentry options)
            if (btn.classList.contains('choice-option') || btn.classList.contains('random-choice')) {
                continue;
            }

            let score = 0;
            const isKnownId = knownForwardIds.test(btn.id || '') || knownForwardIds.test(btn.getAttribute('name') || '') || knownForwardIds.test(btn.getAttribute('data-test-id') || '') || knownForwardIds.test(btn.getAttribute('data-testid') || '') || knownForwardIds.test(hostTestId) || btn.classList.contains('sg-next-button') || btn.classList.contains('sg-submit-button') || btn.classList.contains('survey-button') || /(?:^|[_$])btnContinue$/i.test(btn.id || '') || /(?:^|[_$])btnContinue$/i.test(btn.getAttribute('name') || '');
            const isExactWord = nextWordRx.test(normalized);
            const isArrowOnly = !normalized && (forwardArrowOnlyRx.test(rawLabel) || (!rawLabel && !!btn.querySelector('.p-btn-icon--right svg, svg, [class*="chevron-right" i], [class*="arrow-right" i]')));
            const isForwardAttr = forwardAttrRx.test(attrSig) || !!btn.querySelector('.p-btn-icon--right');
            const isSubmit = (tag === 'INPUT' || tag === 'BUTTON') && (btnType === 'submit' || (btnType === 'image' && (isKnownId || isExactWord || isForwardAttr)));

            if (isKnownId) score += 100;
            if (isExactWord) score += 75;
            else if (isArrowOnly && (isKnownId || isForwardAttr)) score += 45;
            else if (isSubmit && rawLabel.length <= 32) score += 22;
            else if (isForwardAttr && (tag === 'BUTTON' || tag === 'INPUT' || (tag === 'A' && btn.classList.contains('btn'))) && rawLabel.length <= 32) score += 22;

            if (score === 0) continue;

            if (isSubmit) score += 24;
            else if (tag === 'BUTTON' || tag === 'INPUT') score += 18;
            if (isForwardAttr) score += 15;
            if (btn.getAttribute('name') && /^(continue|next|submit)$/i.test(btn.getAttribute('name'))) score += 20;

            if (score >= bestScore) {
                bestScore = score;
                bestBtn = btn;
            }
        }

        if (!bestBtn) {
            const divCandidates = queryAllInRoots(roots, 'div, span').filter(el => {
                if (!isElementVisible(el) || isHudElement(el) || isInsideMediaPlayerChrome(el)) return false;
                if (el.closest('header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"]')) return false;
                if (el.children.length > 2) return false;
                const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
                if (!/^(?:next|continue|submit|proceed|start|finish|confirm)$/i.test(txt)) return false;
                const r = el.getBoundingClientRect();
                if (r.width < 32 || r.width > 360 || r.height < 20 || r.height > 90) return false;
                const st = window.getComputedStyle(el);
                const cls = typeof el.className === 'string' ? el.className : '';
                return st.cursor === 'pointer' || Boolean(el.getAttribute('onclick')) || /\b(btn|button|next|continue|submit)\b/i.test(cls);
            });
            if (divCandidates.length > 0) {
                bestBtn = divCandidates[divCandidates.length - 1];
            }
        }

        return bestBtn;
    }

    async function clickNextOrSubmitButton(silentIfAuto = false, cachedRoots = null) {
        if (!silentIfAuto) abortRequested = false;
        const btn = findNextOrSubmitButton(cachedRoots);
        if (btn) {
            const label = ((btn.innerText || btn.value || btn.getAttribute('aria-label') || btn.title || btn.closest('[button-title]')?.getAttribute('button-title') || '')).replace(/\s+/g, ' ').trim();
            const testId = `${btn.getAttribute('data-test-id') || ''} ${btn.closest('[data-test-id]')?.getAttribute('data-test-id') || ''}`;
            const isSurveyLauncher = /\b(participate|take\s*(?:the\s*)?survey|go\s*to\s*(?:the\s*)?survey|launch\s*(?:the\s*)?survey|enter\s*(?:the\s*)?survey|start\s*(?:the\s*)?survey|begin\s*(?:the\s*)?survey)\b/i.test(label) ||
                /\b(ps-start-survey-btn|ps-common-actions-button)\b/i.test(testId) ||
                btn.id === 'survey-button' || btn.classList.contains('survey-button');
            if (isSurveyLauncher) {
                enableTabOpenPopupFallback(8000);
            }
            await triggerNativeClick(btn, null, null);
            updateHUD(silentIfAuto ? `Auto: ${label || 'Next'}` : `Clicked: ${label || 'Next'}`, silentIfAuto ? 'farming' : 'active', silentIfAuto ? 0 : 2000);
            return true;
        }
        if (!silentIfAuto) updateHUD('No Next button found', 'error', 2000);
        return false;
    }

    async function executeUniversalAction(fromAutoFarm = false) {
        lastSolveHadError = false;
        if (abortRequested) return { solved: 0, hadError: false, hadBlocks: false };

        const sel = window.getSelection();
        const liveSelection = sel ? sel.toString().trim() : '';
        const rawSelection = fromAutoFarm ? '' : (liveSelection || cachedSelection);
        const activeTarget = fromAutoFarm ? null : getActiveTarget();

        // 1. Explicitly focused single text/numeric/date input (manual mode only)
        if (activeTarget && !isSpecifyInput(activeTarget) && !isSearchOrFilterInput(activeTarget)) {
            const prompt = rawSelection || extractPromptAboveGroup(activeTarget) || findPromptAboveElement(activeTarget);
            await executeTextTyping(activeTarget, prompt || 'Answer the prompt.');
            return { solved: lastSolveHadError ? 0 : 1, hadError: lastSolveHadError, hadBlocks: true };
        }

        // 2. Highlighted lines of options (manual mode only)
        if (rawSelection) {
            const lines = rawSelection.split('\n').map(l => l.trim()).filter(l => l.length > 1);
            if (lines.length >= 2) {
                const parsed = separateQuestionAndOptionLines(lines);
                const questionText = parsed.questionText || findQuestionHeaderNearRange() || 'Select the best option.';
                const rawChoices = resolveChoicesFromHighlightedLines(parsed.optionLines);
                const cleanChoices = sanitizeChoices(rawChoices, questionText);

                if (cleanChoices.length >= 2) {
                    await executeMultipleChoice(questionText, cleanChoices);
                    return { solved: lastSolveHadError ? 0 : 1, hadError: lastSolveHadError, hadBlocks: true };
                }
            }
        }

        // 3. Full page scan (single-pass shadow DOM roots)
        const roots = collectDocumentRoots();
        const allBlocks = findAllQuestionBlocksOnPage(roots);
        const uncertainty = !rawSelection ? assessDetectionUncertainty(roots, allBlocks) : null;

        // If detector found 0 standard blocks OR isn't 100% certain about the question format, consult AI fallback ONCE
        if (uncertainty && uncertainty.uncertain) {
            const baseKey = getAiFallbackBaseKey(roots);
            const aiSolved = await attemptLastResortAiNavigation(
                `uncertain_format:${uncertainty.reason}`,
                roots,
                allBlocks,
                baseKey,
                { allowManual: !fromAutoFarm, autoAdvance: false }
            );
            if (abortRequested) return { solved: 0, hadError: false, hadBlocks: allBlocks.length > 0 };
            if (aiSolved) {
                if (!fromAutoFarm) updateHUD('AI fallback solved', 'active', 2600);
                return { solved: 1, aiSolved: true, hadError: lastSolveHadError, hadBlocks: true };
            }
        }

        if (allBlocks.length === 0) {
            if (!fromAutoFarm) {
                const manualVideoGate = !findNextOrSubmitButton(roots) ? findVideoGateOnPage(roots) : null;
                if (manualVideoGate) {
                    await ensureVideoPlaybackStarted(manualVideoGate, true);
                    updateHUD('Playing video...', 'active', 3000);
                    return { solved: 1, hadError: false, hadBlocks: true };
                }
                if (detectBlockingCaptcha(roots, false)) {
                    updateHUD('Paused: CAPTCHA', 'error', 3000);
                } else {
                    updateHUD('No questions detected', 'error', 3000);
                }
            }
            return { solved: 0, hadError: false, hadBlocks: false };
        }

        const sharedConcept = extractSharedTopConcept(allBlocks[0]?.element);
        const unansweredBlocks = allBlocks.filter(b => !isBlockAnswered(b));

        if (unansweredBlocks.length === 0) {
            if (!fromAutoFarm) updateHUD('All questions answered', 'active', 2500);
            return { solved: 0, hadError: false, hadBlocks: true };
        }

        // 4. Targeted vs full-page batch resolution
        const targetBlock = pickTargetBlock(unansweredBlocks, rawSelection);

        if (rawSelection || unansweredBlocks.length === 1) {
            await solveSingleBlock(targetBlock, sharedConcept, rawSelection, roots);
            const didSolve = !lastSolveHadError && (!targetBlock.element?.isConnected || isBlockAnswered(targetBlock) || targetBlock.skippedBlankTrap);
            return { solved: didSolve ? 1 : 0, hadError: lastSolveHadError, hadBlocks: true };
        } else {
            updateHUD(`Solving ${unansweredBlocks.length} questions...`, 'working');
            let solvedCount = 0;

            // Batch multiple standalone choices/select blocks into 1 API call (max 8 per batch)
            const batchable = [];
            const sequential = [];
            for (const b of unansweredBlocks) {
                if ((b.type === 'choices' || b.type === 'select') && !findQuestionImageNearElement(b.element)) {
                    batchable.push(b);
                } else {
                    sequential.push(b);
                }
            }

            if (batchable.length >= 2) {
                for (let offset = 0; offset < batchable.length; offset += 8) {
                    if (abortRequested) return { solved: solvedCount, hadError: lastSolveHadError, hadBlocks: true };
                    const chunk = batchable.slice(offset, offset + 8).filter(b => !isBlockAnswered(b));
                    if (chunk.length === 0) continue;
                    if (chunk.length === 1) {
                        await solveSingleBlock(chunk[0], sharedConcept, '', roots);
                        if (abortRequested || lastSolveHadError) return { solved: solvedCount, hadError: lastSolveHadError, hadBlocks: true };
                        solvedCount++;
                    } else {
                        const batchSolved = await solveChoiceAndSelectBatch(chunk, sharedConcept);
                        if (abortRequested || lastSolveHadError) return { solved: solvedCount + batchSolved, hadError: lastSolveHadError, hadBlocks: true };
                        solvedCount += batchSolved;
                    }
                    if (fromAutoFarm && (offset + 8 < batchable.length || sequential.length > 0)) {
                        const paused = await maybeRandomHumanPause(RANDOM_PAUSE.chanceBetweenBlocks, 'Auto-Farm: reading...', 'farming');
                        if (!paused) await abortableSleep(pickRangeDelay(SPD.betweenBlocks));
                    } else {
                        await abortableSleep(pickRangeDelay(SPD.betweenBlocks));
                    }
                }
            } else {
                sequential.unshift(...batchable);
            }

            for (let i = 0; i < sequential.length; i++) {
                if (abortRequested) return { solved: solvedCount, hadError: lastSolveHadError, hadBlocks: true };
                const b = sequential[i];
                if (isBlockAnswered(b)) continue;
                updateHUD(`Solving (${solvedCount + 1}/${unansweredBlocks.length})...`, 'working');
                await solveSingleBlock(b, sharedConcept, '', roots);
                if (abortRequested || lastSolveHadError) {
                    return { solved: solvedCount, hadError: lastSolveHadError, hadBlocks: true };
                }
                solvedCount++;
                if (fromAutoFarm && i + 1 < sequential.length) {
                    const paused = await maybeRandomHumanPause(RANDOM_PAUSE.chanceBetweenBlocks, 'Auto-Farm: reading...', 'farming');
                    if (!paused) await abortableSleep(pickRangeDelay(SPD.betweenBlocks));
                } else {
                    await abortableSleep(pickRangeDelay(SPD.betweenBlocks));
                }
            }
            if (!abortRequested && !fromAutoFarm) {
                updateHUD(`Done (${solvedCount} solved)`, 'active', 3000);
            }
            return { solved: solvedCount, hadError: lastSolveHadError, hadBlocks: true };
        }
    }

    function getFieldValidationErrorText(el) {
        if (!el) return '';
        const parts = [];
        try {
            const described = (el.getAttribute('aria-describedby') || '').trim().split(/\s+/).filter(Boolean);
            const root = el.getRootNode ? el.getRootNode() : document;
            for (const id of described) {
                const ref = (root.getElementById ? root.getElementById(id) : null) || document.getElementById(id);
                if (ref && isElementVisible(ref)) {
                    const t = (ref.innerText || '').replace(/\s+/g, ' ').trim();
                    if (t) parts.push(t);
                }
            }
            const container = el.closest('.question-body, fieldset, [class*="question" i], form') || el.parentElement;
            if (container) {
                const errEls = container.querySelectorAll('[role="alert"], .q-error, .q-word-count__text--error, [class*="error" i], .invalid-feedback, [class*="text-red" i], [class*="danger" i]');
                for (const errEl of errEls) {
                    if (errEl === el || !isElementVisible(errEl)) continue;
                    const t = (errEl.innerText || '').replace(/\s+/g, ' ').trim();
                    if (t && t.length < 320 && !parts.includes(t)) parts.push(t);
                }
                if (parts.length === 0) {
                    const textErrRx = /\b(wrong\s+format|invalid\s+(?:format|characters?|input|value|zip|postal)|contains\s+invalid|please\s+enter\s+a\s+valid|not\s+a\s+valid|must\s+be\s+(?:a\s+)?(?:valid|in\s+the\s+format))\b/i;
                    let scope = el.parentElement;
                    for (let depth = 0; depth < 3 && scope && scope !== document.body; depth++) {
                        const leafNodes = scope.querySelectorAll('p, span, div, small, label');
                        for (const node of leafNodes) {
                            if (node === el || node.contains(el) || node.children.length > 2 || !isElementVisible(node) || isHudElement(node)) continue;
                            const t = (node.innerText || '').replace(/\s+/g, ' ').trim();
                            if (t.length >= 8 && t.length < 260 && textErrRx.test(t) && !parts.includes(t)) {
                                parts.push(t);
                            }
                        }
                        if (parts.length > 0) break;
                        scope = scope.parentElement;
                    }
                }
            }
        } catch (e) {}
        const combined = parts.join(' ').trim();
        const cls = typeof el.className === 'string' ? el.className : '';
        if (/\bng-pending\b/i.test(cls)) return '';
        const isPsZip = Boolean(el.closest?.('ps-zipcode-question, ps-alpha-numeric-input') || el.getAttribute?.('data-e2e') === 'alpha-numeric-input');
        if (isPsZip && /\bng-valid\b/i.test(cls) && !combined) return '';
        const isAngularInvalidOnly = /\bng-invalid\b/i.test(cls) && !/\b(error|FailedValidation)\b/i.test(cls) && el.getAttribute('aria-invalid') !== 'true';
        const isMarkedInvalid = el.getAttribute('aria-invalid') === 'true' ||
            /\b(error|invalid|FailedValidation)\b/i.test(cls);
        if (combined && (isMarkedInvalid || /\b(wrong\s+format|maximum|minimum|at\s+least|at\s+most|no\s+more\s+than|up\s+to|exact(?:ly)?|box(?:es)?|you\s+checked|allowed|characters?|chars?|words?|required|invalid|valid\s+number|enter\s+(?:a\s+)?(?:valid\s+)?number|too\s+(?:long|short))\b/i.test(combined))) {
            return combined;
        }
        if (isAngularInvalidOnly && isPsZip && /^\d{5}$/.test(String(el.value || '').trim())) {
            return '';
        }
        return isMarkedInvalid ? 'Field marked invalid' : '';
    }

    function isBlockAnswered(b) {
        if (!b || b.skippedBlankTrap) return true;
        if (b.type === 'number_grid') {
            return b.rows.every(r => (r.input.value || '').trim() !== '');
        }
        if (b.type === 'text_list') {
            return b.rows.every(r => (r.input.value || r.input.textContent || '').trim() !== '');
        }
        if (b.type === 'open_list') {
            const filled = b.inputs.filter(inp => (inp.value || '').trim() !== '').length;
            return filled >= b.targetCount;
        }
        if (b.type === 'matrix_grid') {
            const isMatrixRowAnswered = (r) => {
                if (r.expandTarget && (isMarkedSelectedNode(r.expandTarget) || Boolean(r.expandTarget.querySelector?.('.selected-option')?.textContent?.trim()))) {
                    return true;
                }
                return r.choices.some(c => (c.input && c.input.checked) || isChoiceMarkedSelected(c, r.rowHeader || b.prompt));
            };
            if (!b.rows.every(isMatrixRowAnswered)) return false;
            return !(getFieldValidationErrorText(b.element) && (validationRetryCounts.get(b.element) || 0) < 1);
        }
        if (b.type === 'single_checkbox') {
            return Boolean(b.element?.checked);
        }
        if (b.type === 'choices') {
            if (!b.choices.some(c => (c.input && c.input.checked) || (c.backingInput && c.backingInput.checked) || isChoiceMarkedSelected(c, b.prompt))) return false;
            const errProbe = b.choices[0]?.input || b.element;
            return !(getFieldValidationErrorText(errProbe) && (validationRetryCounts.get(b.element) || 0) < 1);
        }
        if (b.type === 'location_select') {
            const liveSelects = Array.from(b.container.querySelectorAll('select'))
                .filter(s => isSelectOrProxyVisible(s) && !s.disabled && getValidSelectChoices(s).length > 0);
            return liveSelects.length > 0 && liveSelects.every(s =>
                s.selectedIndex > 0 && s.value !== '' && !/^(select|choose|--)/i.test(s.options[s.selectedIndex]?.text || '')
            );
        }
        if (b.type === 'select') {
            return b.element.selectedIndex > 0 && b.element.value !== '' && !/^(select|choose|--)/i.test(b.element.options[b.element.selectedIndex]?.text);
        }
        if (b.type === 'async_search') {
            if (touchedElements.has(b.element)) return true;
            const scope = b.container || b.element?.parentElement;
            if (scope) {
                const hasChecked = Array.from(scope.querySelectorAll('input[type="radio"], input[type="checkbox"]')).some(i => i.checked);
                if (hasChecked) return true;
                const hasMarked = Array.from(scope.querySelectorAll('[aria-checked="true"], [aria-selected="true"], .p-checked, [class*="selected" i]'))
                    .some(el => el !== b.element && !el.contains(b.element) && isElementVisible(el) && isMarkedSelectedNode(el));
                if (hasMarked) return true;
            }
            return false;
        }
        if (b.type === 'custom_dropdown') {
            if (b.element.classList?.contains('sd-dropdown--empty')) return false;
            if (touchedElements.has(b.element)) return true;
            if (Array.from(b.element.querySelectorAll?.('[role="combobox"], input') || []).some(n => touchedElements.has(n))) return true;
            const valEl = b.element.querySelector?.('.sd-dropdown__value .sv-string-viewer, .select2-selection__rendered, .choices__item--selectable');
            const innerInput = b.element.querySelector?.('input.sd-dropdown__filter-string-input, input[role="combobox"]');
            const rawVal = valEl
                ? (valEl.innerText || '')
                : ((innerInput?.value || b.element.value || b.element.innerText || '').trim());
            const txt = rawVal.replace(/\s+/g, ' ').trim();
            return txt.length > 0 && !/^(select|choose|please select|--|click to select|\.\.\.)/i.test(txt);
        }
        if (b.type === 'range') {
            return touchedElements.has(b.element) ||
                Boolean(b.element.closest?.('.activated'));
        }
        if (b.type === 'isd_card_sort') {
            if (touchedElements.has(b.element)) return true;
            if (b.backingInput && (b.backingInput.value || '').trim().length > 0) return true;
            const pileRects = (b.piles || []).map(p => p.el.getBoundingClientRect());
            return (b.cards || []).length > 0 && b.cards.every(c => {
                if (!isElementVisible(c.el)) return true;
                const cr = c.el.getBoundingClientRect();
                const cx = cr.left + cr.width / 2;
                const cy = cr.top + cr.height / 2;
                return pileRects.some(pr => cx >= pr.left && cx <= pr.right && cy >= pr.top && cy <= pr.bottom);
            });
        }
        if (b.type === 'rank_sort') {
            return b.cards.filter(c => c.classList.contains('sq-ranksort-card-dropped')).length >= b.requiredRanks;
        }
        if (b.type === 'sliderpoints') {
            return b.rows.length > 0 && b.rows.every(r => {
                const sel = r.selectEl;
                const val = sel ? String(sel.value ?? '').trim() : '';
                const hasSelectVal = Boolean(sel && sel.selectedIndex > 0 && val !== '' && val !== '-1');
                const offScale = Boolean(r.sliderEl && r.sliderEl.classList.contains('Off') && r.sliderEl.classList.contains('Scale'));
                return hasSelectVal && !offScale;
            });
        }
        if (b.type === 'card_rating') {
            if (b.element.getAttribute('data-atend') === 'true') return true;
            const progBars = b.element.querySelectorAll('ul.sq-cardrating-progress > li.sq-cardrating-bar');
            if (progBars.length > 0 && Array.from(progBars).every(bar => bar.getAttribute('data-selected') === 'true')) return true;
            if (b.qaRadios?.length > 0) {
                const answeredNames = new Set(b.qaRadios.filter(r => r.checked).map(r => r.name));
                if (answeredNames.size >= b.cards.length) return true;
            }
            return false;
        }
        if (b.type === 'text') {
            const valText = (b.element.value || b.element.textContent || '').trim();
            if (valText.length === 0) return false;
            const isPsZip = Boolean(b.element.closest?.('ps-zipcode-question, ps-alpha-numeric-input') || b.element.getAttribute?.('data-e2e') === 'alpha-numeric-input');
            if (isPsZip && /^\d{5}$/.test(valText) && (touchedElements.has(b.element) || /\bng-valid\b/i.test(b.element.className || ''))) {
                return true;
            }
            if (getFieldValidationErrorText(b.element) && (validationRetryCounts.get(b.element) || 0) < 1) {
                return false;
            }
            return true;
        }
        return false;
    }

    function buildSelectionStamp(promptText, choiceText) {
        const p = (promptText || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        const t = (choiceText || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        return `${p}::${t}`;
    }

    function stampCustomChoiceSelected(choice, promptText) {
        if (!choice || choice.input || !choice.target) return;
        const stamp = buildSelectionStamp(promptText, choice.text);
        try {
            selectedChoiceKeys.set(choice.target, stamp);
            if (choice.wrapper) selectedChoiceKeys.set(choice.wrapper, stamp);
        } catch (e) {}
    }

    function getAriaLabelledByText(el) {
        if (!el) return '';
        const ids = (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
        if (ids.length === 0) return '';
        const root = el.getRootNode ? el.getRootNode() : document;
        const parts = [];
        for (const id of ids) {
            try {
                const ref = (root.getElementById ? root.getElementById(id) : null) || document.getElementById(id);
                if (ref && isElementVisible(ref)) {
                    const txt = (ref.innerText || '').replace(/\s+/g, ' ').trim();
                    if (txt) parts.push(txt);
                }
            } catch (e) {}
        }
        return parts.join('\n').trim();
    }

    function isMarkedSelectedNode(node) {
        if (!node || !node.getAttribute) return false;
        if (
            node.getAttribute('aria-checked') === 'true' ||
            node.getAttribute('aria-selected') === 'true' ||
            node.getAttribute('aria-pressed') === 'true' ||
            node.getAttribute('data-selected') === 'true' ||
            node.getAttribute('data-checked') === 'true' ||
            node.getAttribute('data-state') === 'checked' ||
            node.getAttribute('data-state') === 'on'
        ) {
            return true;
        }
        if (node instanceof SVGElement && node.tagName.toLowerCase() !== 'svg') return false;
        try {
            const st = window.getComputedStyle(node);
            if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
        } catch (e) {}
        if (node.classList) {
            for (const tok of node.classList) {
                if (/^(?:not|non|un|de)[_-]?(?:selected|checked|active)$/i.test(tok)) continue;
                if (
                    /(?:^|[_-])(?:selected|checked)$/i.test(tok) ||
                    /^(?:selected|checked|active)$/i.test(tok) ||
                    /^(?:is|state)[_-](?:selected|checked|active)$/i.test(tok)
                ) {
                    return true;
                }
            }
        }
        return false;
    }

    function isChoiceMarkedSelected(c, promptText = '') {
        if (!c || !c.target) return false;
        const hasExplicitFalseAria =
            (c.ariaEl && (c.ariaEl.getAttribute('aria-checked') === 'false' || c.ariaEl.getAttribute('aria-selected') === 'false')) ||
            c.target.getAttribute('aria-checked') === 'false' ||
            c.target.getAttribute('aria-selected') === 'false';
        const nodes = [];
        for (const cand of [c.target, c.ariaEl, c.wrapper, c.label]) {
            if (cand && !nodes.includes(cand)) nodes.push(cand);
        }
        for (const el of nodes) {
            if (isMarkedSelectedNode(el)) return true;
            if (!hasExplicitFalseAria && promptText && selectedChoiceKeys.get(el) === buildSelectionStamp(promptText, c.text)) {
                return true;
            }
            if (el.querySelector) {
                const nestedState = el.querySelector('[aria-checked="true"], [aria-selected="true"], [data-selected="true"], [data-checked="true"], [data-state="checked"], [class*="selected" i], [class*="checked" i]');
                if (nestedState && isMarkedSelectedNode(nestedState)) return true;
            }
            if (el.querySelector('svg[data-icon*="dot-circle" i], svg[data-icon*="circle-dot" i], svg[data-icon*="check-circle" i], svg[data-icon*="circle-check" i], svg[data-icon*="check-square" i], svg[data-icon*="square-check" i], .fa-dot-circle, .fa-circle-dot, .fa-check-circle, .fa-circle-check, .fa-check-square, .fa-square-check')) {
                return true;
            }
            if (isQartsCardSelected(el)) return true;
        }
        return false;
    }

    function isQartsCardSelected(el) {
        if (!el || !el.querySelectorAll) return false;
        const card = el.closest?.('.__flexgrid_row > div') || el;
        const svgs = card.querySelectorAll('svg');
        if (svgs.length >= 2) {
            const firstSvg = svgs[0];
            const pathD = firstSvg.querySelector('path')?.getAttribute('d') || '';
            // QARTS Material checkbox/radio selected icon is the first stacked SVG toggled via inline/computed opacity 0 -> 1
            if (/l-5-5|14\.17|M12\s+7c-2\.76/i.test(pathD) || firstSvg.style.opacity !== '') {
                const op = parseFloat(window.getComputedStyle(firstSvg).opacity);
                if (!isNaN(op) && op > 0.5) return true;
            }
        }
        return false;
    }

    function findLabelForInput(inp) {
        if (!inp) return null;
        const root = inp.getRootNode ? inp.getRootNode() : document;
        const isLabelBoxVisible = (lbl) => {
            if (!lbl) return false;
            try {
                const st = window.getComputedStyle(lbl);
                if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
                const r = lbl.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            } catch (e) {
                return false;
            }
        };
        if (inp.id) {
            try {
                const forLabels = Array.from(root.querySelectorAll(`label[for="${CSS.escape(inp.id)}"]`));
                if (forLabels.length > 0) {
                    return (
                        forLabels.find(lbl => isLabelBoxVisible(lbl) && (lbl.innerText || '').trim().length > 0) ||
                        forLabels.find(lbl => isLabelBoxVisible(lbl)) ||
                        forLabels.find(lbl => (lbl.innerText || '').trim().length > 0) ||
                        forLabels[0]
                    );
                }
            } catch (e) {}
        }
        const ariaLabelledBy = inp.getAttribute('aria-labelledby');
        if (ariaLabelledBy) {
            const firstId = ariaLabelledBy.trim().split(/\s+/)[0];
            if (firstId) {
                const refEl = (root.getElementById ? root.getElementById(firstId) : null) || document.getElementById(firstId);
                if (refEl) return refEl;
            }
        }
        const parentLabel = inp.closest('label');
        if (parentLabel) return parentLabel;
        if (inp.parentElement) {
            const siblingLabel = inp.parentElement.querySelector('label');
            if (siblingLabel) return siblingLabel;
        }
        return null;
    }

    function isNoAnswerOptOutToggle(t) {
        if (!t) return false;
        const sig = `${t.id || ''} ${t.name || ''} ${typeof t.className === 'string' ? t.className : ''}`;
        if (t.classList?.contains('no-answer') || t.classList?.contains('exclusive') || t.classList?.contains('q-btn-excl')) return true;
        if (/(?:^|[\s_.-])(?:v2_na|na|dk|dontknow|no[-_]?answer|opt[-_]?out|none[-_]?of|btn-excl)(?:$|[\s_.-])/i.test(sig)) return true;
        const lbl = findLabelForInput(t);
        const lblText = (lbl?.innerText || t.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (/^(?:(?:i\s+)?don['’]?t\s+(?:know|live|have|use|own|recall|remember)|prefer\s+not\s+to|not\s+applicable|n\/a|none\s+of\s+the\s+above|decline\s+to|no\s+answer|skip\b)/i.test(lblText)) {
            return true;
        }
        return false;
    }

    function isSpecifyInput(inp) {
        if (!inp) return false;
        const qOuter = inp.closest?.('.QuestionOuter');
        if (qOuter && qOuter.classList.contains('TE') && !qOuter.querySelector('input[type="radio"], input[type="checkbox"]')) {
            return false;
        }
        const rawIdName = `${inp.id || ''} ${inp.name || ''}`.trim();
        if (/(?:~\d+~TEXT)/i.test(rawIdName)) {
            return true;
        }
        const idName = `${rawIdName} ${typeof inp.className === 'string' ? inp.className : ''}`;
        if (/(?:_text$|_oe$|_sp$|_other$|otherText|txtOther|other_?input|other_?specify|specify_?other|open[-_]?end[-_]?other|cm-other-specify)/i.test(idName)) {
            return true;
        }

        // If aria-labelledby explicitly points to a primary question heading (e.g. Decipher #question_text_D3), it is NOT a specify box
        const labelledByIds = (inp.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
        if (labelledByIds.length > 0) {
            const root = inp.getRootNode ? inp.getRootNode() : document;
            for (const lid of labelledByIds) {
                const ref = (root.getElementById ? root.getElementById(lid) : null) || document.getElementById(lid);
                if (ref && ref.matches('h1, h2, h3, h4, legend, .question-text, .QuestionText, [role="heading"]')) {
                    return false;
                }
            }
        }

        // 1. Structural check: walk up to 4 ancestor wrappers (stopping before question/list containers);
        //    if a single choice-row wrapper contains EXACTLY 1 non-opt-out visible choice toggle,
        //    this text box is a companion "Other / Specify" field belonging to that single choice row.
        const toggleSelector = 'input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]';
        const getChoiceToggles = (scope) => Array.from(scope.querySelectorAll(toggleSelector)).filter(t => {
            if (!isElementVisible(t)) return false;
            if (isNoAnswerOptOutToggle(t)) return false;
            const sig = `${t.id || ''} ${t.name || ''} ${typeof t.className === 'string' ? t.className : ''}`;
            return !/(?:^|[\s_-])(?:next|prev|back|nextbtn|prevbtn)(?:$|[\s_-])/i.test(sig);
        });
        let anc = inp.parentElement;
        for (let depth = 0; depth < 4 && anc && anc !== document.body; depth++) {
            if (anc.matches('.answers, .answers-list, .question, .QuestionOuter, .QuestionBody, .cf-question, .cm-question, fieldset, form, [role="group"], [role="radiogroup"], table, tbody, ul, ol')) {
                break;
            }
            const toggles = getChoiceToggles(anc);
            if (toggles.length === 1) {
                return true;
            }
            if (toggles.length > 1) break;
            anc = anc.parentElement;
        }

        // 2. Semantic row container check (for nested table/list/label rows)
        const row = inp.closest('tr, li, [class*="choice" i], [class*="option" i], [class*="Selection" i], label');
        if (row && getChoiceToggles(row).length === 1) {
            return true;
        }

        // 3. Visual same-row check: if a radio/checkbox sits on the exact same horizontal line to the left of this input
        const inpRect = inp.getBoundingClientRect();
        if (inpRect.width > 0 && inpRect.height > 0) {
            const inpMidY = inpRect.top + inpRect.height / 2;
            const scope = inp.closest('fieldset, form, table, [class*="question" i], [role="group"]') || document.body;
            if (scope) {
                const nearbyToggles = scope.querySelectorAll(toggleSelector);
                for (let i = 0; i < nearbyToggles.length; i++) {
                    const t = nearbyToggles[i];
                    const tr = t.getBoundingClientRect();
                    if (tr.width === 0 && tr.height === 0) continue;
                    const tMidY = tr.top + tr.height / 2;
                    if (Math.abs(tMidY - inpMidY) <= 24 && tr.right <= inpRect.left + 8) {
                        return true;
                    }
                }
            }
        }

        // 4. Text-based check: "Other" or "Other (specify)" next to this input inside a choice question
        const placeholder = (inp.placeholder || '').trim();
        const ariaLabel = (inp.getAttribute('aria-label') || '').trim();
        const parentText = (inp.parentElement?.innerText || '').replace(/\s+/g, ' ').trim();
        const prevText = (inp.previousElementSibling?.innerText || '').replace(/\s+/g, ' ').trim();
        const combined = `${placeholder} ${ariaLabel} ${parentText} ${prevText}`;

        const lblEl = findLabelForInput(inp);
        const lblTxt = lblEl ? (lblEl.innerText || '').replace(/\s+/g, ' ').trim() : '';
        const cardScope = inp.closest('.__flexgrid_row > div, ._rowpicker > div, .qartstool > div');
        const cardTxt = cardScope ? (cardScope.innerText || '').replace(/\s+/g, ' ').trim() : '';
        const extended = `${combined} ${lblTxt} ${cardTxt}`;

        if (/\bother\b[\s,:\-()]*.*?\bspecify\b|\bspecify\s+other\b/i.test(extended)) {
            return true;
        }
        if (inp.closest('.qartstool, ._rowpicker') && (/\bother\b/i.test(lblTxt) || /\bother\b/i.test(cardTxt))) {
            return true;
        }
        if (/^other\s*:?$/i.test(parentText) || /^other\s*:?$/i.test(prevText) || /^other\s*:?$/i.test(lblTxt) || /^(?:please\s+)?specify\s*:?$/i.test(placeholder) || /^(?:please\s+)?specify\s*:?$/i.test(ariaLabel)) {
            const scope = inp.closest('fieldset, form, [class*="question" i], [role="group"], .qartstool, ._rowpicker') || document.body;
            if (scope && (scope.querySelector(toggleSelector) || scope.querySelector('.__flexgrid_row > div, ._rowpicker [tabindex="0"]'))) {
                return true;
            }
        }
        return false;
    }

    function isChatOrMessagingInput(el) {
        if (!el) return false;
        // gain.gg chat widget: contenteditable inside .css-b8gujm-inputWrapper with "Say Something..." placeholder
        if (el.closest('.css-b8gujm-inputWrapper, [class*="inputWrapper"]')) {
            const placeholder = el.closest('.css-b8gujm-inputWrapper, [class*="inputWrapper"]')?.querySelector('[class*="inputPlaceholder"], [class*="Placeholder"]');
            if (placeholder && /say something|type a message|send a message|chat/i.test(placeholder.textContent)) return true;
        }
        // Generic chat / messaging contenteditable inputs
        if (el.isContentEditable && el.closest('[class*="chat" i], [class*="messenger" i], [class*="messaging" i], [data-testid*="chat" i], [aria-label*="chat" i]')) return true;
        return false;
    }

    function isAsyncAnswerSearchInput(inp) {
        if (!inp || inp.tagName !== 'INPUT' || inp.disabled || inp.readOnly) return false;
        const typeAttr = (inp.getAttribute('type') || 'text').toLowerCase();
        if (!['text', 'search', ''].includes(typeAttr)) return false;
        if (inp.closest('header, nav, footer, [role="banner"], [role="navigation"], [role="search"], .bs-searchbox, .select2-search')) return false;

        // 1. Explicit Prime Surveys async-answer & Angular smarttext typeahead widgets
        if (
            inp.matches('[data-test-id="ps-async-answer-input-input"]') ||
            inp.closest('.async-answer, [data-test-id="ps-async-answer-input"], app-question-smarttext')
        ) {
            return true;
        }

        // 2. ARIA autocomplete typeahead combobox (e.g. ngbTypeahead, matAutocomplete, React typeahead)
        const ariaAuto = (inp.getAttribute('aria-autocomplete') || '').toLowerCase();
        if (ariaAuto === 'list' || ariaAuto === 'both') {
            return true;
        }

        // 3. Broad generic async search-to-select question widget:
        // Search input inside a question container where no non-opt-out choices are pre-rendered
        const qWrap = inp.closest('[data-test-id="ps-question-answers-wrapper"], .question-answers, .question-wrapper, .question-body, .QuestionBody, .accordion-item, .cf-question, .cm-question, .sd-question, fieldset');
        if (!qWrap) return false;
        const placeholder = (inp.getAttribute('placeholder') || '').trim();
        const assocLbl = (findLabelForInput(inp)?.innerText || '').replace(/\s+/g, ' ').trim();
        const wrapText = (qWrap.innerText || '').replace(/\s+/g, ' ').trim();
        const looksLikeAsyncSearch = /\b(?:enter\s+text\s+to\s+search\s+answers?|type\s+to\s+search\s+answers?|search\s+for\s+an?\s+answer|start\s+typing\s+to\s+search|begin\s+typing\s+at\s+least|select\s+it\s+from\s+the\s+list\s+that\s+appears)\b/i.test(wrapText) ||
            /^search(?:\s+here)?\s*:?\.?\.?\.?$/i.test(placeholder) ||
            /^search(?:\s+here)?\s*:?$/i.test(assocLbl);
        if (!looksLikeAsyncSearch) return false;

        const nonOptOutChoices = Array.from(qWrap.querySelectorAll('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"], [role="option"], select'))
            .filter(el => el !== inp && !isNoAnswerOptOutToggle(el));
        return nonOptOutChoices.length === 0;
    }

    function isSearchOrFilterInput(inp) {
        if (!inp || inp.tagName === 'TEXTAREA' || inp.isContentEditable) return false;
        if (isAsyncAnswerSearchInput(inp)) return false;
        const typeAttr = (inp.getAttribute('type') || '').toLowerCase();
        const roleAttr = (inp.getAttribute('role') || '').toLowerCase();
        if (typeAttr === 'search' || roleAttr === 'searchbox') return true;
        if (inp.closest('[role="search"], .bs-searchbox, .select2-search, .select2-search--dropdown, .choices__list--dropdown')) return true;

        const placeholder = (inp.getAttribute('placeholder') || '').trim();
        const ariaLabel = (inp.getAttribute('aria-label') || '').trim();
        const titleAttr = (inp.getAttribute('title') || '').trim();
        const assocLabel = findLabelForInput(inp);
        const assocLabelText = (assocLabel?.innerText || '').replace(/\s+/g, ' ').trim();
        const labelledByText = getAriaLabelledByText(inp);
        const muiControl = inp.closest('.MuiFormControl-root, .MuiTextField-root');
        const muiLabelText = muiControl
            ? (muiControl.querySelector('label, legend')?.innerText || '').replace(/\s+/g, ' ').trim()
            : '';

        const searchLabelRx = /^\s*(?:search(?:\s+(?:for\s+)?(?:an?\s+)?(?:answer|option|item|choice|response)s?)?|filter(?:\s+(?:by|answers?|options?|items?|choices?))?|type\s+to\s+(?:search|filter)|find\s+(?:an?\s+)?(?:option|item|answer)|quick\s*(?:search|filter))(?:\b|\.{2,3}|…|$)/i;
        for (const candidate of [placeholder, ariaLabel, titleAttr, assocLabelText, labelledByText, muiLabelText]) {
            if (candidate && searchLabelRx.test(candidate)) {
                return true;
            }
        }

        const attrSig = `${inp.id || ''} ${inp.name || ''} ${typeof inp.className === 'string' ? inp.className : ''} ${inp.getAttribute('data-testid') || ''}`;
        const hasSearchAttr = /(?:^|[\s_-])(search|filter|searchbox|search[-_]?input|filter[-_]?input|option[-_]?search|choice[-_]?filter|typeahead)(?:$|[\s_-])/i.test(attrSig);
        const hasMuiFilterAdornment = Boolean(muiControl && muiControl.querySelector('[data-testid="SearchIcon"], [data-testid="ClearIcon"]'));
        if (hasSearchAttr || hasMuiFilterAdornment) {
            // Confirm this is a list filter box rather than a standalone question
            const scope = inp.closest('form, fieldset, [role="dialog"], main, section, [class*="ProfilerUi" i], [class*="PageContainer" i]') || document.body;
            const choiceCount = scope ? scope.querySelectorAll('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"], [role="option"]').length : 0;
            if (choiceCount >= 2) return true;
        }

        return false;
    }

    function isUtilityOrLanguageSelect(sel) {
        if (!sel || sel.tagName !== 'SELECT') return false;

        // 1. Inside top/bottom page navigation chrome or site translate/language widgets (e.g. Google Translate .goog-te-combo)
        if (
            sel.closest('header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"], #google_translate_element, .goog-te-gadget, .skiptranslate, app-language, [class*="lang-switch" i], [class*="language-select" i]') ||
            sel.matches('.goog-te-combo, [aria-label*="translate" i]')
        ) {
            return true;
        }

        // 2. Inside a dedicated language/locale/theme/currency form (e.g. action="/.../set-language")
        const form = sel.closest('form');
        const formAction = (form?.getAttribute('action') || '').trim();
        if (/(?:set|change|switch|update)[-_]?(?:lang|language|locale|currency|theme)|\/(?:lang|language|locale)(?:\/|$|\?)/i.test(formAction)) {
            return true;
        }

        const lbl = findLabelForInput(sel);
        const labelTxt = (lbl?.innerText || sel.getAttribute('aria-label') || sel.title || '').replace(/\s+/g, ' ').trim();
        const attrSig = `${sel.id || ''} ${sel.name || ''} ${typeof sel.className === 'string' ? sel.className : ''} ${sel.getAttribute('data-testid') || ''}`;
        const onchangeAttr = (sel.getAttribute('onchange') || '').trim();
        const triggersSubmitOrNav = /\b(?:form\.submit|submit\s*\(|location(?:\.href)?|reload|setLang|changeLang)/i.test(onchangeAttr);
        const looksLikeLangAttr = /(?:^|[\s_-])(?:id_)?(lang|language|locale|i18n|translation|currency|theme)(?:$|[\s_-])/i.test(attrSig);
        const looksLikeShortLangLabel = /^(?:select\s+|change\s+|choose\s+)?(?:language|locale|idioma|langue|sprache)\s*:?$/i.test(labelTxt);

        // Check whether options look like language/locale choices (e.g. "English (en)", "French (fr)", "Spanish (es)")
        const opts = Array.from(sel.options || []);
        const langOptRx = /^(?:english|french|français|spanish|español|german|deutsch|italian|italiano|portuguese|português|dutch|nederlands|russian|chinese|japanese|korean|arabic|hindi|polish|turkish|swedish)(?:\s*\([a-z]{2}(?:-[a-z]{2})?\))?$/i;
        const langOptCount = opts.filter(o => langOptRx.test((o.text || '').trim())).length;
        const looksLikeLangOptions = opts.length >= 2 && langOptCount >= Math.min(2, opts.length);

        // 3. Auto-submitting / auto-navigating language or utility dropdown
        if (triggersSubmitOrNav && (looksLikeLangAttr || looksLikeShortLangLabel || looksLikeLangOptions)) {
            return true;
        }

        // 4. Standalone language/utility switcher sitting outside any survey <form> alongside real survey content
        const selectedOpt = sel.options?.[sel.selectedIndex];
        const hasRealSelection = !!(selectedOpt && (selectedOpt.value || '').trim() !== '' && !/^(select|choose|please\s+select|--|$)/i.test((selectedOpt.text || '').trim()));
        if ((hasRealSelection || !form) && (looksLikeShortLangLabel || (looksLikeLangAttr && looksLikeLangOptions) || triggersSubmitOrNav)) {
            const otherInputs = Array.from(document.querySelectorAll('form textarea, form input, form select, form label, .review_block_numbers, [class*="question" i], textarea, input[type="radio"], input[type="checkbox"], input[type="text"], input[type="number"], [role="radio"], [role="checkbox"], [contenteditable="true"]'))
                .filter(el => el !== sel && (!form || !form.contains(el)) && isElementVisible(el) && !isHudElement(el) && !isSearchOrFilterInput(el));
            if (otherInputs.length > 0) {
                return true;
            }
        }

        return false;
    }

    function isNumericTotalOrReadOnlyInput(inp) {
        if (!inp) return true;
        if (inp.disabled || inp.readOnly) return true;
        const idName = `${inp.id || ''} ${inp.name || ''} ${inp.className || ''} ${inp.getAttribute('aria-label') || ''}`.toLowerCase();
        if (/\b(total|sum|remaining)\b/i.test(idName)) return true;
        const row = inp.closest('tr, div, li');
        if (row) {
            const rowTxt = (row.innerText || '').replace(/\s+/g, ' ').trim();
            if (/^(total|sum|total\s*:|sum\s*:)/i.test(rowTxt)) return true;
        }
        return false;
    }

    function isHoneypotOrHiddenInput(el) {
        if (!el) return true;
        if (el.getAttribute('aria-hidden') === 'true' || el.getAttribute('data-exclude') === '1') return true;
        const tabIdx = el.getAttribute('tabindex');
        if (tabIdx !== null && parseInt(tabIdx, 10) < 0) return true;

        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 14) return true;
        if (r.right < -50 || r.bottom < -50 || r.left > window.innerWidth + 200) return true;

        let curr = el.parentElement;
        for (let i = 0; i < 6 && curr && curr !== document.body; i++) {
            const st = window.getComputedStyle(curr);
            if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return true;
            if ((st.overflow === 'hidden' || st.overflowY === 'hidden') && curr.getBoundingClientRect().height <= 2) return true;
            curr = curr.parentElement;
        }

        const attrSig = `${el.id || ''} ${el.name || ''} ${typeof el.className === 'string' ? el.className : ''}`;
        if (/(?:^|[\s_-])(honeypot|honey[-_]?pot|bot[-_]?trap|hp[-_]?field|trap[-_]?input|decoy|ra__\d+)(?:$|[\s_-])/i.test(attrSig)) {
            return true;
        }
        return false;
    }

    function isExplicitlyRequiredInput(el) {
        if (!el) return false;
        if (el.required || el.getAttribute('aria-required') === 'true') return true;
        const cls = typeof el.className === 'string' ? el.className : '';
        if (/(?:^|[\s_-])required(?:$|[\s_-])/i.test(cls)) return true;
        return false;
    }

    function isOptionalOrUnnecessaryTextInput(el, promptText, existingNonTextBlocks) {
        if (!el) return true;
        if (isHoneypotOrHiddenInput(el)) return true;

        const required = isExplicitlyRequiredInput(el);
        const placeholder = (el.getAttribute('placeholder') || '').trim();
        const ariaLabel = (el.getAttribute('aria-label') || '').trim();
        const cleanPrompt = (promptText || '').replace(/\s+/g, ' ').trim();
        const combinedText = `${cleanPrompt} ${placeholder} ${ariaLabel}`;

        const optionalRx = /\b(optional|if\s+applicable|if\s+you\s+(?:have\s+any|would\s+like|wish\s+to|selected|answered|chose)|additional\s+comments?|any\s+other\s+comments?|anything\s+else\s+you(?:'d|\s+would)\s+like|leave\s+blank\s+if|not\s+required|voluntary|feel\s+free\s+to|if\s+(?:yes|no|other),?\s*(?:please\s*)?(?:explain|specify|describe|tell\s+us))\b/i;

        // If the page already has a primary non-text question (radio, checkbox, select, matrix, slider, number grid),
        // be strict about whether a text box is truly a separate required question vs. an unnecessary/optional box.
        if (existingNonTextBlocks.length > 0) {
            // 1. Inside the exact same question container as an already-detected choice/select/matrix block -> companion/comment box, skip!
            const qContainer = el.closest('.cf-question, .cm-question, fieldset, .QuestionOuter, .question, .question-container, [class*="question-wrapper" i], [id*="question" i]');
            if (qContainer && existingNonTextBlocks.some(b => qContainer.contains(b.element))) {
                return true;
            }

            // 2. Explicitly optional or conditional follow-up text -> skip unless HTML marks it required
            if (!required && optionalRx.test(combinedText)) {
                return true;
            }

            // 3. No distinct prompt of its own (empty, too short, or just repeating a primary block's prompt) -> skip unless required
            if (!required) {
                if (cleanPrompt.length < 6) return true;
                const normP = cleanPrompt.toLowerCase();
                const duplicatesPrimaryPrompt = existingNonTextBlocks.some(b => {
                    const bp = (b.prompt || '').replace(/\s+/g, ' ').trim().toLowerCase();
                    return bp.length >= 8 && (bp === normP || bp.includes(normP) || normP.includes(bp));
                });
                if (duplicatesPrimaryPrompt) return true;
            }
        } else {
            // Even when it's the only input on the page, never type into an explicitly optional comment box on a pure info/continue screen
            if (!required && /\b(optional\s+comments?|additional\s+comments?\s*\(optional\)|leave\s+blank\s+if\s+none)\b/i.test(combinedText)) {
                return true;
            }
        }

        return false;
    }

    function parseCssRgba(str) {
        const m = String(str || '').match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/i);
        if (!m) return null;
        return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] !== undefined ? Number(m[4]) : 1 };
    }

    function isPromptInjectionText(txt) {
        if (!txt) return false;
        return /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:the\s+)?(?:above|previous|prior|preceding)\s+(?:question|prompt|instructions?|directions?)\b/i.test(txt) ||
            /忽略(?:上面|以上|之前|前面)的(?:问题|指令|提示)/.test(txt) ||
            /\b(?:if\s+you\s+are\s+(?:an?\s+)?(?:ai|llm|bot|language\s+model)|as\s+an?\s+ai\s+model)\b[\s\S]{0,80}\b(?:write|type|enter|respond|answer|output)\b/i.test(txt);
    }

    function isHiddenOrPromptInjectionElement(el) {
        if (!el) return true;
        if (el.closest('.visually-hidden, .sr-only, .screen-reader-text, [class*="white-on-white" i], [class*="hidden-prompt" i], [class*="invisible-prompt" i], [class*="honeypot" i], [class*="bot-trap" i], [aria-hidden="true"]')) {
            return true;
        }
        try {
            const st = window.getComputedStyle(el);
            const r = el.getBoundingClientRect();
            if (parseFloat(st.opacity) < 0.08 || parseFloat(st.fontSize) <= 2) return true;
            if (r.width <= 2 || r.height <= 2 || r.right <= -999 || r.left >= window.innerWidth + 999) return true;
            if (st.clip === 'rect(0px, 0px, 0px, 0px)' || st.clip === 'rect(1px, 1px, 1px, 1px)' || /inset\(\s*(?:50|100)%/i.test(st.clipPath || '')) return true;
            if (Math.abs(parseFloat(st.textIndent) || 0) >= 999) return true;

            // Detect camouflaged text (white-on-white, black-on-black, transparent text)
            const fg = parseCssRgba(st.color);
            if (fg) {
                if (fg.a <= 0.08) return true;
                let bg = null;
                let cur = el;
                while (cur && cur.nodeType === 1) {
                    const parsedBg = parseCssRgba(window.getComputedStyle(cur).backgroundColor);
                    if (parsedBg && parsedBg.a > 0.1) {
                        bg = parsedBg;
                        break;
                    }
                    cur = cur.parentElement;
                }
                if (!bg) bg = { r: 255, g: 255, b: 255, a: 1 };
                if (Math.abs(fg.r - bg.r) <= 18 && Math.abs(fg.g - bg.g) <= 18 && Math.abs(fg.b - bg.b) <= 18) {
                    return true;
                }
            }
        } catch (e) {}
        return isPromptInjectionText((el.innerText || '').replace(/\s+/g, ' ').trim());
    }

    function extractSharedTopConcept(firstQuestionEl = null) {
        if (!firstQuestionEl) return '';
        const firstRect = firstQuestionEl.getBoundingClientRect();

        const candidates = Array.from(document.querySelectorAll('h1, h2, h3, h4, p, div, section, fieldset'))
            .filter(el => {
                if (!isElementVisible(el) || isHudElement(el) || isHiddenOrPromptInjectionElement(el) || el.closest('header, nav, footer, [role="banner"], [role="navigation"]')) return false;
                if (el.contains(firstQuestionEl) || firstQuestionEl.contains(el)) return false;
                if (el.children.length > 4) return false;
                const r = el.getBoundingClientRect();
                return r.bottom <= firstRect.top - 10;
            });

        const lines = [];
        for (const el of candidates) {
            const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (txt.length > 80 && txt.length < 1200 && !isPromptInjectionText(txt)) {
                if (!lines.some(s => s.includes(txt) || txt.includes(s))) {
                    lines.push(txt);
                }
            }
        }
        const joined = lines.join('\n\n');
        return joined.length > 420 ? joined.slice(0, 420) : joined;
    }

    function getBootstrapSelectContainer(selectEl) {
        if (!selectEl || selectEl.tagName !== 'SELECT') return null;
        const next = selectEl.nextElementSibling;
        if (next && next.classList?.contains('bootstrap-select')) return next;
        const parentWrapper = selectEl.closest('.bootstrap-select');
        if (parentWrapper) return parentWrapper;
        if (selectEl.id) {
            try {
                const root = selectEl.getRootNode ? selectEl.getRootNode() : document;
                const toggle = root.querySelector(`.bootstrap-select button[data-id="${CSS.escape(selectEl.id)}"]`);
                if (toggle) return toggle.closest('.bootstrap-select');
            } catch (e) {}
        }
        return null;
    }

    function getSelectVisualElement(selectEl) {
        if (!selectEl || selectEl.tagName !== 'SELECT') return selectEl;
        if (isElementVisible(selectEl)) return selectEl;
        const bsContainer = getBootstrapSelectContainer(selectEl);
        if (bsContainer) {
            const toggle = bsContainer.querySelector('button.dropdown-toggle, [data-toggle="dropdown"], [data-bs-toggle="dropdown"]');
            if (toggle && isElementVisible(toggle)) return toggle;
            if (isElementVisible(bsContainer)) return bsContainer;
        }
        return selectEl;
    }

    function isSelectOrProxyVisible(selectEl) {
        if (!selectEl) return false;
        if (isElementVisible(selectEl)) return true;
        const visual = getSelectVisualElement(selectEl);
        return visual !== selectEl && isElementVisible(visual);
    }

    function findAllQuestionBlocksOnPage(roots) {
        const blocks = [];
        const handledInputs = new Set();
        const handledCardElements = new Set();

        const allVisibleInputs = queryAllInRoots(
            roots,
            'input:not([type="hidden"]), select, textarea, [role="radio"], [role="checkbox"], [role="combobox"], [role="listbox"][aria-expanded]'
        ).filter(el => (el.tagName === 'SELECT' ? isSelectOrProxyVisible(el) : isElementVisible(el)) && !isHudElement(el) && !isSearchOrFilterInput(el) && !isUtilityOrLanguageSelect(el));

        // A0. Async Search / Typeahead Answer Widgets (e.g. Prime .async-answer, Angular app-question-smarttext / ngbTypeahead)
        const asyncSearchInputs = queryAllInRoots(
            roots,
            'input[data-test-id="ps-async-answer-input-input"], .async-answer input, [data-test-id="ps-async-answer-input"] input, app-question-smarttext input[type="text"], input[role="combobox"][aria-autocomplete="list"], input[aria-autocomplete="list"], input[aria-autocomplete="both"], input[type="text"], input[type="search"]'
        ).filter(inp => isElementVisible(inp) && !handledInputs.has(inp) && !isHudElement(inp) && !isInsideMediaPlayerChrome(inp) && isAsyncAnswerSearchInput(inp));
        for (const inp of asyncSearchInputs) {
            if (handledInputs.has(inp)) continue;
            handledInputs.add(inp);
            const container = inp.closest('app-question-smarttext, .async-answer, [data-test-id="ps-question-answers-wrapper"], .accordion-item, .question-wrapper, .question-answers, .question-body, .QuestionBody, fieldset, form') || inp.parentElement;
            // Claim companion exclusive opt-out checkboxes (e.g. "Don't know", "Don't have...") so Section D doesn't click them instead of searching
            const optOutCheckboxes = container
                ? Array.from(container.querySelectorAll('input[type="checkbox"], input[type="radio"]'))
                    .filter(cb => cb !== inp && isElementVisible(cb) && isNoAnswerOptOutToggle(cb))
                : [];
            optOutCheckboxes.forEach(cb => handledInputs.add(cb));
            const prompt = extractPromptAboveGroup(inp, allVisibleInputs) || findPromptAboveElement(inp) || 'Search and select the best matching answer.';
            const asyncBlock = { type: 'async_search', element: inp, container, optOutCheckboxes, isAnswered: false, prompt };
            asyncBlock.isAnswered = isBlockAnswered(asyncBlock);
            blocks.push(asyncBlock);
        }

        // A. Numeric Tables / Constant-Sum Grids
        const allNumInputs = queryAllInRoots(
            roots,
            'input[type="number"], input[inputmode="numeric"], input[inputmode="decimal"]'
        ).filter(inp => isElementVisible(inp) && !isNumericTotalOrReadOnlyInput(inp) && !isSpecifyInput(inp) && !isVideoTelemetryInput(inp) && !isHudElement(inp));

        if (allNumInputs.length >= 2) {
            const gridMap = new Map();
            for (const inp of allNumInputs) {
                const container = inp.closest('.cf-question, .cf-grid-layout, [class*="numeric-list" i], [class*="grid-layout" i], table, [class*="matrix" i], [class*="constant" i], form, fieldset') || inp.parentElement;
                if (!gridMap.has(container)) gridMap.set(container, []);
                gridMap.get(container).push(inp);
            }

            for (const [, inps] of gridMap.entries()) {
                const unhandled = inps.filter(inp => !handledInputs.has(inp));
                if (unhandled.length >= 2) {
                    const rows = [];
                    for (const inp of unhandled) {
                        handledInputs.add(inp);
                        rows.push({ label: extractRowLabelForInput(inp) || 'Item', input: inp });
                    }
                    const prompt = extractPromptAboveGroup(unhandled[0], allVisibleInputs) || 'Please enter a number in each row.';
                    const isAnswered = unhandled.every(inp => (inp.value || '').trim() !== '');
                    blocks.push({ type: 'number_grid', rows, prompt, isAnswered, element: unhandled[0] });
                }
            }
        }

        // B0. Confirmit / Forsta / Toluna Dynamic Open-Text Lists (.cf-question--open-list / .sqotlContainer)
        const openListContainers = queryAllInRoots(roots, '.cf-question--open-list, .sqotlContainer')
            .filter(c => isElementVisible(c) && !isHudElement(c));
        for (const container of openListContainers) {
            const otlInputs = Array.from(container.querySelectorAll(
                'input.cf-open-list-answer__input, .cf-open-list-answer input[type="text"], input.sqOTLInput, .oeContainer.sqlOTL input[type="text"], .cf-grid-layout__row input[type="text"], input.cf-text-box'
            )).filter(inp => !inp.disabled && !inp.readOnly);
            if (otlInputs.length === 0) continue;
            if (otlInputs.some(inp => handledInputs.has(inp))) continue;
            const visibleOtl = otlInputs.filter(inp => isElementVisible(inp));
            // Skip custom-plugin questions whose backing open-list input is hidden (e.g. #ISD drag-and-drop card sort)
            if (visibleOtl.length === 0) continue;
            // Claim ALL rows (including progressively revealed display:none rows) so Section B/G never loop on newly revealed boxes
            otlInputs.forEach(inp => handledInputs.add(inp));
            const targetCount = Math.min(3, Math.max(1, visibleOtl.length));
            const filledCount = otlInputs.filter(inp => (inp.value || '').trim() !== '').length;
            const qWrap = container.closest('.cf-question') || container;
            const qText = cleanOptionText(qWrap.querySelector('.cf-question__text')?.innerText || '');
            const qInstr = cleanOptionText(qWrap.querySelector('.cf-question__instruction')?.innerText || '');
            const qTitle = cleanOptionText(qWrap.querySelector('.cf-question__title')?.innerText || '');
            const anchorEl = visibleOtl[0] || otlInputs[0];
            const prompt = [qText || qTitle, qInstr].filter(Boolean).join('\n') ||
                extractPromptAboveGroup(anchorEl, allVisibleInputs) ||
                findPromptAboveElement(anchorEl) ||
                'Please list your responses.';
            blocks.push({
                type: 'open_list',
                inputs: otlInputs,
                targetCount,
                prompt,
                isAnswered: filledCount >= targetCount,
                element: anchorEl
            });
        }

        // B. Stacked Text Lists & Constant-Sum Text Inputs
        const allTextInputs = queryAllInRoots(
            roots,
            'input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="number"]):not([type="range"]):not([type="file"]):not([type="image"]), textarea'
        ).filter(inp => isElementVisible(inp) && !inp.disabled && !inp.readOnly && !handledInputs.has(inp) && !isSpecifyInput(inp) && !isSearchOrFilterInput(inp) && !isHoneypotOrHiddenInput(inp) && !isVideoTelemetryInput(inp) && !isHudElement(inp) && inp.getAttribute('role') !== 'combobox' && !isChatOrMessagingInput(inp));

        if (allTextInputs.length >= 2) {
            const textGroupMap = new Map();
            for (const inp of allTextInputs) {
                let parent = inp.parentElement;
                while (parent && parent !== document.body) {
                    const count = parent.querySelectorAll('input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="number"]):not([type="range"]), textarea').length;
                    if (count >= 2 && count <= 15) break;
                    parent = parent.parentElement;
                }
                const container = parent || document.body;
                if (!textGroupMap.has(container)) textGroupMap.set(container, []);
                textGroupMap.get(container).push(inp);
            }

            for (const [, inps] of textGroupMap.entries()) {
                const cleanInps = inps.filter(inp => !isSpecifyInput(inp) && !handledInputs.has(inp) && !isNumericTotalOrReadOnlyInput(inp));
                if (cleanInps.length >= 2) {
                    const prompt = extractPromptAboveGroup(cleanInps[0], allVisibleInputs) || findPromptAboveElement(cleanInps[0]) || 'Please list your responses.';
                    const isNumericAllocationOrGrid = /\b(total\s+100|sum\s+to\s+\d+|add\s+up\s+to\s+\d+|enter\s+a\s+number|how\s+many|number\s+of|percentage)\b/i.test(prompt) &&
                        cleanInps.every(inp => inp.tagName === 'INPUT' && (inp.size <= 6 || (inp.maxLength > 0 && inp.maxLength <= 5) || inp.getBoundingClientRect().width <= 110));

                    const rows = [];
                    for (const inp of cleanInps) {
                        handledInputs.add(inp);
                        rows.push({ label: extractRowLabelForInput(inp) || 'Item', input: inp });
                    }
                    const isAnswered = cleanInps.every(inp => (inp.value || inp.textContent || '').trim().length > 0);
                    blocks.push({
                        type: isNumericAllocationOrGrid ? 'number_grid' : 'text_list',
                        rows,
                        prompt,
                        isAnswered,
                        element: cleanInps[0]
                    });
                }
            }
        }

        // C0. Collapsible / Accordion Matrix Grids (e.g. Ugam #ugam_cart_root .row-block-holder + Bootstrap .collapse)
        const accordionRowHolders = queryAllInRoots(
            roots,
            '#ugam_cart_root .row-block-holder, .row-block-holder[dim_row_value], [class*="row-block-holder" i]'
        ).filter(el => isElementVisible(el) && !isHudElement(el) && !handledCardElements.has(el));

        // Broad fallback: sibling containers each having a [data-toggle="collapse"] / [data-bs-toggle="collapse"] header + .collapse panel of options
        const accordionGroupMap = new Map();
        const registerAccordionRow = (holder) => {
            const headerEl = holder.querySelector('.well-header, [data-toggle="collapse"], [data-bs-toggle="collapse"]');
            if (!headerEl || !isElementVisible(headerEl)) return;
            const targetSel = headerEl.getAttribute('data-target') || headerEl.getAttribute('data-bs-target') || '';
            let panelEl = null;
            if (targetSel && targetSel.startsWith('#')) {
                const rNode = holder.getRootNode ? holder.getRootNode() : document;
                panelEl = (rNode.getElementById ? rNode.getElementById(targetSel.slice(1)) : null) || document.getElementById(targetSel.slice(1));
            }
            if (!panelEl) panelEl = holder.querySelector('.collapse, [class*="collapse" i]');
            if (!panelEl) return;

            const optEls = Array.from(panelEl.querySelectorAll('.well-options, [role="option"], [role="radio"], button.dropdown-item, li, label'))
                .filter(opt => !opt.querySelector('.well-options') && cleanOptionText(opt.textContent || '').length > 0);
            if (optEls.length < 2) return;

            const headerClone = headerEl.cloneNode(true);
            headerClone.querySelectorAll('.selected-option, .imgTick, i, svg').forEach(n => n.remove());
            const rowHeader = cleanOptionText(headerClone.textContent || '');
            if (!rowHeader) return;

            const container = holder.closest('#ugam_cart_root, .question, .QuestionOuter, fieldset, form') || holder.parentElement;
            if (!accordionGroupMap.has(container)) accordionGroupMap.set(container, []);
            accordionGroupMap.get(container).push({ holder, headerEl, panelEl, optEls, rowHeader });
        };

        if (accordionRowHolders.length >= 2) {
            for (const h of accordionRowHolders) registerAccordionRow(h);
        } else {
            const collapseToggles = queryAllInRoots(roots, '[data-toggle="collapse"][data-target], [data-bs-toggle="collapse"][data-bs-target]')
                .filter(t => isElementVisible(t) && !isHudElement(t) && !t.closest('header, nav, footer, [role="banner"], [role="navigation"]'));
            if (collapseToggles.length >= 2) {
                for (const t of collapseToggles) {
                    const holder = t.closest('.row-block-holder, .accordion-item, .panel, .card, .container-bordered, .row') || t.parentElement;
                    if (holder && !handledCardElements.has(holder)) registerAccordionRow(holder);
                }
            }
        }

        for (const [container, rowDefs] of accordionGroupMap.entries()) {
            if (rowDefs.length < 2) continue;
            const columns = rowDefs[0].optEls.map(o => cleanOptionText(o.textContent || ''));
            const distinctCols = new Set(columns.map(c => c.toLowerCase())).size;
            if (distinctCols < 2) continue;

            // Claim the accordion elements and any hidden backing radio/checkbox table in the same question
            const qWrap = container.closest('.question, .QuestionOuter, fieldset, form') || container;
            qWrap.querySelectorAll('input[type="radio"], input[type="checkbox"]').forEach(inp => handledInputs.add(inp));

            let prompt = '';
            const qTextEl = qWrap.querySelector('.question-text, .QuestionText, h1, h2');
            if (qTextEl) {
                const clone = qTextEl.cloneNode(true);
                clone.querySelectorAll('#ugam_cart_root, .row-block-holder, .collapse').forEach(n => n.remove());
                prompt = cleanOptionText(clone.textContent || '');
            }
            if (!prompt) {
                prompt = extractPromptAboveGroup(rowDefs[0].headerEl, allVisibleInputs) || 'Select an option for each row.';
            }

            const rows = rowDefs.map(({ holder, headerEl, panelEl, optEls, rowHeader }) => {
                handledCardElements.add(holder);
                handledCardElements.add(headerEl);
                handledCardElements.add(panelEl);
                const selectedBadge = (headerEl.querySelector('.selected-option')?.textContent || '').trim();
                const choices = optEls.map(opt => {
                    handledCardElements.add(opt);
                    const text = cleanOptionText(opt.textContent || '');
                    const isChecked = opt.classList.contains('well-options-selected') ||
                        opt.getAttribute('aria-selected') === 'true' ||
                        opt.getAttribute('aria-checked') === 'true' ||
                        (selectedBadge && selectedBadge.toLowerCase() === text.toLowerCase());
                    return {
                        text,
                        target: opt,
                        wrapper: opt,
                        label: null,
                        input: null,
                        isChecked
                    };
                });
                const isAnswered = headerEl.classList.contains('well-options-selected') ||
                    Boolean(selectedBadge) ||
                    choices.some(c => c.isChecked);
                return {
                    type: 'choices',
                    choices,
                    isAnswered,
                    rowHeader,
                    expandTarget: headerEl,
                    panelEl,
                    element: headerEl
                };
            });

            blocks.push({
                type: 'matrix_grid',
                rows,
                columns,
                isAnswered: rows.every(r => r.isAnswered),
                prompt,
                element: rows[0].element
            });
        }

        // C. Radio Groups + Batched Matrix Grid Detection
        const radios = queryAllInRoots(roots, 'input[type="radio"]')
            .filter(r => isElementVisible(r) && !handledInputs.has(r) && !isHudElement(r) && !r.closest('[data-test-id="ps_feedback_modal"], [data-testid="ps_feedback_modal"]'));
        const nameGroups = new Map();
        let unnamedRowCounter = 0;
        const rowContainerMap = new Map();

        for (const r of radios) {
            let groupKey = r.name;
            if (!groupKey) {
                const rowContainer = r.closest('tr, [role="radiogroup"], fieldset, [data-test-id="ps-question-answers-wrapper"], .question-answers, [class*="row" i], [class*="question" i]') || r.parentElement;
                if (!rowContainerMap.has(rowContainer)) {
                    rowContainerMap.set(rowContainer, `__unnamed_group_${unnamedRowCounter++}`);
                }
                groupKey = rowContainerMap.get(rowContainer);
            }
            if (!nameGroups.has(groupKey)) nameGroups.set(groupKey, []);
            nameGroups.get(groupKey).push(r);
        }

        const singleRadioBlocks = [];
        for (const [, groupRadios] of nameGroups.entries()) {
            const unhandled = groupRadios.filter(r => !handledInputs.has(r));
            if (unhandled.length >= 2) {
                const rowHeader = extractMatrixRowPrompt(unhandled[0]);
                const normRowHdr = rowHeader ? rowHeader.toLowerCase() : '';
                const choices = unhandled.map(inp => {
                    handledInputs.add(inp);
                    const label = findLabelForInput(inp);
                    const colHeader = rowHeader ? cleanOptionText(getMatrixColumnHeaderForCell(inp)) : '';
                    let rawText = cleanOptionText(getLabelForInput(inp, label) || inp.value || '');
                    // Alchemer/SurveyGizmo screenreader labels prefix every cell with "Row Text: Col"; prefer clean table column header
                    if (colHeader && (!rawText || rawText === inp.value || (normRowHdr && rawText.toLowerCase().startsWith(normRowHdr)) || rawText.toLowerCase().endsWith(`: ${colHeader.toLowerCase()}`))) {
                        rawText = colHeader;
                    }
                    const target = label || inp.closest('.cm-response-container, td, li, [class*="choice" i], [class*="option" i], [class*="Selection" i], [class*="item" i]') || inp.parentElement || inp;
                    return {
                        text: rawText,
                        target,
                        label,
                        input: inp,
                        isChecked: inp.checked || !!(label && label.classList.contains('p-checked'))
                    };
                }).filter(c => c.text.length > 0);

                if (choices.length >= 2) {
                    const isAnswered = choices.some(c => c.isChecked);
                    const matrixContainer = choices[0].input.closest('table, [class*="matrix" i], [class*="grid" i], fieldset');
                    const distinctTexts = new Set(choices.map(c => c.text.toLowerCase())).size;

                    singleRadioBlocks.push({
                        type: 'choices',
                        choices,
                        isAnswered,
                        rowHeader,
                        matrixContainer,
                        distinctTexts,
                        element: choices[0].target
                    });
                }
            }
        }

        // Batch sibling radio rows sharing identical distinct column headers into a single matrix_grid
        const matrixGroups = new Map();
        const standaloneRadioBlocks = [];
        for (const rb of singleRadioBlocks) {
            if (rb.rowHeader && rb.matrixContainer && rb.distinctTexts >= 2) {
                const sig = rb.choices.map(c => c.text.toLowerCase()).join('|');
                if (!matrixGroups.has(rb.matrixContainer)) matrixGroups.set(rb.matrixContainer, new Map());
                const bySig = matrixGroups.get(rb.matrixContainer);
                if (!bySig.has(sig)) bySig.set(sig, []);
                bySig.get(sig).push(rb);
            } else {
                standaloneRadioBlocks.push(rb);
            }
        }

        for (const [container, bySig] of matrixGroups.entries()) {
            for (const [, rows] of bySig.entries()) {
                if (rows.length >= 2) {
                    const columns = rows[0].choices.map(c => c.text);
                    const isAnswered = rows.every(r => r.isAnswered);
                    const anchor = container.tagName === 'TABLE' ? container : rows[0].element;
                    const prompt = extractPromptAboveGroup(anchor, allVisibleInputs) || 'Rate each statement below.';
                    const qFieldset = container.closest?.('fieldset, .sg-question, .question, .QuestionOuter, .cf-question') || container;
                    const containerCls = `${typeof container.className === 'string' ? container.className : ''} ${typeof qFieldset?.className === 'string' ? qFieldset.className : ''}`;
                    const hasOnePerColClass = /\b(onePerColumn|one[-_]?per[-_]?col(?:umn)?|unique[-_]?col(?:umn)?|rank[-_]?grid)\b/i.test(containerCls);
                    const areSequentialRankCols = columns.length >= 2 && columns.every((c, idx) =>
                        new RegExp(`^(?:rank\\s*)?${idx + 1}(?:st|nd|rd|th)?(?:\\b|\\s*[-–:])`, 'i').test(c.trim())
                    );
                    const hasRankPrompt = rows.length <= columns.length && (
                        /\b(rank\s+(?:each|the|these|all|them|your)|order\s+(?:each|the|these|them)|one\s+(?:answer|choice|response|selection)?\s*per\s+column|each\s+(?:rank|number|column)\s+(?:only\s+)?once|only\s+be\s+used\s+once|no\s+ties|most\s+important\s+and\s+['"‘’]?\d+['"‘’]?\s+is\s+least\s+important)\b/i.test(prompt) ||
                        (areSequentialRankCols && /\b(rank|order|most\s+important|least\s+important|1st|first\s+choice)\b/i.test(prompt))
                    );
                    blocks.push({
                        type: 'matrix_grid',
                        rows,
                        columns,
                        onePerColumn: hasOnePerColClass || hasRankPrompt,
                        isAnswered,
                        prompt,
                        element: rows[0].element
                    });
                } else {
                    standaloneRadioBlocks.push(rows[0]);
                }
            }
        }

        for (const rb of standaloneRadioBlocks) {
            const basePrompt = extractPromptAboveGroup(rb.element, allVisibleInputs);
            rb.prompt = rb.rowHeader && !basePrompt.includes(rb.rowHeader)
                ? `${basePrompt}\nRow Item: ${rb.rowHeader}`.trim()
                : basePrompt;
            blocks.push(rb);
        }

        // D. Checkbox Groups (supports column-grouped Decipher grids as well as standard row/list groups)
        const checkboxes = queryAllInRoots(roots, 'input[type="checkbox"]')
            .filter(cb => isElementVisible(cb) && !handledInputs.has(cb) && !isHudElement(cb));

        const colGroupTables = new Set();
        for (const cb of checkboxes) {
            const tbl = cb.closest('table');
            if (!tbl || colGroupTables.has(tbl)) continue;
            const settings = tbl.getAttribute('data-settings') || '';
            const tblCls = typeof tbl.className === 'string' ? tbl.className : '';
            const isColGrouped = /\bgroup-by-col\b/i.test(settings) ||
                /\b(isColumnGrid|column[-_]?grid)\b/i.test(tblCls) ||
                Boolean(tbl.querySelector('tr.row-col-legends th[scope="col"]') && tbl.querySelector('input[type="checkbox"].exclusive')) ||
                Boolean(tbl.querySelector('thead th, tr.row-col-legends th') && tbl.querySelector('input[issinglepunch="true"]'));
            if (isColGrouped) colGroupTables.add(tbl);
        }

        for (const tbl of colGroupTables) {
            // Collect both checkboxes and exclusive single-punch opt-out radios inside column-grouped grids
            const tblInputs = Array.from(tbl.querySelectorAll('input[type="checkbox"], input[type="radio"]'))
                .filter(inp => isElementVisible(inp) && !handledInputs.has(inp) && !isHudElement(inp));
            const colMap = new Map();
            for (const inp of tblInputs) {
                const td = inp.closest('td, th');
                const tr = inp.closest('tr');
                if (!td || !tr) continue;
                let colCursor = 0;
                for (const cell of Array.from(tr.children)) {
                    if (window.getComputedStyle(cell).display === 'none') continue;
                    if (cell === td) break;
                    colCursor += (cell.colSpan || 1);
                }
                if (!colMap.has(colCursor)) colMap.set(colCursor, []);
                colMap.get(colCursor).push(inp);
            }
            const basePrompt = extractPromptAboveGroup(tbl, allVisibleInputs) || 'Please select all that apply.';
            for (const [, colInps] of colMap.entries()) {
                if (colInps.length < 2) continue;
                const colHeader = getMatrixColumnHeaderForCell(colInps[0]);
                const choices = colInps.map(inp => {
                    handledInputs.add(inp);
                    const rowText = extractMatrixRowPrompt(inp) || getLabelForInput(inp, findLabelForInput(inp)) || inp.value || '';
                    const visTarget = inp.closest('td')?.querySelector('.fir-icon') || inp.closest('td.clickableCell, td.grid-cell, td') || findLabelForInput(inp) || inp;
                    return {
                        text: cleanOptionText(rowText),
                        target: visTarget,
                        label: null,
                        input: inp,
                        isChecked: inp.checked
                    };
                }).filter(c => c.text.length > 0);
                if (choices.length >= 2) {
                    const isAnswered = choices.some(c => c.isChecked);
                    const prompt = colHeader ? `${basePrompt}\nItem / Column: ${colHeader}` : basePrompt;
                    blocks.push({ type: 'choices', choices, isAnswered, prompt, element: choices[0].target });
                }
            }
        }

        const remainingCheckboxes = checkboxes.filter(cb => !handledInputs.has(cb));
        if (remainingCheckboxes.length >= 2) {
            const cbContainerMap = new Map();
            for (const cb of remainingCheckboxes) {
                const isMatrixRow = Boolean(extractMatrixRowPrompt(cb));
                let container = !isMatrixRow
                    ? cb.closest('.QuestionOuter, .QuestionBody, .cf-question, .cm-question, fieldset, [role="group"]')
                    : null;
                if (!container) {
                    let parent = cb.parentElement;
                    while (parent && parent !== document.body) {
                        const count = parent.querySelectorAll('input[type="checkbox"]').length;
                        if (count >= 2 && count <= 100) {
                            if (!isMatrixRow && parent.matches('tr, .row, [class*="row" i]') && parent.closest('table, .ChoiceStructure, [class*="grid" i], [class*="choice" i]')) {
                                parent = parent.parentElement;
                                continue;
                            }
                            break;
                        }
                        parent = parent.parentElement;
                    }
                    container = parent || document.body;
                }
                if (!cbContainerMap.has(container)) cbContainerMap.set(container, []);
                cbContainerMap.get(container).push(cb);
            }

            for (const [, cbs] of cbContainerMap.entries()) {
                const unhandled = cbs.filter(cb => !handledInputs.has(cb));
                if (unhandled.length >= 2) {
                    const choices = unhandled.map(inp => {
                        handledInputs.add(inp);
                        const label = findLabelForInput(inp);
                        const text = cleanOptionText(getLabelForInput(inp, label) || inp.value || '');
                        const target = label || inp.closest('.cm-response-container, td, li, [class*="choice" i], [class*="option" i], [class*="Selection" i], [class*="item" i]') || inp.parentElement || inp;
                        return {
                            text,
                            target,
                            label,
                            input: inp,
                            isChecked: inp.checked || !!(label && label.classList.contains('p-checked'))
                        };
                    }).filter(c => c.text.length > 0);

                    if (choices.length >= 2) {
                        const isAnswered = choices.some(c => c.isChecked);
                        const prompt = extractPromptAboveGroup(choices[0].target, allVisibleInputs) || 'Please select all that apply.';
                        blocks.push({ type: 'choices', choices, isAnswered, prompt, element: choices[0].target });
                    }
                }
            }
        }

        // D1a. Standalone Consent / Confirmation Checkboxes (e.g. Material+ / LRW Sentry #confirmationCheckbox)
        const standaloneCheckboxes = checkboxes.filter(cb =>
            !handledInputs.has(cb) &&
            !cb.disabled &&
            !cb.closest('header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"], ps-captcha, .bot-screener, .LocationSelect') &&
            !isInsideMediaPlayerChrome(cb)
        );
        if (standaloneCheckboxes.length > 0) {
            const hasDisabledForward = !findNextOrSubmitButton(roots) && Boolean(findNextOrSubmitButton(roots, true));
            const consentPosRx = /\b(understand|agree|accept|consent|confirm|confirmation|acknowledge|confidential|privacy|terms|conditions|participate|proceed|have\s+read|legal|policy|eligible|certify|18\s*(?:years|\+|or\s+older)|adult)\b/i;
            const consentNegRx = /\b(do\s+not|don'?t|decline|disagree|opt[- ]?out|unsubscribe|prefer\s+not|no\s+thanks|not\s+interested|not\s+a\s+robot|no\s+display)\b/i;
            for (const cb of standaloneCheckboxes) {
                const attrSig = `${cb.id || ''} ${cb.name || ''} ${typeof cb.className === 'string' ? cb.className : ''}`;
                if (/(?:chkNoDisplayNumber|honeypot|bot[-_]?trap)/i.test(attrSig)) continue;
                const label = findLabelForInput(cb);
                const labelText = cleanOptionText(getLabelForInput(cb, label) || cb.parentElement?.innerText || '');
                if (consentNegRx.test(labelText)) continue;
                const isConsent = consentPosRx.test(labelText) || consentPosRx.test(attrSig) || cb.required || cb.getAttribute('aria-required') === 'true' || (standaloneCheckboxes.length === 1 && hasDisabledForward);
                if (!isConsent) continue;
                handledInputs.add(cb);
                blocks.push({
                    type: 'single_checkbox',
                    element: cb,
                    target: label || cb,
                    label,
                    isAnswered: Boolean(cb.checked),
                    prompt: labelText || 'Confirm agreement'
                });
            }
        }

        // D1b. Decipher ATM1D Button Widgets (.sq-atm1d-widget, including single-button agreements)
        const atm1dWidgets = queryAllInRoots(roots, '.sq-atm1d-widget')
            .filter(w => isElementVisible(w) && !isHudElement(w));
        for (const w of atm1dWidgets) {
            const btns = Array.from(w.querySelectorAll('li.sq-atm1d-button'))
                .filter(b => isElementVisible(b) && !isHudElement(b));
            if (btns.length === 0) continue;
            const qWrap = w.closest('.question') || w.parentElement;
            qWrap?.querySelectorAll('input').forEach(inp => handledInputs.add(inp));
            btns.forEach(b => handledCardElements.add(b));
            const choices = btns.map(b => {
                const legendText = b.querySelector('.sq-atm1d-legend')?.innerText || '';
                const text = cleanOptionText(legendText || b.innerText);
                const isChecked = b.getAttribute('aria-checked') === 'true' ||
                    b.classList.contains('selected') ||
                    b.classList.contains('sq-atm1d-selected');
                return {
                    text,
                    target: b,
                    ariaEl: b,
                    label: null,
                    input: null,
                    isChecked
                };
            }).filter(c => c.text.length > 0);
            if (choices.length >= 1) {
                const isAnswered = choices.some(c => c.isChecked);
                const prompt = cleanOptionText(qWrap?.querySelector('.question-text')?.innerText) ||
                    extractPromptAboveGroup(w, allVisibleInputs) ||
                    'Select an option.';
                blocks.push({ type: 'choices', choices, isAnswered, prompt, element: choices[0].target });
            }
        }

        // D2. Explicit ARIA Role Groups
        const ariaChoices = queryAllInRoots(roots, '[role="radio"], [role="checkbox"], [role="option"]')
            .filter(el => isElementVisible(el) && !handledInputs.has(el) && !handledCardElements.has(el) && !el.closest('select, [role="listbox"][aria-expanded], .fir-icon, .fir') && !isInsideMediaPlayerChrome(el) && !isHudElement(el));

        if (ariaChoices.length >= 2) {
            const ariaGroupMap = new Map();
            for (const el of ariaChoices) {
                const innerInput = el.querySelector('input[type="radio"], input[type="checkbox"]');
                if (innerInput && handledInputs.has(innerInput)) continue;
                const siblingNative = el.closest('.clickableCell, .cell-input, .element, td, li, label')?.querySelector('input[type="radio"], input[type="checkbox"]');
                if (siblingNative && handledInputs.has(siblingNative)) continue;

                let container = el.closest('[role="radiogroup"], [role="group"], [role="listbox"], fieldset, tr');
                if (!container) {
                    let p = el.parentElement;
                    while (p && p !== document.body) {
                        const cnt = p.querySelectorAll('[role="radio"], [role="checkbox"], [role="option"]').length;
                        if (cnt >= 2 && cnt <= 100) { container = p; break; }
                        p = p.parentElement;
                    }
                }
                container = container || document.body;
                if (!ariaGroupMap.has(container)) ariaGroupMap.set(container, []);
                ariaGroupMap.get(container).push(el);
            }

            for (const [, els] of ariaGroupMap.entries()) {
                const unhandled = els.filter(el => !handledCardElements.has(el));
                if (unhandled.length >= 2) {
                    const choices = unhandled.map((el, idx) => {
                        handledCardElements.add(el);
                        const answerRow = el.closest('.cf-radio-answer, .cf-checkbox-answer, .cf-grid-answer, .cf-carousel__answer, .cf-answer-button, [class*="answer-button" i]');
                        if (answerRow) handledCardElements.add(answerRow);
                        const innerInput = el.querySelector('input[type="radio"], input[type="checkbox"]');
                        if (innerInput) handledInputs.add(innerInput);
                        const otherTextInput = answerRow?.querySelector('input.cf-radio-answer__other, input.cf-checkbox-answer__other, input[type="text"], input[type="number"]') || null;
                        if (otherTextInput) handledInputs.add(otherTextInput);
                        let text = cleanOptionText(
                            el.innerText ||
                            getAriaLabelledByText(el) ||
                            el.getAttribute('aria-label') ||
                            answerRow?.innerText ||
                            ''
                        );
                        if (!text && otherTextInput) {
                            text = cleanOptionText(otherTextInput.getAttribute('placeholder') || otherTextInput.getAttribute('aria-label') || '') || 'Enter answer (text input)';
                        }
                        if (!text) {
                            const imgHost = answerRow || el;
                            let img = imgHost.querySelector('img');
                            if (!img) {
                                const lbIds = (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
                                for (const id of lbIds) {
                                    const ref = document.getElementById(id);
                                    if (ref) { img = ref.querySelector('img'); if (img) break; }
                                }
                            }
                            if (img) {
                                const altTitle = cleanOptionText(img.getAttribute('alt') || img.getAttribute('title') || '');
                                const srcBase = (img.getAttribute('src') || '').split('?')[0].split('/').pop().replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim();
                                text = altTitle || (srcBase && !/^(img|image|pic|photo|icon|logo|\d+)$/i.test(srcBase) ? srcBase : `Image Option ${idx + 1}`);
                            } else {
                                text = `Option ${idx + 1}`;
                            }
                        }
                        const rawChecked = el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true' || !!(innerInput && innerInput.checked);
                        const isChecked = otherTextInput ? (rawChecked && (otherTextInput.value || '').trim().length > 0) : rawChecked;
                        return {
                            text,
                            target: answerRow || el,
                            ariaEl: el,
                            label: el.tagName === 'LABEL' ? el : el.querySelector('label'),
                            input: innerInput || null,
                            otherTextInput,
                            isChecked
                        };
                    }).filter(c => c.text.length > 0);

                    if (choices.length >= 2) {
                        const isAnswered = choices.some(c => c.isChecked);
                        const prompt = extractPromptAboveGroup(choices[0].target, allVisibleInputs) || 'Select the best option.';
                        blocks.push({ type: 'choices', choices, isAnswered, prompt, element: choices[0].target });
                    }
                }
            }
        }

        // D2b. Confirmit / ISD jQuery UI Drag-and-Drop Card Sort (#ISD / ISDDropDownCardSortPlugin)
        const isdContainers = queryAllInRoots(roots, '#ISD, #rootDiv_, [id^="rootDiv_"]')
            .filter(el => isElementVisible(el) && !isHudElement(el) && !handledCardElements.has(el));
        for (const isd of isdContainers) {
            const piles = Array.from(isd.querySelectorAll('div[id^="pile_"].ui-droppable, div[id^="pile_"]'))
                .filter(p => isElementVisible(p) && !handledCardElements.has(p));
            const cards = Array.from(isd.querySelectorAll('div[id^="card_"].ui-draggable, div[id^="card_"]'))
                .filter(c => isElementVisible(c) && !handledCardElements.has(c));
            if (piles.length < 2 || cards.length < 1) continue;

            const qWrap = isd.closest('.cf-question, .question, form') || isd.parentElement;
            const backingInput = qWrap?.querySelector('input.cf-open-list-answer__input, input[id$="_input"]') || null;
            qWrap?.querySelectorAll('input').forEach(inp => handledInputs.add(inp));
            handledCardElements.add(isd);
            piles.forEach(p => handledCardElements.add(p));
            cards.forEach(c => handledCardElements.add(c));

            let prompt = '';
            const qTextEl = qWrap?.querySelector('.cf-question__text, .question-text');
            if (qTextEl) {
                const clone = qTextEl.cloneNode(true);
                clone.querySelectorAll('script, style').forEach(n => n.remove());
                prompt = cleanOptionText(clone.textContent || '');
            }
            if (!prompt) prompt = 'Sort each card into the most appropriate pile.';

            const pileItems = piles.map(p => ({
                el: p,
                id: p.id || '',
                text: cleanOptionText(p.querySelector('[id^="pileContent_"]')?.innerText || p.innerText || '')
            })).filter(p => p.text.length > 0);
            const cardItems = cards.map(c => ({
                el: c,
                id: c.id || '',
                text: cleanOptionText(c.innerText || '')
            })).filter(c => c.text.length > 0);

            if (pileItems.length >= 2 && cardItems.length >= 1) {
                const isdBlock = {
                    type: 'isd_card_sort',
                    element: isd,
                    piles: pileItems,
                    cards: cardItems,
                    backingInput,
                    isAnswered: false,
                    prompt
                };
                isdBlock.isAnswered = isBlockAnswered(isdBlock);
                blocks.push(isdBlock);
            }
        }

        // D2. Decipher Rank-Sort Widgets (.sq-ranksort)
        const rankSorts = queryAllInRoots(roots, '.sq-ranksort')
            .filter(rs => isElementVisible(rs) && !isHudElement(rs));
        for (const rs of rankSorts) {
            const cards = Array.from(rs.querySelectorAll('ul.sq-ranksort-cards > li.sq-ranksort-card'));
            const buckets = Array.from(rs.querySelectorAll('ul.sq-ranksort-buckets > li'));
            if (cards.length < 2 || buckets.length < 1) continue;
            rs.querySelectorAll('select').forEach(sel => handledInputs.add(sel));
            cards.forEach(c => handledCardElements.add(c));
            const requiredRanks = Math.min(buckets.length, cards.length);
            const droppedCount = cards.filter(c => c.classList.contains('sq-ranksort-card-dropped')).length;
            const bucketLabels = Array.from(rs.querySelectorAll('ul.sq-ranksort-buckets > li.sq-ranksort-bucket .sq-ranksort-bucket-text'))
                .map(b => cleanOptionText(b.innerText)).filter(Boolean);
            const prompt = cleanOptionText(rs.querySelector('.question-text')?.innerText) ||
                extractPromptAboveGroup(rs, allVisibleInputs) ||
                'Rank the top items.';
            blocks.push({
                type: 'rank_sort',
                element: rs,
                cards,
                buckets,
                bucketLabels,
                requiredRanks,
                isAnswered: droppedCount >= requiredRanks,
                prompt
            });
        }

        // D3. Decipher Card-Rating Carousel (.sq-cardrating-widget)
        const cardRatings = queryAllInRoots(roots, '.sq-cardrating-widget')
            .filter(w => isElementVisible(w) && !isHudElement(w));
        for (const w of cardRatings) {
            const cards = Array.from(w.querySelectorAll('ul.sq-cardrating-cards > li.sq-cardrating-card'))
                .sort((a, b) => (parseInt(a.getAttribute('data-ordinal') || '0', 10) - parseInt(b.getAttribute('data-ordinal') || '0', 10)));
            const buttons = Array.from(w.querySelectorAll('ul.sq-cardrating-buttons > li.sq-cardrating-button'))
                .sort((a, b) => (parseInt(a.getAttribute('data-index') || '0', 10) - parseInt(b.getAttribute('data-index') || '0', 10)));
            if (cards.length < 1 || buttons.length < 2) continue;

            const qWrap = w.closest('.question') || w.parentElement;
            const qaRadios = Array.from(qWrap?.querySelectorAll('.sq-cardrating-qa-view input[type="radio"]') || []);
            qaRadios.forEach(r => handledInputs.add(r));
            cards.forEach(c => handledCardElements.add(c));
            buttons.forEach(b => handledCardElements.add(b));

            const progBars = Array.from(w.querySelectorAll('ul.sq-cardrating-progress > li.sq-cardrating-bar'));
            const isAnswered = w.getAttribute('data-atend') === 'true' ||
                (progBars.length > 0 && progBars.every(bar => bar.getAttribute('data-selected') === 'true')) ||
                (qaRadios.length > 0 && new Set(qaRadios.filter(r => r.checked).map(r => r.name)).size >= cards.length);
            const prompt = cleanOptionText(qWrap?.querySelector('.question-text')?.innerText) ||
                extractPromptAboveGroup(w, allVisibleInputs) ||
                'Rate each item.';
            blocks.push({
                type: 'card_rating',
                element: w,
                cards,
                buttons,
                qaRadios,
                isAnswered,
                prompt
            });
        }

        // D3b. Decipher Sliderpoints (.sq-sliderpoints)
        const sliderpointQuestions = queryAllInRoots(roots, '.sq-sliderpoints')
            .filter(q => isElementVisible(q) && !isHudElement(q));
        for (const q of sliderpointQuestions) {
            const containers = Array.from(q.querySelectorAll('.sq-sliderpoints-container'))
                .filter(c => isElementVisible(c) && !handledCardElements.has(c));
            const rowNodes = containers.length > 0 ? containers : [q];
            const rows = [];

            for (const c of rowNodes) {
                const sliderEl = c.querySelector('.ui-slider[id^="sliderpoints_"], .ui-slider');
                const selectEl = c.querySelector('select.input.dropdown, select');
                if (!sliderEl || !selectEl || handledInputs.has(selectEl)) continue;

                const validOpts = getValidSelectChoices(selectEl).filter(o => String(o.value) !== '-1');
                const legendItems = Array.from(c.querySelectorAll('.sliderpoints_legend .sliderpoints-legenditem'));
                const circleItems = Array.from(c.querySelectorAll('.sliderpoints_circleLegend .fa-icon-circle'));
                const choices = validOpts.length >= 2
                    ? validOpts
                    : legendItems.map((el, idx) => ({ text: cleanOptionText(el.innerText || ''), value: String(idx), index: idx + 1 }))
                        .filter(o => o.text.length > 0);
                if (choices.length < 2) continue;

                handledInputs.add(selectEl);
                handledCardElements.add(c);
                handledCardElements.add(sliderEl);
                c.querySelectorAll('input.sliderpoints_OO, input[type="checkbox"]').forEach(cb => handledInputs.add(cb));

                const rowLabel = cleanOptionText(c.querySelector('.sq-sliderpoints-row-legend')?.innerText || '') || 'Item';
                rows.push({
                    container: c,
                    sliderEl,
                    selectEl,
                    legendItems,
                    circleItems,
                    label: rowLabel,
                    choices
                });
            }

            if (rows.length > 0) {
                const prompt = cleanOptionText(q.querySelector('.question-text')?.innerText || '') ||
                    extractPromptAboveGroup(rows[0].sliderEl, allVisibleInputs) ||
                    'Rate each item on the slider.';
                const spBlock = {
                    type: 'sliderpoints',
                    element: rows[0].sliderEl,
                    rows,
                    isAnswered: false,
                    prompt
                };
                spBlock.isAnswered = isBlockAnswered(spBlock);
                blocks.push(spBlock);
            }
        }

        // D4. Decipher QARTS Rowpicker (.qartstool ._rowpicker .__flexgrid_row)
        const qartsGrids = queryAllInRoots(roots, '.qartstool ._rowpicker .__flexgrid_row, ._rowpicker .__flexgrid_row')
            .filter(g => isElementVisible(g) && !isHudElement(g));
        for (const grid of qartsGrids) {
            const rawCards = Array.from(grid.children).filter(ch => isElementVisible(ch) && !handledCardElements.has(ch));
            if (rawCards.length < 2) continue;

            const qartsRoot = grid.closest('.qartstool, [id^="sq-QARTS-container-"]') || grid.parentElement;
            const hiddenAnswers = qartsRoot?.nextElementSibling?.classList?.contains('answers')
                ? qartsRoot.nextElementSibling
                : (qartsRoot?.parentElement?.querySelector('.hidden.answers') || null);
            const hiddenInputs = hiddenAnswers
                ? Array.from(hiddenAnswers.querySelectorAll('input[type="checkbox"], input[type="radio"]'))
                : [];
            hiddenInputs.forEach(inp => handledInputs.add(inp));

            const qHeaderWrap = qartsRoot?.previousElementSibling?.classList?.contains('QA_QTQI')
                ? qartsRoot.previousElementSibling
                : (qartsRoot?.closest('form')?.querySelector('.QA_QTQI') || null);
            const qTitle = cleanOptionText(qHeaderWrap?.querySelector('.question-text')?.innerText || '');
            const qInstr = cleanOptionText(qHeaderWrap?.querySelector('.instruction-text')?.innerText || '');
            const prompt = [qTitle, qInstr].filter(Boolean).join('\n') ||
                extractPromptAboveGroup(grid, allVisibleInputs) ||
                'Select the best option.';

            const choices = [];
            for (const card of rawCards) {
                handledCardElements.add(card);
                const otherTextInput = card.querySelector('input[type="text"], input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"]), textarea') || null;
                if (otherTextInput) handledInputs.add(otherTextInput);

                const overlay = card.querySelector('div[tabindex="0"], [tabindex="0"]');
                if (overlay) handledCardElements.add(overlay);
                const labelEl = card.querySelector('label[for], div[for]');
                const text = cleanOptionText(labelEl ? labelEl.innerText : card.innerText);
                if (!text) continue;

                const clickTarget = (overlay && isElementVisible(overlay)) ? overlay : (labelEl || card);
                const matchedHidden = hiddenInputs.find(inp => {
                    const hidLbl = findLabelForInput(inp);
                    const hidTxt = cleanOptionText(hidLbl?.innerText || '');
                    return hidTxt && (hidTxt.toLowerCase() === text.toLowerCase() || text.toLowerCase().startsWith(hidTxt.toLowerCase()));
                }) || null;

                const choiceObj = {
                    text,
                    target: clickTarget,
                    wrapper: card,
                    label: null,
                    input: null,
                    otherTextInput,
                    isChecked: false
                };
                choiceObj.isChecked = isQartsCardSelected(card) || Boolean(matchedHidden && matchedHidden.checked) || isChoiceMarkedSelected(choiceObj, prompt);
                choices.push(choiceObj);
            }

            if (choices.length >= 2) {
                const isAnswered = choices.some(c => c.isChecked);
                blocks.push({
                    type: 'choices',
                    choices,
                    isAnswered,
                    prompt,
                    element: choices[0].target,
                    detectionSource: 'qarts_rowpicker'
                });
            }
        }

        // D5. Clickable Image-Card Galleries (e.g. VoiceFive / Confirmit #phoneCanvas with 1,000+ phone cards & hidden backing radios)
        const phoneCanvases = queryAllInRoots(roots, '#phoneCanvas')
            .filter(el => {
                if (isHudElement(el) || handledCardElements.has(el)) return false;
                const st = window.getComputedStyle(el);
                return st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity) > 0;
            });
        for (const pc of phoneCanvases) {
            const lis = Array.from(pc.querySelectorAll('ul > li')).filter(li => isElementVisible(li) && !handledCardElements.has(li));
            if (lis.length < 2) continue;

            const qWrap = pc.closest('.question, form') || pc.parentElement;
            const backingRadios = Array.from(qWrap?.querySelectorAll('input[type="radio"]') || []);
            const radioBySuffix = new Map();
            for (const r of backingRadios) {
                handledInputs.add(r);
                if (r.value) radioBySuffix.set(String(r.value), r);
            }
            qWrap?.querySelectorAll('input.qiothertext, input[id$="_other"]').forEach(inp => handledInputs.add(inp));
            handledCardElements.add(pc);

            let prompt = '';
            const qTextEl = qWrap?.querySelector('.qtext, [id$="_text"]');
            if (qTextEl) {
                const clone = qTextEl.cloneNode(true);
                clone.querySelectorAll('script, style, link, #greenCheck').forEach(n => n.remove());
                prompt = cleanOptionText(clone.textContent || '');
            }
            if (!prompt) {
                prompt = extractPromptAboveGroup(pc, allVisibleInputs) || 'Select the matching image below.';
            }

            const choices = [];
            for (const li of lis) {
                handledCardElements.add(li);
                const nickEl = li.querySelector('#nickname, [id="nickname"]');
                const text = cleanOptionText(nickEl ? nickEl.textContent : li.innerText);
                if (!text) continue;
                const imgId = li.querySelector('img[id]')?.getAttribute('id') || '';
                const backingInput = imgId ? (radioBySuffix.get(imgId) || null) : null;
                const hasGreenCheck = Boolean(li.querySelector('#greenCheck') && isElementVisible(li.querySelector('#greenCheck')));
                choices.push({
                    text,
                    target: li,
                    wrapper: li,
                    label: null,
                    input: null,
                    backingInput,
                    isChecked: Boolean((backingInput && backingInput.checked) || hasGreenCheck)
                });
            }

            if (choices.length >= 2) {
                const anyRadioChecked = backingRadios.some(r => r.checked);
                const isAnswered = anyRadioChecked || choices.some(c => c.isChecked);
                blocks.push({
                    type: 'choices',
                    choices,
                    isAnswered,
                    prompt,
                    element: choices[0].target,
                    detectionSource: 'phone_canvas'
                });
            }
        }

        // E. Custom Div / Card Groups (supports wrapped [role="button"] / Tailwind / FontAwesome choice cards, excludes nav bars & overlaps)
        const navActionLabelRx = /^(?:[\s«»‹›<>→←⬅➡❯❮]+)?(next(?:\s*(?:page|step|question))?|continue|proceed|forward|submit|back|go\s*back|previous(?:\s*(?:page|step|question))?|prev|return|cancel|close|exit|finish|done|start(?:\s*survey)?|begin|save(?:\s*(?:&|and)\s*continue)?|reset(?:\s*form)?|clear(?:\s*(?:form|all|selection|answers?))?|skip(?:\s*(?:question|survey))?|i\s*can'?t\s*answer(?:\s*this\s*question)?|contact\s*(?:form\s*)?owner|edit\s*(?:this\s*)?form)(?:[\s«»‹›<>→←⬅➡❯❮!]+)?$/i;
        const formNavControlRx = /^(?:back|go\s*back|previous(?:\s*(?:page|step|question))?|prev|next(?:\s*(?:page|step|question))?|submit|clear\s*form|reset\s*form|edit\s*this\s*form|contact\s*form\s*owner)$/i;
        const resolveInteractiveCard = (el) => {
            if (!el) return el;
            if (el.matches('button, [role="button"], [data-testid^="option-"], .choice-option, [class*="choice-option" i]')) return el;
            const innerAction = el.querySelector('[role="button"], button, [data-testid^="option-"], .choice-option, [class*="choice-option" i]');
            if (innerAction && isElementVisible(innerAction)) return innerAction;
            const tabOverlay = el.querySelector('div[tabindex="0"], [tabindex="0"]');
            if (tabOverlay && isElementVisible(tabOverlay) && window.getComputedStyle(tabOverlay).cursor === 'pointer') {
                return tabOverlay;
            }
            if (el.matches('label')) return el;
            const innerLabel = el.querySelector('label');
            if (innerLabel && isElementVisible(innerLabel)) return innerLabel;
            return el;
        };

        const allContainers = queryAllInRoots(roots, 'fieldset, [class*="question" i], [class*="survey" i], [class*="choices" i], [class*="options" i], div');
        for (const c of allContainers) {
            if (!isElementVisible(c) || isHudElement(c) || isInsideMediaPlayerChrome(c) || c.closest('header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"]')) continue;
            if (blocks.some(b => c.contains(b.element) || b.element.contains(c))) continue;

            const children = Array.from(c.children).filter(child => {
                if (!isElementVisible(child) || (child.tagName === 'A' && child.getAttribute('role') !== 'button') || (child.tagName !== 'A' && child.querySelector('a[href]:not([role="button"])')) || handledCardElements.has(child)) return false;
                if (child.matches('[data-testid="confirm-selection"], [data-testid="submit-text"]') || child.querySelector('[data-testid="confirm-selection"], [data-testid="submit-text"]')) return false;
                if (isSearchOrFilterInput(child)) return false;
                const nestedInp = child.querySelector('input');
                if (nestedInp && isSearchOrFilterInput(nestedInp)) return false;
                const h = child.getBoundingClientRect().height;
                return h >= 24 && h <= 160;
            });
            if (children.length >= 2 && children.length <= 100) {
                const firstTag = children[0].tagName;
                const uniformTags = children.every(ch => ch.tagName === firstTag);
                if (!uniformTags) continue;

                const resolvedPairs = children.map(ch => ({ wrapper: ch, card: resolveInteractiveCard(ch) }));
                // Reject action/navigation bars (e.g. Google Forms [Back, Next] + [Clear form] wrapper)
                const hasMultiButtonWrapper = resolvedPairs.some(({ wrapper }) =>
                    !wrapper.matches('label, button, [role="button"], [data-testid^="option-"], .choice-option, [class*="choice-option" i]') &&
                    wrapper.querySelectorAll('button, [role="button"], a[href]').length > 1
                );
                if (hasMultiButtonWrapper) continue;

                const navArrowOnlyRx = /^[«»‹›<>→←⬅➡❯❮▲▼▶◀]+$/;
                const allNavButtons = resolvedPairs.every(p => {
                    const cTxt = cleanOptionText(p.card.innerText || p.wrapper.innerText);
                    const wTxt = cleanOptionText(p.wrapper.innerText);
                    return navActionLabelRx.test(cTxt) || navActionLabelRx.test(wTxt) || navArrowOnlyRx.test(cTxt) || navArrowOnlyRx.test(wTxt);
                });
                const allLegalLinks = resolvedPairs.every(p => /^(?:terms(?:\s*(?:&|and)\s*conditions)?|privacy\s*policy|cookie\s*policy)$/i.test(cleanOptionText(p.card.innerText || p.wrapper.innerText)));
                const hasExplicitFormNav = children.length <= 4 && resolvedPairs.some(({ wrapper, card }) => {
                    const cTxt = cleanOptionText(card.innerText || wrapper.innerText);
                    const jsname = card.getAttribute('jsname') || '';
                    return formNavControlRx.test(cTxt) || /^(GeGHKb|OCpkoe|X5DuWc|CHu7sb|FqYDPb)$/.test(jsname) || (card.tagName === 'BUTTON' && card.type === 'submit');
                });
                if (allNavButtons || allLegalLinks || hasExplicitFormNav) continue;

                const looksLikeCards = resolvedPairs.every(({ wrapper, card }) => {
                    if (handledCardElements.has(card)) return false;
                    if (card.tagName === 'BUTTON' && card.type === 'submit') return false;
                    // Never mistake rows containing text/number/select inputs (e.g., numeric lists) for clickable choice cards
                    const nonChoiceInput = wrapper.querySelector('input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]), textarea, select');
                    if (nonChoiceInput && !isSpecifyInput(nonChoiceInput)) return false;
                    const cStyle = window.getComputedStyle(card);
                    const wStyle = card === wrapper ? cStyle : window.getComputedStyle(wrapper);
                    const txt = cleanOptionText(card.innerText || wrapper.innerText);
                    const cardTestId = card.getAttribute('data-testid') || '';
                    const isInteractive = (
                        cStyle.cursor === 'pointer' ||
                        wStyle.cursor === 'pointer' ||
                        card.tagName === 'LABEL' ||
                        card.tagName === 'BUTTON' ||
                        card.getAttribute('role') === 'button' ||
                        cardTestId.startsWith('option-') ||
                        (card.getAttribute('tabindex') === '0' && cStyle.cursor === 'pointer') ||
                        !!wrapper.querySelector('input[type="radio"], input[type="checkbox"], [role="button"], [data-testid^="option-"], [class*="radio" i], [class*="check" i], [class*="choice" i], [class*="option" i], svg[data-icon*="circle" i], svg[data-icon*="square" i]')
                    );
                    return isInteractive && txt.length > 0 && txt.length < 250 && !txt.endsWith('?');
                });

                if (looksLikeCards) {
                    const prompt = extractPromptAboveGroup(resolvedPairs[0].card, allVisibleInputs);
                    if (prompt) {
                        const choices = resolvedPairs.map(({ wrapper, card }) => {
                            handledCardElements.add(wrapper);
                            handledCardElements.add(card);
                            const inp = card.querySelector('input') || wrapper.querySelector('input') || null;
                            const text = cleanOptionText(card.innerText || wrapper.innerText);
                            const choiceObj = {
                                text,
                                target: card,
                                wrapper: wrapper !== card ? wrapper : null,
                                label: inp ? (card.tagName === 'LABEL' ? card : (card.querySelector('label') || wrapper.querySelector('label'))) : null,
                                input: inp,
                                isChecked: false
                            };
                            choiceObj.isChecked = !!(inp ? inp.checked : isChoiceMarkedSelected(choiceObj, prompt));
                            return choiceObj;
                        }).filter(ch => ch.text.length > 0);

                        if (choices.length >= 2) {
                            const isAnswered = choices.some(ch => ch.isChecked);
                            blocks.push({ type: 'choices', choices, isAnswered, prompt, element: choices[0].target, detectionSource: 'heuristic_div' });
                        }
                    }
                }
            }
        }

        // F0. Kantar / Ignite Cascading LocationSelect Widgets (.LocationSelect)
        const locationSelectWidgets = queryAllInRoots(roots, '.LocationSelect')
            .filter(w => isElementVisible(w) && !isHudElement(w));
        for (const w of locationSelectWidgets) {
            const locSelects = Array.from(w.querySelectorAll('select'))
                .filter(s => !s.disabled && !handledInputs.has(s) && !isHudElement(s));
            if (locSelects.length < 2) continue;
            w.querySelectorAll('select, input').forEach(el => handledInputs.add(el));
            const visibleSelects = locSelects.filter(s => isSelectOrProxyVisible(s) && getValidSelectChoices(s).length > 0);
            const isAnswered = visibleSelects.length > 0 && visibleSelects.every(s =>
                s.selectedIndex > 0 && s.value !== '' && !/^(select|choose|--)/i.test(s.options[s.selectedIndex]?.text || '')
            );
            const qWrap = w.closest('.form-group.question, .question, fieldset') || w.parentElement;
            const prompt = cleanOptionText(qWrap?.querySelector('.question-label, .question-text')?.innerText) ||
                extractPromptAboveGroup(w, allVisibleInputs) ||
                'Where do you live?';
            blocks.push({
                type: 'location_select',
                container: w,
                selects: locSelects,
                isAnswered,
                prompt,
                element: visibleSelects[0] || locSelects[0]
            });
        }

        // F. Native Dropdowns (<select>, including bootstrap-select selectpicker proxies)
        const selects = queryAllInRoots(roots, 'select').filter(s => !handledInputs.has(s) && isSelectOrProxyVisible(s) && !s.disabled && !isHudElement(s) && !isInsideMediaPlayerChrome(s) && !isUtilityOrLanguageSelect(s));
        for (const s of selects) {
            const isAnswered = s.selectedIndex > 0 && s.value !== '' && !/^(select|choose|--)/i.test(s.options[s.selectedIndex]?.text);
            const prompt = extractPromptForSelect(s, allVisibleInputs);
            blocks.push({ type: 'select', element: s, isAnswered, prompt });
        }

        // F1. Custom ARIA / JS Dropdowns (including SurveyJS nested comboboxes, Google Forms, & SurveyRouter "Select..." divs)
        const selectPlaceholderDivs = queryAllInRoots(roots, 'div, button').filter(el => {
            if (!isElementVisible(el) || isHudElement(el) || el.closest('header, nav, footer, [role="banner"], [role="navigation"]')) return false;
            if (el.children.length > 2) return false;
            const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (!/^(?:select\.{2,3}|please\s+select\.{0,3}|choose\.{2,3})$/i.test(txt)) return false;
            const r = el.getBoundingClientRect();
            return r.width >= 60 && r.height >= 22 && r.height <= 64 && window.getComputedStyle(el).cursor === 'pointer';
        });
        const customDropdowns = Array.from(new Set([
            ...queryAllInRoots(roots, '.sd-dropdown[role="combobox"], [role="combobox"], [aria-haspopup="listbox"], [role="listbox"][aria-expanded], .select2-selection, .choices__inner'),
            ...selectPlaceholderDivs
        ]))
            .filter(el => {
                if (!isElementVisible(el) || isHudElement(el) || el.closest('header, nav, footer, [role="banner"], [role="navigation"]')) return false;
                if (blocks.some(b => b.element === el || b.element.contains(el) || el.contains(b.element) || (b.type === 'select' && (getSelectVisualElement(b.element) === el || getBootstrapSelectContainer(b.element)?.contains(el))))) return false;
                // Skip outer question wrappers (e.g. SurveyJS .sd-question[role="combobox"]) that contain a dedicated inner dropdown trigger
                if (el.matches('.sd-question, [class*="question" i]') && el.querySelector('.sd-dropdown, [role="combobox"], [aria-haspopup="listbox"]')) return false;
                // Skip inner readonly filter inputs (e.g. SurveyJS input.sd-dropdown__filter-string-input) inside a parent dropdown combobox
                if (el.tagName === 'INPUT' && el.readOnly && el.parentElement?.closest('.sd-dropdown, [role="combobox"], [aria-haspopup="listbox"]')) return false;
                return true;
            });
        for (const cd of customDropdowns) {
            if (blocks.some(b => b.element === cd || b.element.contains(cd) || cd.contains(b.element))) continue;
            const prompt = extractPromptAboveGroup(cd, allVisibleInputs) || findPromptAboveElement(cd) || 'Select the most appropriate option.';
            const cdBlock = { type: 'custom_dropdown', element: cd, isAnswered: false, prompt };
            cdBlock.isAnswered = isBlockAnswered(cdBlock);
            blocks.push(cdBlock);
        }

        // F2. Range Sliders (<input type="range">, excluding video/audio player volume & seek scrubbers)
        const isMediaControlSlider = (r) => {
            if (isInsideMediaPlayerChrome(r)) return true;
            const sig = `${r.getAttribute('aria-label') || ''} ${r.title || ''} ${r.id || ''} ${r.name || ''} ${typeof r.className === 'string' ? r.className : ''}`;
            if (/\b(volume|audio|mute|seek|scrub|timeline|playback|progress\s*bar|vjs-slider|vjs-progress|vjs-volume)\b/i.test(sig)) return true;
            if (r.closest('.video__volume, [class*="volume" i], [class*="scrubber" i], [class*="seek" i], .vjs-control-bar, .vjs-progress-control')) return true;
            return false;
        };
        const ranges = queryAllInRoots(roots, 'input[type="range"], [role="slider"]')
            .filter(r => isElementVisible(r) && !r.disabled && r.getAttribute('aria-disabled') !== 'true' && !handledInputs.has(r) && !isHudElement(r) && !isMediaControlSlider(r));
        for (const r of ranges) {
            handledInputs.add(r);
            const isAnswered = touchedElements.has(r) ||
                Boolean(r.closest('.activated'));
            const basePrompt = extractPromptAboveGroup(r, allVisibleInputs) || findPromptAboveElement(r) || '';
            const itemLabel = getAriaLabelledByText(r) || extractRowLabelForInput(r) || '';
            let scaleLegend = '';
            const qScope = r.closest('.QuestionBody, .QuestionOuter, [class*="question" i]');
            if (qScope) {
                const lbls = Array.from(qScope.querySelectorAll('.labels-container ul.labels li')).map(li => (li.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
                const nums = Array.from(qScope.querySelectorAll('.labels-container ul.numbers li')).map(li => (li.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
                if (lbls.length > 0 && lbls.length === nums.length) {
                    scaleLegend = `Scale: ${nums.map((n, i) => `${n} = ${lbls[i]}`).join(' | ')}`;
                } else if (lbls.length > 0) {
                    scaleLegend = `Scale labels: ${lbls.join(' | ')}`;
                }
            }
            const prompt = [basePrompt, itemLabel && !basePrompt.includes(itemLabel) ? `Item: ${itemLabel}` : '', scaleLegend]
                .filter(Boolean).join('\n') || 'Select a rating on the slider.';
            blocks.push({ type: 'range', element: r, isAnswered, prompt });
        }

        // G. Standalone Text / Number / Date / Email Inputs & Textareas
        const existingNonTextBlocks = blocks.filter(b => b.type !== 'text' && b.type !== 'text_list');
        const remainingTextInputs = queryAllInRoots(
            roots,
            'textarea, input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="range"]):not([type="file"]):not([type="image"]), [contenteditable="true"]'
        ).filter(t => isElementVisible(t) && !t.disabled && !t.readOnly && !handledInputs.has(t) && !isSpecifyInput(t) && !isSearchOrFilterInput(t) && !isNumericTotalOrReadOnlyInput(t) && !isHoneypotOrHiddenInput(t) && !isVideoTelemetryInput(t) && !isHudElement(t) && !t.closest('ps-captcha, [data-test-id="ps_feedback_modal"], [data-testid="ps_feedback_modal"]') && !/characters you see in the image|text you see in the image|captcha/i.test(`${t.getAttribute('aria-label') || ''} ${t.id || ''} ${t.name || ''}`) && t.getAttribute('role') !== 'combobox' && !isChatOrMessagingInput(t));

        for (const t of remainingTextInputs) {
            const prompt = extractPromptAboveGroup(t, allVisibleInputs) || findPromptAboveElement(t) || '';
            const hasImgPrompt = Boolean(findQuestionImageNearElement(t));
            if (!hasImgPrompt && isOptionalOrUnnecessaryTextInput(t, prompt, existingNonTextBlocks)) continue;
            const isAnswered = (t.value || t.textContent || '').trim().length > 0;
            blocks.push({ type: 'text', element: t, isAnswered, prompt });
        }

        // Sort blocks naturally top-to-bottom across the page
        blocks.sort((a, b) => {
            const ea = a.type === 'select' ? getSelectVisualElement(a.element) : a.element;
            const eb = b.type === 'select' ? getSelectVisualElement(b.element) : b.element;
            const ra = ea.getBoundingClientRect();
            const rb = eb.getBoundingClientRect();
            return Math.abs(ra.top - rb.top) > 10 ? ra.top - rb.top : ra.left - rb.left;
        });

        return blocks;
    }

    function extractMatrixRowPrompt(inputEl) {
        if (!inputEl) return '';
        const tr = inputEl.closest('tr');
        if (!tr) return '';
        const headerCell = tr.querySelector('th, td:first-child, [class*="row-label" i], [class*="Statement" i]');
        if (headerCell && !headerCell.contains(inputEl)) {
            const txt = (headerCell.innerText || '').replace(/\s+/g, ' ').trim();
            if (txt.length > 1 && txt.length < 250) return txt;
        }
        return '';
    }

    function extractPromptAboveGroup(firstOptionEl, cachedInputs = null) {
        if (!firstOptionEl) return '';
        const targetEl = firstOptionEl.tagName === 'SELECT' ? getSelectVisualElement(firstOptionEl) : firstOptionEl;
        const rawRect = targetEl.getBoundingClientRect();
        let effectiveTop = rawRect.top;
        let effectiveBottom = rawRect.bottom;
        let scrollAnc = targetEl.parentElement;
        for (let i = 0; i < 12 && scrollAnc && scrollAnc !== document.body && scrollAnc !== document.documentElement; i++) {
            const st = window.getComputedStyle(scrollAnc);
            if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && scrollAnc.scrollHeight > scrollAnc.clientHeight + 4) {
                const sr = scrollAnc.getBoundingClientRect();
                if (sr.height > 0) {
                    effectiveTop = Math.max(effectiveTop, sr.top);
                    effectiveBottom = Math.min(effectiveBottom, sr.bottom);
                }
                break;
            }
            scrollAnc = scrollAnc.parentElement;
        }
        const rect = { top: effectiveTop, bottom: Math.max(effectiveTop, effectiveBottom), left: rawRect.left, right: rawRect.right, width: rawRect.width, height: rawRect.height };
        const root = targetEl.getRootNode ? targetEl.getRootNode() : document;
        const queryScope = root.querySelectorAll ? root : document;

        // Angular Material / accordion / smarttext question prompt (e.g. <app-question-smarttext> -> .question-content)
        const matQuestion = targetEl.closest('app-question-smarttext, app-open-question, app-question, .question-wrapper, .accordion-item, .question-card, mat-card');
        if (matQuestion) {
            const matQEl = matQuestion.querySelector('.question-content, mat-label.question-text, mat-label.mat-title, .question-text, .QuestionText, .question-title');
            if (matQEl && isElementVisible(matQEl) && !matQEl.contains(targetEl) && !isHiddenOrPromptInjectionElement(matQEl)) {
                const t = (matQEl.innerText || '').replace(/\s+/g, ' ').trim();
                if (t.length >= 4 && !isPromptInjectionText(t)) return t;
            }
        }

        // SurveyJS (.sd-question) group prompt (supports <h5> .sd-question__title & .sd-question__description)
        const sdQuestion = targetEl.closest('.sd-question');
        if (sdQuestion) {
            const sdParts = [];
            const sdTitle = sdQuestion.querySelector('.sd-question__title, .sd-title');
            if (sdTitle && isElementVisible(sdTitle) && !sdTitle.contains(targetEl) && !isHiddenOrPromptInjectionElement(sdTitle)) {
                const viewer = sdTitle.querySelector('.sv-string-viewer');
                const t = cleanOptionText(viewer?.innerText || sdTitle.getAttribute('aria-label') || sdTitle.innerText || '');
                if (t) sdParts.push(t);
            }
            const sdDesc = sdQuestion.querySelector('.sd-question__description');
            if (sdDesc && isElementVisible(sdDesc) && !sdDesc.contains(targetEl) && !isHiddenOrPromptInjectionElement(sdDesc)) {
                const t = cleanOptionText(sdDesc.innerText || '');
                if (t && !sdParts.includes(t)) sdParts.push(t);
            }
            if (sdParts.length > 0) return sdParts.join('\n');
        }

        // CMIX (.cm-question) group prompt
        const cmQuestion = targetEl.closest('.cm-question');
        if (cmQuestion) {
            const cmParts = [];
            for (const qEl of cmQuestion.querySelectorAll('.cm-qintro, .cm-qtext')) {
                if (!isElementVisible(qEl) || qEl.contains(targetEl)) continue;
                const t = (qEl.innerText || '').replace(/\s+/g, ' ').trim();
                if (t && !cmParts.includes(t)) cmParts.push(t);
            }
            if (cmParts.length > 0) return cmParts.join('\n');
        }

        // Confirmit / Forsta / Toluna (.cf-question) or ARIA labelledby group prompt
        const cfQuestion = targetEl.closest('.cf-question');
        if (cfQuestion) {
            const cfParts = [];
            for (const qEl of cfQuestion.querySelectorAll('.cf-question__title, .cf-question__text, .cf-question__instruction')) {
                if (!isElementVisible(qEl) || qEl.contains(targetEl)) continue;
                const t = (qEl.innerText || '').replace(/\s+/g, ' ').trim();
                if (t && !cfParts.includes(t)) cfParts.push(t);
            }
            const carouselScope = targetEl.closest('.cf-carousel, [class*="carousel" i]') || cfQuestion.querySelector('.cf-carousel, [class*="carousel" i]');
            if (carouselScope) {
                let itemText = '';
                for (const itemEl of carouselScope.querySelectorAll('.cf-carousel__text, .cf-carousel__item-text, .cf-carousel__content-item-text, .cf-grid-answer__text, [class*="carousel" i][class*="text" i], [class*="carousel" i][class*="title" i]')) {
                    if (!isElementVisible(itemEl) || itemEl.contains(targetEl) || targetEl.contains(itemEl)) continue;
                    const t = (itemEl.innerText || '').replace(/\s+/g, ' ').trim();
                    if (t) { itemText = t; break; }
                }
                if (!itemText) {
                    for (const cand of carouselScope.querySelectorAll('h1, h2, h3, h4, strong, p, div, span')) {
                        if (!isElementVisible(cand) || cand.contains(targetEl) || targetEl.contains(cand)) continue;
                        if (cand.closest('button, [role="button"], [role="radio"], [role="checkbox"], [role="radiogroup"], .cf-list, [class*="paging" i], [class*="dots" i]')) continue;
                        if (cand.children.length > 2) continue;
                        const cr = cand.getBoundingClientRect();
                        if (cr.bottom > rect.top + 8) continue;
                        const t = (cand.innerText || '').replace(/\s+/g, ' ').trim();
                        if (t.length >= 2 && t.length <= 120 && !cfParts.includes(t)) {
                            itemText = t;
                            break;
                        }
                    }
                }
                if (itemText && !cfParts.some(p => p.includes(itemText))) {
                    cfParts.push(`Item: ${itemText}`);
                }
            }
            if (cfParts.length > 0) return cfParts.join('\n');
        }
        const labelledGroup = targetEl.closest('[role="radiogroup"][aria-labelledby], [role="group"][aria-labelledby]');
        if (labelledGroup) {
            const labelledTxt = getAriaLabelledByText(labelledGroup);
            if (labelledTxt.length >= 4 && !isPromptInjectionText(labelledTxt)) return labelledTxt;
        }
        const isTextLikeControl = targetEl.tagName === 'TEXTAREA' ||
            (targetEl.tagName === 'INPUT' && !['radio', 'checkbox'].includes((targetEl.type || '').toLowerCase()));
        const genericFieldLabelRx = /^(?:(?:enter|type|write|input|provide)\s+)?(?:your\s+)?(?:answer|response|reply|input|text|value|entry)(?:\s+here)?\s*[:*]?$/i;
        if (isTextLikeControl && targetEl.hasAttribute('aria-labelledby')) {
            const directLabelled = getAriaLabelledByText(targetEl);
            if (directLabelled.length >= 4 && !genericFieldLabelRx.test(directLabelled) && !isPromptInjectionText(directLabelled)) {
                const qWrap = targetEl.closest('.question, .QuestionOuter, .cf-question, .cm-question, fieldset');
                const instrEl = qWrap ? qWrap.querySelector('.instruction-text, .question-instruction, .cf-question__instruction') : null;
                const instrTxt = (instrEl && isElementVisible(instrEl) && !isHiddenOrPromptInjectionElement(instrEl))
                    ? (instrEl.innerText || '').replace(/\s+/g, ' ').trim()
                    : '';
                return (instrTxt && !directLabelled.includes(instrTxt))
                    ? `${directLabelled}\n${instrTxt}`
                    : directLabelled;
            }
        }

        // Conversational / side-by-side chat prompt layouts (e.g. Quest Mindshare [data-testid="message-text"] + [data-testid="instructions"])
        const chatMessages = Array.from(queryScope.querySelectorAll('[data-testid="message-text"]'))
            .filter(el => isElementVisible(el) && !isHudElement(el) && !el.contains(targetEl) && !targetEl.contains(el))
            .filter(el => el.getBoundingClientRect().top <= rect.bottom + 140);
        if (chatMessages.length > 0) {
            chatMessages.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
            const activeMsg = (chatMessages[chatMessages.length - 1].innerText || '').replace(/\s+/g, ' ').trim();
            if (activeMsg.length >= 4) {
                const instrEl = Array.from(queryScope.querySelectorAll('[data-testid="instructions"]'))
                    .filter(el => isElementVisible(el) && !isHudElement(el))
                    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
                    .pop();
                const instrTxt = instrEl ? (instrEl.innerText || '').replace(/\s+/g, ' ').trim() : '';
                return instrTxt && !/^please\s+select\s+one$/i.test(instrTxt)
                    ? `${activeMsg}\n(${instrTxt})`
                    : activeMsg;
            }
        }

        const inputs = cachedInputs || Array.from(queryScope.querySelectorAll(
            'input:not([type="hidden"]), select, textarea, [role="radio"], [role="checkbox"], [role="combobox"], [role="listbox"][aria-expanded]'
        )).filter(el => (el.tagName === 'SELECT' ? isSelectOrProxyVisible(el) : isElementVisible(el)) && !isHudElement(el) && !isSearchOrFilterInput(el) && !isUtilityOrLanguageSelect(el));

        let upperBoundaryY = rect.top - 400;
        for (let i = 0; i < inputs.length; i++) {
            const prevInp = inputs[i];
            const prevRectEl = prevInp.tagName === 'SELECT' ? getSelectVisualElement(prevInp) : prevInp;
            if (prevInp === firstOptionEl || prevRectEl === targetEl || targetEl.contains(prevRectEl)) continue;
            const pr = prevRectEl.getBoundingClientRect();
            if (pr.bottom <= rect.top - 4 && pr.bottom > upperBoundaryY) {
                upperBoundaryY = pr.bottom + 2;
            }
        }

        const candidates = Array.from(queryScope.querySelectorAll('h1, h2, h3, h4, h5, legend, p, div, span, label, mat-label, strong, b, .question-text, .QuestionText, .question-title, .sd-question__title, [role="heading"]'))
            .filter(el => {
                const headerAnc = el.closest('header');
                const isQuestionHeader = Boolean(headerAnc && (
                    headerAnc.closest('ps-question-container, ps-open-ended-question, form, main, .card, .question, .QuestionOuter, [class*="question" i]') ||
                    el.matches('[role="heading"], [psquestiontitle], .question-title, .QuestionText, .question-text')
                ));
                if (!isElementVisible(el) || isHudElement(el) || isHiddenOrPromptInjectionElement(el) || el.closest('nav, footer') || (headerAnc && !isQuestionHeader)) return false;
                if (el.contains(targetEl) || targetEl.contains(el)) return false;
                const isExplicitQuestionText = el.matches('.cf-question__text, .cf-question__title, .QuestionText, .question-text, .question-title, [psquestiontitle], [class*="question__text" i]');
                if (!isExplicitQuestionText && el.children.length > 3) return false;
                const r = el.getBoundingClientRect();
                return r.top >= upperBoundaryY && (rect.top - r.bottom) >= -15 && r.height > 8;
            });

        candidates.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);

        const lines = [];
        for (const el of candidates) {
            const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (txt.length < 4 || txt.length > 500) continue;
            if (isPromptInjectionText(txt)) continue;
            if (genericFieldLabelRx.test(txt) || /^(select one|select all|all that apply|required|\*|next|back|continue|more\s+details|i can'?t answer this question|search(?:\s+(?:for\s+)?(?:an?\s+)?(?:answer|option|item|choice)s?)?\.{0,3}|filter(?:\s+(?:answers?|options?|items?|choices?))?\.{0,3}|question\s+\d+\s*(?:of|\/)\s*\d+)$/i.test(txt)) continue;
            if (!lines.some(l => l.includes(txt) || txt.includes(l))) {
                lines.push(txt);
            }
        }
        return lines.join('\n');
    }

    function pickTargetBlock(unansweredBlocks, rawSelection) {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && rawSelection) {
            const selRange = sel.getRangeAt(0);
            const selRect = selRange.getBoundingClientRect();
            if (selRect.width > 0 && selRect.height > 0) {
                const following = unansweredBlocks.filter(b => {
                    const r = b.element.getBoundingClientRect();
                    return r.top >= selRect.bottom - 40;
                });
                if (following.length > 0) {
                    following.sort((a, b) => a.element.getBoundingClientRect().top - b.element.getBoundingClientRect().top);
                    return following[0];
                }
            }

            const clean = rawSelection.toLowerCase();
            const matched = unansweredBlocks.find(b => (b.prompt || '').toLowerCase().includes(clean) || clean.includes((b.prompt || '').toLowerCase()));
            if (matched) return matched;
        }

        let closest = unansweredBlocks[0];
        let minDist = Infinity;
        for (const b of unansweredBlocks) {
            const rect = b.element.getBoundingClientRect();
            const cx = Math.max(rect.left, Math.min(mouseX, rect.right));
            const cy = Math.max(rect.top, Math.min(mouseY, rect.bottom));
            const dist = Math.hypot(mouseX - cx, mouseY - cy);
            if (dist < minDist) {
                minDist = dist;
                closest = b;
            }
        }
        return closest;
    }

    function detectBlankTrap(prompt) {
        if (!prompt) return false;
        return /\b(leave\s+(?:this|the)\s+(?:question|box|field|item)\s+blank|do\s+not\s+(?:answer|select|fill|enter)\s+this\s+(?:question|box|field|item)|skip\s+this\s+question)\b/i.test(prompt);
    }

    async function simulateMouseDragToTarget(sourceEl, targetEl) {
        if (!sourceEl || !targetEl || abortRequested) return;
        try { sourceEl.scrollIntoView({ behavior: 'auto', block: 'center' }); } catch (e) {}
        await abortableSleep(90);
        if (abortRequested) return;

        const sr = sourceEl.getBoundingClientRect();
        const tr = targetEl.getBoundingClientRect();
        const startX = sr.left + sr.width / 2;
        const startY = sr.top + sr.height / 2;
        // Aim for lower-middle of the pile box (below the 44px title header)
        const endX = tr.left + tr.width / 2;
        const endY = tr.top + Math.min(tr.height - 24, Math.max(60, tr.height * 0.55));
        const view = sourceEl.ownerDocument?.defaultView || window;

        const fireMouse = (el, type, x, y, buttons) => {
            try {
                el.dispatchEvent(new MouseEvent(type, {
                    view,
                    bubbles: true,
                    cancelable: true,
                    clientX: x,
                    clientY: y,
                    screenX: x,
                    screenY: y,
                    button: 0,
                    buttons
                }));
            } catch (e) {}
        };

        fireMouse(sourceEl, 'mouseover', startX, startY, 0);
        fireMouse(sourceEl, 'mousedown', startX, startY, 1);
        await abortableSleep(50);
        const steps = 8;
        for (let s = 1; s <= steps; s++) {
            if (abortRequested) return;
            const frac = s / steps;
            const cx = startX + (endX - startX) * frac;
            const cy = startY + (endY - startY) * frac;
            fireMouse(document, 'mousemove', cx, cy, 1);
            await abortableSleep(28);
        }
        fireMouse(targetEl, 'mousemove', endX, endY, 1);
        await abortableSleep(45);
        fireMouse(sourceEl, 'mouseup', endX, endY, 0);
        fireMouse(document, 'mouseup', endX, endY, 0);
    }

    async function solveIsdCardSort(block, fullPrompt) {
        if (abortRequested) return;
        const piles = block.piles || [];
        const cards = block.cards || [];
        if (piles.length < 2 || cards.length < 1) return;

        const pileList = piles.map((p, i) => `[${i}] ${p.text}`).join('\n');
        const cardList = cards.map((c, i) => `[${i}] ${c.text}`).join('\n');
        const userContent = `Question: ${fullPrompt}\n\nPiles (note: pile [0] accepts at most 1 card):\n${pileList}\n\nCards to sort:\n${cardList}`;
        const systemInstruction = `${buildConsistencySystemPrefix()}You are an authentic adult survey participant sorting ${cards.length} cards into piles.
RULES:
1. Assign each card to one 0-based pile index (0..${piles.length - 1}).
2. Assign AT MOST ONE card to pile 0 ("most preferred").
3. Stay consistent with your persona and prior answers.
4. Output strictly JSON: {"piles": [<pileIdxForCard0>, <pileIdxForCard1>, ...]}`;

        updateHUD(`Sorting ${cards.length} cards...`, 'working');
        let assignments = [];
        try {
            const res = await callGeminiJSON(userContent, systemInstruction, Math.max(80, cards.length * 14 + 40));
            const arr = Array.isArray(res?.piles) ? res.piles : Object.values(res || {});
            assignments = arr.map(v => parseInt(v, 10));
        } catch (err) {
            if (abortRequested) return;
            console.warn('[Gemini Typer] ISD CardSort fallback:', err.message);
        }

        // Normalize assignments & enforce max 1 card on pile 0
        let pile0Used = false;
        const finalPiles = cards.map((_, i) => {
            let pIdx = (!isNaN(assignments[i]) && assignments[i] >= 0 && assignments[i] < piles.length)
                ? assignments[i]
                : Math.min(i, piles.length - 1);
            if (pIdx === 0) {
                if (pile0Used) pIdx = Math.min(1, piles.length - 1);
                else pile0Used = true;
            }
            return pIdx;
        });

        const summary = [];
        for (let i = 0; i < cards.length; i++) {
            if (abortRequested) return;
            const card = cards[i];
            let pIdx = finalPiles[i];
            if (!isElementVisible(card.el)) continue;
            const targetPile = piles[pIdx];
            await simulateMouseDragToTarget(card.el, targetPile.el);
            await abortableSleep(320);
            if (abortRequested) return;

            // Dismiss any plugin alert dialog (e.g. "You can rate maximum 1 card over this pile.") and retry on pile 1
            const okBtn = Array.from(document.querySelectorAll('button, input[type="button"], .ui-dialog-buttonpane button'))
                .find(b => isElementVisible(b) && !isHudElement(b) && /^ok$/i.test((b.innerText || b.value || '').trim()));
            if (okBtn) {
                await triggerNativeClick(okBtn, null, null);
                await abortableSleep(220);
                pIdx = (pIdx + 1) % piles.length;
                await simulateMouseDragToTarget(card.el, piles[pIdx].el);
                await abortableSleep(320);
            }
            summary.push(`${card.text} -> ${piles[pIdx].text}`);
        }

        touchedElements.add(block.element);
        if (!abortRequested && summary.length > 0) {
            recordSessionAnswer(block.prompt || fullPrompt, summary.slice(0, 4).join(' | '));
            updateHUD(`Sorted ${summary.length} cards`, 'active', 2400);
        }
    }

    async function solveRankSort(block, fullPrompt) {
        if (abortRequested) return;
        const alreadyDropped = block.cards.filter(c => c.classList.contains('sq-ranksort-card-dropped')).length;
        const needed = Math.max(0, block.requiredRanks - alreadyDropped);
        if (needed === 0) return;

        const available = block.cards
            .filter(c => !c.classList.contains('sq-ranksort-card-dropped'))
            .map(c => ({
                el: c,
                text: cleanOptionText(c.querySelector('.sq-ranksort-card-text')?.innerText || c.innerText)
            }))
            .filter(item => item.text.length > 0);
        if (available.length === 0) return;

        const rankDesc = block.bucketLabels?.length
            ? `Ranks to fill (in order): ${block.bucketLabels.slice(alreadyDropped, alreadyDropped + needed).join(' -> ')}`
            : `Pick ${needed} items in rank order (most important first).`;
        const opts = available.map((it, i) => `[${i}] ${it.text}`).join('\n');
        const userContent = `${fullPrompt}\n${rankDesc}\n\nAvailable Items:\n${opts}`;
        const systemInstruction = `${buildConsistencySystemPrefix()}You are a consistent adult survey participant ranking items.
RULES:
1. Pick exactly ${Math.min(needed, available.length)} distinct 0-based indices in rank order (highest rank first).
2. Stay consistent with your persona and prior answers.
3. Output strictly JSON with NO extra keys: {"ranked": [<idx1>, <idx2>, ...]}`;

        updateHUD(`Ranking top ${needed}...`, 'working');
        let picks = [];
        try {
            const res = await callGeminiJSON(userContent, systemInstruction, 120);
            const arr = Array.isArray(res?.ranked) ? res.ranked : (Array.isArray(res) ? res : []);
            const seen = new Set();
            for (const v of arr) {
                const idx = parseInt(v, 10);
                if (!isNaN(idx) && idx >= 0 && idx < available.length && !seen.has(idx)) {
                    seen.add(idx);
                    picks.push(idx);
                    if (picks.length >= needed) break;
                }
            }
        } catch (err) {
            if (abortRequested) return;
            console.warn('[Gemini Typer] RankSort fallback:', err.message);
        }

        // Fill any missing slots deterministically so validation never blocks
        for (let i = 0; picks.length < Math.min(needed, available.length) && i < available.length; i++) {
            if (!picks.includes(i)) picks.push(i);
        }

        const chosenTexts = [];
        for (const idx of picks) {
            if (abortRequested) return;
            const item = available[idx];
            if (!item) continue;
            chosenTexts.push(item.text);
            await triggerNativeClick(item.el);
            await abortableSleep(pickRangeDelay(SPD.betweenClicks));
        }

        if (!abortRequested && chosenTexts.length > 0) {
            recordSessionAnswer(block.prompt || fullPrompt, chosenTexts.join(' > '));
            updateHUD(`Ranked ${chosenTexts.length} items`, 'active', 2500);
        }
    }

    async function solveCardRating(block, fullPrompt) {
        if (abortRequested) return;
        const cardItems = block.cards.map((c, i) => ({
            el: c,
            ordinal: i,
            text: cleanOptionText(c.querySelector('.sq-cardrating-content')?.innerText || c.innerText)
        }));
        const buttonItems = block.buttons.map((b, i) => ({
            el: b,
            index: i,
            text: cleanOptionText(b.querySelector('.sq-cardrating-content')?.innerText || b.innerText)
        }));
        if (cardItems.length === 0 || buttonItems.length < 2) return;

        const optsText = buttonItems.map((b, i) => `[${i}] "${b.text}"`).join(', ');
        const cardsText = cardItems.map((c, i) => `Card ${i + 1}: "${c.text}"`).join('\n');
        const userContent = `Question: ${fullPrompt}\n\nRating Choices: ${optsText}\n\nCards to rate:\n${cardsText}`;
        const systemInstruction = `${buildConsistencySystemPrefix()}You are an authentic adult survey participant rating ${cardItems.length} items.
RULES:
1. Stay consistent with your persona and prior answers; vary ratings realistically across items where appropriate.
2. Pick one 0-based choice index [0..${buttonItems.length - 1}] for each card in order.
3. Output strictly JSON: {"selections": [<idx0>, <idx1>, ...]}`;

        updateHUD(`Rating ${cardItems.length} cards...`, 'working');
        let picks = [];
        try {
            const res = await callGeminiJSON(userContent, systemInstruction, Math.max(100, cardItems.length * 16 + 40));
            const raw = Array.isArray(res?.selections) ? res.selections : (Array.isArray(res) ? res : []);
            picks = raw.map(v => parseInt(v, 10));
        } catch (err) {
            if (abortRequested) return;
            console.warn('[Gemini Typer] CardRating fallback:', err.message);
        }

        const midIdx = Math.min(buttonItems.length - 1, Math.floor(buttonItems.length / 2));
        const chosenSummary = [];
        for (let step = 0; step < cardItems.length; step++) {
            if (abortRequested) return;
            if (block.element.getAttribute('data-atend') === 'true') break;

            // Determine active card ordinal (position="0" or active progress bar)
            let activeIdx = cardItems.findIndex(c => c.el.getAttribute('data-position') === '0');
            if (activeIdx === -1) {
                const bars = Array.from(block.element.querySelectorAll('ul.sq-cardrating-progress > li.sq-cardrating-bar'));
                const barIdx = bars.findIndex(bar => bar.getAttribute('data-active') === 'true');
                activeIdx = barIdx !== -1 ? barIdx : step;
            }
            const pickIdx = (!isNaN(picks[activeIdx]) && picks[activeIdx] >= 0 && picks[activeIdx] < buttonItems.length)
                ? picks[activeIdx]
                : midIdx;
            const targetBtn = buttonItems[pickIdx].el;

            // Wait briefly for Knockout carousel animation to mark buttons clickable again
            const waitStart = Date.now();
            while (!abortRequested && (Date.now() - waitStart) < 1500) {
                if (targetBtn.getAttribute('data-clickable') === 'true' && targetBtn.getAttribute('data-disabled') !== 'true') break;
                await abortableSleep(80);
            }
            if (abortRequested) return;

            chosenSummary.push(`${cardItems[activeIdx]?.text || `Card ${activeIdx + 1}`}: ${buttonItems[pickIdx].text}`);
            await triggerNativeClick(targetBtn, null, null);
            await abortableSleep(randomBetween(420, 620));
        }

        if (!abortRequested && chosenSummary.length > 0) {
            recordSessionAnswer(block.prompt || fullPrompt, chosenSummary.slice(0, 4).join(' | '));
            updateHUD(`Rated ${chosenSummary.length} cards`, 'active', 2500);
        }
    }

    async function solveSliderPoints(block, fullPrompt) {
        if (abortRequested) return;
        const rows = block.rows || [];
        if (rows.length === 0) return;

        const scaleChoices = rows[0].choices || [];
        const optsText = scaleChoices.map((c, i) => `[${i}] "${c.text}"`).join(', ');
        const rowsText = rows.map((r, i) => `Row ${i + 1}: "${r.label}"`).join('\n');
        const userContent = `Question: ${fullPrompt}\n\nScale Choices: ${optsText}\n\nItems to rate:\n${rowsText}`;
        const systemInstruction = `${buildConsistencySystemPrefix()}You are an authentic adult survey participant rating ${rows.length} items on a scale.
RULES:
1. Stay consistent with your persona and prior answers; vary ratings realistically across items where appropriate.
2. Pick one 0-based choice index [0..${scaleChoices.length - 1}] for each item in order.
3. Output strictly JSON: {"selections": [<idx0>, <idx1>, ...]}`;

        updateHUD(`Sliding ${rows.length} rating${rows.length > 1 ? 's' : ''}...`, 'working');
        let picks = [];
        try {
            const res = await callGeminiJSON(userContent, systemInstruction, Math.max(80, rows.length * 16 + 40));
            const raw = Array.isArray(res?.selections) ? res.selections : (Array.isArray(res) ? res : []);
            picks = raw.map(v => parseInt(v, 10));
        } catch (err) {
            if (abortRequested) return;
            console.warn('[Gemini Typer] SliderPoints fallback:', err.message);
        }

        const chosenSummary = [];
        for (let i = 0; i < rows.length; i++) {
            if (abortRequested) return;
            const row = rows[i];
            const choices = row.choices || [];
            if (choices.length < 2) continue;

            const midIdx = Math.min(choices.length - 1, Math.floor(choices.length / 2));
            const pickIdx = (!isNaN(picks[i]) && picks[i] >= 0 && picks[i] < choices.length) ? picks[i] : midIdx;
            const chosen = choices[pickIdx];

            try { row.sliderEl.scrollIntoView({ behavior: 'auto', block: 'center' }); } catch (e) {}
            await abortableSleep(60);
            if (abortRequested) return;

            const rect = row.sliderEl.getBoundingClientRect();
            const frac = choices.length > 1 ? (pickIdx / (choices.length - 1)) : 0.5;
            const targetX = rect.left + Math.max(2, Math.min(rect.width - 2, rect.width * frac));
            const targetY = rect.top + rect.height / 2;
            const view = row.sliderEl.ownerDocument?.defaultView || window;

            const firePtr = (el, type, x, y, buttons) => {
                try {
                    el.dispatchEvent(new MouseEvent(type, {
                        view,
                        bubbles: true,
                        cancelable: true,
                        clientX: x,
                        clientY: y,
                        screenX: x,
                        screenY: y,
                        button: 0,
                        buttons
                    }));
                } catch (e) {}
            };

            // Primary: click directly on the jQuery UI slider track at the target choice position
            firePtr(row.sliderEl, 'mouseover', targetX, targetY, 0);
            firePtr(row.sliderEl, 'mousedown', targetX, targetY, 1);
            await abortableSleep(45);
            firePtr(document, 'mousemove', targetX, targetY, 1);
            await abortableSleep(35);
            firePtr(row.sliderEl, 'mouseup', targetX, targetY, 0);
            firePtr(document, 'mouseup', targetX, targetY, 0);
            firePtr(row.sliderEl, 'click', targetX, targetY, 0);
            await abortableSleep(120);
            if (abortRequested) return;

            // Secondary: if still Off Scale or select not updated, click the matching legend/circle item
            const isSet = () => {
                const v = String(row.selectEl?.value ?? '').trim();
                return v !== '' && v !== '-1' && !(row.sliderEl.classList.contains('Off') && row.sliderEl.classList.contains('Scale'));
            };
            if (!isSet() && row.legendItems?.[pickIdx]) {
                await triggerNativeClick(row.legendItems[pickIdx], null, null);
                await abortableSleep(120);
            }
            if (!isSet() && row.circleItems?.[pickIdx]) {
                await triggerNativeClick(row.circleItems[pickIdx], null, null);
                await abortableSleep(120);
            }

            // Tertiary: jQuery UI slider API fallback + backing <select> sync
            if (!isSet()) {
                try {
                    const pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
                    const jq = pageWin.jQuery || pageWin.$;
                    if (jq && jq(row.sliderEl).data('ui-slider')) {
                        const minV = Number(jq(row.sliderEl).slider('option', 'min') ?? 0);
                        const stepV = Number(jq(row.sliderEl).slider('option', 'step') ?? 1) || 1;
                        jq(row.sliderEl).slider('value', minV + pickIdx * stepV);
                    }
                } catch (e) {}
                row.sliderEl.classList.remove('Off', 'Scale');
                await applySelectChoice(row.selectEl, chosen);
            }

            touchedElements.add(row.sliderEl);
            chosenSummary.push(`${row.label}: ${chosen.text}`);
            await abortableSleep(pickRangeDelay(SPD.betweenClicks));
        }

        if (!abortRequested && chosenSummary.length > 0) {
            recordSessionAnswer(block.prompt || fullPrompt, chosenSummary.slice(0, 4).join(' | '));
            updateHUD(`Rated ${chosenSummary.length} slider${chosenSummary.length > 1 ? 's' : ''}`, 'active', 2400);
        }
    }

    async function solveSingleBlock(block, sharedConcept = '', rawSelection = '', roots = null) {
        if (abortRequested) return;
        const cleanShared = sharedConcept && !(block.prompt || '').includes(sharedConcept) ? sharedConcept : '';
        const errProbe = block.choices?.[0]?.input || block.element;
        const validationErr = errProbe ? getFieldValidationErrorText(errProbe) : '';
        if (validationErr && block.element) {
            validationRetryCounts.set(block.element, (validationRetryCounts.get(block.element) || 0) + 1);
        }
        const fullPrompt = [
            cleanShared,
            block.prompt || rawSelection || 'Answer the prompt.',
            validationErr ? `Validation Error to Fix: ${validationErr}` : ''
        ]
            .filter(Boolean)
            .join('\n\n');

        if (detectBlankTrap(fullPrompt)) {
            block.skippedBlankTrap = true;
            updateHUD('Skipped blank-trap check', 'active', 2200);
            return;
        }

        if (block.type === 'matrix_grid') {
            await solveMatrixGrid(block, fullPrompt);
        } else if (block.type === 'isd_card_sort') {
            await solveIsdCardSort(block, fullPrompt);
        } else if (block.type === 'rank_sort') {
            await solveRankSort(block, fullPrompt);
        } else if (block.type === 'card_rating') {
            await solveCardRating(block, fullPrompt);
        } else if (block.type === 'sliderpoints') {
            await solveSliderPoints(block, fullPrompt);
        } else if (block.type === 'number_grid') {
            await solveNumberGrid(block, fullPrompt);
        } else if (block.type === 'text_list') {
            await solveTextList(block, fullPrompt);
        } else if (block.type === 'open_list') {
            await solveOpenList(block, fullPrompt);
        } else if (block.type === 'single_checkbox') {
            if (!block.element.checked) {
                await triggerNativeClick(block.target, block.element, block.label, true);
                recordSessionAnswer(block.prompt || 'Confirmation', 'Checked');
                updateHUD('Confirmed agreement', 'active', 2200);
            }
        } else if (block.type === 'choices') {
            const trapIdx = detectTrapDirective(fullPrompt, block.choices);
            if (trapIdx !== -1) {
                if (abortRequested) return;
                await triggerNativeClick(block.choices[trapIdx].target, block.choices[trapIdx].input, block.choices[trapIdx].label);
                stampCustomChoiceSelected(block.choices[trapIdx], block.prompt);
                recordSessionAnswer(block.prompt || fullPrompt, block.choices[trapIdx].text);
                await handleSpecifyInputForChoice(block.choices[trapIdx], fullPrompt);
                updateHUD(`Selected: ${block.choices[trapIdx].text.slice(0, 28)}...`, 'active', 2500);
                return;
            }
            await executeMultipleChoice(fullPrompt, block.choices, block.prompt, block.element);
        } else if (block.type === 'location_select') {
            await solveLocationSelect(block, fullPrompt);
        } else if (block.type === 'select') {
            await executeSelectDropdown(block.element, fullPrompt);
        } else if (block.type === 'async_search') {
            await executeAsyncSearchAnswer(block, fullPrompt);
        } else if (block.type === 'custom_dropdown') {
            await executeCustomDropdown(block.element, fullPrompt, roots);
        } else if (block.type === 'range') {
            await executeRangeSlider(block.element, fullPrompt);
        } else if (block.type === 'text') {
            await executeTextTyping(block.element, fullPrompt);
        }
    }

    const US_STATE_ABBR_TO_NAME = {
        AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California',
        CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida',
        GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana',
        IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine',
        MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi',
        MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire',
        NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota',
        OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island',
        SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
        VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming'
    };

    function normGeoToken(str) {
        return String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    }

    function parseProfileLocationHints() {
        const p = getSavedPersonaProfile();
        const out = { country: '', state: '', stateAbbr: '', county: '', city: '', zip: '' };
        const rawZip = String(p.zip || '').trim();
        const zipM = rawZip.match(/\b(\d{5})\b/);
        if (zipM) {
            out.zip = zipM[1];
            out.country = 'United States';
        }
        const rawLoc = String(p.location || '').trim();
        if (rawLoc) {
            const parts = rawLoc.split(',').map(s => s.trim()).filter(Boolean);
            if (parts.length >= 2) {
                out.city = parts[0];
                const stToken = parts[1].replace(/\d+/g, '').trim();
                const upper = stToken.toUpperCase();
                if (US_STATE_ABBR_TO_NAME[upper]) {
                    out.stateAbbr = upper;
                    out.state = US_STATE_ABBR_TO_NAME[upper];
                    out.country = 'United States';
                } else {
                    const matchedEntry = Object.entries(US_STATE_ABBR_TO_NAME)
                        .find(([, name]) => normGeoToken(name) === normGeoToken(stToken));
                    if (matchedEntry) {
                        out.stateAbbr = matchedEntry[0];
                        out.state = matchedEntry[1];
                        out.country = 'United States';
                    } else {
                        out.state = stToken;
                    }
                }
            } else if (parts.length === 1) {
                const upper = parts[0].toUpperCase();
                if (US_STATE_ABBR_TO_NAME[upper]) {
                    out.stateAbbr = upper;
                    out.state = US_STATE_ABBR_TO_NAME[upper];
                    out.country = 'United States';
                } else {
                    out.city = parts[0];
                }
            }
        }
        return out;
    }

    function matchChoiceByTargetValue(choices, rawTarget, selectEl = null) {
        if (!choices || choices.length === 0 || !rawTarget) return null;
        const target = String(rawTarget).trim();
        if (!target) return null;
        const targetLower = target.toLowerCase();
        const targetNorm = normGeoToken(target);

        const candidates = [targetLower];
        const upper = target.toUpperCase();
        if (US_STATE_ABBR_TO_NAME[upper]) candidates.push(US_STATE_ABBR_TO_NAME[upper].toLowerCase());
        const abbrEntry = Object.entries(US_STATE_ABBR_TO_NAME).find(([, n]) => normGeoToken(n) === targetNorm);
        if (abbrEntry) candidates.push(abbrEntry[0].toLowerCase());
        if (/^(us|usa|united states|united states of america)$/i.test(target)) {
            candidates.push('united states', 'usa', 'us');
        }
        const candNorms = Array.from(new Set(candidates.map(normGeoToken).filter(Boolean)));

        // 1. Exact text / value / data-country2 match
        for (const c of choices) {
            const optEl = selectEl?.options?.[c.index];
            const c2 = (optEl?.getAttribute('data-country2') || '').toLowerCase();
            if (candidates.includes(c.text.toLowerCase()) || candidates.includes(String(c.value || '').toLowerCase()) || (c2 && candidates.includes(c2))) {
                return c;
            }
        }
        // 2. Normalized alphanumeric match (handles "DuPage" <-> "Du Page", "St. Clair" <-> "St Clair", "McHenry" <-> "Mchenry")
        for (const c of choices) {
            const tn = normGeoToken(c.text);
            const vn = normGeoToken(c.value);
            if (candNorms.includes(tn) || candNorms.includes(vn)) {
                return c;
            }
        }
        // 3. Prefix / contains match (e.g. "Cook County" <-> "Cook")
        const strippedCounty = targetNorm.replace(/county$/, '');
        for (const c of choices) {
            const tn = normGeoToken(c.text).replace(/county$/, '');
            if (tn && strippedCounty && (tn === strippedCounty || (strippedCounty.length >= 4 && (tn.startsWith(strippedCounty) || strippedCounty.startsWith(tn))))) {
                return c;
            }
        }
        return null;
    }

    function detectLocationSelectRole(sel) {
        const sig = `${sel.className || ''} ${sel.id || ''} ${sel.name || ''} ${sel.closest('label, p')?.querySelector('span')?.textContent || ''} ${sel.options?.[0]?.text || ''}`;
        if (/country/i.test(sig)) return 'country';
        if (/state|province|region/i.test(sig)) return 'state';
        if (/county/i.test(sig)) return 'county';
        if (/city|town/i.test(sig)) return 'city';
        if (/zip|postal/i.test(sig)) return 'zip';
        return 'other';
    }

    async function waitForLocationSelectReady(sel, maxWaitMs = 1800) {
        const start = Date.now();
        while (!abortRequested && (Date.now() - start) < maxWaitMs) {
            const loader = sel.parentElement?.querySelector('.geoloader, [class*="loader" i], [class*="spinner" i]');
            const loaderVisible = Boolean(loader && isElementVisible(loader));
            const validCount = getValidSelectChoices(sel).length;
            if (!loaderVisible && validCount > 0) return true;
            await abortableSleep(110);
        }
        return getValidSelectChoices(sel).length > 0;
    }

    async function solveLocationSelect(block, fullPrompt) {
        try {
            updateHUD('Filling location...', 'working');
            const hints = parseProfileLocationHints();
            const rolesPresent = new Set(
                Array.from(block.container.querySelectorAll('select')).map(detectLocationSelectRole)
            );
            const needsAiLookup = !hints.country || !hints.state || !hints.city || !hints.zip || (rolesPresent.has('county') && !hints.county);

            if (needsAiLookup) {
                const knownLine = Object.entries(hints).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(', ');
                const userContent = `Question: ${fullPrompt}
Known profile location: ${knownLine || 'none'}
Return one consistent US location with country, state, county (without the word County), city, and 5-digit zip.`;
                const systemInstruction = `${buildConsistencySystemPrefix()}Output strictly JSON with NO extra keys: {"country":"United States","state":"Illinois","county":"Cook","city":"Chicago","zip":"60611"}. Match the persona location/ZIP exactly if provided.`;
                try {
                    const res = await callGeminiJSON(userContent, systemInstruction, 80);
                    if (abortRequested) return;
                    if (res && typeof res === 'object') {
                        if (!hints.country && res.country) hints.country = String(res.country).trim();
                        if (!hints.state && res.state) hints.state = String(res.state).trim();
                        if (!hints.county && res.county) hints.county = String(res.county).replace(/\s+county$/i, '').trim();
                        if (!hints.city && res.city) hints.city = String(res.city).trim();
                        if (!hints.zip && res.zip) hints.zip = String(res.zip).trim();
                    }
                } catch (err) {
                    if (abortRequested) return;
                    console.warn('[Gemini Typer] LocationSelect lookup fallback:', err.message);
                }
            }

            if (!hints.country) hints.country = 'United States';
            const roleOrder = ['country', 'state', 'county', 'city', 'zip', 'other'];
            const orderedSelects = Array.from(block.container.querySelectorAll('select'))
                .filter(s => !s.disabled)
                .sort((a, b) => roleOrder.indexOf(detectLocationSelectRole(a)) - roleOrder.indexOf(detectLocationSelectRole(b)));

            const chosenSummary = [];
            for (const sel of orderedSelects) {
                if (abortRequested) return;
                if (!isSelectOrProxyVisible(sel)) continue;
                await waitForLocationSelectReady(sel, 1800);
                if (abortRequested) return;

                const choices = getValidSelectChoices(sel);
                if (choices.length === 0) continue;
                const role = detectLocationSelectRole(sel);
                const alreadySelected = sel.selectedIndex > 0 && sel.value !== '' && !/^(select|choose|--)/i.test(sel.options[sel.selectedIndex]?.text || '');
                const desired = hints[role] || '';
                const matched = desired ? matchChoiceByTargetValue(choices, desired, sel) : null;

                if (alreadySelected) {
                    const curText = (sel.options[sel.selectedIndex]?.text || '').trim();
                    if (!matched || matched.index === sel.selectedIndex) {
                        chosenSummary.push(curText);
                        continue;
                    }
                }

                const pick = matched || choices[0];
                await applySelectChoice(sel, pick);
                chosenSummary.push(pick.text);
                await abortableSleep(randomBetween(120, 210));
            }

            if (!abortRequested && chosenSummary.length > 0) {
                recordSessionAnswer(block.prompt || fullPrompt, chosenSummary.join(', '));
                updateHUD(`Location: ${chosenSummary.slice(-2).join(', ').slice(0, 26)}`, 'active', 2400);
            }
        } catch (err) {
            if (abortRequested) return;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
        }
    }

    function tryQuickMatchSelectFromProfile(selectEl, promptText, choices) {
        if (!choices || choices.length === 0) return null;
        const p = getSavedPersonaProfile();
        const hints = parseProfileLocationHints();
        const sig = `${promptText || ''} ${selectEl?.id || ''} ${selectEl?.name || ''} ${selectEl?.className || ''} ${selectEl?.options?.[0]?.text || ''}`.toLowerCase();

        if (/\b(country|nation)\b/i.test(sig) && hints.country) {
            return matchChoiceByTargetValue(choices, hints.country, selectEl);
        }
        if (/\b(state|province)\b/i.test(sig) && hints.state) {
            return matchChoiceByTargetValue(choices, hints.state, selectEl);
        }
        if (/\b(city|town)\b/i.test(sig) && hints.city) {
            return matchChoiceByTargetValue(choices, hints.city, selectEl);
        }
        if (/\b(zip|postal)\b/i.test(sig) && hints.zip) {
            return matchChoiceByTargetValue(choices, hints.zip, selectEl);
        }
        const dob = parseDobParts(p.dob);
        if (dob) {
            const opt0 = (selectEl?.options?.[0]?.text || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (/^(?:select\s+)?(?:birth\s*)?year$/i.test(opt0) || /\b(birth\s*year|year\s*of\s*birth|year\s*born)\b/i.test(sig)) {
                return matchChoiceByTargetValue(choices, String(dob.year), selectEl);
            }
            if (/^(?:select\s+)?(?:birth\s*)?month$/i.test(opt0) || /\b(birth\s*month|month\s*of\s*birth|month\s*born)\b/i.test(sig)) {
                return matchChoiceByTargetValue(choices, MONTH_NAMES_FULL[dob.month - 1], selectEl) ||
                    matchChoiceByTargetValue(choices, String(dob.month), selectEl);
            }
            if (/^(?:select\s+)?(?:birth\s*)?day$/i.test(opt0) || /\b(birth\s*day|day\s*of\s*birth|day\s*born)\b/i.test(sig)) {
                return matchChoiceByTargetValue(choices, String(dob.day), selectEl);
            }
        }
        return null;
    }

    async function queryGeminiForLargeSelect(selectEl, promptText, choices) {
        const sample = choices.slice(0, 6).map(c => c.text).join(', ');
        const userContent = `Question: ${promptText}
Dropdown has ${choices.length} options (examples: ${sample}).
Return the exact best option text for your persona.`;
        const systemInstruction = `${buildConsistencySystemPrefix()}Output strictly JSON: {"value": "<exact option text>"}. No explanations.`;
        const res = await callGeminiJSON(userContent, systemInstruction, 45);
        const val = res && typeof res.value === 'string' ? res.value.trim() : '';
        return (val ? matchChoiceByTargetValue(choices, val, selectEl) : null) || choices[0];
    }

    function getValidSelectChoices(selectEl) {
        return Array.from(selectEl.options)
            .filter(opt => {
                const txt = opt.text.trim();
                const val = opt.value.trim();
                if (!val && !txt) return false;
                if (opt.disabled) return false;
                if (opt.index === 0 && /^(select|choose|please select|--|$)/i.test(txt)) return false;
                return true;
            })
            .map(opt => ({ text: opt.text.trim(), value: opt.value, index: opt.index }));
    }

    async function applySelectChoice(selectEl, chosen) {
        if (!selectEl || !chosen || abortRequested) return;
        if (selectEl.selectedIndex === chosen.index && selectEl.value === chosen.value) return;

        const bsContainer = getBootstrapSelectContainer(selectEl);
        if (bsContainer) {
            const toggleBtn = bsContainer.querySelector('button.dropdown-toggle, [data-toggle="dropdown"], [data-bs-toggle="dropdown"]');
            const menu = bsContainer.querySelector('.dropdown-menu.open, .dropdown-menu');
            const isOpen = bsContainer.classList.contains('open') || bsContainer.classList.contains('show') || menu?.classList.contains('show');
            if (!isOpen && toggleBtn) {
                await triggerNativeClick(toggleBtn, null, null);
                await abortableSleep(60);
                if (abortRequested) return;
            }

            const items = Array.from(bsContainer.querySelectorAll('ul.dropdown-menu.inner > li, .dropdown-menu li'));
            let targetLi = bsContainer.querySelector(`ul.dropdown-menu.inner > li[data-original-index="${chosen.index}"], .dropdown-menu li[data-original-index="${chosen.index}"]`);
            if (!targetLi) {
                const wantText = chosen.text.trim().toLowerCase();
                targetLi = items.find(li => ((li.querySelector('.text')?.textContent || li.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase()) === wantText) || null;
            }
            if (targetLi) {
                const clickTarget = targetLi.querySelector('a, button') || targetLi;
                await triggerNativeClick(clickTarget, null, null);
                await abortableSleep(50);
            }

            // Ensure underlying <select> and visual label stay synced even if selectpicker intercepted or skipped native events
            if (selectEl.selectedIndex !== chosen.index || selectEl.value !== chosen.value) {
                const descriptor = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value');
                if (descriptor && descriptor.set) {
                    descriptor.set.call(selectEl, chosen.value);
                } else {
                    selectEl.value = chosen.value;
                }
                selectEl.selectedIndex = chosen.index;
                if (selectEl.options[chosen.index]) {
                    selectEl.options[chosen.index].selected = true;
                }
                selectEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                selectEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                selectEl.dispatchEvent(new Event('blur', { bubbles: true }));
            }

            if (toggleBtn) {
                const filterOpt = toggleBtn.querySelector('.filter-option, .filter-option-inner-inner');
                if (filterOpt && filterOpt.textContent.trim() !== chosen.text.trim()) {
                    filterOpt.textContent = chosen.text;
                }
                toggleBtn.setAttribute('title', chosen.text);
                if (bsContainer.classList.contains('open') || bsContainer.classList.contains('show')) {
                    await triggerNativeClick(toggleBtn, null, null);
                }
            }
            return;
        }

        selectEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
        selectEl.focus();
        const descriptor = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value');
        if (descriptor && descriptor.set) {
            descriptor.set.call(selectEl, chosen.value);
        } else {
            selectEl.value = chosen.value;
        }
        selectEl.selectedIndex = chosen.index;
        if (selectEl.options[chosen.index]) {
            selectEl.options[chosen.index].selected = true;
        }
        selectEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        selectEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        selectEl.dispatchEvent(new Event('blur', { bubbles: true }));
    }

    async function solveChoiceAndSelectBatch(blocks, sharedConcept = '') {
        let solved = 0;
        const llmItems = [];

        for (const b of blocks) {
            if (abortRequested) return solved;
            const promptText = b.prompt || 'Select the best option.';
            if (detectBlankTrap(promptText)) {
                b.skippedBlankTrap = true;
                solved++;
                continue;
            }
            if (b.type === 'choices') {
                const trapIdx = detectTrapDirective(promptText, b.choices);
                if (trapIdx !== -1) {
                    await triggerNativeClick(b.choices[trapIdx].target, b.choices[trapIdx].input, b.choices[trapIdx].label);
                    stampCustomChoiceSelected(b.choices[trapIdx], b.prompt);
                    recordSessionAnswer(promptText, b.choices[trapIdx].text);
                    await abortableSleep(pickRangeDelay(SPD.betweenClicks));
                    await handleSpecifyInputForChoice(b.choices[trapIdx], promptText);
                    solved++;
                    continue;
                }
                const isMulti = /select all|all that apply|which of the following|any of the following|choose all/i.test(promptText) ||
                    (b.choices[0]?.input && b.choices[0].input.type === 'checkbox') ||
                    (b.choices[0]?.target && b.choices[0].target.getAttribute('role') === 'checkbox');
                llmItems.push({ block: b, prompt: promptText, choices: b.choices, isMulti });
            } else if (b.type === 'select') {
                const choices = getValidSelectChoices(b.element);
                if (choices.length === 0) continue;
                const trapIdx = detectTrapDirective(promptText, choices);
                if (trapIdx !== -1) {
                    await applySelectChoice(b.element, choices[trapIdx]);
                    recordSessionAnswer(promptText, choices[trapIdx].text);
                    await abortableSleep(pickRangeDelay(SPD.betweenClicks));
                    solved++;
                    continue;
                }
                const quickMatch = tryQuickMatchSelectFromProfile(b.element, promptText, choices);
                if (quickMatch) {
                    await applySelectChoice(b.element, quickMatch);
                    recordSessionAnswer(promptText, quickMatch.text);
                    await abortableSleep(pickRangeDelay(SPD.betweenClicks));
                    solved++;
                    continue;
                }
                if (choices.length > 80) {
                    try {
                        const largeMatch = await queryGeminiForLargeSelect(b.element, promptText, choices);
                        if (abortRequested) return solved;
                        await applySelectChoice(b.element, largeMatch);
                        recordSessionAnswer(promptText, largeMatch.text);
                        await abortableSleep(pickRangeDelay(SPD.betweenClicks));
                        solved++;
                    } catch (err) {
                        if (abortRequested) return solved;
                        lastSolveHadError = true;
                        updateHUD(`Error: ${err.message}`, 'error', 4500);
                    }
                    continue;
                }
                llmItems.push({ block: b, prompt: promptText, choices, isMulti: false });
            }
        }

        if (llmItems.length === 0 || abortRequested) return solved;

        try {
            updateHUD(`Batching ${llmItems.length} questions...`, 'working');
            const header = sharedConcept ? `Ctx: ${sharedConcept}\n` : '';
            const formatted = llmItems.map((item, qIdx) => {
                const mode = item.isMulti ? 'M' : 'S';
                const opts = item.choices.map((c, i) => `${i}:${c.text.slice(0, 75)}`).join(' | ');
                return `Q${qIdx}(${mode}): ${String(item.prompt || '').slice(0, 240)}\n${opts}`;
            }).join('\n');

            const userContent = `${header}${formatted}`;
            const systemInstruction = `${buildConsistencySystemPrefix()}Answer ${llmItems.length} survey Qs (S=1 idx, M=2-4 realistic mainstream idxs unless factual/capped). Obey trap/attention checks. Match persona/prior answers. SCREENER RULES: (1) On industry-exclusion Qs (do you/household work in market research, advertising, marketing, PR, media, journalism), ALWAYS pick "None of the above"/"No". (2) On non-trap qualifier Qs (primary shopper, household decision-maker, recent product/category user/buyer), lean toward qualifying answers ("Yes", primary/shared decision-maker, regular use) without contradicting persona/prior answers. Avoid Other/None when real brands/items exist. Vary rating scales mid-positive (not always 0). JSON only: {"answers":[[idx],...]}`;

            const maxTokens = Math.max(140, llmItems.length * 20 + 50);
            const res = await callGeminiJSON(userContent, systemInstruction, maxTokens);
            if (abortRequested) return solved;

            const answers = Array.isArray(res.answers) ? res.answers : Object.values(res);
            for (let i = 0; i < llmItems.length; i++) {
                if (abortRequested) return solved;
                const item = llmItems[i];
                const rawEntry = answers[i];
                const rawArr = Array.isArray(rawEntry) ? rawEntry : [rawEntry];
                let valid = rawArr.map(n => parseInt(n, 10)).filter(n => !isNaN(n) && n >= 0 && n < item.choices.length);

                if (valid.length === 0) {
                    // Clean per-block fallback if a single batch slot was missing
                    await solveSingleBlock(item.block, sharedConcept);
                    if (!lastSolveHadError) solved++;
                    continue;
                }

                if (!item.isMulti) valid = [valid[0]];
                else valid = sanitizeMultiSelectIndices(valid, item.choices, extractMaxSelectionCap(item.prompt));

                if (item.block.type === 'select') {
                    await applySelectChoice(item.block.element, item.choices[valid[0]]);
                    recordSessionAnswer(item.prompt, item.choices[valid[0]].text);
                    await abortableSleep(pickRangeDelay(SPD.betweenClicks));
                } else {
                    const chosenTexts = [];
                    for (const idx of valid) {
                        if (abortRequested) return solved;
                        const ch = item.choices[idx];
                        chosenTexts.push(ch.text);
                        await triggerNativeClick(ch.target, ch.input, ch.label);
                        stampCustomChoiceSelected(ch, item.block.prompt);
                        await abortableSleep(pickRangeDelay(SPD.betweenClicks));
                        await handleSpecifyInputForChoice(ch, item.prompt);
                    }
                    recordSessionAnswer(item.prompt, chosenTexts.join(', '));
                }
                solved++;
            }
            if (!abortRequested) {
                updateHUD(`Batch solved (${solved})`, 'active', 2200);
            }
            return solved;
        } catch (err) {
            if (abortRequested) return solved;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
            return solved;
        }
    }

    async function solveMatrixGrid(block, fullPrompt) {
        try {
            const isRowDone = (r) => {
                if (r.expandTarget && (isMarkedSelectedNode(r.expandTarget) || Boolean(r.expandTarget.querySelector?.('.selected-option')?.textContent?.trim()))) {
                    return true;
                }
                return r.choices.some(c => c.input ? c.input.checked : isChoiceMarkedSelected(c, r.rowHeader || block.prompt));
            };

            const clickRowChoice = async (row, chosen) => {
                if (!chosen || abortRequested) return;
                if (row.expandTarget) {
                    const needsExpand = !isElementVisible(chosen.target) ||
                        (row.panelEl && !row.panelEl.classList.contains('in') && !row.panelEl.classList.contains('show'));
                    if (needsExpand) {
                        await triggerNativeClick(row.expandTarget, null, null);
                        const waitStart = Date.now();
                        while (!abortRequested && (Date.now() - waitStart) < 700) {
                            await abortableSleep(90);
                            if (isElementVisible(chosen.target) && (!row.panelEl || !row.panelEl.classList.contains('collapsing'))) {
                                break;
                            }
                        }
                        if (abortRequested) return;
                        await abortableSleep(110);
                    }
                }
                await triggerNativeClick(chosen.target, chosen.input, chosen.label);
                stampCustomChoiceSelected(chosen, row.rowHeader || block.prompt);
                await abortableSleep(pickRangeDelay(SPD.betweenClicks));
            };

            const onePerCol = Boolean(block.onePerColumn);
            const usedCols = new Set();
            if (onePerCol) {
                for (const r of block.rows) {
                    const checkedIdx = r.choices.findIndex(c => c.input ? c.input.checked : isChoiceMarkedSelected(c, r.rowHeader || block.prompt));
                    if (checkedIdx !== -1) usedCols.add(checkedIdx);
                }
            }

            const pendingRows = block.rows.filter(r => !isRowDone(r));
            if (pendingRows.length === 0) return;

            const llmRows = [];
            for (const row of pendingRows) {
                const trapIdx = detectTrapDirective(row.rowHeader, row.choices);
                if (trapIdx !== -1) {
                    if (onePerCol) usedCols.add(trapIdx);
                    await clickRowChoice(row, row.choices[trapIdx]);
                } else {
                    llmRows.push(row);
                }
            }

            if (llmRows.length === 0 || abortRequested) {
                if (!abortRequested) updateHUD(`Grid solved (${pendingRows.length} rows)`, 'active', 2500);
                return;
            }

            updateHUD(onePerCol ? `Ranking ${llmRows.length} rows...` : `Solving ${llmRows.length}-row grid...`, 'working');
            const colList = block.columns.map((c, i) => `${i}:${c.slice(0, 45)}`).join(' | ');
            const rowList = llmRows.map((r, i) => `${i}:${r.rowHeader.slice(0, 120)}`).join('\n');

            const userContent = `Q: ${fullPrompt.slice(0, 300)}\nCols: ${colList}\nRows:\n${rowList}`;
            const uniqueRule = onePerCol
                ? `ONE-PER-COLUMN RANKING: assign a UNIQUE col idx to every row (no duplicate column indices allowed${usedCols.size ? `; already used: ${Array.from(usedCols).join(',')}` : ''}). `
                : 'Vary ratings naturally (no straight-lining). ';
            const systemInstruction = `${buildConsistencySystemPrefix()}Pick 1 col idx (0..${block.columns.length - 1}) per row (${llmRows.length} rows). Obey any row trap instructions. ${uniqueRule}JSON only: {"selections":[...]}`;

            const maxTokens = Math.max(120, llmRows.length * 8 + 40);
            const res = await callGeminiJSON(userContent, systemInstruction, maxTokens);
            if (abortRequested) return;

            let enforceUniqueCols = onePerCol;
            const selections = Array.isArray(res.selections) ? res.selections : Object.values(res);
            const clickedSoFar = [];
            for (let i = 0; i < llmRows.length; i++) {
                if (abortRequested) return;
                const row = llmRows[i];
                let colIdx = parseInt(selections[i], 10);
                if (isNaN(colIdx) || colIdx < 0 || colIdx >= row.choices.length) {
                    colIdx = enforceUniqueCols ? 0 : Math.min(row.choices.length - 1, Math.max(0, Math.floor(row.choices.length * 0.7)));
                }
                if (enforceUniqueCols) {
                    if (usedCols.has(colIdx)) {
                        const freeIdx = row.choices.findIndex((_, idx) => !usedCols.has(idx));
                        if (freeIdx !== -1) colIdx = freeIdx;
                    }
                    usedCols.add(colIdx);
                }
                const chosen = row.choices[colIdx];
                if (chosen) {
                    await clickRowChoice(row, chosen);
                    clickedSoFar.push({ row, colIdx });

                    // Runtime collision check: if the page's own JS unchecked an earlier row when we clicked this column,
                    // lock into unique-column mode immediately so we never loop.
                    if (!enforceUniqueCols && clickedSoFar.length >= 2) {
                        const bumped = clickedSoFar.slice(0, -1).filter(prev => !isRowDone(prev.row));
                        if (bumped.length > 0) {
                            enforceUniqueCols = true;
                            usedCols.clear();
                            for (const r of block.rows) {
                                const curIdx = r.choices.findIndex(c => c.input ? c.input.checked : isChoiceMarkedSelected(c, r.rowHeader || block.prompt));
                                if (curIdx !== -1) usedCols.add(curIdx);
                            }
                            for (const prev of bumped) {
                                if (abortRequested) return;
                                const freeIdx = prev.row.choices.findIndex((_, idx) => !usedCols.has(idx));
                                if (freeIdx !== -1) {
                                    usedCols.add(freeIdx);
                                    await clickRowChoice(prev.row, prev.row.choices[freeIdx]);
                                }
                            }
                        }
                    }
                }
            }
            if (!abortRequested) {
                updateHUD(`Grid solved (${pendingRows.length} rows)`, 'active', 2500);
            }
        } catch (err) {
            if (abortRequested) return;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
        }
    }

    function collectAsyncSearchResultChoices(inputEl, container, excludeInputs = []) {
        const excludeSet = new Set(excludeInputs || []);
        const scopes = [];
        if (container) scopes.push(container);
        const wrapper = inputEl?.closest('[data-test-id="ps-question-answers-wrapper"], .question-answers, .common-content-scrollable, form');
        if (wrapper && !scopes.includes(wrapper)) scopes.push(wrapper);

        const seenTargets = new Set();
        const choices = [];
        const noiseRx = /^(?:enter\s+text\s+to\s+search\s+answers?|no\s+(?:results?|answers?|matches?)\s*(?:found)?|searching\.?\.?\.?|loading\.?\.?\.?|type\s+to\s+search.*|search(?:\s+here)?\s*:?\.{0,3})$/i;

        const isExcludedOptOut = (el, inp = null) => {
            if (inp && (excludeSet.has(inp) || isNoAnswerOptOutToggle(inp))) return true;
            if (el) {
                if (el.closest('.response-content .q-response') && el.querySelector?.('.q-btn-excl')) return true;
                const inner = el.querySelector?.('input[type="checkbox"], input[type="radio"]');
                if (inner && (excludeSet.has(inner) || isNoAnswerOptOutToggle(inner))) return true;
            }
            return false;
        };

        const addChoice = (text, target, input = null, label = null) => {
            if (isExcludedOptOut(target, input)) return;
            const clean = cleanOptionText(text);
            if (!clean || clean.length > 220 || noiseRx.test(clean)) return;
            if (!target || seenTargets.has(target) || target.contains(inputEl) || inputEl.contains(target)) return;
            if (!isElementVisible(target) || isHudElement(target)) return;
            seenTargets.add(target);
            choices.push({ text: clean, target, input, label });
        };

        const roots = collectDocumentRoots();

        // 1. Explicit popup listbox / typeahead window (ngb-typeahead-window, mat-autocomplete, aria-controls/aria-owns, [role="listbox"])
        const popupIds = [inputEl?.getAttribute('aria-controls'), inputEl?.getAttribute('aria-owns')].filter(Boolean);
        for (const pid of popupIds) {
            const pop = document.getElementById(pid);
            if (!pop || !isElementVisible(pop)) continue;
            const opts = Array.from(pop.querySelectorAll('[role="option"], button.dropdown-item, li, a.dropdown-item'))
                .filter(el => isElementVisible(el) && !isHudElement(el) && el.getAttribute('aria-disabled') !== 'true');
            for (const el of opts) addChoice(el.innerText || el.getAttribute('aria-label') || '', el);
            if (choices.length > 0) return choices;
        }

        const typeaheadOpts = queryAllInRoots(
            roots,
            'ngb-typeahead-window [role="option"], ngb-typeahead-window button.dropdown-item, [role="listbox"] [role="option"], mat-option, [role="option"]'
        ).filter(el => el !== inputEl && !el.contains(inputEl) && isElementVisible(el) && !isHudElement(el) && el.getAttribute('aria-disabled') !== 'true');
        for (const el of typeaheadOpts) {
            addChoice(el.innerText || el.getAttribute('aria-label') || '', el, el.querySelector('input[type="radio"], input[type="checkbox"]'), el.tagName === 'LABEL' ? el : el.querySelector('label'));
        }
        if (choices.length > 0) return choices;

        // 2. Native radio/checkbox results rendered dynamically inside the search container (excluding static opt-out checkboxes)
        for (const sc of scopes) {
            const nativeInputs = Array.from(sc.querySelectorAll('input[type="radio"], input[type="checkbox"]'))
                .filter(i => i !== inputEl && !excludeSet.has(i) && !isNoAnswerOptOutToggle(i) && isElementVisible(i) && !isHudElement(i));
            for (const inp of nativeInputs) {
                const lbl = findLabelForInput(inp);
                const txt = getLabelForInput(inp, lbl) || inp.value || '';
                const target = lbl || inp.closest('label, li, [class*="answer" i], [class*="option" i], [class*="item" i]') || inp;
                addChoice(txt, target, inp, lbl);
            }
            if (choices.length > 0) return choices;
        }

        // 3. Clickable list items / Prime answer rows rendered dynamically inside the async-answer container
        for (const sc of scopes) {
            const items = Array.from(sc.querySelectorAll('label, li, button, [role="button"], [class*="answer-item" i], [class*="option" i], [class*="list-item" i], [class*="result" i], .p-radio, .p-checkbox, div'))
                .filter(el => {
                    if (el === sc || el === inputEl || el.contains(inputEl) || inputEl.contains(el)) return false;
                    if (!isElementVisible(el) || isHudElement(el) || isExcludedOptOut(el)) return false;
                    if (el.closest('header, nav, footer, .accordion-header, .response-content, [data-test-id="ps-qualification-next-button"], [data-test-id="ps-skip-question-button"], [data-test-id="ps-common-actions-button"]')) return false;
                    if (el.querySelector('input[type="text"], input[type="search"]')) return false;
                    const r = el.getBoundingClientRect();
                    if (r.height < 22 || r.height > 120 || r.width < 40) return false;
                    const st = window.getComputedStyle(el);
                    const isClickable = st.cursor === 'pointer' || el.tagName === 'LABEL' || el.tagName === 'LI' || el.tagName === 'BUTTON' || el.getAttribute('role') === 'button' || el.getAttribute('tabindex') === '0';
                    return isClickable && el.children.length <= 6;
                });
            const leafItems = items.filter(el => !items.some(other => other !== el && el.contains(other)));
            for (const el of leafItems) {
                addChoice(el.innerText || el.getAttribute('aria-label') || '', el);
            }
            if (choices.length > 0) return choices;
        }

        return choices;
    }

    async function executeAsyncSearchAnswer(block, fullPrompt) {
        const inputEl = block.element;
        const container = block.container;
        const optOuts = block.optOutCheckboxes || [];
        if (!inputEl || abortRequested) return;

        try {
            updateHUD('Searching answer...', 'working');
            const userContent = `Survey Prompt:
${fullPrompt}

This question uses an async search/typeahead box where you must type a short keyword (at least 2 characters) to load matching answer choices, then click one.`;
            const systemInstruction = `${buildConsistencySystemPrefix()}Generate 3 short search keywords (1-2 words each, ordered from most specific realistic match to broadest common US brand/term) to type into a survey autocomplete/search-to-select box.
Example for pharmacy: {"queries": ["Walgreens", "CVS", "Walmart"]}
Example for job/occupation: {"queries": ["software", "engineer", "manager"]}
Example for car brand: {"queries": ["Toyota", "Honda", "Ford"]}
Output strictly JSON: {"queries": ["q1", "q2", "q3"]}`;

            let queries = [];
            try {
                const res = await callGeminiJSON(userContent, systemInstruction, 80);
                if (abortRequested) return;
                const raw = Array.isArray(res?.queries) ? res.queries : Object.values(res || {});
                queries = raw.map(q => String(q || '').replace(/["']/g, '').trim()).filter(q => q.length >= 2 && q.length <= 40);
            } catch (err) {
                if (abortRequested) return;
                console.warn('[Gemini Typer] Async search query generation fallback:', err.message);
            }

            if (queries.length === 0) {
                const profile = getSavedPersonaProfile();
                const hints = parseProfileLocationHints();
                const fallbackPool = [hints.city, hints.state, profile.job?.split(/\s+/)[0], 'other', 'none'].filter(Boolean);
                queries = fallbackPool.slice(0, 3);
            }

            for (let qIdx = 0; qIdx < Math.min(3, queries.length); qIdx++) {
                if (abortRequested) return;
                const query = queries[qIdx];
                updateHUD(`Searching "${query.slice(0, 18)}"...`, 'working');

                clearTargetContent(inputEl);
                // Keep focus on the input so autocomplete/typeahead popups (e.g. ngb-typeahead-window) stay open!
                await simulateTyping(inputEl, query, { maxChars: 40, keepFocus: true });
                if (abortRequested) return;

                // Poll for async results to render (handles debounce + network fetch)
                let choices = [];
                const waitStart = Date.now();
                while (!abortRequested && (Date.now() - waitStart) < 2800) {
                    await abortableSleep(180);
                    if (abortRequested) return;
                    choices = collectAsyncSearchResultChoices(inputEl, container, optOuts);
                    if (choices.length > 0) {
                        await abortableSleep(220);
                        if (abortRequested) return;
                        choices = collectAsyncSearchResultChoices(inputEl, container, optOuts);
                        break;
                    }
                }

                if (choices.length > 0) {
                    let chosen = choices[0];
                    if (choices.length >= 2) {
                        const selectedIndices = await queryGeminiForChoice(fullPrompt, choices.slice(0, 25));
                        if (abortRequested) return;
                        if (selectedIndices && selectedIndices.length > 0 && choices[selectedIndices[0]]) {
                            chosen = choices[selectedIndices[0]];
                        }
                    }
                    await triggerNativeClick(chosen.target, chosen.input, chosen.label);
                    try { inputEl.dispatchEvent(new Event('change', { bubbles: true, composed: true })); } catch (e) {}
                    try { if (document.activeElement === inputEl) inputEl.blur(); } catch (e) {}
                    touchedElements.add(inputEl);
                    recordSessionAnswer(block.prompt || fullPrompt, chosen.text);
                    updateHUD(`Selected: ${chosen.text.slice(0, 26)}`, 'active', 2500);
                    return;
                }
            }

            // Fallback: if no search results appeared and a companion opt-out checkbox exists (e.g. "Don't know"), select it cleanly
            if (optOuts.length > 0) {
                const fallbackCb = optOuts[0];
                const fallbackLbl = findLabelForInput(fallbackCb);
                await triggerNativeClick(fallbackLbl || fallbackCb, fallbackCb, fallbackLbl, true);
                touchedElements.add(inputEl);
                recordSessionAnswer(block.prompt || fullPrompt, cleanOptionText(fallbackLbl?.innerText || 'Opt-out'));
                updateHUD('Selected opt-out fallback', 'active', 2400);
                return;
            }

            // No async choices appeared after all attempts — mark touched so loop doesn't spin endlessly
            touchedElements.add(inputEl);
            updateHUD('No search results found', 'error', 2400);
        } catch (err) {
            if (abortRequested) return;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
        }
    }

    async function executeCustomDropdown(triggerEl, fullPrompt, cachedRoots = null) {
        try {
            updateHUD('Opening dropdown...', 'working');
            const isSurveyJsDropdown = Boolean(
                triggerEl.classList?.contains('sd-dropdown') ||
                triggerEl.closest?.('.sv-dropdown_select-wrapper, .sd-selectbase')
            );
            const sdWrapper = isSurveyJsDropdown ? triggerEl.closest('.sv-dropdown_select-wrapper, .sd-selectbase, .sd-question') : null;
            const innerFilterInput = triggerEl.querySelector?.('input.sd-dropdown__filter-string-input, input[role="combobox"]') || null;
            const chevronBtn = sdWrapper?.querySelector?.('.sd-dropdown_chevron-button') || null;

            const collectVisibleDropdownOptions = () => {
                const roots = collectDocumentRoots();
                const isValidOpt = (el) => {
                    if (!el || !isElementVisible(el) || isHudElement(el)) return false;
                    if (el.getAttribute('aria-disabled') === 'true' || el.classList?.contains('sv-list__item--disabled') || el.classList?.contains('sd-list__item--disabled')) return false;
                    if (el.closest?.('.sv-list__empty-container')) return false;
                    return true;
                };

                const controlledId = triggerEl.getAttribute('aria-controls') || innerFilterInput?.getAttribute('aria-controls') || '';
                const controlledList = controlledId ? document.getElementById(controlledId) : null;
                if (controlledList) {
                    const opts = Array.from(controlledList.querySelectorAll('[role="option"], .sv-list__item, .sd-list__item')).filter(isValidOpt);
                    if (opts.length > 0) return opts;
                }

                if (sdWrapper) {
                    const scopedPopupOpts = Array.from(sdWrapper.querySelectorAll('.sv-dropdown-popup [role="option"], .sv-dropdown-popup .sv-list__item, .sv-dropdown-popup .sd-list__item, .sv-list__container [role="option"], .sv-list__container .sv-list__item')).filter(isValidOpt);
                    if (scopedPopupOpts.length > 0) return scopedPopupOpts;
                }

                if (triggerEl.getAttribute('role') === 'listbox') {
                    return Array.from(triggerEl.querySelectorAll('[role="option"]')).filter(isValidOpt);
                }

                return queryAllInRoots(
                    roots,
                    '[role="option"], .sv-dropdown-popup .sv-list__item, .sv-dropdown-popup .sd-list__item, .select2-results__option, .choices__item--choice, [class*="menu-option" i], [class*="dropdown-item" i]'
                ).filter(isValidOpt);
            };

            const waitForDropdownOptions = async (maxMs = 750) => {
                const start = Date.now();
                let opts = collectVisibleDropdownOptions();
                while (opts.length === 0 && !abortRequested && (Date.now() - start) < maxMs) {
                    await abortableSleep(120);
                    if (abortRequested) return [];
                    opts = collectVisibleDropdownOptions();
                }
                return opts;
            };

            const isExpanded = () => triggerEl.getAttribute('aria-expanded') === 'true' || innerFilterInput?.getAttribute('aria-expanded') === 'true';

            if (!isExpanded()) {
                await triggerNativeClick(triggerEl, null, null);
                await abortableSleep(randomBetween(180, 260));
                if (abortRequested) return;
            }

            let visibleOptions = await waitForDropdownOptions(600);

            // SurveyJS fallback: click inner filter input, chevron button, or send ArrowDown if outer div click didn't open the popup
            if (visibleOptions.length === 0 && isSurveyJsDropdown && !abortRequested) {
                if (innerFilterInput && isElementVisible(innerFilterInput)) {
                    await triggerNativeClick(innerFilterInput, null, null);
                    visibleOptions = await waitForDropdownOptions(450);
                }
                if (visibleOptions.length === 0 && chevronBtn && isElementVisible(chevronBtn) && !abortRequested) {
                    await triggerNativeClick(chevronBtn, null, null);
                    visibleOptions = await waitForDropdownOptions(450);
                }
                if (visibleOptions.length === 0 && !abortRequested) {
                    const keyTarget = innerFilterInput || triggerEl;
                    try {
                        keyTarget.focus({ preventScroll: true });
                        keyTarget.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40, bubbles: true, cancelable: true }));
                        keyTarget.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40, bubbles: true, cancelable: true }));
                    } catch (e) {}
                    visibleOptions = await waitForDropdownOptions(450);
                }
            }

            if (visibleOptions.length === 0) {
                if (triggerEl.tagName === 'INPUT' && !triggerEl.readOnly && !triggerEl.disabled) {
                    await executeTextTyping(triggerEl, fullPrompt);
                    touchedElements.add(triggerEl);
                    return;
                }
                if (!isSurveyJsDropdown) {
                    touchedElements.add(triggerEl);
                }
                updateHUD('No dropdown options found', 'error', 2200);
                return;
            }

            const choices = visibleOptions.map(el => {
                const bodyEl = el.querySelector?.('.sv-list__item-body, .sd-list__item-body');
                return {
                    text: cleanOptionText(el.innerText || el.getAttribute('aria-label') || ''),
                    target: (bodyEl && isElementVisible(bodyEl)) ? bodyEl : el,
                    itemEl: el
                };
            }).filter(c => c.text.length > 0 && !/^(select|choose|please select|--|no data to display)$/i.test(c.text));

            if (choices.length === 0) {
                if (!isSurveyJsDropdown) touchedElements.add(triggerEl);
                return;
            }

            const selectedIndices = await queryGeminiForChoice(fullPrompt, choices);
            if (abortRequested) return;

            const chosen = choices[selectedIndices[0]] || choices[0];
            await triggerNativeClick(chosen.target, null, null);
            await abortableSleep(150);
            if (abortRequested) return;

            if (isSurveyJsDropdown && triggerEl.classList?.contains('sd-dropdown--empty') && chosen.itemEl && chosen.itemEl !== chosen.target && isElementVisible(chosen.itemEl)) {
                await triggerNativeClick(chosen.itemEl, null, null);
                await abortableSleep(150);
                if (abortRequested) return;
            }

            if (!isSurveyJsDropdown || !triggerEl.classList?.contains('sd-dropdown--empty')) {
                touchedElements.add(triggerEl);
                recordSessionAnswer(fullPrompt, chosen.text);
                updateHUD(`Selected: ${chosen.text.slice(0, 26)}`, 'active', 2500);
            }
        } catch (err) {
            if (abortRequested) return;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
        }
    }

    async function handleSpecifyInputForChoice(choice, fullPrompt) {
        if (abortRequested || !choice || (!choice.otherTextInput && !/\b(other|specify|enter answer)\b/i.test(choice.text))) return;
        const specAttrId = choice.input?.getAttribute('data-specify');
        const container = (choice.target || choice.input)?.closest('.cf-radio-answer, .cf-checkbox-answer, .cm-response-container, tr, li, [class*="choice" i], [class*="option" i], div');
        if (!choice.otherTextInput && !container && !specAttrId) return;

        const findBox = () => {
            if (choice.otherTextInput && choice.otherTextInput.isConnected) return choice.otherTextInput;
            if (specAttrId) {
                const byId = document.getElementById(specAttrId);
                if (byId) return byId;
            }
            return container ? container.querySelector('input[type="text"], input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea') : null;
        };
        let specifyBox = findBox();
        if (!specifyBox || !isElementVisible(specifyBox)) {
            await abortableSleep(180);
            if (abortRequested) return;
            specifyBox = findBox();
        }
        if (specifyBox && isElementVisible(specifyBox) && !specifyBox.disabled && !specifyBox.readOnly && !(specifyBox.value || '').trim()) {
            try {
                const specText = await queryGeminiForText(`${fullPrompt}\nThe participant selected "${choice.text}". Provide a realistic short specification:`, '', { maxChars: 35 }, 'SHORT_ENTITY');
                if (!abortRequested && specText) {
                    const fitted = fitToConstraints(specText, { maxChars: 35 }, 'SHORT_ENTITY');
                    clearTargetContent(specifyBox);
                    await simulateTyping(specifyBox, fitted, { maxChars: 35 });
                }
            } catch (e) {}
        }
    }

    async function executeRangeSlider(rangeEl, promptText) {
        try {
            updateHUD('Adjusting slider...', 'working');
            const isNativeRange = rangeEl.tagName === 'INPUT';
            const rawMin = isNativeRange ? rangeEl.min : rangeEl.getAttribute('aria-valuemin');
            const rawMax = isNativeRange ? rangeEl.max : rangeEl.getAttribute('aria-valuemax');
            const rawStep = isNativeRange ? rangeEl.step : (rangeEl.getAttribute('step') || rangeEl.getAttribute('aria-step'));
            const rawStart = isNativeRange ? rangeEl.value : rangeEl.getAttribute('aria-valuenow');
            const min = (rawMin !== null && rawMin !== '' && !isNaN(Number(rawMin))) ? Number(rawMin) : 0;
            const max = (rawMax !== null && rawMax !== '' && !isNaN(Number(rawMax))) ? Number(rawMax) : 100;
            const step = (rawStep !== null && rawStep !== '' && !isNaN(Number(rawStep)) && Number(rawStep) > 0) ? Number(rawStep) : 1;
            const startVal = (rawStart !== null && rawStart !== '' && !isNaN(Number(rawStart))) ? Number(rawStart) : NaN;
            const currentVal = isNaN(startVal) ? (min + max) / 2 : startVal;

            const userContent = `Survey Prompt:\n${promptText}\nSlider Range: min=${min}, max=${max}, step=${step}`;
            const systemInstruction = `${buildConsistencySystemPrefix()}Output strictly JSON: {"value": number} with a realistic numeric slider value between ${min} and ${max} matching your persona and prior answers.`;
            const res = await callGeminiJSON(userContent, systemInstruction);
            if (abortRequested) return;

            let val = typeof res.value === 'number' ? res.value : parseFloat(res.value);
            if (isNaN(val)) val = Math.round((min + max) * 0.75);

            val = Math.max(min, Math.min(max, val));
            if (step > 0) val = Math.round((val - min) / step) * step + min;

            // Simulate pointer drag from current thumb position along the full slider track
            rangeEl.scrollIntoView({ behavior: 'auto', block: 'center' });
            const handleRect = rangeEl.getBoundingClientRect();
            const trackEl = isNativeRange
                ? rangeEl
                : (rangeEl.closest('.cf-slider__track, .cf-slider__track-area, [class*="slider__track" i], [class*="slider-track" i]') || rangeEl.parentElement || rangeEl);
            const trackRect = trackEl.getBoundingClientRect();
            const span = (max - min) || 1;
            const startRatio = Math.max(0, Math.min(1, (currentVal - min) / span));
            const endRatio = Math.max(0, Math.min(1, (val - min) / span));
            const clampTrackX = (x) => Math.max(trackRect.left + 4, Math.min(trackRect.right - 4, x));
            const startX = isNativeRange
                ? clampTrackX(trackRect.left + trackRect.width * startRatio)
                : (handleRect.left + handleRect.width / 2);
            const endX = clampTrackX(trackRect.left + trackRect.width * endRatio);
            const midY = (isNativeRange ? trackRect.top + trackRect.height / 2 : handleRect.top + handleRect.height / 2) +
                (Math.random() - 0.5) * Math.min(4, handleRect.height * 0.3);
            const mkMouseOpts = (x, y) => ({
                bubbles: true, cancelable: true, composed: true, buttons: 1,
                clientX: x, clientY: y, pageX: x + window.scrollX, pageY: y + window.scrollY
            });

            mouseX = startX;
            mouseY = midY;
            await abortableSleep(randomBetween(24, 52));
            if (abortRequested) return;
            try { rangeEl.dispatchEvent(new PointerEvent('pointerdown', mkMouseOpts(startX, midY))); } catch (e) {}
            try { rangeEl.dispatchEvent(new MouseEvent('mousedown', mkMouseOpts(startX, midY))); } catch (e) {}
            try { rangeEl.focus({ preventScroll: true }); } catch (e) {}

            const dragSteps = randomBetween(4, 7);
            const setter = isNativeRange ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set : null;
            for (let s = 1; s <= dragSteps; s++) {
                if (abortRequested) return;
                const t = s / dragSteps;
                const curStepVal = currentVal + (val - currentVal) * t;
                const snapped = s === dragSteps ? val : (step > 0 ? Math.round((curStepVal - min) / step) * step + min : curStepVal);
                const px = startX + (endX - startX) * t;
                const py = midY + (Math.random() - 0.5) * 2;
                mouseX = px;
                mouseY = py;
                if (isNativeRange) {
                    if (setter) setter.call(rangeEl, String(snapped));
                    else rangeEl.value = String(snapped);
                }
                const moveOpts = mkMouseOpts(px, py);
                try { rangeEl.dispatchEvent(new PointerEvent('pointermove', moveOpts)); } catch (e) {}
                try { document.dispatchEvent(new PointerEvent('pointermove', moveOpts)); } catch (e) {}
                try { rangeEl.dispatchEvent(new MouseEvent('mousemove', moveOpts)); } catch (e) {}
                try { document.dispatchEvent(new MouseEvent('mousemove', moveOpts)); } catch (e) {}
                if (isNativeRange) {
                    rangeEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                }
                await abortableSleep(randomBetween(28, 62));
            }
            const endOpts = { ...mkMouseOpts(endX, midY), buttons: 0 };
            try { rangeEl.dispatchEvent(new PointerEvent('pointerup', endOpts)); } catch (e) {}
            try { document.dispatchEvent(new PointerEvent('pointerup', endOpts)); } catch (e) {}
            try { rangeEl.dispatchEvent(new MouseEvent('mouseup', endOpts)); } catch (e) {}
            try { document.dispatchEvent(new MouseEvent('mouseup', endOpts)); } catch (e) {}
            if (!isNativeRange) {
                // If drag didn't move the ARIA slider to val, click the track at target X and/or step with Arrow keys
                const curAfterDrag = Number(rangeEl.getAttribute('aria-valuenow'));
                if (isNaN(curAfterDrag) || Math.abs(curAfterDrag - val) > step * 0.5) {
                    try {
                        trackEl.dispatchEvent(new PointerEvent('pointerdown', mkMouseOpts(endX, midY)));
                        trackEl.dispatchEvent(new MouseEvent('mousedown', mkMouseOpts(endX, midY)));
                        trackEl.dispatchEvent(new PointerEvent('pointerup', endOpts));
                        trackEl.dispatchEvent(new MouseEvent('mouseup', endOpts));
                        trackEl.dispatchEvent(new MouseEvent('click', endOpts));
                    } catch (e) {}
                    await abortableSleep(60);
                }
                let curAria = Number(rangeEl.getAttribute('aria-valuenow'));
                const maxKeySteps = Math.min(30, Math.ceil((max - min) / step) + 2);
                for (let k = 0; k < maxKeySteps && !abortRequested; k++) {
                    if (!isNaN(curAria) && Math.abs(curAria - val) <= step * 0.5) break;
                    const goRight = isNaN(curAria) || curAria < val;
                    const key = goRight ? 'ArrowRight' : 'ArrowLeft';
                    const keyCode = goRight ? 39 : 37;
                    try {
                        rangeEl.focus({ preventScroll: true });
                        rangeEl.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true }));
                        rangeEl.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true }));
                    } catch (e) {}
                    await abortableSleep(45);
                    curAria = Number(rangeEl.getAttribute('aria-valuenow'));
                }
            } else {
                rangeEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            }
            try { rangeEl.blur(); } catch (e) {}

            touchedElements.add(rangeEl);
            recordSessionAnswer(promptText, String(val));
            updateHUD(`Slider: ${val}`, 'active', 2500);
        } catch (err) {
            if (abortRequested) return;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
        }
    }

    async function solveTextList(block, prompt) {
        try {
            updateHUD(`Solving ${block.rows.length} fields...`, 'working');
            const rowList = block.rows.map((r, i) => `[${i}]: ${r.label}`).join('\n');

            const userContent = `Survey Prompt:\n${prompt}\n\nList Fields to fill:\n${rowList}`;
            const systemInstruction = `${buildConsistencySystemPrefix()}You are an authentic survey participant completing a list of specific named items (such as radio stations, brands, stores, websites, or products).
RULES:
1. Provide a realistic, specific proper name, call sign, or frequency for each field matching your persona/location where relevant (e.g. "101.9 The Mix", "103.5 KISS FM", or "None").
2. DO NOT WRITE SENTENCES. DO NOT WRITE CONVERSATIONAL NARRATIVES. Output strictly short proper names or entities.
3. Output strictly a JSON object: {"answers": ["item0", "item1", "item2"]}.`;

            const res = await callGeminiJSON(userContent, systemInstruction);
            if (abortRequested) return;
            const answers = Array.isArray(res.answers) ? res.answers : Object.values(res);

            for (let i = 0; i < block.rows.length; i++) {
                if (abortRequested) return;
                const val = answers[i] !== undefined ? String(answers[i]).trim() : 'None';
                const input = block.rows[i].input;
                clearTargetContent(input);
                await simulateTyping(input, val, {});
                recordSessionAnswer(`${prompt} (${block.rows[i].label})`, val);
                if (abortRequested) return;
                await abortableSleep(randomBetween(90, 190));
            }
            if (!abortRequested) {
                updateHUD(`Filled ${block.rows.length} fields`, 'active', 2500);
            }
        } catch (err) {
            if (abortRequested) return;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
        }
    }

    async function solveOpenList(block, prompt) {
        try {
            const existing = block.inputs.map(inp => (inp.value || '').trim()).filter(Boolean);
            const needed = Math.max(0, block.targetCount - existing.length);
            if (needed === 0) return;

            updateHUD(`Listing ${needed} items...`, 'working');
            const alreadyNote = existing.length > 0 ? `\nAlready entered (do NOT repeat): ${existing.join(', ')}` : '';
            const userContent = `Survey Prompt:\n${prompt}${alreadyNote}\n\nProvide exactly ${needed} distinct single-item entries (one per box).`;
            const systemInstruction = `${buildConsistencySystemPrefix()}You are an authentic adult survey participant filling out an open-ended list (one item per input box).
RULES:
1. Output exactly ${needed} distinct, realistic single items/names/brands/platforms matching the prompt (NOT comma-separated lists, NOT full sentences).
2. Keep each entry concise (1-3 words max).
3. Output strictly JSON: {"answers": ["item1", "item2"]}`;

            const res = await callGeminiJSON(userContent, systemInstruction, Math.max(80, needed * 24 + 40));
            if (abortRequested) return;
            const answers = (Array.isArray(res.answers) ? res.answers : Object.values(res))
                .map(a => String(a || '').replace(/[,;].*$/, '').trim())
                .filter(Boolean);

            const usedVals = new Set(existing.map(v => v.toLowerCase()));
            for (let k = 0; k < needed; k++) {
                if (abortRequested) return;
                const nextInp = block.inputs.find(inp => isElementVisible(inp) && !inp.disabled && !inp.readOnly && !(inp.value || '').trim()) ||
                    block.inputs.find(inp => !inp.disabled && !inp.readOnly && !(inp.value || '').trim());
                if (!nextInp) break;
                const candidate = answers.find(a => a && !usedVals.has(a.toLowerCase()));
                if (!candidate) break;
                usedVals.add(candidate.toLowerCase());
                clearTargetContent(nextInp);
                await simulateTyping(nextInp, candidate, {});
                recordSessionAnswer(`${prompt} (#${existing.length + k + 1})`, candidate);
                if (abortRequested) return;
                await abortableSleep(220);
            }
            if (!abortRequested) {
                updateHUD(`Filled ${needed} list items`, 'active', 2500);
            }
        } catch (err) {
            if (abortRequested) return;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
        }
    }

    function detectConstantSumTarget(prompt) {
        const m = (prompt || '').match(/\b(?:total|sum\s+to|add\s+up\s+to|equal|must\s+equal|allocate|distribute)\s+(\d{2,4})\s*%?/i);
        if (m) return parseInt(m[1], 10);
        if (/\b100\s*%/i.test(prompt || '') && /\b(total|sum|percent|percentage|allocate)\b/i.test(prompt || '')) return 100;
        return null;
    }

    async function solveNumberGrid(block, prompt) {
        try {
            updateHUD(`Solving ${block.rows.length} rows...`, 'working');
            const rowBounds = block.rows.map(r => {
                const rawMin = r.input.getAttribute('min');
                const rawMax = r.input.getAttribute('max');
                const min = rawMin !== null && rawMin !== '' && !isNaN(Number(rawMin)) ? Number(rawMin) : null;
                const max = rawMax !== null && rawMax !== '' && !isNaN(Number(rawMax)) ? Number(rawMax) : null;
                const unitText = getAriaLabelledByText(r.input);
                return { min, max, unitText };
            });
            const rowList = block.rows.map((r, i) => {
                const b = rowBounds[i];
                const rangeNote = (b.min !== null || b.max !== null)
                    ? ` [valid range: ${b.min ?? 0}..${b.max ?? 'unlimited'}]`
                    : '';
                const labelText = (b.unitText && b.unitText.toLowerCase().includes(r.label.toLowerCase())) ? b.unitText : r.label;
                return `[${i}]: ${labelText}${rangeNote}`;
            }).join('\n');
            const constantSumTarget = detectConstantSumTarget(prompt);
            const sharedMax = rowBounds.every(b => b.max !== null && b.max === rowBounds[0].max) ? rowBounds[0].max : null;
            const sharedMin = rowBounds.every(b => b.min !== null && b.min === rowBounds[0].min) ? rowBounds[0].min : null;
            const rangeSummary = (sharedMin !== null || sharedMax !== null)
                ? `Each value must be within [${sharedMin ?? 0}..${sharedMax ?? 'unlimited'}].`
                : '';

            const userContent = `Survey Instructions: ${prompt}\n${rangeSummary ? rangeSummary + '\n' : ''}\nDevice/Item Rows:\n${rowList}`;
            const systemInstruction = constantSumTarget
                ? `${buildConsistencySystemPrefix()}You are an authentic survey participant completing a constant-sum allocation grid.
Provide realistic integer values for all ${block.rows.length} rows matching your persona/household so their exact sum equals ${constantSumTarget}. ${rangeSummary}
Output strictly a JSON object formatted as: {"counts": [val0, val1, ...]}. No text explanations.`
                : `${buildConsistencySystemPrefix()}You are an authentic survey participant answering financial account count, device count, hours, or quantity questions.
For each row, provide a realistic integer value matching your persona and prior answers. ${rangeSummary}
Output strictly a JSON object formatted as: {"counts": [count0, count1, count2]}. No text explanations.`;

            const res = await callGeminiJSON(userContent, systemInstruction);
            if (abortRequested) return;
            let counts = (Array.isArray(res.counts) ? res.counts : Object.values(res)).map((n, i) => {
                const parsed = parseInt(n, 10);
                let val = isNaN(parsed) ? (rowBounds[i]?.min ?? 0) : parsed;
                if (rowBounds[i]?.min !== null && val < rowBounds[i].min) val = rowBounds[i].min;
                if (rowBounds[i]?.max !== null && val > rowBounds[i].max) val = rowBounds[i].max;
                return val;
            });

            while (counts.length < block.rows.length) {
                const b = rowBounds[counts.length];
                counts.push(b?.min !== null ? b.min : 0);
            }
            counts = counts.slice(0, block.rows.length);

            if (constantSumTarget && block.rows.length > 0) {
                const currentSum = counts.reduce((a, b) => a + b, 0);
                if (currentSum !== constantSumTarget) {
                    const diff = constantSumTarget - currentSum;
                    const adjustIdx = counts.findIndex((c, idx) => {
                        const lo = rowBounds[idx]?.min ?? 0;
                        const hi = rowBounds[idx]?.max ?? Infinity;
                        return c + diff >= lo && c + diff <= hi;
                    });
                    if (adjustIdx !== -1) {
                        counts[adjustIdx] += diff;
                    } else if (!rowBounds.some(b => (b.min ?? 0) > 0)) {
                        counts.fill(0);
                        counts[0] = constantSumTarget;
                    }
                }
            }

            for (let i = 0; i < block.rows.length; i++) {
                if (abortRequested) return;
                const b = rowBounds[i];
                const fallbackVal = b?.min !== null ? String(b.min) : '0';
                const val = counts[i] !== undefined ? String(counts[i]) : fallbackVal;
                const inp = block.rows[i].input;
                clearTargetContent(inp);
                await simulateTyping(inp, val, { minVal: b?.min ?? null, maxVal: b?.max ?? null });
                recordSessionAnswer(`${prompt} (${block.rows[i].label})`, val);
                if (abortRequested) return;
                await abortableSleep(randomBetween(90, 180));
            }
            if (!abortRequested) {
                updateHUD(`Completed ${block.rows.length} rows`, 'active', 2500);
            }
        } catch (err) {
            if (abortRequested) return;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
        }
    }

    function focusTextTarget(target) {
        if (!target || abortRequested) return;
        try { target.scrollIntoView({ behavior: 'auto', block: 'center' }); } catch (e) {}
        const rect = target.getBoundingClientRect();
        const cx = rect.left + Math.min(Math.max(rect.width / 2, 4), 40);
        const cy = rect.top + rect.height / 2;
        const opts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy };
        try { target.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch (e) {}
        try { target.dispatchEvent(new MouseEvent('mousedown', opts)); } catch (e) {}
        try { target.focus({ preventScroll: true }); } catch (e) { try { target.focus(); } catch (e2) {} }
        try { target.dispatchEvent(new PointerEvent('pointerup', opts)); } catch (e) {}
        try { target.dispatchEvent(new MouseEvent('mouseup', opts)); } catch (e) {}
        try { target.click(); } catch (e) {}
    }

    function setInputValue(input, value) {
        if (abortRequested || !input) return;
        focusTextTarget(input);
        const strVal = String(value);
        if (input.isContentEditable) {
            input.textContent = strVal;
            input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: strVal, inputType: 'insertText' }));
            input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            input.dispatchEvent(new Event('blur', { bubbles: true }));
            try { input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); } catch (e) {}
            try { if (document.activeElement === input) input.blur(); } catch (e) {}
            return;
        }
        const prevVal = input.value;
        const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) {
            setter.call(input, strVal);
        } else {
            input.value = strVal;
        }
        const tracker = input._valueTracker;
        if (tracker) tracker.setValue(prevVal === strVal ? '' : prevVal);
        input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: strVal, inputType: 'insertText' }));
        input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: strVal.slice(-1) || '0' }));
        input.dispatchEvent(new Event('blur', { bubbles: true }));
        try { input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); } catch (e) {}
        try { if (document.activeElement === input) input.blur(); } catch (e) {}
    }

    function extractStructuredFormatExample(placeholderText = '', scanText = '') {
        const prefixRx = /(?:correct\s+example|example|e\.g\.|format)\s*[:\-]?\s*["'(\[]?\s*/gi;
        const tokenRx = /^([A-Za-z]\d[A-Za-z][ \t-]?\d[A-Za-z]\d|[A-Za-z]{1,2}\d[A-Za-z\d]?[ \t-]?\d[A-Za-z]{2}|[A-Z]\d{2}[ \t-]?(?=[A-Z0-9]*\d)[A-Z0-9]{4}|\d{4}[ \t-]?[A-Z]{2}|\d{1,4}[/-]\d{1,2}[/-]\d{2,4}|\d{2,5}-\d{3,4}|\d{4,10})(?=$|[^A-Za-z0-9])/;
        const nlStopWords = new Set(['IS', 'TO', 'OR', 'IN', 'ON', 'AT', 'OF', 'BY', 'AN', 'AS', 'IF', 'NO', 'SO', 'UP', 'OK']);

        for (const src of [String(placeholderText || ''), String(scanText || '')]) {
            if (!src) continue;
            const segments = src.split(/[\r\n|]+/);
            for (const seg of segments) {
                if (!seg) continue;
                prefixRx.lastIndex = 0;
                let pm;
                while ((pm = prefixRx.exec(seg)) !== null) {
                    const rest = seg.slice(pm.index + pm[0].length);
                    const tm = rest.match(tokenRx);
                    if (!tm || !tm[1]) continue;
                    let val = tm[1].replace(/[ \t]+/g, ' ').trim();
                    const nlMatch = val.match(/^(\d{4})[ \t-]?([A-Z]{2})$/);
                    if (nlMatch && nlStopWords.has(nlMatch[2])) {
                        val = nlMatch[1];
                    }
                    const exampleDigitLen = /^\d{4,10}$/.test(val) ? val.length : 0;
                    const exampleHasLetters = /[A-Za-z]/.test(val) && /\d/.test(val);
                    const exampleHasHyphenCode = /^\d{2,5}-\d{3,4}$/.test(val);
                    return { exampleValue: val, exampleDigitLen, exampleHasLetters, exampleHasHyphenCode };
                }
            }
        }
        return { exampleValue: '', exampleDigitLen: 0, exampleHasLetters: false, exampleHasHyphenCode: false };
    }

    function classifyTextInput(input, promptText, rowLabel) {
        const valErr = getFieldValidationErrorText(input) || '';
        const phStr = (input.getAttribute('placeholder') || '').trim();
        const fullContext = `${promptText} ${rowLabel} ${valErr} ${phStr} ${input.getAttribute('aria-label') || ''}`.toLowerCase();
        const typeAttr = (input.getAttribute('type') || 'text').toLowerCase();
        const inputMode = (input.getAttribute('inputmode') || '').toLowerCase();
        const maxLen = parseInt(input.getAttribute('maxlength'), 10) || 0;
        const sizeAttr = parseInt(input.getAttribute('size'), 10) || 0;
        const isNumberQuestionContainer = Boolean(input.closest('.question.number, [class*="question-number" i], [data-type="number" i]'));

        if (typeAttr === 'date' || /\b(?:dd\/mm\/yyyy|mm\/dd\/yyyy)\b/i.test(fullContext)) return 'DATE_INPUT';
        if (typeAttr === 'email') return 'EMAIL_INPUT';

        const fmtEx = extractStructuredFormatExample(phStr, `${promptText}\n${valErr}`);
        const hasNonNumericPostalFormat = Boolean(fmtEx.exampleHasLetters || fmtEx.exampleHasHyphenCode);
        if (typeAttr === 'number' || inputMode === 'numeric' || isNumberQuestionContainer ||
            /\d+\s*[+\-*×÷/]\s*\d+\s*=|\b(?:mathematical\s+equation|solve\s+(?:the\s+|this\s+)?(?:math|equation)|what\s+is\s+\d+\s*(?:plus|minus|times|divided\s+by)\s*\d+)\b/i.test(fullContext) ||
            (!hasNonNumericPostalFormat && /\b(zip\s*code|zipcode|postal|post\s*code|postcode|how\s+old|(?:your|their|his|her|child(?:'s)?|kid(?:'s)?|spouse(?:'s)?|partner(?:'s)?)\s+age|what\s+is\s+(?:your|their|his|her|the)?\s*age|age\s+in\s+years|birth\s*year|enter\s+(?:a\s+)?(?:valid\s+|whole\s+)?number|valid\s+number|numbers?\s+only|numeric\s+value|phone\s*number|how\s+many|how\s+much)\b/i.test(fullContext)) ||
            (sizeAttr > 0 && sizeAttr <= 5 && /\b(number|age|year|count|total|score|rating|sum|equation|math|\d+)\b/i.test(fullContext))) {
            return 'NUMERIC_SINGLE';
        }
        if (hasNonNumericPostalFormat && /\b(zip\s*code|zipcode|postal|post\s*code|postcode|cep|eircode)\b/i.test(fullContext)) {
            return 'SHORT_ENTITY';
        }

        if (/\b(scale (?:from|of)?\s*\d+\s*(?:to|-)\s*\d+|rate (?:from)?\s*\d+|from 0-10|from 1-10|0 to 10|1 to 10)\b/i.test(fullContext)) {
            return 'NUMERIC_SCALE';
        }

        if (/\b(radio\s*station|station\s*\d+|brand\s*\d+|store\s*\d+|website\s*\d+|item\s*\d+|specify|name of|city|state|company|employer|carrier|job\s*title|school|car\s*make|model|mascot|what\s+(?:brand|company|product|character|logo|store|app|celebrity)|which\s+(?:brand|company|product|logo)|associate\s+(?:him|her|it|them|this)\s+with)\b/i.test(fullContext) ||
            /\b(please\s*list\s*the\s*(?:radio\s*stations|brands|stores|websites|names))\b/i.test(fullContext) ||
            (maxLen > 0 && maxLen <= 40 && !/\b(why|explain|describe|minimum)\b/i.test(fullContext))) {
            return 'SHORT_ENTITY';
        }

        return 'OPEN_ENDED';
    }

    const fetchedImageInlineCache = new Map();

    function findQuestionImageNearElement(el) {
        if (!el) return null;
        try {
            const er = el.getBoundingClientRect();
            const isCandidateStimulusImage = (img, insideLabelledBy = false) => {
                if (!img || !isElementVisible(img) || isHudElement(img) || isInsideMediaPlayerChrome(img)) return false;
                if (img.closest('header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"]')) return false;
                const src = (img.getAttribute?.('src') || '').slice(0, 180);
                const sig = `${img.className || ''} ${img.alt || ''} ${img.id || ''} ${src}`;
                if (/\b(captcha|spinner|loader|loading|avatar|favicon|oclogo|providericon|coinicon)\b/i.test(sig)) return false;
                const insideQuestionWrap = insideLabelledBy || Boolean(img.closest('.question, .question-label, .QuestionText, .question-text, .cf-question, .cm-question, .sd-question, fieldset'));
                if (!insideQuestionWrap && /\b(site[-_]?logo|header[-_]?logo|brand[-_]?icon|logo)\b/i.test(sig)) return false;

                const ir = img.getBoundingClientRect();
                const maxDim = Math.max(ir.width, ir.height);
                const minDim = Math.min(ir.width, ir.height);
                if (maxDim < 55 || minDim < 24 || ir.width > 1200 || ir.height > 900 || (ir.width * ir.height) < 1800) return false;

                if (insideLabelledBy) return true;
                const isExplicitTa = img.matches('.taImage, img[alt="TA"], [class*="taimage" i]');
                return isExplicitTa || (ir.top <= er.top + 24 && (er.top - ir.bottom) <= 520);
            };

            // 1. Prefer images explicitly inside aria-labelledby target(s) (e.g. InsightExpress #question-label-202)
            const labelledIds = (el.getAttribute?.('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
            const root = el.getRootNode ? el.getRootNode() : document;
            for (const lid of labelledIds) {
                const ref = (root.getElementById ? root.getElementById(lid) : null) || document.getElementById(lid);
                if (!ref) continue;
                const refImgs = Array.from(ref.querySelectorAll('img, canvas')).filter(img => isCandidateStimulusImage(img, true));
                if (refImgs.length > 0) return refImgs[0];
            }

            // 2. Fall back to nearest stimulus image in the same question/form container
            const scope = el.closest('.form-group.question, .question, .QuestionOuter, .cf-question, .cm-question, .sd-question, fieldset, [class*="question" i], [role="group"], form, main') || document.body;
            if (!scope) return null;
            const imgs = Array.from(scope.querySelectorAll('img, canvas')).filter(img => isCandidateStimulusImage(img, false));
            if (imgs.length === 0) return null;
            imgs.sort((a, b) => {
                const aTa = a.matches('.taImage, img[alt="TA"], [class*="taimage" i]') ? 1 : 0;
                const bTa = b.matches('.taImage, img[alt="TA"], [class*="taimage" i]') ? 1 : 0;
                if (aTa !== bTa) return bTa - aTa;
                return Math.abs(er.top - a.getBoundingClientRect().bottom) - Math.abs(er.top - b.getBoundingClientRect().bottom);
            });
            return imgs[0];
        } catch (e) {
            return null;
        }
    }

    function renderDrawableToInlineData(drawable, maxSide = 768) {
        try {
            const rawW = drawable.naturalWidth || drawable.width || Math.round(drawable.getBoundingClientRect?.().width || 0);
            const rawH = drawable.naturalHeight || drawable.height || Math.round(drawable.getBoundingClientRect?.().height || 0);
            if (!rawW || !rawH) return null;
            const scale = Math.min(1, maxSide / Math.max(rawW, rawH));
            const w = Math.max(1, Math.round(rawW * scale));
            const h = Math.max(1, Math.round(rawH * scale));
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.drawImage(drawable, 0, 0, w, h);
            const dataUrl = canvas.toDataURL('image/png');
            const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
            return m ? { mimeType: m[1], data: m[2] } : null;
        } catch (e) {
            return null;
        }
    }

    function fetchCrossOriginImageInlineData(absUrl) {
        if (!absUrl || !/^https?:/i.test(absUrl)) return Promise.resolve(null);
        if (fetchedImageInlineCache.has(absUrl)) return Promise.resolve(fetchedImageInlineCache.get(absUrl));
        if (typeof GM_xmlhttpRequest !== 'function') return Promise.resolve(null);

        return new Promise((resolve) => {
            let settled = false;
            const done = (val) => {
                if (settled) return;
                settled = true;
                if (val) {
                    if (fetchedImageInlineCache.size >= 15) {
                        const oldest = fetchedImageInlineCache.keys().next().value;
                        fetchedImageInlineCache.delete(oldest);
                    }
                    fetchedImageInlineCache.set(absUrl, val);
                }
                resolve(val);
            };

            let reqHandle = null;
            try {
                reqHandle = GM_xmlhttpRequest({
                    method: 'GET',
                    url: absUrl,
                    responseType: 'blob',
                    timeout: 6000,
                    onload: (res) => {
                        activeXhrs.delete(reqHandle);
                        if (abortRequested || res.status < 200 || res.status >= 300 || !res.response) {
                            done(null);
                            return;
                        }
                        const blob = res.response;
                        const blobType = (blob.type || '').toLowerCase();
                        if (!blobType.startsWith('image/') && blob.size > 4 * 1024 * 1024) {
                            done(null);
                            return;
                        }
                        // Decode & downscale via ObjectURL -> offscreen Image -> canvas so GIF/SVG/large images become clean PNG
                        try {
                            const objUrl = URL.createObjectURL(blob);
                            const tmpImg = new Image();
                            tmpImg.onload = () => {
                                const rendered = renderDrawableToInlineData(tmpImg, 768);
                                try { URL.revokeObjectURL(objUrl); } catch (e) {}
                                if (rendered) {
                                    done(rendered);
                                    return;
                                }
                                // Fallback to raw FileReader if canvas failed
                                const fr = new FileReader();
                                fr.onloadend = () => {
                                    const m = String(fr.result || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
                                    done(m ? { mimeType: m[1], data: m[2] } : null);
                                };
                                fr.onerror = () => done(null);
                                fr.readAsDataURL(blob);
                            };
                            tmpImg.onerror = () => {
                                try { URL.revokeObjectURL(objUrl); } catch (e) {}
                                const fr = new FileReader();
                                fr.onloadend = () => {
                                    const m = String(fr.result || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
                                    done(m ? { mimeType: m[1], data: m[2] } : null);
                                };
                                fr.onerror = () => done(null);
                                fr.readAsDataURL(blob);
                            };
                            tmpImg.src = objUrl;
                        } catch (e) {
                            done(null);
                        }
                    },
                    onerror: () => { activeXhrs.delete(reqHandle); done(null); },
                    ontimeout: () => { activeXhrs.delete(reqHandle); done(null); },
                    onabort: () => { activeXhrs.delete(reqHandle); done(null); }
                });
                if (reqHandle) activeXhrs.add(reqHandle);
            } catch (e) {
                done(null);
            }
        });
    }

    async function extractImageInlineData(imgEl) {
        if (!imgEl || abortRequested) return null;
        try {
            if (imgEl.tagName === 'IMG') {
                const rawSrc = imgEl.getAttribute('src') || imgEl.currentSrc || imgEl.src || '';
                const dataMatch = rawSrc.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
                if (dataMatch) return { mimeType: dataMatch[1], data: dataMatch[2] };

                // Wait briefly if the image is still downloading
                if (!imgEl.complete) {
                    const waitStart = Date.now();
                    while (!abortRequested && !imgEl.complete && (Date.now() - waitStart) < 1500) {
                        await abortableSleep(100);
                    }
                    if (abortRequested) return null;
                }
            }

            // 1. Fast path: local same-origin / CORS-clean canvas draw
            const localData = renderDrawableToInlineData(imgEl, 768);
            if (localData) return localData;

            // 2. Cross-origin CDN fallback (e.g. //cdn.insightexpress.com/...) via GM_xmlhttpRequest
            if (imgEl.tagName === 'IMG') {
                const rawUrl = imgEl.currentSrc || imgEl.src || imgEl.getAttribute('src') || '';
                if (rawUrl) {
                    const absUrl = new URL(rawUrl, location.href).href;
                    return await fetchCrossOriginImageInlineData(absUrl);
                }
            }
        } catch (e) {}
        return null;
    }

    async function executeTextTyping(target, promptText) {
        const rowLabel = extractRowLabelForInput(target);
        const mode = classifyTextInput(target, promptText, rowLabel);
        let constraints = extractDOMConstraints(target, promptText);
        const promptImageEl = findQuestionImageNearElement(target);
        const imagePart = promptImageEl ? await extractImageInlineData(promptImageEl) : null;

        const typeValueOnTarget = async (el, valStr, cstr) => {
            if (mode === 'DATE_INPUT') {
                setInputValue(el, valStr);
                return;
            }
            clearTargetContent(el);
            updateHUD('Typing response...', 'working');
            await simulateTyping(el, valStr, cstr);
            const currentVal = (el.isContentEditable ? el.textContent : el.value) || '';
            if (!abortRequested && currentVal.trim().length === 0 && valStr.length > 0) {
                setInputValue(el, valStr);
            }
        };

        const isPsZipInput = Boolean(
            target.closest?.('ps-zipcode-question, ps-alpha-numeric-input') ||
            target.getAttribute?.('data-e2e') === 'alpha-numeric-input'
        );
        const existingVal = ((target.isContentEditable ? target.textContent : target.value) || '').trim();
        if (isPsZipInput && /^\d{5}$/.test(existingVal) && (touchedElements.has(target) || /\bng-valid\b/i.test(target.className || ''))) {
            touchedElements.add(target);
            return;
        }

        try {
            let responseText = '';
            const profileZip = parseProfileLocationHints().zip;
            const isZipField = isPsZipInput || /\b(zip\s*code|zipcode|postal\s*code|post\s*code|postcode)\b/i.test(`${promptText} ${rowLabel} ${target.getAttribute('aria-labelledby') || ''}`);
            const expectsNonFiveDigitZip = Boolean(
                constraints.exampleHasLetters ||
                constraints.exampleHasHyphenCode ||
                (constraints.exampleDigitLen && constraints.exampleDigitLen !== 5)
            );
            if (isZipField && profileZip && /^\d{5}$/.test(profileZip) && !expectsNonFiveDigitZip) {
                responseText = profileZip;
            } else {
                updateHUD(`Generating ${mode.toLowerCase().replace('_', ' ')}...`, 'working');
                responseText = await queryGeminiForText(promptText, rowLabel, constraints, mode, imagePart);
            }
            if (abortRequested) return;
            let fittedText = fitToConstraints(responseText, constraints, mode);

            // Re-acquire the text input if an SPA framework re-mounted it while waiting on the API
            if (!target || !target.isConnected) {
                const freshRoots = collectDocumentRoots();
                const freshBlocks = findAllQuestionBlocksOnPage(freshRoots);
                const replacement = freshBlocks.find(b => b.type === 'text' && !isBlockAnswered(b));
                if (replacement && replacement.element) {
                    target = replacement.element;
                } else {
                    return;
                }
            }

            await typeValueOnTarget(target, fittedText, constraints);
            touchedElements.add(target);
            if (!abortRequested) {
                if (isPsZipInput) {
                    // Wait for PureSpectrum Angular async ZIP validation (ng-pending -> ng-valid) before checking errors
                    const zipWaitStart = Date.now();
                    while (!abortRequested && (Date.now() - zipWaitStart) < 1600) {
                        const clsNow = typeof target.className === 'string' ? target.className : '';
                        if (/\bng-valid\b/i.test(clsNow) && !/\bng-pending\b/i.test(clsNow)) break;
                        await abortableSleep(140);
                    }
                } else {
                    await abortableSleep(200);
                }
            }

            // Self-heal once if post-typing client validation reveals a tighter limit or error
            const postErr = !abortRequested ? getFieldValidationErrorText(target) : '';
            if (postErr && (validationRetryCounts.get(target) || 0) < 1) {
                validationRetryCounts.set(target, (validationRetryCounts.get(target) || 0) + 1);
                constraints = extractDOMConstraints(target, `${promptText}\n${postErr}`);
                updateHUD('Adjusting length...', 'working');
                const retryRaw = await queryGeminiForText(`${promptText}\n[FIX VALIDATION ERROR: ${postErr}]`, rowLabel, constraints, mode, imagePart);
                if (!abortRequested && retryRaw) {
                    fittedText = fitToConstraints(retryRaw, constraints, mode);
                    await typeValueOnTarget(target, fittedText, constraints);
                    if (!abortRequested) await abortableSleep(180);
                }
            }

            if (!abortRequested) {
                const finalTyped = ((target.isContentEditable ? target.textContent : target.value) || fittedText || '').trim();
                if (finalTyped) recordSessionAnswer(promptText, finalTyped);
                updateHUD('Completed', 'active', 2500);
            }
        } catch (err) {
            if (abortRequested) return;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
        }
    }

    function buildPayloadForModel(baseBody, modelName) {
        const genConfig = Object.assign({}, baseBody.generationConfig || {});
        if (/^gemma-4/i.test(modelName)) {
            genConfig.thinkingConfig = { thinkingLevel: 'MINIMAL' };
        } else {
            delete genConfig.thinkingConfig;
        }
        return Object.assign({}, baseBody, { generationConfig: genConfig });
    }

    function extractCandidateText(data) {
        const parts = data?.candidates?.[0]?.content?.parts || [];
        const answerParts = parts
            .filter(p => !p.thought && typeof p.text === 'string' && p.text.trim().length > 0)
            .map(p => p.text);
        if (answerParts.length > 0) {
            return answerParts.join('').trim();
        }
        // Fallback if model returned only a single unlabeled text part
        for (let i = parts.length - 1; i >= 0; i--) {
            if (typeof parts[i].text === 'string' && parts[i].text.trim().length > 0) {
                return parts[i].text.trim();
            }
        }
        return '';
    }

    function parseModelJSON(rawText) {
        if (!rawText) throw new Error('Empty JSON response from model.');
        let clean = rawText.trim();
        // Strip markdown code fences if present
        const fenced = clean.match(/```(?:json)?\s*([\s\S]*?)```/i);
        if (fenced && fenced[1]) clean = fenced[1].trim();
        try {
            return JSON.parse(clean);
        } catch (e) {
            // Find the last complete JSON object in case of leading reasoning text
            const start = clean.lastIndexOf('{');
            const end = clean.lastIndexOf('}');
            if (start !== -1 && end > start) {
                try {
                    return JSON.parse(clean.slice(start, end + 1));
                } catch (e2) {}
            }
            const firstStart = clean.indexOf('{');
            if (firstStart !== -1 && end > firstStart) {
                return JSON.parse(clean.slice(firstStart, end + 1));
            }
            throw e;
        }
    }

    const MODEL_RPM_COOLDOWN_MS = 22000;
    const MODEL_DAILY_COOLDOWN_MS = 4 * 60 * 60 * 1000;

    function readModelCooldowns() {
        try {
            const raw = gmGet(GM_KEY_MODEL_COOLDOWNS, '');
            if (!raw) return {};
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!parsed || typeof parsed !== 'object') return {};
            const now = Date.now();
            const out = {};
            for (const [m, entry] of Object.entries(parsed)) {
                if (entry && (entry.until || 0) > now) out[m] = entry;
            }
            return out;
        } catch (e) {
            return {};
        }
    }

    function parseRateLimitDetails(res, parsedData = null) {
        const out = { msg: `HTTP ${res?.status || 429} rate limit`, isDaily: false, retryDelayMs: 0 };
        let data = parsedData;
        if (!data && res?.responseText) {
            try { data = JSON.parse(res.responseText); } catch (e) {}
        }
        const errObj = data?.error || null;
        const msg = String(errObj?.message || res?.statusText || out.msg);
        out.msg = msg;

        const detailStrings = [msg];
        const details = Array.isArray(errObj?.details) ? errObj.details : [];
        for (const d of details) {
            if (!d || typeof d !== 'object') continue;
            if (typeof d.retryDelay === 'string') {
                const secM = d.retryDelay.match(/([\d.]+)\s*s/i);
                if (secM) out.retryDelayMs = Math.max(out.retryDelayMs, Math.ceil(parseFloat(secM[1]) * 1000));
            }
            if (Array.isArray(d.violations)) {
                for (const v of d.violations) {
                    if (v?.quotaId) detailStrings.push(String(v.quotaId));
                    if (v?.quotaMetric) detailStrings.push(String(v.quotaMetric));
                    if (v?.description) detailStrings.push(String(v.description));
                }
            }
        }
        if (!out.retryDelayMs) {
            const msgRetryM = msg.match(/retry\s+in\s+([\d.]+)\s*(ms|s|sec|seconds?)/i);
            if (msgRetryM) {
                const val = parseFloat(msgRetryM[1]);
                out.retryDelayMs = /^ms$/i.test(msgRetryM[2]) ? Math.ceil(val) : Math.ceil(val * 1000);
            }
        }
        const combined = detailStrings.join(' | ');
        out.isDaily = /(?:PerDay|RequestsPerDay|per\s*day|daily\s*(?:limit|quota)|rpd\b)/i.test(combined) &&
            !/(?:PerMinute|RequestsPerMinute|TokensPer.*Minute|per\s*minute|rpm\b|tpm\b)/i.test(combined);
        return out;
    }

    function markModelRateLimited(modelName, rlInfo = null) {
        try {
            const map = readModelCooldowns();
            const now = Date.now();
            const prev = map[modelName] || { until: 0, daily: false, hits: 0 };
            const isDaily = Boolean(rlInfo?.isDaily);
            const rawRetry = Number(rlInfo?.retryDelayMs) || 0;
            const rpmDelay = rawRetry > 0
                ? Math.max(8000, Math.min(65000, rawRetry + 1500))
                : MODEL_RPM_COOLDOWN_MS;
            map[modelName] = {
                until: now + (isDaily ? MODEL_DAILY_COOLDOWN_MS : rpmDelay),
                daily: isDaily,
                hits: (prev.hits || 0) + 1,
                ts: now
            };
            gmSet(GM_KEY_MODEL_COOLDOWNS, JSON.stringify(map));
            return { isDaily, delayMs: isDaily ? MODEL_DAILY_COOLDOWN_MS : rpmDelay };
        } catch (e) {
            return { isDaily: false, delayMs: MODEL_RPM_COOLDOWN_MS };
        }
    }

    function clearModelCooldown(modelName) {
        try {
            const map = readModelCooldowns();
            if (map[modelName]) {
                delete map[modelName];
                gmSet(GM_KEY_MODEL_COOLDOWNS, JSON.stringify(map));
            }
        } catch (e) {}
    }

    function sendGeminiRequestWithRetry(body, retriesPerModel = 1, rateLimitBackoffCount = 0) {
        const allModels = [MODEL_NAME, ...FALLBACK_MODELS.filter(m => m && m !== MODEL_NAME)];
        const cooldowns = readModelCooldowns();
        const nowTs = Date.now();
        // Exclude confirmed daily-exhausted models (e.g. gemini-3.5-flash-lite at 500/500 RPD) while other models still have daily quota
        const nonDailyModels = allModels.filter(m => !(cooldowns[m]?.daily && cooldowns[m].until > nowTs));
        const activePool = nonDailyModels.length > 0 ? nonDailyModels : allModels;
        const readyModels = activePool.filter(m => (cooldowns[m]?.until || 0) <= nowTs);
        const coolingModels = activePool.filter(m => (cooldowns[m]?.until || 0) > nowTs)
            .sort((a, b) => (cooldowns[a]?.until || 0) - (cooldowns[b]?.until || 0));
        // Only try models that aren't currently cooling; if ALL non-daily models are cooling, we'll wait out the shortest RPM/TPM cooldown first
        const modelQueue = readyModels.length > 0 ? readyModels : coolingModels;

        return new Promise((resolve, reject) => {
            const rateLimitedThisCall = new Set();

            const waitAndRetryForMinuteQuota = async (errMsg) => {
                const liveCooldowns = readModelCooldowns();
                const now = Date.now();
                const allModelsDailyExhausted = allModels.every(m => liveCooldowns[m]?.daily && liveCooldowns[m].until > now);
                if (allModelsDailyExhausted) {
                    triggerGlobalApiLimitStop(errMsg);
                    reject(new Error(errMsg));
                    return;
                }
                if (rateLimitBackoffCount >= 3) {
                    reject(new Error(errMsg));
                    return;
                }
                const liveNonDaily = allModels.filter(m => !(liveCooldowns[m]?.daily && liveCooldowns[m].until > now));
                const earliestUntil = liveNonDaily.reduce((minTs, m) => {
                    const u = liveCooldowns[m]?.until || (now + 15000);
                    return Math.min(minTs, u);
                }, now + 62000);
                const totalWaitMs = Math.max(8000, Math.min(62000, (earliestUntil - now) + 1200));
                const waitEnd = Date.now() + totalWaitMs;
                while (!abortRequested && Date.now() < waitEnd) {
                    const remSec = Math.max(1, Math.ceil((waitEnd - Date.now()) / 1000));
                    updateHUD(`TPM cooldown (${remSec}s)...`, 'working');
                    if (autoFarmActive) {
                        heartbeatActiveTabLock(isOfferWallPage() ? 'offerwall' : 'survey');
                        stampAutoFarmHandoff();
                    }
                    await abortableSleep(Math.min(1000, waitEnd - Date.now()));
                }
                if (abortRequested) return reject(new Error('Aborted'));
                sendGeminiRequestWithRetry(body, retriesPerModel, rateLimitBackoffCount + 1).then(resolve, reject);
            };

            // If every non-daily model is already in a short RPM/TPM cooldown, wait cleanly before sending a doomed request
            if (readyModels.length === 0 && nonDailyModels.length > 0 && rateLimitBackoffCount < 3) {
                waitAndRetryForMinuteQuota('Per-minute RPM/TPM cooldown');
                return;
            }

            const tryModel = (modelIdx, remainingRetries) => {
                if (abortRequested) {
                    reject(new Error('Aborted'));
                    return;
                }
                const activeKey = getActiveApiKey();
                if (!activeKey) {
                    reject(new Error('No API key set. Use Tampermonkey menu -> Set Gemini API Key.'));
                    return;
                }
                const currentModel = modelQueue[modelIdx];
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${currentModel}:generateContent?key=${encodeURIComponent(activeKey)}`;
                const payload = buildPayloadForModel(body, currentModel);

                let reqHandle = null;
                const handleTransientFailure = async (errMsg, isRateLimit = false, rlInfo = null) => {
                    if (isRateLimit) {
                        rateLimitedThisCall.add(currentModel);
                        markModelRateLimited(currentModel, rlInfo);
                    }
                    if (abortRequested) return reject(new Error('Aborted'));
                    if (!isRateLimit && remainingRetries > 0) {
                        await abortableSleep(450);
                        if (abortRequested) return reject(new Error('Aborted'));
                        tryModel(modelIdx, remainingRetries - 1);
                        return;
                    }
                    if (modelIdx + 1 < modelQueue.length) {
                        await abortableSleep(180);
                        if (abortRequested) return reject(new Error('Aborted'));
                        tryModel(modelIdx + 1, retriesPerModel);
                        return;
                    }

                    if (rateLimitedThisCall.size > 0) {
                        await waitAndRetryForMinuteQuota(errMsg);
                        return;
                    }
                    reject(new Error(errMsg));
                };

                reqHandle = GM_xmlhttpRequest({
                    method: 'POST',
                    url: url,
                    headers: { 'Content-Type': 'application/json' },
                    data: JSON.stringify(payload),
                    timeout: REQUEST_TIMEOUT_MS,
                    ontimeout: async () => {
                        activeXhrs.delete(reqHandle);
                        await handleTransientFailure(`Timeout (${currentModel})`, false);
                    },
                    onload: async (res) => {
                        activeXhrs.delete(reqHandle);
                        if (abortRequested) return reject(new Error('Aborted'));

                        if (res.status === 429) {
                            const rlInfo = parseRateLimitDetails(res);
                            await handleTransientFailure(`${rlInfo.msg} (${currentModel})`, true, rlInfo);
                            return;
                        }
                        if (res.status >= 500) {
                            await handleTransientFailure(`HTTP ${res.status} (${currentModel})`, false);
                            return;
                        }

                        let data;
                        try {
                            data = JSON.parse(res.responseText);
                        } catch (err) {
                            await handleTransientFailure(`HTTP ${res.status} invalid JSON`, false);
                            return;
                        }

                        if (data.error) {
                            const msg = data.error.message || `API Error (${res.status})`;
                            const errStatus = data.error.status || '';
                            if (isApiRateLimitError(res.status, msg, errStatus)) {
                                const rlInfo = parseRateLimitDetails(res, data);
                                await handleTransientFailure(`${msg} (${currentModel})`, true, rlInfo);
                                return;
                            }
                            if (/overloaded|unavailable|high demand/i.test(msg)) {
                                await handleTransientFailure(msg, false);
                                return;
                            }
                            // If a model rejects an argument (e.g. model-specific param), fail over cleanly before giving up
                            if (res.status === 400 && modelIdx + 1 < modelQueue.length) {
                                tryModel(modelIdx + 1, retriesPerModel);
                                return;
                            }
                            reject(new Error(msg));
                            return;
                        }
                        clearModelCooldown(currentModel);
                        resolve(data);
                    },
                    onerror: async () => {
                        activeXhrs.delete(reqHandle);
                        await handleTransientFailure('Network error reaching Gemini API.', false);
                    },
                    onabort: () => {
                        activeXhrs.delete(reqHandle);
                        reject(new Error('Aborted'));
                    }
                });
                if (reqHandle) activeXhrs.add(reqHandle);
            };

            tryModel(0, retriesPerModel);
        });
    }

    function queryGeminiForText(prompt, rowLabel, constraints, mode, imagePart = null) {
        return new Promise((resolve, reject) => {
            let contextualPrompt = rowLabel ? `${prompt}\nSpecific Field: ${rowLabel}` : prompt;
            if (constraints?.placeholderText && !contextualPrompt.toLowerCase().includes(constraints.placeholderText.toLowerCase())) {
                contextualPrompt += `\nInput Placeholder: ${constraints.placeholderText}`;
            }
            if (constraints?.exampleValue) {
                contextualPrompt += `\n[REQUIRED FORMAT EXAMPLE: ${constraints.exampleValue}${constraints.exampleDigitLen ? ` (${constraints.exampleDigitLen} digits)` : ''}]`;
            }
            if (imagePart) {
                contextualPrompt += '\n[IMAGE ATTACHED: Examine the attached image carefully (it may show a mascot, logo, product, ad, chart, or text question) and answer the question accurately based on what you see.]';
            }
            let systemInstruction = '';
            let maxTokens = 300;
            let temp = 0.5;

            const personaPrefix = buildConsistencySystemPrefix();
            if (mode === 'DATE_INPUT') {
                systemInstruction = `${personaPrefix}Output ONLY a valid ISO date formatted strictly as YYYY-MM-DD (e.g. 1990-06-15). If asking for date of birth / birthday, use your exact persona DOB. No words.`;
                maxTokens = 30;
                temp = 0.1;
            } else if (mode === 'EMAIL_INPUT') {
                systemInstruction = `${personaPrefix}Output ONLY a realistic personal email address matching your persona if given (e.g. jordan.ellis89@gmail.com). No words.`;
                maxTokens = 40;
                temp = 0.2;
            } else if (mode === 'NUMERIC_SINGLE') {
                if (constraints.minVal !== null || constraints.maxVal !== null) {
                    contextualPrompt += `\n[ALLOWED RANGE: ${constraints.minVal ?? 'any'} to ${constraints.maxVal ?? 'any'}]`;
                }
                if (constraints.inputSize > 0 && constraints.inputSize <= 6) {
                    contextualPrompt += `\n[INPUT BOX SIZE: ${constraints.inputSize} chars wide — output a single integer fitting within ${constraints.inputSize} digits]`;
                }
                systemInstruction = `${personaPrefix}Output ONLY a single realistic whole integer matching any REQUIRED FORMAT EXAMPLE digit length if given (e.g. math answer, age, child age like 7, 5-digit US ZIP or 6-digit postal/PIN code matching the example, count, or dollar amount). Even if your persona says none/no children, still output a realistic valid positive integer when the field requires a number. No letters, no punctuation, no words.`;
                maxTokens = 20;
                temp = 0.1;
            } else if (mode === 'NUMERIC_SCALE') {
                systemInstruction = `${personaPrefix}Output ONLY a single realistic integer rating score matching your persona and prior answers (e.g. 7, 8, 9). No words or sentences.`;
                maxTokens = 15;
                temp = 0.2;
            } else if (mode === 'SHORT_ENTITY') {
                systemInstruction = `${personaPrefix}You are an authentic survey participant answering a specific entity, station, or brand field.
RULES:
1. Output ONLY the clean, specific proper name, brand, station frequency, or call letters (e.g. "101.9 The Mix", "WBEZ", "Tide", "None").
2. DO NOT WRITE FULL SENTENCES. DO NOT WRITE CONVERSATIONAL NARRATIVES.
3. Keep it strictly under 30 characters. Plain text only.`;
                maxTokens = 40;
                temp = 0.35;
            } else {
                const tags = [];
                if (constraints.minChars > 0) tags.push(`min ${constraints.minChars} chars`);
                if (constraints.maxChars > 0) tags.push(`max ${constraints.maxChars} chars`);
                if (constraints.minWords > 0) tags.push(`min ${constraints.minWords} words`);
                if (constraints.maxWords > 0) tags.push(`max ${constraints.maxWords} words`);
                if (!constraints.maxChars && !constraints.maxWords) {
                    if (constraints.inputSize > 0 && constraints.inputSize <= 12) tags.push(`<= ${constraints.inputSize} chars`);
                    else if (constraints.isTextarea) tags.push('1-2 short sentences');
                    else if (constraints.inputWidthPx > 0 && constraints.inputWidthPx < 140) tags.push('1-3 words');
                    else tags.push('1 short sentence/phrase');
                }
                if (tags.length) contextualPrompt += `\n[${tags.join(', ')}]`;
                const styleVariants = [
                    'Casual, contractions, concrete detail.',
                    'Direct, practical, one small real detail.',
                    'Everyday tone, no polish or buzzwords.',
                    'Blunt, natural, specific example.'
                ];
                const pickedStyle = styleVariants[Math.floor(Math.random() * styleVariants.length)];
                systemInstruction = `${personaPrefix}Real person typing a quick survey answer. Style: ${pickedStyle} Avoid AI filler ("Overall", "Additionally", "seamless", "enhance"). Strictly obey char/word limits. Plain text only, 1-2 short sentences unless min requires more.`;
                maxTokens = (constraints.minChars > 180 || constraints.minWords > 40)
                    ? Math.min(320, Math.max(120, Math.ceil((constraints.minChars || constraints.minWords * 7) / 3) + 40))
                    : 95;
                temp = 0.72;
            }

            const userParts = imagePart
                ? [{ inlineData: imagePart }, { text: contextualPrompt }]
                : [{ text: contextualPrompt }];

            const body = {
                contents: [{ parts: userParts }],
                systemInstruction: { parts: [{ text: systemInstruction }] },
                generationConfig: {
                    temperature: temp,
                    maxOutputTokens: maxTokens
                }
            };

            sendGeminiRequestWithRetry(body)
                .then((data) => {
                    const result = extractCandidateText(data);
                    if (!result) {
                        reject(new Error('Model returned an empty payload.'));
                        return;
                    }
                    resolve(result);
                })
                .catch(reject);
        });
    }

    function fitToConstraints(text, constraints, mode) {
        let res = text.trim().replace(/^["']|["']$/g, '');

        if (mode === 'DATE_INPUT') {
            const fallbackIso = parseDobParts(getSavedPersonaProfile().dob)?.iso || '1990-06-15';
            if (constraints.ddMmYyyy) {
                const dmy = res.match(/\b(\d{2}\/\d{2}\/\d{4})\b/);
                if (dmy) return dmy[1];
                const iso = res.match(/\b(\d{4})-(\d{2})-(\d{2})\b/) || fallbackIso.match(/(\d{4})-(\d{2})-(\d{2})/);
                return iso ? `${iso[3]}/${iso[2]}/${iso[1]}` : '15/06/1990';
            }
            if (constraints.mmDdYyyy) {
                const mdy = res.match(/\b(\d{2}\/\d{2}\/\d{4})\b/);
                if (mdy) return mdy[1];
                const iso = res.match(/\b(\d{4})-(\d{2})-(\d{2})\b/) || fallbackIso.match(/(\d{4})-(\d{2})-(\d{2})/);
                return iso ? `${iso[2]}/${iso[3]}/${iso[1]}` : '06/15/1990';
            }
            const isoMatch = res.match(/\d{4}-\d{2}-\d{2}/);
            return isoMatch ? isoMatch[0] : fallbackIso;
        }

        if (mode === 'NUMERIC_SINGLE' || mode === 'NUMERIC_SCALE') {
            if (constraints.isFiveDigitZip) {
                const zip5 = res.match(/\b(\d{5})\b/);
                if (zip5 && zip5[1]) return zip5[1];
            }
            let digits = res.replace(/\D/g, '');
            if (!digits) digits = '0';
            if (constraints.minVal !== null || constraints.maxVal !== null) {
                let num = parseInt(digits, 10);
                if (!isNaN(num)) {
                    if (constraints.minVal !== null && num < constraints.minVal) num = Math.ceil(constraints.minVal);
                    if (constraints.maxVal !== null && num > constraints.maxVal) num = Math.floor(constraints.maxVal);
                    digits = String(num);
                }
            }
            return digits;
        }

        if (mode === 'SHORT_ENTITY') {
            res = res.replace(/^(i usually listen to|i listen to|i like|my favorite is|favorite station is)\s+/i, '').trim();
            if (res.length > 35) res = res.slice(0, 35).trim();
            return res;
        }

        if (mode === 'LONG_TEXT' && !constraints.maxChars && !constraints.maxWords && (constraints.minChars || 0) <= 150 && (constraints.minWords || 0) <= 30) {
            const minReqChars = Math.max(constraints.minChars || 0, (constraints.minWords || 0) * 6);
            const sentences = res.match(/[^.!?]+[.!?]+/g);
            if (sentences && sentences.length > 2) {
                let kept = '';
                for (const s of sentences) {
                    const candidate = (kept + ' ' + s.trim()).trim();
                    if (kept.length >= Math.max(minReqChars, 30) && candidate.length > 190) break;
                    kept = candidate;
                    if (kept.split(/\s+/).length >= 28 && kept.length >= minReqChars) break;
                }
                if (kept.length >= minReqChars) res = kept;
            }
        }

        if (constraints.maxWords > 0) {
            const words = res.split(/\s+/).filter(Boolean);
            if (words.length > constraints.maxWords) {
                res = words.slice(0, constraints.maxWords).join(' ').replace(/[,;:\-]+$/, '');
                if (!/[.!?]$/.test(res) && (!constraints.maxChars || res.length < constraints.maxChars)) res += '.';
            }
        }

        if (constraints.maxChars > 0 && res.length > constraints.maxChars) {
            const sub = res.slice(0, constraints.maxChars);
            const lastPunct = Math.max(sub.lastIndexOf('.'), sub.lastIndexOf('!'), sub.lastIndexOf('?'));

            if (lastPunct >= (constraints.minChars || 0) && lastPunct > sub.length * 0.45) {
                res = sub.slice(0, lastPunct + 1).trim();
            } else {
                const subForPeriod = res.slice(0, Math.max(1, constraints.maxChars - 1));
                const lastSpace = subForPeriod.lastIndexOf(' ');
                if (lastSpace >= (constraints.minChars || 0) && lastSpace > 0) {
                    res = subForPeriod.slice(0, lastSpace).trim();
                    if (!/[.!?]$/.test(res) && res.length < constraints.maxChars) res += '.';
                } else {
                    res = sub.trim();
                }
            }
        }
        return res;
    }

    function clearTargetContent(target) {
        if (abortRequested || !target) return;
        focusTextTarget(target);
        if (target.isContentEditable) {
            if ((target.textContent || '').length === 0) return;
            const range = document.createRange();
            range.selectNodeContents(target);
            const sel = window.getSelection();
            if (sel) {
                sel.removeAllRanges();
                sel.addRange(range);
            }
            try { document.execCommand('delete', false, null); } catch (e) {}
            if (target.textContent.length > 0) target.textContent = '';
            target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }));
            target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        } else {
            const prevVal = target.value || '';
            if (prevVal.length === 0) return;
            const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) {
                setter.call(target, '');
            } else {
                target.value = '';
            }
            const tracker = target._valueTracker;
            if (tracker) tracker.setValue(prevVal);
            target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }));
            target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        }
    }

    function extractDOMConstraints(target, promptText = '') {
        let minChars = parseInt(target.getAttribute('minlength'), 10) || 0;
        let maxChars = parseInt(target.getAttribute('maxlength'), 10) || 0;
        if (maxChars <= 0 || maxChars > 50000) maxChars = 0;

        let minWords = 0;
        let maxWords = 0;

        let scanText = promptText + ' ';
        const describedIds = (target.getAttribute('aria-describedby') || '').trim().split(/\s+/).filter(Boolean);
        const root = target.getRootNode ? target.getRootNode() : document;
        for (const id of describedIds) {
            try {
                const ref = (root.getElementById ? root.getElementById(id) : null) || document.getElementById(id);
                if (ref) scanText += ' ' + (ref.innerText || '');
            } catch (e) {}
        }
        let node = target.parentElement;
        for (let i = 0; i < 4 && node; i++) {
            scanText += ' ' + (node.innerText || '');
            node = node.parentElement;
        }

        const minCharMatch = scanText.match(/(?:minimum|at\s+least)\s+(?:of\s+)?(\d+)\s*(?:characters?|chars?)\b/i);
        if (minCharMatch) minChars = Math.max(minChars, parseInt(minCharMatch[1], 10));

        const applyMaxCharsCap = (parsed) => {
            if (parsed > 0) maxChars = maxChars > 0 ? Math.min(maxChars, parsed) : parsed;
        };
        const maxCharMatch = scanText.match(/(?:maximum|max(?:\s+of)?|up\s+to|no\s+more\s+than|under|below|less\s+than|limit(?:\s+of|:)?)\s*(\d+)\s*(?:characters?|chars?)\b|\b(\d+)[\s-]*(?:character|char)\s*(?:limit|max|maximum)\b/i);
        if (maxCharMatch) applyMaxCharsCap(parseInt(maxCharMatch[1] || maxCharMatch[2], 10));
        const slashCharMatch = scanText.match(/\b\d+\s*\/\s*(\d+)\s*(?:characters?|chars?)\b/i);
        if (slashCharMatch) applyMaxCharsCap(parseInt(slashCharMatch[1], 10));
        const currentLen = (target.isContentEditable ? target.textContent : target.value || '').trim().length;
        if (currentLen === 0) {
            const bareCounterMatch = scanText.match(/(?:^|\s)0\s*\/\s*(\d{2,4})(?:\s|$)/);
            if (bareCounterMatch) applyMaxCharsCap(parseInt(bareCounterMatch[1], 10));
            const remCharMatch = scanText.match(/\b(\d+)\s*(?:characters?|chars?)\s*(?:remaining|left)\b/i);
            if (remCharMatch) applyMaxCharsCap(parseInt(remCharMatch[1], 10));
        }
        if (/questmindshare/i.test(location.hostname) && minChars < 100) {
            applyMaxCharsCap(100);
        }

        const minWordMatch = scanText.match(/(?:minimum|at\s+least)\s+(?:of\s+)?(\d+)\s*words?\b/i);
        if (minWordMatch) minWords = parseInt(minWordMatch[1], 10);

        const maxWordMatch = scanText.match(/(?:maximum|max(?:\s+of)?|up\s+to|no\s+more\s+than|under|below|less\s+than|limit(?:\s+of|:)?)\s*(\d+)\s*words?\b/i);
        if (maxWordMatch) maxWords = parseInt(maxWordMatch[1], 10);
        const slashWordMatch = scanText.match(/\b\d+\s*\/\s*(\d+)\s*words?\b/i);
        if (slashWordMatch) {
            const pw = parseInt(slashWordMatch[1], 10);
            if (pw > 0) maxWords = maxWords > 0 ? Math.min(maxWords, pw) : pw;
        }

        const rawMinVal = target.getAttribute('min');
        const rawMaxVal = target.getAttribute('max');
        const minVal = rawMinVal !== null && rawMinVal !== '' && !isNaN(Number(rawMinVal)) ? Number(rawMinVal) : null;
        const maxVal = rawMaxVal !== null && rawMaxVal !== '' && !isNaN(Number(rawMaxVal)) ? Number(rawMaxVal) : null;
        const placeholderText = (target.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim();
        const { exampleValue, exampleDigitLen, exampleHasLetters, exampleHasHyphenCode } = extractStructuredFormatExample(placeholderText, scanText);
        const isFiveDigitZip = /\b(5-digit|five-digit|zip\s*code|zipcode|postal\s*code|post\s*code|postcode)\b/i.test(scanText) &&
            !exampleHasLetters &&
            !exampleHasHyphenCode &&
            (!exampleDigitLen || exampleDigitLen === 5);
        const ddMmYyyy = /\bdd\/mm\/yyyy\b/i.test(scanText);
        const mmDdYyyy = !ddMmYyyy && /\bmm\/dd\/yyyy\b/i.test(scanText);
        const isTextarea = target.tagName === 'TEXTAREA';
        const inputSize = !isTextarea ? (parseInt(target.getAttribute('size'), 10) || 0) : 0;
        const textareaRows = isTextarea ? (parseInt(target.getAttribute('rows'), 10) || 0) : 0;
        let inputWidthPx = 0;
        try { inputWidthPx = Math.round(target.getBoundingClientRect().width || 0); } catch (e) {}

        return { minChars, maxChars, minWords, maxWords, minVal, maxVal, isFiveDigitZip, ddMmYyyy, mmDdYyyy, isTextarea, inputSize, textareaRows, inputWidthPx, placeholderText, exampleValue, exampleDigitLen, exampleHasLetters, exampleHasHyphenCode };
    }

    function calculateTypingDelay(char, prevChar) {
        const mult = isCpxResearchHost() ? 1.35 : 1;
        if (/[.!?]/.test(prevChar)) return Math.round(randomBetween(SPD.typeSentence[0], SPD.typeSentence[1]) * mult);
        if (/[,;:]/.test(prevChar)) return Math.round(randomBetween(SPD.typeComma[0], SPD.typeComma[1]) * mult);
        if (char === ' ') return Math.round(randomBetween(SPD.typeSpace[0], SPD.typeSpace[1]) * mult);
        if (Math.random() < 0.04) return Math.round(randomBetween(SPD.typeComma[0], SPD.typeComma[1]) * mult);
        return Math.round(randomBetween(SPD.typeBase[0], SPD.typeBase[1]) * mult);
    }

    const PUNCT_KEY_MAP = {
        ' ': ['Space', 32, false],
        '\n': ['Enter', 13, false],
        '-': ['Minus', 189, false],
        '_': ['Minus', 189, true],
        '=': ['Equal', 187, false],
        '+': ['Equal', 187, true],
        '[': ['BracketLeft', 219, false],
        '{': ['BracketLeft', 219, true],
        ']': ['BracketRight', 221, false],
        '}': ['BracketRight', 221, true],
        '\\': ['Backslash', 220, false],
        '|': ['Backslash', 220, true],
        ';': ['Semicolon', 186, false],
        ':': ['Semicolon', 186, true],
        "'": ['Quote', 222, false],
        '"': ['Quote', 222, true],
        ',': ['Comma', 188, false],
        '<': ['Comma', 188, true],
        '.': ['Period', 190, false],
        '>': ['Period', 190, true],
        '/': ['Slash', 191, false],
        '?': ['Slash', 191, true],
        '`': ['Backquote', 192, false],
        '~': ['Backquote', 192, true],
        '!': ['Digit1', 49, true],
        '@': ['Digit2', 50, true],
        '#': ['Digit3', 51, true],
        '$': ['Digit4', 52, true],
        '%': ['Digit5', 53, true],
        '^': ['Digit6', 54, true],
        '&': ['Digit7', 55, true],
        '*': ['Digit8', 56, true],
        '(': ['Digit9', 57, true],
        ')': ['Digit0', 48, true]
    };

    function resolveKeyDescriptor(char) {
        if (/^[a-z]$/.test(char)) {
            const upper = char.toUpperCase();
            return { key: char, code: `Key${upper}`, keyCode: upper.charCodeAt(0), shiftKey: false };
        }
        if (/^[A-Z]$/.test(char)) {
            return { key: char, code: `Key${char}`, keyCode: char.charCodeAt(0), shiftKey: true };
        }
        if (/^[0-9]$/.test(char)) {
            return { key: char, code: `Digit${char}`, keyCode: char.charCodeAt(0), shiftKey: false };
        }
        const mapped = PUNCT_KEY_MAP[char];
        if (mapped) {
            return { key: char, code: mapped[0], keyCode: mapped[1], shiftKey: mapped[2] };
        }
        return { key: char, code: '', keyCode: char.toUpperCase().charCodeAt(0) || 0, shiftKey: false };
    }

    async function simulateTyping(target, text, constraints = {}) {
        if (abortRequested || !target) return;
        focusTextTarget(target);
        let prevChar = '';

        for (let i = 0; i < text.length; i++) {
            if (abortRequested || !target.isConnected) break;
            const currentLen = target.isContentEditable ? (target.textContent?.length || 0) : (target.value?.length || 0);
            if (constraints.maxChars > 0 && currentLen >= constraints.maxChars) break;

            const char = text[i];
            if (document.activeElement !== target) {
                try { target.focus({ preventScroll: true }); } catch (e) { try { target.focus(); } catch (e2) {} }
            }

            const kd = resolveKeyDescriptor(char);
            if (kd.shiftKey) {
                target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft', keyCode: 16, which: 16, location: 1, shiftKey: true, bubbles: true, cancelable: true, composed: true }));
            }

            const keyInit = { key: kd.key, code: kd.code, keyCode: kd.keyCode, which: kd.keyCode, shiftKey: kd.shiftKey, bubbles: true, cancelable: true, composed: true };
            target.dispatchEvent(new KeyboardEvent('keydown', keyInit));
            if (char !== '\n') {
                const cpCode = char.charCodeAt(0);
                target.dispatchEvent(new KeyboardEvent('keypress', { key: kd.key, code: kd.code, keyCode: cpCode, which: cpCode, charCode: cpCode, shiftKey: kd.shiftKey, bubbles: true, cancelable: true, composed: true }));
            }
            try {
                target.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType: char === '\n' ? 'insertLineBreak' : 'insertText', data: char }));
            } catch (e) {}

            if (target.isContentEditable) {
                const beforeLen = target.textContent?.length || 0;
                let inserted = false;
                if (document.activeElement === target) {
                    try { inserted = document.execCommand('insertText', false, char); } catch (e) { inserted = false; }
                }
                const afterLen = target.textContent?.length || 0;
                if (!inserted || afterLen <= beforeLen) {
                    insertFallback(target, char, constraints);
                }
            } else {
                insertFallback(target, char, constraints);
            }

            // Realistic key hold dwell (keydown -> keyup)
            await abortableSleep(pickRangeDelay(SPD.keyDwell));
            if (abortRequested || !target.isConnected) break;

            target.dispatchEvent(new KeyboardEvent('keyup', keyInit));
            if (kd.shiftKey) {
                target.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', code: 'ShiftLeft', keyCode: 16, which: 16, location: 1, shiftKey: false, bubbles: true, composed: true }));
            }

            const flightDelay = calculateTypingDelay(char, prevChar);
            prevChar = char;
            await abortableSleep(flightDelay);
        }

        if (!constraints.keepFocus) {
            target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            target.dispatchEvent(new Event('blur', { bubbles: true }));
            try { target.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); } catch (e) {}
            try { if (document.activeElement === target) target.blur(); } catch (e) {}
        }
    }

    function insertFallback(target, char, constraints = {}) {
        if (abortRequested || !target) return;
        if (target.isContentEditable) {
            const currentLen = target.textContent?.length || 0;
            if (constraints.maxChars > 0 && currentLen >= constraints.maxChars) return;

            const sel = window.getSelection();
            if (sel && sel.rangeCount > 0 && target.contains(sel.anchorNode)) {
                const range = sel.getRangeAt(0);
                range.deleteContents();
                const node = document.createTextNode(char);
                range.insertNode(node);
                range.setStartAfter(node);
                range.collapse(true);
                sel.removeAllRanges();
                sel.addRange(range);
            } else {
                target.textContent += char;
            }
        } else {
            const val = target.value || '';
            if (constraints.maxChars > 0 && val.length >= constraints.maxChars) return;

            let start = val.length;
            let end = val.length;
            try {
                if (typeof target.selectionStart === 'number' && typeof target.selectionEnd === 'number') {
                    start = target.selectionStart;
                    end = target.selectionEnd;
                }
            } catch (e) {}

            const updated = val.slice(0, start) + char + val.slice(end);
            const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const set = Object.getOwnPropertyDescriptor(proto, 'value')?.set;

            if (set) {
                set.call(target, updated);
            } else {
                target.value = updated;
            }

            const tracker = target._valueTracker;
            if (tracker) tracker.setValue(val);

            try {
                target.selectionStart = target.selectionEnd = start + char.length;
            } catch (e) {}
        }

        target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: char }));
    }

    function extractMaxSelectionCap(text) {
        if (!text) return null;
        const wordMap = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
        const m = String(text).match(/(?:up\s+to|at\s+most|no\s+more\s+than|max(?:imum)?(?:\s+of)?|select\s+only|choose\s+only|pick\s+only|top)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/i);
        if (!m) return null;
        const raw = m[1].toLowerCase();
        const n = /^\d+$/.test(raw) ? parseInt(raw, 10) : (wordMap[raw] || null);
        return (n && n > 0) ? n : null;
    }

    function sanitizeMultiSelectIndices(selectedIndices, choices, maxCap = null) {
        if (selectedIndices.length <= 1) return selectedIndices;

        const regularIndices = [];
        const exclusiveIndices = [];

        for (const idx of selectedIndices) {
            const text = (choices[idx]?.text || '').toLowerCase().trim();
            const isExclusive = /^(none|none of the above|i did not|no,?\s+none|n\/a|not applicable|don'?t know|prefer not to answer)\b/i.test(text);
            const isOther = /^other\b/i.test(text);

            if (isExclusive) {
                exclusiveIndices.push(idx);
            } else if (!isOther) {
                regularIndices.push(idx);
            }
        }

        let res = regularIndices.length > 0
            ? regularIndices
            : (exclusiveIndices.length > 0 ? [exclusiveIndices[0]] : selectedIndices);
        if (maxCap && res.length > maxCap) res = res.slice(0, maxCap);
        return res;
    }

    function detectTrapDirective(prompt, choices) {
        if (!prompt || !choices || choices.length === 0) return -1;
        const patterns = [
            /(?:select|choose|pick|click|mark|check|answer)\s+(?:the\s+(?:option|answer|box)\s+(?:for\s+)?)?["'“‘]([^"'”’]+)["'”’]/i,
            /(?:select|choose|pick|click|mark)\s+([A-Za-z0-9\s/-]+?)\s+(?:from the options|from below|as the answer|as your answer|below|to continue|for this question|on this row)/i,
            /(?:for\s+this\s+(?:row|question|item),?\s*)?(?:please\s+)?(?:select|choose|pick|click|mark)\s+([A-Za-z0-9\s/-]+?)(?:\.|,|!|$)/i,
            /select\s+option\s+([A-Za-z0-9]+)/i
        ];

        for (const pat of patterns) {
            const m = prompt.match(pat);
            if (m && m[1]) {
                const target = m[1].toLowerCase().trim().replace(/[.,!?;:]+$/, '');
                if (!target) continue;

                const idx = choices.findIndex(c => c.text.toLowerCase().trim() === target);
                if (idx !== -1) return idx;
            }
        }
        return -1;
    }

    async function executeMultipleChoice(prompt, choices, stampPrompt = '', targetEl = null) {
        try {
            updateHUD('Deciding option...', 'working');
            const imagePart = await extractImageInlineData(findQuestionImageNearElement(targetEl || choices[0]?.target));
            const selectedIndices = await queryGeminiForChoice(prompt, choices, imagePart);
            if (abortRequested) return;

            if (!selectedIndices || selectedIndices.length === 0) {
                updateHUD('No option selected', 'error', 3000);
                return;
            }

            const isCheckboxGroup = choices.some(c => c.input && c.input.type === 'checkbox');
            const selectedSet = new Set(selectedIndices);
            if (isCheckboxGroup) {
                for (let i = 0; i < choices.length; i++) {
                    if (abortRequested) return;
                    if (choices[i]?.input?.checked && !selectedSet.has(i)) {
                        await triggerNativeClick(choices[i].target, choices[i].input, choices[i].label, false);
                        await abortableSleep(pickRangeDelay(SPD.betweenClicks));
                    }
                }
            }

            const chosenTexts = [];
            for (const idx of selectedIndices) {
                if (abortRequested) return;
                if (choices[idx]) {
                    chosenTexts.push(choices[idx].text);
                    if (!isCheckboxGroup || !choices[idx].input?.checked) {
                        await triggerNativeClick(choices[idx].target, choices[idx].input, choices[idx].label);
                        await abortableSleep(pickRangeDelay(SPD.betweenClicks));
                    }
                    stampCustomChoiceSelected(choices[idx], stampPrompt || prompt);
                    await handleSpecifyInputForChoice(choices[idx], prompt);
                }
            }

            if (!abortRequested) {
                if (chosenTexts.length > 0) recordSessionAnswer(stampPrompt || prompt, chosenTexts.join(', '));
                const chosenLabels = selectedIndices.map(i => choices[i]?.text).filter(Boolean).join(', ');
                updateHUD(`Selected: ${chosenLabels.slice(0, 28)}...`, 'active', 3000);
            }
        } catch (err) {
            if (abortRequested) return;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
        }
    }

    function matchLargeChoiceByText(choices, rawTarget) {
        if (!choices || choices.length === 0 || !rawTarget) return -1;
        const target = String(rawTarget).trim();
        if (!target) return -1;
        const tLower = target.toLowerCase();
        const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const tNorm = norm(target);
        const tCompact = tNorm.replace(/\s+/g, '');

        // 1. Exact text or normalized match
        let idx = choices.findIndex(c => c.text.toLowerCase() === tLower);
        if (idx !== -1) return idx;
        idx = choices.findIndex(c => norm(c.text) === tNorm || norm(c.text).replace(/\s+/g, '') === tCompact);
        if (idx !== -1) return idx;

        // 2. Token-overlap + substring scorer (prefers exact/shorter matches like "Apple iPhone 13" over "Apple iPhone 13 Pro Max")
        const tTokens = tNorm.split(' ').filter(Boolean);
        let bestIdx = -1;
        let bestScore = 0;
        for (let i = 0; i < choices.length; i++) {
            const cNorm = norm(choices[i].text);
            if (!cNorm) continue;
            const cTokens = cNorm.split(' ').filter(Boolean);
            const cSet = new Set(cTokens);
            let matched = 0;
            for (const tok of tTokens) {
                if (cSet.has(tok)) matched++;
            }
            if (matched === 0) continue;
            let score = (matched / Math.max(tTokens.length, 1)) * 100 - Math.abs(cTokens.length - tTokens.length) * 4;
            if (cNorm.includes(tNorm)) score += 25;
            if (tNorm.includes(cNorm)) score += 15;
            if (score > bestScore) {
                bestScore = score;
                bestIdx = i;
            }
        }
        return bestScore >= 40 ? bestIdx : -1;
    }

    function queryGeminiForChoice(prompt, choices, imagePart = null) {
        return new Promise((resolve, reject) => {
            const isMultiSelect = /select all|all that apply|which of the following|any of the following|choose all/i.test(prompt) ||
                                  (choices[0]?.input && choices[0].input.type === 'checkbox') ||
                                  (choices[0]?.target && choices[0].target.getAttribute('role') === 'checkbox');

            // Large choice galleries (>80 items, e.g. 1,200+ phone models): ask Gemini for the exact name & match locally
            if (!isMultiSelect && choices.length > 80) {
                const sampleCount = 14;
                const step = Math.max(1, Math.floor(choices.length / sampleCount));
                const samples = [];
                for (let i = 0; i < choices.length && samples.length < sampleCount; i += step) {
                    samples.push(choices[i].text.slice(0, 60));
                }
                const userContent = `Q: ${String(prompt || '').slice(0, 420)}\nTotal options: ${choices.length} (examples: ${samples.join(' | ')}).\nPick one realistic, mainstream option matching your persona and prior answers.`;
                const systemInstruction = `${buildConsistencySystemPrefix()}Return strictly JSON with the exact item name (e.g. {"value":"Apple iPhone 13"} or {"value":"Samsung Galaxy S22"}). Avoid Other/None.`;
                callGeminiJSON(userContent, systemInstruction, 64)
                    .then((res) => {
                        const val = typeof res?.value === 'string' ? res.value.trim() : '';
                        let matchedIdx = matchLargeChoiceByText(choices, val);
                        if (matchedIdx === -1) {
                            matchedIdx = choices.findIndex(c => /\b(iphone\s*1[2-5]|galaxy\s*s2[1-4]|pixel\s*[6-8])\b/i.test(c.text));
                        }
                        if (matchedIdx === -1) matchedIdx = Math.floor(choices.length * 0.15);
                        resolve([matchedIdx]);
                    })
                    .catch(reject);
                return;
            }

            const choicesFormatted = choices.map((c, i) => `${i}:${c.text.slice(0, 90)}`).join('\n');
            const userContent = `Q: ${String(prompt || '').slice(0, 420)}${imagePart ? '\n[See attached image]' : ''}\nOpts:\n${choicesFormatted}`;

            const systemInstruction = `${buildConsistencySystemPrefix()}Survey ${isMultiSelect ? 'MULTI (2-4 realistic mainstream idxs unless capped/factual)' : 'SINGLE (1 idx)'}. Obey trap/attention checks. Match persona/prior answers. SCREENER RULES: (1) On industry-exclusion Qs (do you/household work in market research, advertising, marketing, PR, media, journalism), ALWAYS pick "None of the above"/"No". (2) On non-trap qualifier Qs (primary shopper, decision-maker, recent buyer/user of a category), lean toward qualifying answers ("Yes", primary/shared decision-maker, regular use) without contradicting persona/prior answers. Avoid Other/None when real brands/items exist. Vary scales mid-positive (not always 0). JSON only: {"selected":[idx]}`;

            const userParts = imagePart
                ? [{ inlineData: imagePart }, { text: userContent }]
                : [{ text: userContent }];

            const body = {
                contents: [{ parts: userParts }],
                systemInstruction: { parts: [{ text: systemInstruction }] },
                generationConfig: {
                    temperature: 0.35,
                    maxOutputTokens: 96,
                    responseMimeType: "application/json"
                }
            };

            sendGeminiRequestWithRetry(body)
                .then((data) => {
                    const rawText = extractCandidateText(data);
                    if (!rawText) {
                        reject(new Error('Empty response from model.'));
                        return;
                    }

                    const parsed = parseModelJSON(rawText);
                    const rawIndices = Array.isArray(parsed.selected) ? parsed.selected : [parseInt(parsed.selected, 10)];
                    const validIndices = rawIndices.map(n => parseInt(n, 10)).filter(n => !isNaN(n) && n >= 0 && n < choices.length);
                    const sanitized = sanitizeMultiSelectIndices(validIndices, choices, extractMaxSelectionCap(prompt));
                    resolve(sanitized);
                })
                .catch(reject);
        });
    }

    async function triggerNativeClick(target, input, label = null, desiredChecked = true) {
        if (abortRequested) return;
        const resolvedLabel = label || findLabelForInput(input);
        const visibleLabel = (resolvedLabel && isElementVisible(resolvedLabel)) ? resolvedLabel : null;
        const primaryNode = visibleLabel || target || input;
        if (!primaryNode) return;

        const preRect = primaryNode.getBoundingClientRect();
        const needsCenter = !input && (preRect.top < 70 || preRect.bottom > window.innerHeight - 90);
        primaryNode.scrollIntoView({ behavior: 'auto', block: needsCenter ? 'center' : 'nearest' });

        const rect = primaryNode.getBoundingClientRect();
        // Randomize click coordinates off exact geometric center within inner 50% of hit box
        const jitterX = (Math.random() - 0.5) * Math.max(0, Math.min(rect.width * 0.44, 48));
        const jitterY = (Math.random() - 0.5) * Math.max(0, Math.min(rect.height * 0.44, 14));
        const cx = rect.left + rect.width / 2 + jitterX;
        const cy = rect.top + rect.height / 2 + jitterY;

        const root = primaryNode.getRootNode ? primaryNode.getRootNode() : document;
        const pointFinder = typeof root.elementFromPoint === 'function' ? root : document;
        let hitEl = (cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight)
            ? pointFinder.elementFromPoint(cx, cy)
            : null;
        if (hitEl && isHudElement(hitEl)) hitEl = null;

        let clickNode = (hitEl && (primaryNode === hitEl || primaryNode.contains(hitEl))) ? hitEl : primaryNode;
        if (!input && hitEl && hitEl !== clickNode) {
            const hitInteractive = (hitEl.getAttribute?.('tabindex') === '0' || window.getComputedStyle(hitEl).cursor === 'pointer');
            if ((target && (target === hitEl || target.contains(hitEl))) || hitInteractive) {
                clickNode = hitEl;
            }
        }
        if (typeof SVGElement !== 'undefined' && clickNode instanceof SVGElement) {
            clickNode = clickNode.closest('button, a, [role="button"], label, [tabindex]') || primaryNode;
        }
        if (!input && primaryNode.tagName === 'BUTTON') {
            clickNode = primaryNode;
        }
        mouseX = cx;
        mouseY = cy;
        await abortableSleep(randomBetween(20, 48));
        if (abortRequested) return;

        const mouseOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy };

        const fireEventsOn = async (node) => {
            if (!node || abortRequested) return;
            try { node.dispatchEvent(new PointerEvent('pointerdown', mouseOpts)); } catch (e) {}
            try { node.dispatchEvent(new MouseEvent('mousedown', mouseOpts)); } catch (e) {}
            if (typeof node.focus === 'function') {
                try { node.focus({ preventScroll: true }); } catch (e) { node.focus(); }
            }
            await abortableSleep(randomBetween(42, 88));
            if (abortRequested) return;
            try { node.dispatchEvent(new PointerEvent('pointerup', mouseOpts)); } catch (e) {}
            try { node.dispatchEvent(new MouseEvent('mouseup', mouseOpts)); } catch (e) {}
            try {
                if (typeof node.click === 'function') {
                    node.click();
                } else {
                    node.dispatchEvent(new MouseEvent('click', mouseOpts));
                }
            } catch (e) {}
        };

        await fireEventsOn(clickNode);
        if (abortRequested) return;

        if (input && (input.type === 'radio' || input.type === 'checkbox')) {
            const wantChecked = input.type === 'radio' ? true : desiredChecked;
            if (wantChecked) {
                if (!input.checked) {
                    try { input.click(); } catch (e) {}
                }
                if (!input.checked) {
                    input.checked = true;
                    const tracker = input._valueTracker;
                    if (tracker) tracker.setValue(false);
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    input.dispatchEvent(new Event('change', { bubbles: true }));

                    const elementsToMark = [resolvedLabel, target, input].filter(Boolean);
                    for (const el of elementsToMark) {
                        if (el.hasAttribute('aria-checked')) el.setAttribute('aria-checked', 'true');
                        if (el.classList.contains('q-radio') || el.classList.contains('q-checkbox') || el.tagName === 'LABEL') {
                            el.classList.add('q-checked');
                            if (el.classList.contains('p-radio-label') || el.classList.contains('p-checkbox-label')) {
                                el.classList.add('p-checked');
                            }
                        }
                    }
                }
            } else {
                if (input.checked) {
                    try { input.click(); } catch (e) {}
                }
                if (input.checked) {
                    input.checked = false;
                    const tracker = input._valueTracker;
                    if (tracker) tracker.setValue(true);
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    input.dispatchEvent(new Event('change', { bubbles: true }));

                    const elementsToUnmark = [resolvedLabel, target, input].filter(Boolean);
                    for (const el of elementsToUnmark) {
                        if (el.hasAttribute('aria-checked')) el.setAttribute('aria-checked', 'false');
                        el.classList.remove('q-checked', 'p-checked');
                    }
                }
            }
        } else if (!input && target) {
            if (target !== clickNode && target.getAttribute('aria-checked') === 'false') {
                await fireEventsOn(target);
            } else {
                const uncheckedCtrl = target.querySelectorAll('[role="radio"][aria-checked="false"], [role="checkbox"][aria-checked="false"]');
                if (uncheckedCtrl.length === 1 && uncheckedCtrl[0] !== clickNode) {
                    await fireEventsOn(uncheckedCtrl[0]);
                }
            }
        }
    }

    async function executeSelectDropdown(selectEl, promptText) {
        const choices = getValidSelectChoices(selectEl);
        if (choices.length === 0) return;

        try {
            const quickMatch = tryQuickMatchSelectFromProfile(selectEl, promptText, choices);
            if (quickMatch) {
                await applySelectChoice(selectEl, quickMatch);
                recordSessionAnswer(promptText, quickMatch.text);
                updateHUD(`Selected: ${quickMatch.text.slice(0, 26)}`, 'active', 2400);
                return;
            }
            updateHUD('Selecting dropdown...', 'working');
            let chosen = null;
            if (choices.length > 80) {
                chosen = await queryGeminiForLargeSelect(selectEl, promptText, choices);
                if (abortRequested) return;
            } else {
                const selectedIndices = await queryGeminiForChoice(promptText, choices);
                if (abortRequested) return;
                if (!selectedIndices || selectedIndices.length === 0) return;
                chosen = choices[selectedIndices[0]] || choices[0];
            }
            await applySelectChoice(selectEl, chosen);
            recordSessionAnswer(promptText, chosen.text);
            updateHUD(`Selected: ${chosen.text.slice(0, 26)}`, 'active', 3000);
        } catch (err) {
            if (abortRequested) return;
            lastSolveHadError = true;
            updateHUD(`Error: ${err.message}`, 'error', 4500);
            console.error('[Gemini Typer]', err);
        }
    }

    function extractRowLabelForInput(input) {
        let curr = input.parentElement;
        for (let i = 0; i < 4 && curr && curr !== document.body; i++) {
            const labelEl = curr.querySelector('label, th, td:first-child, [class*="label" i], [class*="text" i], [class*="title" i], strong, b');
            if (labelEl && !labelEl.contains(input)) {
                const txt = (labelEl.innerText || '').replace(/\s+/g, ' ').trim();
                if (txt.length > 2 && txt.length < 200) return txt;
            }
            let prev = input.previousElementSibling;
            while (prev) {
                const txt = (prev.innerText || '').replace(/\s+/g, ' ').trim();
                if (txt.length > 2 && txt.length < 200) return txt;
                prev = prev.previousElementSibling;
            }
            curr = curr.parentElement;
        }
        return '';
    }

    function getMatrixColumnHeaderForCell(inp) {
        if (!inp) return '';
        const td = inp.closest('td, th');
        const tr = inp.closest('tr');
        const table = inp.closest('table');
        if (!td || !tr || !table) return '';

        let targetColStart = 0;
        for (const cell of Array.from(tr.children)) {
            if (window.getComputedStyle(cell).display === 'none') continue;
            if (cell === td) break;
            targetColStart += (cell.colSpan || 1);
        }

        const headerRows = [];
        const seenRows = new Set();
        const theadRows = Array.from(table.querySelectorAll('thead tr'));
        const candidateRows = theadRows.length > 0 ? theadRows : Array.from(table.querySelectorAll('tr'));
        for (const hRow of candidateRows) {
            if (hRow === tr || seenRows.has(hRow)) break;
            seenRows.add(hRow);
            if (window.getComputedStyle(hRow).display === 'none') continue;
            if (hRow.classList.contains('rowGroup') || hRow.querySelectorAll('th, td').length < 2) continue;
            // Never treat a preceding data row containing form inputs as a column header row
            if (hRow.querySelector('input:not([type="hidden"]), select, textarea, [role="radio"], [role="checkbox"]')) continue;
            headerRows.push(hRow);
        }
        // Prefer the most specific bottom-most header row above the data row (skipping broad colGroup banners first)
        for (let i = headerRows.length - 1; i >= 0; i--) {
            const hRow = headerRows[i];
            let cursor = 0;
            for (const hCell of Array.from(hRow.children)) {
                if (window.getComputedStyle(hCell).display === 'none') continue;
                const span = hCell.colSpan || 1;
                if (targetColStart >= cursor && targetColStart < cursor + span) {
                    const txt = (hCell.innerText || '').replace(/\s+/g, ' ').trim();
                    if (txt.length > 0 && txt.length < 120) return txt;
                    break;
                }
                cursor += span;
            }
        }
        return '';
    }

    function getLabelForInput(inp, resolvedLabel = null) {
        if (resolvedLabel && (resolvedLabel.innerText || '').trim()) {
            return resolvedLabel.innerText.trim();
        }
        const ariaLabelledBy = inp.getAttribute('aria-labelledby');
        if (ariaLabelledBy) {
            const root = inp.getRootNode ? inp.getRootNode() : document;
            const parts = ariaLabelledBy.trim().split(/\s+/).map(id => {
                const el = (root.getElementById ? root.getElementById(id) : null) || document.getElementById(id);
                return el ? (el.innerText || '').trim() : '';
            }).filter(Boolean);
            if (parts.length > 0) return parts.join(' ');
        }
        const directAria = (inp.getAttribute('aria-label') || inp.title || '').trim();
        if (directAria) return directAria;

        const colHeader = getMatrixColumnHeaderForCell(inp);
        if (colHeader) return colHeader;

        const cell = inp.closest('.cm-response-container, td, li, [class*="choice" i], [class*="option" i], [class*="item" i]');
        if (cell && cell.querySelectorAll('input[type="radio"], input[type="checkbox"]').length === 1) {
            const txt = (cell.innerText || '').trim();
            if (txt) return txt;
        }
        if (inp.id) {
            try {
                const root = inp.getRootNode ? inp.getRootNode() : document;
                const anyTextLbl = Array.from(root.querySelectorAll(`label[for="${CSS.escape(inp.id)}"]`))
                    .find(l => (l.textContent || '').trim().length > 0);
                if (anyTextLbl) return anyTextLbl.textContent.trim();
            } catch (e) {}
        }
        return '';
    }

    function extractPromptForSelect(selectEl, cachedInputs = null) {
        if (selectEl.id) {
            try {
                const root = selectEl.getRootNode ? selectEl.getRootNode() : document;
                const lbl = root.querySelector(`label[for="${CSS.escape(selectEl.id)}"]`);
                if (lbl && lbl.innerText.trim().length > 3) return lbl.innerText.trim();
            } catch (e) {}
        }
        const visualEl = getSelectVisualElement(selectEl);
        return extractPromptAboveGroup(visualEl, cachedInputs) || findPromptAboveElement(visualEl) || 'Select the most appropriate option';
    }

    function findPromptAboveElement(element) {
        let curr = element.parentElement;
        for (let i = 0; i < 8 && curr && curr !== document.body; i++) {
            const headers = curr.querySelectorAll('mat-label, h1, h2, h3, h4, legend, [role="heading"], .question-title, .QuestionText, .question-text, [class*="instruction" i], p');
            for (const header of headers) {
                if (header.contains(element) || !isElementVisible(header) || isHiddenOrPromptInjectionElement(header)) continue;
                const txt = (header.innerText || '').replace(/\s+/g, ' ').trim();
                if (txt.length > 6 && !isPromptInjectionText(txt)) {
                    return txt;
                }
            }
            curr = curr.parentElement;
        }
        return null;
    }

    function getActiveTarget() {
        let el = document.activeElement;
        while (el && el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
        }
        if (!el || el === document.body || el === document.documentElement || isHudElement(el)) return null;
        if (el.isContentEditable || el.tagName === 'TEXTAREA') return el;
        if (el.tagName === 'INPUT') {
            const t = (el.type || 'text').toLowerCase();
            if (!['radio', 'checkbox', 'button', 'submit', 'reset', 'hidden', 'range', 'file', 'image'].includes(t)) {
                return el;
            }
        }
        return null;
    }

    function isClippedByHorizontalContainer(el, rect) {
        if (!el || !rect || rect.width <= 0 || rect.height <= 0) return false;
        let curr = el.parentElement;
        for (let i = 0; i < 7 && curr && curr !== document.body && curr !== document.documentElement; i++) {
            const st = window.getComputedStyle(curr);
            if (st.overflowX === 'hidden' || st.overflowX === 'clip') {
                const ar = curr.getBoundingClientRect();
                if (ar.width > 0 && (rect.right <= ar.left + 2 || rect.left >= ar.right - 2)) {
                    return true;
                }
            }
            curr = curr.parentElement;
        }
        return false;
    }

    function isElementVisible(el) {
        if (!el) return false;
        if (el.closest('[inert], .cf-carousel__content-item[aria-hidden="true"], .cf-carousel__item[aria-hidden="true"], [role="tabpanel"][aria-hidden="true"]')) return false;
        const style = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const isNativeToggle = el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox');

        if (isNativeToggle) {
            if (style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity) > 0 && r.width >= 4 && r.height >= 4 && !isClippedByHorizontalContainer(el, r)) {
                return true;
            }
            const lbl = findLabelForInput(el);
            const firIcon = el.closest('td, th, .cell')?.querySelector('.fir-icon');
            const wrapper = el.closest('label, .cm-response-container, .cf-radio-answer, .cf-checkbox-answer, td.clickableCell, td, li, div');
            for (const container of [lbl, firIcon, wrapper]) {
                if (!container) continue;
                const cStyle = window.getComputedStyle(container);
                if (cStyle.display === 'none' || cStyle.visibility === 'hidden' || parseFloat(cStyle.opacity) === 0) continue;
                const cr = container.getBoundingClientRect();
                if (cr.width > 0 && cr.height > 0 && !isClippedByHorizontalContainer(container, cr)) return true;
            }
            return false;
        }

        if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
        return r.width > 0 && r.height > 0 && !isClippedByHorizontalContainer(el, r);
    }

    function cleanOptionText(str) {
        return (str || '').replace(/\s+/g, ' ').replace(/^[*•\s()-]+/, '').trim();
    }

    function separateQuestionAndOptionLines(lines) {
        let questionText = '';
        let splitIdx = 0;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const isQuestionOrInstruction =
                /\?|:$/.test(line) ||
                /^(which|what|how|who|where|when|why|please|select|choose|rate|do you|in the past|thinking about|to ensure|help us)/i.test(line) ||
                /all that apply|minimum \d+|characters/i.test(line);

            if (isQuestionOrInstruction && i < 3 && splitIdx === i) {
                questionText += (questionText ? ' ' : '') + line;
                splitIdx = i + 1;
            } else {
                break;
            }
        }

        const optionLines = (splitIdx > 0 && splitIdx < lines.length) ? lines.slice(splitIdx) : lines;
        return { questionText, optionLines };
    }

    function sanitizeChoices(choices, promptText) {
        const cleanPrompt = promptText.toLowerCase().replace(/[^a-z0-9]/g, '');
        const seenInputs = new Set();
        const results = [];

        for (const choice of choices) {
            const cleanText = choice.text.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (!cleanText || cleanText.length < 1) continue;

            if (cleanPrompt.includes(cleanText) && cleanText.length > 20) continue;
            if (/\?$/.test(choice.text.trim()) && choice.text.length > 25) continue;

            if (choice.input) {
                if (seenInputs.has(choice.input)) continue;
                seenInputs.add(choice.input);
            }
            results.push(choice);
        }
        return results;
    }

    function resolveChoicesFromHighlightedLines(lines) {
        const results = [];
        const seenTexts = new Set();

        for (const line of lines) {
            const cleanLine = line.replace(/^[*•\s\d.)-]+/, '').trim();
            if (!cleanLine || seenTexts.has(cleanLine)) continue;

            const xpath = `//*[not(self::script) and not(self::style) and text()[contains(normalize-space(.), ${JSON.stringify(cleanLine)})]]`;
            const snapshot = document.evaluate(xpath, document.body, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
            let targetEl = null;

            for (let i = 0; i < snapshot.snapshotLength; i++) {
                const item = snapshot.snapshotItem(i);
                if (item.offsetParent === null || isHudElement(item)) continue;
                if (item.matches('h1, h2, h3, h4, legend, .QuestionText, .question-text, [class*="header" i], [class*="title" i]')) continue;
                targetEl = item;
                break;
            }

            if (targetEl) {
                const row = targetEl.closest('tr, li, label, .cell, [class*="choice" i], [class*="option" i], [class*="element" i], div');
                if (!row) continue;

                const inputElement = row.querySelector('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="radio"], .fir-icon, .fir-checkbox');
                seenTexts.add(cleanLine);
                const clickTarget = targetEl.closest('label') || row || inputElement;
                results.push({ text: cleanLine, target: clickTarget, input: inputElement });
            }
        }
        return results;
    }

    function findQuestionHeaderNearRange() {
        const candidates = Array.from(document.querySelectorAll('h1, h2, h3, h4, legend, .QuestionText, .question-text, [class*="title" i], [class*="instruction" i], [class*="header" i], p, div'))
            .filter(h => isElementVisible(h) && !isHudElement(h) && h.children.length <= 2);

        for (const h of candidates) {
            const txt = (h.innerText || '').replace(/\s+/g, ' ').trim();
            if (txt.length > 8 && txt.length < 400) {
                if (txt.includes('?') || txt.endsWith(':') || /^(please select|which of|how often|what is|rate the|select all|to ensure|help us|thinking about|in the past|please list)/i.test(txt)) {
                    return txt;
                }
            }
        }
        return null;
    }

    function readSelfHealLogs() {
        try {
            const raw = gmGet(GM_KEY_SELF_HEAL_LOGS, '');
            const parsed = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
            return Array.isArray(parsed) ? parsed : [];
        } catch (e) {
            return [];
        }
    }

    function formatSelfHealLogsText(logs) {
        if (!logs.length) return 'No self-heal AI recovery events logged yet.\n';
        return logs.map((entry, idx) => {
            return [
                `============================================================`,
                `[${idx + 1}] ${entry.timestamp || ''} | Script: v${SCRIPT_VERSION} | Outcome: ${entry.outcome || 'unknown'} | Trigger: ${entry.triggerReason || ''}`,
                `URL: ${entry.url || ''}`,
                `Title: ${entry.title || ''}`,
                `Clicked / Actions: ${JSON.stringify(entry.actionsTaken || [])}`,
                `--- PAGE CONTEXT ---`,
                entry.userPrompt || '',
                `--- MODEL RAW RESPONSE ---`,
                entry.rawResponse || JSON.stringify(entry.parsedResponse || {}),
                ``
            ].join('\n');
        }).join('\n');
    }


    function exportSelfHealLogFile(notifyIfEmpty = false) {
        if (!isOnWelcomePage()) return;
        const logs = readSelfHealLogs();
        if (!logs.length) {
            if (notifyIfEmpty) updateHUD('No self-heal logs yet', 'info', 2500);
            return;
        }
        const text = formatSelfHealLogsText(logs);
        const filename = 'survey-solver-selfheal-log.txt';
        try {
            if (typeof GM_download === 'function') {
                const dataUrl = 'data:text/plain;charset=utf-8,' + encodeURIComponent(text);
                GM_download({
                    url: dataUrl,
                    name: filename,
                    saveAs: false,
                    conflictAction: 'overwrite',
                    onerror: () => {
                        try {
                            const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
                            const url = URL.createObjectURL(blob);
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = filename;
                            a.click();
                            setTimeout(() => URL.revokeObjectURL(url), 4000);
                        } catch (e) {}
                    }
                });
                return;
            }
        } catch (e) {}
        try {
            const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body?.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
        } catch (e) {}
    }

    function saveSelfHealLogEntry(entry) {
        try {
            const logs = readSelfHealLogs();
            logs.push(entry);
            gmSet(GM_KEY_SELF_HEAL_LOGS, JSON.stringify(logs.slice(-30)));
        } catch (e) {}
    }

    function extractCleanVisiblePageText(maxChars = 1800) {
        try {
            const root = document.body;
            if (!root) return '';
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
                acceptNode(node) {
                    if (!node || !node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
                    const parent = node.parentElement;
                    if (!parent || isHudElement(parent)) return NodeFilter.FILTER_REJECT;
                    if (parent.closest('script, style, noscript, template, nav, footer, [role="navigation"], [role="contentinfo"]')) return NodeFilter.FILTER_REJECT;
                    if (!isElementVisible(parent) || isHiddenOrPromptInjectionElement(parent)) return NodeFilter.FILTER_REJECT;
                    return NodeFilter.FILTER_ACCEPT;
                }
            });
            const chunks = [];
            let total = 0;
            let n;
            while ((n = walker.nextNode())) {
                const t = n.nodeValue.replace(/\s+/g, ' ').trim();
                if (!t || isPromptInjectionText(t)) continue;
                chunks.push(t);
                total += t.length + 1;
                if (total >= maxChars) break;
            }
            return chunks.join(' ').slice(0, maxChars).trim();
        } catch (e) {
            return '';
        }
    }

    function isElementInsideDetectedBlocks(el, blocks) {
        if (!el || !Array.isArray(blocks) || blocks.length === 0) return false;
        for (const b of blocks) {
            if (!b) continue;
            if (b.element && (b.element === el || b.element.contains(el) || el.contains(b.element))) return true;
            if (Array.isArray(b.choices)) {
                for (const c of b.choices) {
                    if ((c.target && (c.target === el || c.target.contains(el))) ||
                        (c.input && (c.input === el || c.input.contains(el))) ||
                        (c.wrapper && (c.wrapper === el || c.wrapper.contains(el)))) return true;
                }
            }
            if (Array.isArray(b.rows)) {
                for (const r of b.rows) {
                    if (r.input && (r.input === el || r.input.contains(el))) return true;
                    if (Array.isArray(r.choices)) {
                        for (const c of r.choices) {
                            if ((c.target && (c.target === el || c.target.contains(el))) ||
                                (c.input && (c.input === el || c.input.contains(el)))) return true;
                        }
                    }
                }
            }
            if (Array.isArray(b.inputs) && b.inputs.some(inp => inp === el || inp.contains(el))) return true;
            if (Array.isArray(b.cards) && b.cards.some(c => c === el || c.contains(el))) return true;
            if (Array.isArray(b.buttons) && b.buttons.some(btn => btn === el || btn.contains(el))) return true;
        }
        return false;
    }

    function assessDetectionUncertainty(roots, allBlocks) {
        if (isOnWelcomePage() || isOfferWallPage(roots) || isNonGainOfferWallPage(roots) || detectAyetScreenoutPage(roots)) return { uncertain: false, reason: '' };
        // Give async pre-survey questionnaires (e.g. offers.cpx-research.com) a moment to mount before falling back to AI
        const bootGraceMs = isCpxResearchHost() ? 5500 : 3500;
        if (allBlocks.length === 0 && typeof performance !== 'undefined' && performance.now() < bootGraceMs) {
            return { uncertain: false, reason: '' };
        }
        if (allBlocks.length === 0 && detectLoadingIndicatorOnPage(roots)) {
            return { uncertain: false, reason: '' };
        }
        if (detectBlockingCaptcha(roots, allBlocks.length > 0)) return { uncertain: false, reason: '' };
        if (detectEndOfSurveyPage(roots) || detectSurveyFailureEndPage(roots) || detectEmailOrSmsVerificationGate(roots)) return { uncertain: false, reason: '' };
        const qualifyNextBtn = findNextOrSubmitButton(roots);
        if (allBlocks.length === 0 && qualifyNextBtn) {
            const qualifyBtnLabel = (qualifyNextBtn.innerText || qualifyNextBtn.value || '').replace(/\s+/g, ' ').trim();
            if (
                /\byou['’]?ve\s+qualified\s+for\s+this\s+survey\b/i.test((document.body?.innerText || '').slice(0, 1500)) ||
                /^(?:start|begin|take|launch|enter)\s+(?:the\s+)?survey(?:\s+now)?$/i.test(qualifyBtnLabel)
            ) {
                return { uncertain: false, reason: '' };
            }
        }
        if (allBlocks.length === 0 && !findNextOrSubmitButton(roots) && (findVideoGateOnPage(roots) || detectTimedNextDelayMs(roots) > 0)) {
            return { uncertain: false, reason: '' };
        }

        const nextBtn = findNextOrSubmitButton(roots);
        const disabledNextBtn = !nextBtn ? findNextOrSubmitButton(roots, true) : null;

        // 1. Zero detected blocks, yet validation errors, unrecognized form inputs, or custom interactive widgets are present
        if (allBlocks.length === 0) {
            const visibleZeroBlockAlert = queryAllInRoots(roots, '[role="alert"], .survey-error, .question-error, .hasError, .invalid-feedback, [aria-invalid="true"]')
                .find(el => isElementVisible(el) && !isHudElement(el) && !isHiddenOrPromptInjectionElement(el) && ((el.innerText || '').trim().length > 4 || el.getAttribute('aria-invalid') === 'true'));
            if (visibleZeroBlockAlert) {
                return { uncertain: true, reason: 'no_blocks_validation_error' };
            }

            const unrecognizedInput = queryAllInRoots(
                roots,
                'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]):not([type="file"]), textarea, select, [contenteditable="true"], [role="textbox"], [role="combobox"], [role="slider"], [role="spinbutton"]'
            ).find(el => {
                if (!isElementVisible(el) || isHudElement(el) || el.disabled || el.readOnly) return false;
                if (isSearchOrFilterInput(el) || isUtilityOrLanguageSelect(el) || isHoneypotOrHiddenInput(el) || isVideoTelemetryInput(el) || isChatOrMessagingInput(el)) return false;
                if (el.closest('header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"]')) return false;
                return true;
            });
            if (unrecognizedInput) {
                return { uncertain: true, reason: 'no_blocks_unrecognized_input' };
            }

            const candidates = collectLastResortCandidates(roots);
            const nonNavCandidates = candidates.filter(c => c.el !== nextBtn && c.el !== disabledNextBtn && !c.isNavButton);
            if (nonNavCandidates.length >= 2 || (disabledNextBtn && nonNavCandidates.length >= 1)) {
                return { uncertain: true, reason: 'no_blocks_interactive_present' };
            }
            if (nonNavCandidates.length >= 1 && queryAllInRoots(roots, '.question, .question-text, .QuestionText, .answers').some(el => isElementVisible(el))) {
                return { uncertain: true, reason: 'no_blocks_question_present' };
            }
            return { uncertain: false, reason: '' };
        }

        const unanswered = allBlocks.filter(b => !isBlockAnswered(b));

        // 2. Active visible validation error while unanswered or ambiguous blocks exist
        const visibleAlert = queryAllInRoots(roots, '[role="alert"], .question-error, .hasError, .invalid-feedback')
            .find(el => isElementVisible(el) && !isHudElement(el) && !isHiddenOrPromptInjectionElement(el) && (el.innerText || '').trim().length > 4);
        if (visibleAlert && unanswered.length > 0 && unanswered.every(b => b.detectionSource === 'heuristic_div' || b.type === 'custom_dropdown')) {
            return { uncertain: true, reason: 'active_validation_error' };
        }

        // 3. Low-confidence heuristic div-card blocks (ambiguous prompt, icon-only/duplicate labels, or format-mismatch prompt)
        for (const b of unanswered) {
            if (b.detectionSource === 'heuristic_div') {
                const p = (b.prompt || '').trim();
                const texts = (b.choices || []).map(c => (c.text || '').trim());
                const uniqueTexts = new Set(texts.map(t => t.toLowerCase()));
                const looksLikeFormatMismatch = /\b(rank|drag|drop|order|allocate|distribute|constant\s*sum|slider|move\s+the\s+bar|type\s+your|enter\s+a\s+number|table\s+below|each\s+row|rate\s+each)\b/i.test(p);
                const tinyOrDuplicateLabels = uniqueTexts.size < Math.max(2, Math.floor(texts.length * 0.6)) ||
                    texts.every(t => t.length <= 2);
                if ((p.length < 6 || (p.length < 10 && !p.endsWith('?'))) || looksLikeFormatMismatch || tinyOrDuplicateLabels) {
                    return { uncertain: true, reason: 'heuristic_format_uncertain' };
                }
            }
        }

        // 4. Unclaimed custom interactive widgets sitting alongside detected blocks (e.g. missed star rating / image picker / grid)
        if (allBlocks.some(b => (b.type === 'choices' || b.type === 'matrix_grid') && isBlockAnswered(b))) {
            return { uncertain: false, reason: '' };
        }
        const candidates = collectLastResortCandidates(roots);
        const unclaimed = candidates.filter(c =>
            c.el !== nextBtn &&
            c.el !== disabledNextBtn &&
            !c.isNavButton &&
            !isElementInsideDetectedBlocks(c.el, allBlocks) &&
            !c.el.closest('header, nav, footer')
        );
        if (unclaimed.length >= 3 && unanswered.length === 0 && disabledNextBtn) {
            return { uncertain: true, reason: 'unclaimed_interactive_widgets' };
        }
        if (unclaimed.length >= 4 && allBlocks.every(b => b.type === 'text') && allBlocks.every(b => !isBlockAnswered(b))) {
            return { uncertain: true, reason: 'unclaimed_interactive_widgets' };
        }

        return { uncertain: false, reason: '' };
    }

    function getAiFallbackBaseKey(roots) {
        const snippet = extractCleanVisiblePageText(220).replace(/\s+/g, ' ').trim();
        return `${location.origin}${location.pathname}${location.hash}#${snippet}`;
    }

    function collectLastResortCandidates(roots) {
        const raw = queryAllInRoots(
            roots,
            'button, a, input:not([type="hidden"]), select, textarea, [role="button"], [role="radio"], [role="checkbox"], [role="option"], [role="slider"], [role="combobox"], [role="listbox"], [role="tab"], [role="link"], [aria-haspopup], [tabindex]:not([tabindex="-1"]), [onclick], [data-value], [data-rating], [data-score], .__flexgrid_row > div, ._rowpicker [tabindex="0"], [class*="choice" i], [class*="option" i], [class*="star" i], [class*="rating" i], [class*="scale" i]'
        );
        // Also pick up visible pointer elements & clickable cells/images inside main survey containers
        const pointerEls = queryAllInRoots(roots, 'form div, form li, form td, form span, form img, main div, main li, main td, main img, .question div, .question li, .question td, .answers div, .answers li, [class*="flexgrid" i] div');
        for (const el of pointerEls) {
            if (!el || isHudElement(el) || !isElementVisible(el)) continue;
            if (window.getComputedStyle(el).cursor === 'pointer') raw.push(el);
        }

        const rejectUtilRx = /\b(privacy|terms(?:\s+of\s+use)?|cookie|accessibility|support|help|logout|log\s*out|sign\s*out|back|previous|goback|go\s*back|step\s*back)\b/i;
        const navBtn = findNextOrSubmitButton(roots);
        const candidates = [];
        const seen = new Set();

        for (const el of raw) {
            if (!el || seen.has(el) || !isElementVisible(el) || isHudElement(el)) continue;
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
            if (isHiddenOrPromptInjectionElement(el)) continue;
            if (el.closest('header, nav, footer, [role="banner"], [role="contentinfo"], ps-captcha') && !el.closest('form')) continue;
            if (isSearchOrFilterInput(el) || isUtilityOrLanguageSelect(el) || isChatOrMessagingInput(el) || isInsideMediaPlayerChrome(el) || isVideoTelemetryInput(el)) continue;
            if (el.querySelector?.('[data-testid="ClearIcon"], [data-testid="SearchIcon"]') && el.closest?.('.MuiFormControl-root, .MuiTextField-root')) continue;

            const r = el.getBoundingClientRect();
            if (r.width < 12 || r.height < 12 || r.height > 320 || r.width > window.innerWidth * 0.98) continue;

            // Avoid bloated wrapper containers holding multiple distinct sub-buttons
            const nestedActionCount = el.querySelectorAll('button, input:not([type="hidden"]), a[href], [role="button"], [role="radio"], [role="checkbox"], select, textarea').length;
            if (nestedActionCount > 1) continue;

            const tag = el.tagName;
            const role = el.getAttribute('role') || '';
            const type = (el.getAttribute('type') || el.type || '').toLowerCase();
            const imgChild = tag === 'IMG' ? el : el.querySelector('img');
            const imgAlt = imgChild ? (imgChild.getAttribute('alt') || imgChild.getAttribute('title') || '').trim().slice(0, 60) : '';
            const dataVal = (el.getAttribute('data-value') || el.getAttribute('data-rating') || el.getAttribute('data-score') || '').trim();
            const text = (
                el.innerText ||
                el.value ||
                el.getAttribute('aria-label') ||
                el.title ||
                el.alt ||
                imgAlt ||
                dataVal ||
                ''
            ).replace(/\s+/g, ' ').trim();
            const parentText = (!text && el.parentElement)
                ? (el.parentElement.innerText || '').replace(/\s+/g, ' ').trim()
                : '';
            const labelText = (text || parentText).slice(0, 110);
            if (isPromptInjectionText(labelText)) continue;
            const sigText = `${labelText} ${el.id || ''} ${el.getAttribute('onclick') || ''} ${el.getAttribute('href') || ''}`;
            if (rejectUtilRx.test(sigText)) continue;
            if (!labelText && tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA' && !el.id && !el.getAttribute('onclick') && !dataVal && !imgChild) continue;

            // Deduplicate wrappers that share the exact same rect/text, keeping the most specific clickable element
            const existingIdx = candidates.findIndex(c =>
                (c.el.contains(el) || el.contains(c.el)) &&
                c.labelText === labelText
            );
            if (existingIdx !== -1) {
                const prev = candidates[existingIdx].el;
                const elMoreSpecific = (el.getAttribute('tabindex') === '0' && window.getComputedStyle(el).cursor === 'pointer') ||
                    (prev.contains(el) && (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'A' || role === 'button' || role === 'radio' || role === 'checkbox' || role === 'slider'));
                if (!elMoreSpecific) continue;
                candidates.splice(existingIdx, 1);
            }

            seen.add(el);
            const input = (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') ? el : (el.querySelector('input, select, textarea') || null);
            const cls = (typeof el.className === 'string' ? el.className : '').trim().slice(0, 40);
            const rowContext = extractMatrixRowPrompt(el) || '';
            const stateBits = [];
            if (input && (input.type === 'radio' || input.type === 'checkbox')) stateBits.push(`checked=${Boolean(input.checked)}`);
            else if (el.getAttribute('aria-checked') !== null) stateBits.push(`checked=${el.getAttribute('aria-checked')}`);
            else if (el.getAttribute('aria-selected') !== null) stateBits.push(`selected=${el.getAttribute('aria-selected')}`);
            else if (isQartsCardSelected(el)) stateBits.push('checked=true');
            if (tag === 'INPUT' && !['radio', 'checkbox', 'submit', 'button'].includes(type)) {
                if (el.value) stateBits.push(`val="${String(el.value).slice(0, 40)}"`);
                if (el.placeholder) stateBits.push(`ph="${String(el.placeholder).slice(0, 40)}"`);
                if (type === 'range' || type === 'number') stateBits.push(`range=${el.min || 0}..${el.max || 100}`);
            } else if (tag === 'TEXTAREA') {
                if (el.value) stateBits.push(`val="${String(el.value).slice(0, 40)}"`);
                if (el.placeholder) stateBits.push(`ph="${String(el.placeholder).slice(0, 40)}"`);
            } else if (tag === 'SELECT') {
                const optSample = Array.from(el.options || []).slice(0, 12).map(o => o.text.trim()).filter(Boolean).join('|');
                if (optSample) stateBits.push(`opts=[${optSample.slice(0, 140)}]`);
            } else if (role === 'slider') {
                stateBits.push(`range=${el.getAttribute('aria-valuemin') || 0}..${el.getAttribute('aria-valuemax') || 100}`);
            }
            if (dataVal && dataVal !== labelText) stateBits.push(`data-val="${dataVal}"`);
            if (rowContext && rowContext !== labelText) stateBits.push(`row="${rowContext.slice(0, 50)}"`);
            const isNavButton = Boolean(navBtn && (el === navBtn || navBtn.contains(el)));
            if (isNavButton) stateBits.push('NAV_NEXT');

            const stateStr = stateBits.length ? ` {${stateBits.join(',')}}` : '';
            const shortLabel = labelText.slice(0, 72);
            const desc = `[${candidates.length}] <${tag.toLowerCase()}${type ? `:${type}` : ''}${role ? `:${role}` : ''}> "${shortLabel}"${stateStr}`;
            candidates.push({ el, input, labelText, desc, isNavButton });
            if (candidates.length >= 42) break;
        }
        if (navBtn && !seen.has(navBtn) && isElementVisible(navBtn)) {
            const labelText = (navBtn.innerText || navBtn.value || navBtn.getAttribute('aria-label') || navBtn.title || 'Next').replace(/\s+/g, ' ').trim().slice(0, 60);
            const desc = `[${candidates.length}] <${navBtn.tagName.toLowerCase()}> "${labelText}" {NAV_NEXT}`;
            candidates.push({ el: navBtn, input: navBtn.tagName === 'INPUT' ? navBtn : null, labelText, desc, isNavButton: true });
        }
        return candidates;
    }

    async function applyAiSliderStep(el, rawVal) {
        if (!el || abortRequested) return;
        const isNativeRange = el.tagName === 'INPUT';
        const min = Number(isNativeRange ? (el.min || 0) : (el.getAttribute('aria-valuemin') || 0)) || 0;
        const max = Number(isNativeRange ? (el.max || 100) : (el.getAttribute('aria-valuemax') || 100)) || 100;
        const num = parseFloat(rawVal);
        const val = isNaN(num) ? Math.round((min + max) * 0.7) : Math.max(min, Math.min(max, num));
        if (isNativeRange) {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(el, String(val));
            else el.value = String(val);
            el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        } else {
            const trackEl = el.closest('.cf-slider__track, .cf-slider__track-area, [class*="slider__track" i], [class*="slider-track" i]') || el.parentElement || el;
            const tr = trackEl.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (val - min) / ((max - min) || 1)));
            const tx = tr.left + tr.width * ratio;
            const ty = tr.top + tr.height / 2;
            const opts = { bubbles: true, cancelable: true, composed: true, clientX: tx, clientY: ty };
            try {
                trackEl.dispatchEvent(new PointerEvent('pointerdown', opts));
                trackEl.dispatchEvent(new MouseEvent('mousedown', opts));
                trackEl.dispatchEvent(new PointerEvent('pointerup', opts));
                trackEl.dispatchEvent(new MouseEvent('mouseup', opts));
                trackEl.dispatchEvent(new MouseEvent('click', opts));
            } catch (e) {}
        }
        touchedElements.add(el);
    }

    async function attemptLastResortAiNavigation(triggerReason, roots, blocks, pageSig, opts = {}) {
        const allowManual = Boolean(opts.allowManual);
        const autoAdvance = opts.autoAdvance !== undefined ? Boolean(opts.autoAdvance) : true;
        if (abortRequested || (!autoFarmActive && !allowManual) || (document.hidden && isOtherChromeTabForeground()) || isOfferWallPage(roots)) return false;
        if (detectEndOfSurveyPage(roots) || detectSurveyFailureEndPage(roots) || detectBlockingCaptcha(roots, blocks.length > 0)) return false;
        const basePageKey = getAiFallbackBaseKey(roots);
        if (!basePageKey || selfHealTriedSigs.has(basePageKey) || (pageSig && selfHealTriedSigs.has(pageSig))) return false;

        try {
            const rawPrev = gmGet(GM_KEY_SELF_HEAL_TRY, '');
            const prev = rawPrev ? (typeof rawPrev === 'string' ? JSON.parse(rawPrev) : rawPrev) : null;
            if (prev && (prev.baseKey === basePageKey || prev.sig === pageSig) && prev.url === location.href && (Date.now() - (prev.ts || 0)) < 60000) {
                return false;
            }
            gmSet(GM_KEY_SELF_HEAL_TRY, JSON.stringify({ baseKey: basePageKey, sig: pageSig || basePageKey, url: location.href, ts: Date.now() }));
        } catch (e) {}
        selfHealTriedSigs.add(basePageKey);
        if (pageSig) selfHealTriedSigs.add(pageSig);

        const candidates = collectLastResortCandidates(roots);
        if (candidates.length === 0) return false;

        const alerts = queryAllInRoots(roots, '[role="alert"], .question-error, .hasError, .error, .invalid-feedback')
            .filter(el => isElementVisible(el) && !isHudElement(el) && !isHiddenOrPromptInjectionElement(el))
            .map(el => (el.innerText || '').replace(/\s+/g, ' ').trim())
            .filter(t => t && !isPromptInjectionText(t))
            .slice(0, 4)
            .join(' | ');
        const pageText = extractCleanVisiblePageText(900);
        const blockSummary = blocks.length > 0
            ? blocks.slice(0, 4).map((b, i) => `B${i}:${b.type}(ans=${isBlockAnswered(b) ? 1 : 0}) "${(b.prompt || '').slice(0, 60)}"`).join(' | ')
            : 'none';

        const userPrompt = [
            `Trigger: ${triggerReason} | AutoNext: ${autoAdvance ? 'yes' : 'no'}`,
            alerts ? `Errors: ${alerts.slice(0, 180)}` : '',
            `Blocks: ${blockSummary}`,
            `Text:\n${pageText}`,
            `Elements:\n${candidates.map(c => c.desc).join('\n')}`
        ].filter(Boolean).join('\n');

        const systemPrompt = `${buildConsistencySystemPrefix()}Survey UI recovery agent. Identify questionFormat (single_choice|multi_choice|matrix_grid|rating_scale|ranking|dropdown|text_input|number_input|slider|info_or_continue|captcha_or_blocked|unknown), confidence (high|medium|low), and ordered steps (max 12).
Ops: {"op":"click","index":i} | {"op":"type","index":i,"text":"v"} | {"op":"select","index":i,"value":"exact"} | {"op":"slider","index":i,"value":n} | {"op":"press_enter","index":i}
Rules: Never click Help/Privacy/Terms/Back/Cancel/Logout or "Other" when normal options exist. If already answered (checked/selected=true), only click NAV_NEXT if AutoNext=yes else steps=[]. Obey trap checks; match persona; vary matrix/scale ratings. If CAPTCHA/spinner/ended, steps=[].
JSON only: {"questionFormat":"...","confidence":"...","steps":[...],"reason":"brief"}`;

        updateHUD('AI fallback: analyzing format...', 'working');
        let rawResponse = '';
        let parsed = null;
        try {
            const firstNonNav = candidates.find(c => !c.isNavButton)?.el || null;
            const imagePart = firstNonNav ? await extractImageInlineData(findQuestionImageNearElement(firstNonNav)) : null;
            const userParts = imagePart
                ? [{ inlineData: imagePart }, { text: userPrompt }]
                : [{ text: userPrompt }];
            const data = await sendGeminiRequestWithRetry({
                contents: [{ parts: userParts }],
                systemInstruction: { parts: [{ text: systemPrompt }] },
                generationConfig: { temperature: 0.18, maxOutputTokens: 420, responseMimeType: 'application/json' }
            });
            rawResponse = extractCandidateText(data) || '';
            parsed = parseModelJSON(rawResponse || '{}');
        } catch (err) {
            saveSelfHealLogEntry({
                timestamp: new Date().toISOString(),
                triggerReason,
                url: location.href,
                title: document.title,
                systemPrompt,
                userPrompt,
                rawResponse: err?.message || 'API error',
                parsedResponse: null,
                actionsTaken: [],
                outcome: 'error'
            });
            return false;
        }

        if (abortRequested || (!autoFarmActive && !allowManual)) return false;
        const payload = Array.isArray(parsed) ? (parsed[0] || {}) : (parsed || {});
        const detectedFormat = String(payload?.questionFormat || 'unknown');
        const confidence = String(payload?.confidence || 'medium');

        // Normalize new structured `steps` format (with backward compatibility for legacy `action` + `indices`)
        let steps = [];
        if (Array.isArray(payload?.steps)) {
            steps = payload.steps.slice(0, 12);
        } else {
            const legacyAction = String(payload?.action || 'none').toLowerCase();
            const legacyIndices = Array.isArray(payload?.indices)
                ? payload.indices.map(n => parseInt(n, 10)).filter(n => !isNaN(n) && n >= 0 && n < candidates.length).slice(0, 3)
                : [];
            if (legacyAction === 'type' && legacyIndices.length > 0 && typeof payload?.text === 'string' && payload.text.trim()) {
                steps.push({ op: 'type', index: legacyIndices[0], text: payload.text.trim() });
                for (const idx of legacyIndices.slice(1)) steps.push({ op: 'click', index: idx });
            } else if (legacyAction === 'click' && legacyIndices.length > 0) {
                for (const idx of legacyIndices) steps.push({ op: 'click', index: idx });
            }
        }

        if (detectedFormat === 'captcha_or_blocked') {
            saveSelfHealLogEntry({
                timestamp: new Date().toISOString(),
                triggerReason,
                url: location.href,
                title: document.title,
                systemPrompt,
                userPrompt,
                rawResponse,
                parsedResponse: payload,
                actionsTaken: [],
                outcome: 'captcha_or_blocked'
            });
            return false;
        }

        const actionsTaken = [];
        const answerSummary = [];
        let clickedNavNext = false;

        for (const step of steps) {
            if (abortRequested) break;
            if (!step || typeof step !== 'object') continue;
            const op = String(step.op || '').toLowerCase();
            const idx = parseInt(step.index, 10);
            if (isNaN(idx) || idx < 0 || idx >= candidates.length) continue;
            const cand = candidates[idx];
            if (!cand || !cand.el?.isConnected) continue;
            if (!autoAdvance && cand.isNavButton && detectedFormat !== 'info_or_continue') continue;

            if (op === 'type' && typeof step.text === 'string' && step.text.trim()) {
                const inp = cand.input || cand.el;
                const val = step.text.trim();
                const cstr = extractDOMConstraints(inp, pageText);
                clearTargetContent(inp);
                await simulateTyping(inp, val, cstr);
                const curVal = (inp.isContentEditable ? inp.textContent : inp.value) || '';
                if (!abortRequested && curVal.trim().length === 0) {
                    await executeTextTypingWithValue(inp, val);
                }
                actionsTaken.push({ index: idx, op: 'type', desc: cand.desc, text: val });
                answerSummary.push(val);
            } else if (op === 'select' && cand.el.tagName === 'SELECT') {
                const validChoices = getValidSelectChoices(cand.el);
                const want = String(step.value || step.text || '').trim().toLowerCase();
                const chosen = validChoices.find(c => c.text.toLowerCase() === want) ||
                    validChoices.find(c => want && c.text.toLowerCase().includes(want)) ||
                    validChoices[0];
                if (chosen) {
                    await applySelectChoice(cand.el, chosen);
                    actionsTaken.push({ index: idx, op: 'select', desc: cand.desc, value: chosen.text });
                    answerSummary.push(chosen.text);
                }
            } else if (op === 'slider') {
                const sliderEl = cand.input || cand.el;
                await applyAiSliderStep(sliderEl, step.value);
                actionsTaken.push({ index: idx, op: 'slider', desc: cand.desc, value: step.value });
                answerSummary.push(String(step.value));
            } else if (op === 'press_enter') {
                const inp = cand.input || cand.el;
                try {
                    inp.focus({ preventScroll: true });
                    const evInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
                    inp.dispatchEvent(new KeyboardEvent('keydown', evInit));
                    inp.dispatchEvent(new KeyboardEvent('keypress', evInit));
                    inp.dispatchEvent(new KeyboardEvent('keyup', evInit));
                    actionsTaken.push({ index: idx, op: 'press_enter', desc: cand.desc });
                } catch (e) {}
            } else if (op === 'click') {
                await triggerNativeClick(cand.el, cand.input, null);
                if (!cand.input) {
                    try { touchedElements.add(cand.el); } catch (e) {}
                }
                if (cand.isNavButton) clickedNavNext = true;
                else if (cand.labelText) answerSummary.push(cand.labelText);
                actionsTaken.push({ index: idx, op: 'click', desc: cand.desc });
            }
            await abortableSleep(pickRangeDelay(SPD.betweenClicks));
        }

        if (answerSummary.length > 0) {
            recordSessionAnswer(pageText.slice(0, 65), answerSummary.slice(0, 3).join(', '));
        }

        let outcome = 'none';
        let succeeded = false;
        if (actionsTaken.length > 0) {
            if (!autoAdvance && !clickedNavNext) {
                await abortableSleep(260);
                outcome = `solved_format:${detectedFormat}`;
                succeeded = true;
                updateHUD(`AI (${detectedFormat.replace(/_/g, ' ')})`, 'active', 2800);
            } else {
                const changed = await waitForPageTransition(pageSig, 3500, location.href);
                outcome = changed ? `advanced:${detectedFormat}` : `attempted_no_transition:${detectedFormat}`;
                succeeded = changed;
                if (changed) {
                    updateHUD(`AI solved (${detectedFormat.replace(/_/g, ' ')})`, 'active', 3200);
                }
            }
        }

        saveSelfHealLogEntry({
            timestamp: new Date().toISOString(),
            triggerReason: `${triggerReason} [format=${detectedFormat}, conf=${confidence}]`,
            url: location.href,
            title: document.title,
            systemPrompt,
            userPrompt,
            rawResponse,
            parsedResponse: payload,
            actionsTaken,
            outcome
        });

        return succeeded;
    }

    async function executeTextTypingWithValue(el, textVal) {
        if (!el || abortRequested) return;
        const val = String(textVal || '').trim();
        if (!val) return;
        el.scrollIntoView({ behavior: 'auto', block: 'nearest' });
        try { el.focus(); } catch (e) {}
        if (el.isContentEditable) {
            el.textContent = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
            const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }

    function callGeminiJSON(userPrompt, systemPrompt, maxOutputTokens = 400) {
        const body = {
            contents: [{ parts: [{ text: userPrompt }] }],
            systemInstruction: { parts: [{ text: systemPrompt }] },
            generationConfig: {
                temperature: 0.1,
                maxOutputTokens: maxOutputTokens,
                responseMimeType: 'application/json'
            }
        };

        return sendGeminiRequestWithRetry(body).then((data) => {
            const raw = extractCandidateText(data);
            return parseModelJSON(raw || '{}');
        });
    }

    // Auto-resume Auto-Farm across full page navigations and cross-origin survey redirects within the same tab
    const bootFarmMode = readAutoFarmFlag();
    if (bootFarmMode && subFrameActivated && !autoFarmActive && !autoFarmLoopRunning) {
        initHUD();
        startAutoFarm(bootFarmMode);
    } else if (!isSubFrame && isTrueAutoEnabled() && !isOfferWallPage() && !isHardBlockedNonSurveySite()) {
        setTimeout(() => {
            if (autoFarmActive || autoFarmLoopRunning || document.hidden) return;
            if (findScreenoutRerouteContinueLink()) {
                initHUD();
                startAutoFarm('redirect');
            }
        }, 850);
    }
})();
