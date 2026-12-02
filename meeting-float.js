(() => {
    'use strict';

    const STATE_KEY = 'dtm_active_meeting';
    const POSITION_KEY = 'dtm_meeting_float_position';
    const CHANNEL_NAME = 'dtm_meeting_state';
    const MAX_AGE_MS = 4 * 60 * 60 * 1000;
    const VIEWPORT_GUTTER = 10;
    let card = null;
    let position = { x: 0, y: 0 };
    let drag = null;
    let suppressNextClick = false;
    let suppressClickTimer = 0;
    let expiryTimer = 0;
    let styleAdded = false;
    let channel = null;

    try {
        if (typeof BroadcastChannel === 'function') {
            channel = new BroadcastChannel(CHANNEL_NAME);
            channel.addEventListener('message', event => receiveState(event.data));
        }
    } catch { /* The storage event remains the cross-tab fallback. */ }

    function addStyles() {
        if (styleAdded) return;
        styleAdded = true;
        const style = document.createElement('style');
        style.textContent = `
            .dtm-live-meeting-float {
                position: fixed; left: 0; top: 0; z-index: 2147483000;
                display: flex; align-items: center; gap: 11px;
                width: 264px; max-width: calc(100vw - 20px); min-height: 76px;
                padding: 12px 14px; overflow: hidden;
                border: 1px solid #806f48; border-radius: 15px;
                background: rgba(16, 22, 29, .97); color: #f3efe7;
                box-shadow: 0 12px 34px rgba(0,0,0,.48);
                text-decoration: none; touch-action: none; user-select: none;
                -webkit-user-select: none; cursor: grab; will-change: transform;
                transform: translate3d(0, 0, 0);
            }
            .dtm-live-meeting-float, .dtm-live-meeting-float * { box-sizing: border-box; }
            .dtm-live-meeting-float:active { cursor: grabbing; }
            .dtm-live-meeting-float:focus-visible { outline: 3px solid #e6c989; outline-offset: 3px; }
            .dtm-live-meeting-float__dot {
                flex: 0 0 11px; width: 11px; height: 11px; border-radius: 50%;
                background: #ff625d; box-shadow: 0 0 0 4px rgba(255,98,93,.16), 0 0 12px rgba(255,98,93,.65);
            }
            .dtm-live-meeting-float__copy { display: grid; min-width: 0; gap: 3px; }
            .dtm-live-meeting-float__title { color: #e6c989; font: 750 14px/1.2 system-ui, sans-serif; }
            .dtm-live-meeting-float__person { overflow: hidden; color: #c5cbd2; font: 12px/1.3 system-ui, sans-serif; text-overflow: ellipsis; white-space: nowrap; }
            .dtm-live-meeting-float__return { margin-left: auto; color: #6ee7d8; font: 650 11px/1.25 system-ui, sans-serif; text-align: right; }
            @media (prefers-reduced-motion: no-preference) { .dtm-live-meeting-float { transition: box-shadow .15s ease; } }
        `;
        document.head.appendChild(style);
    }

    function parseMeetingState(value) {
        if (!value || value.active !== true || typeof value.joinedAt !== 'string') return null;
        const joinedAt = Date.parse(value.joinedAt);
        if (!Number.isFinite(joinedAt) || joinedAt > Date.now() + 5 * 60 * 1000 || Date.now() - joinedAt >= MAX_AGE_MS) return null;
        return {
            active: true,
            roomName: typeof value.roomName === 'string' ? value.roomName : '',
            userName: typeof value.userName === 'string' ? value.userName : 'Meeting participant',
            role: typeof value.role === 'string' ? value.role : 'umufamiliye',
            joinedAt: value.joinedAt
        };
    }

    function clampPosition(x, y) {
        const width = card?.offsetWidth || 264;
        const height = card?.offsetHeight || 76;
        const maxX = Math.max(VIEWPORT_GUTTER, window.innerWidth - width - VIEWPORT_GUTTER);
        const maxY = Math.max(VIEWPORT_GUTTER, window.innerHeight - height - VIEWPORT_GUTTER);
        return {
            x: Math.min(maxX, Math.max(VIEWPORT_GUTTER, x)),
            y: Math.min(maxY, Math.max(VIEWPORT_GUTTER, y))
        };
    }

    function applyPosition() {
        if (!card) return;
        position = clampPosition(position.x, position.y);
        card.style.transform = `translate3d(${position.x}px, ${position.y}px, 0)`;
    }

    function savePosition() {
        try { localStorage.setItem(POSITION_KEY, JSON.stringify(position)); }
        catch { /* Position persistence is optional. */ }
    }

    function loadPosition() {
        try {
            const saved = JSON.parse(localStorage.getItem(POSITION_KEY) || 'null');
            if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) return { x: saved.x, y: saved.y };
        } catch { /* Use the default lower-right position. */ }
        return null;
    }

    function beginDrag(event) {
        if (event.button !== undefined && event.button !== 0 && event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
        drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: position.x, originY: position.y, moved: false };
        try { card.setPointerCapture(event.pointerId); } catch { /* Pointer capture is optional. */ }
    }

    function moveDrag(event) {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (!drag.moved && Math.hypot(dx, dy) > 6) drag.moved = true;
        if (!drag.moved) return;
        event.preventDefault();
        position = clampPosition(drag.originX + dx, drag.originY + dy);
        applyPosition();
    }

    function endDrag(event) {
        if (!drag || (event.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
        const moved = drag.moved;
        drag = null;
        if (!moved) return;
        event.preventDefault?.();
        suppressNextClick = true;
        clearTimeout(suppressClickTimer);
        suppressClickTimer = window.setTimeout(() => { suppressNextClick = false; }, 700);
        savePosition();
    }

    function renderCard(state) {
        addStyles();
        if (!card) {
            card = document.createElement('a');
            card.className = 'dtm-live-meeting-float';
            card.href = 'meeting.html';
            card.setAttribute('aria-label', 'Live Meeting. Tap to return to the meeting.');

            const dot = document.createElement('span');
            dot.className = 'dtm-live-meeting-float__dot';
            dot.setAttribute('aria-hidden', 'true');
            const copy = document.createElement('span');
            copy.className = 'dtm-live-meeting-float__copy';
            const title = document.createElement('strong');
            title.className = 'dtm-live-meeting-float__title';
            title.textContent = 'Live Meeting';
            const person = document.createElement('span');
            person.className = 'dtm-live-meeting-float__person';
            const returnText = document.createElement('span');
            returnText.className = 'dtm-live-meeting-float__return';
            returnText.textContent = 'Tap to return';
            copy.append(title, person);
            card.append(dot, copy, returnText);
            card.addEventListener('pointerdown', beginDrag);
            card.addEventListener('pointermove', moveDrag);
            card.addEventListener('pointerup', endDrag);
            card.addEventListener('pointercancel', endDrag);
            card.addEventListener('click', event => {
                if (suppressNextClick) {
                    suppressNextClick = false;
                    clearTimeout(suppressClickTimer);
                    event.preventDefault();
                    event.stopPropagation();
                }
            });
            document.body.appendChild(card);

            const saved = loadPosition();
            position = saved || {
                x: window.innerWidth - (card.offsetWidth || 264) - 16,
                y: window.innerHeight - (card.offsetHeight || 76) - 16
            };
            applyPosition();
        }

        const roleName = state.role === 'umukomite' ? 'Umukomite' : 'Umufamiliye';
        const person = card.querySelector('.dtm-live-meeting-float__person');
        person.textContent = `${state.userName} · ${roleName}`;
        card.setAttribute('aria-label', `Live Meeting. ${state.userName}, ${roleName}. Tap to return to the meeting.`);
        clearTimeout(expiryTimer);
        expiryTimer = window.setTimeout(() => expireState(), Math.max(0, Date.parse(state.joinedAt) + MAX_AGE_MS - Date.now()));
    }

    function hideCard() {
        clearTimeout(expiryTimer);
        expiryTimer = 0;
        if (card) card.remove();
        card = null;
        drag = null;
    }

    function expireState() {
        hideCard();
        try { localStorage.removeItem(STATE_KEY); } catch { /* Stale local state is ignored if storage is blocked. */ }
        try { channel?.postMessage({ active: false }); } catch { /* Storage event fallback remains available. */ }
    }

    function receiveState(value) {
        if (!value || value.active !== true) {
            hideCard();
            return;
        }
        const state = parseMeetingState(value);
        if (!state) {
            hideCard();
            try { localStorage.removeItem(STATE_KEY); } catch { /* Ignore unavailable storage. */ }
            return;
        }
        renderCard(state);
    }

    function readInitialState() {
        try {
            const raw = localStorage.getItem(STATE_KEY);
            if (!raw) return;
            receiveState(JSON.parse(raw));
        } catch { hideCard(); }
    }

    window.addEventListener('storage', event => {
        if (event.key !== STATE_KEY) return;
        if (event.newValue === null) hideCard();
        else {
            try { receiveState(JSON.parse(event.newValue)); }
            catch { hideCard(); }
        }
    });
    window.addEventListener('resize', () => {
        if (!card) return;
        applyPosition();
        savePosition();
    });

    readInitialState();
})();
