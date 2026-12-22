'use strict';

(() => {
  // --- Constants & Storage Keys ---
  const SESSION_KEY = 'jarikok_session_token_v1';
  const NAME_KEY = 'jarikok_participant_name_v1';
  const ADMIN_TOKENS_KEY = 'jarikok_admin_tokens_v1';
  const ADMIN_PINS_KEY = 'jarikok_admin_pins_v1';

  const PRESETS = {
    seminar: {
      rows: 6,
      cols: 7,
      frontLabel: '무대 · 대형 스크린',
      aisles: (r, c) => c === 3,
    },
    classroom: {
      rows: 5,
      cols: 7,
      frontLabel: '칠판 · 교탁',
      aisles: (r, c) => c === 3,
    },
    office: {
      rows: 4,
      cols: 5,
      frontLabel: '창가 · 회의실 방향',
      aisles: (r, c) => c === 2,
    },
    compact: {
      rows: 4,
      cols: 4,
      frontLabel: '전면 · 테이블',
      aisles: () => false,
    },
  };

  // --- Client State ---
  const state = {
    sessionToken: getOrCreateSessionToken(),
    myName: localStorage.getItem(NAME_KEY) || '',
    adminTokens: loadJsonMap(ADMIN_TOKENS_KEY),
    adminPins: loadJsonMap(ADMIN_PINS_KEY),
    currentRoomCode: null,
    currentRoom: null,
    myOwnerId: null,
    serverOffsetMs: 0, // serverTime - Date.now()
    eventSource: null,
    countdownTimer: null,
    editMode: false,
    pendingSeatId: null,
    activeTab: 'logs',
    creatorDisabled: new Set(),
    creatorPreset: 'seminar',
    lastJustClaimedSeat: null,
    lastShakeSeat: null,
    wasWaitingForOpen: false,
    previewTimer: null,
    resetConfirmUntil: 0,
  };

  // --- Utilities ---
  function getOrCreateSessionToken() {
    let token = localStorage.getItem(SESSION_KEY);
    if (!token || token.length < 16) {
      if (window.crypto && window.crypto.randomUUID) {
        token = window.crypto.randomUUID().replace(/-/g, '') + Math.random().toString(36).slice(2, 10);
      } else {
        token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
      }
      localStorage.setItem(SESSION_KEY, token);
    }
    return token;
  }

  function loadJsonMap(key) {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveJsonMap(key, map) {
    try {
      localStorage.setItem(key, JSON.stringify(map));
    } catch {
      // ignore storage quota errors
    }
  }

  function serverNow() {
    return Date.now() + state.serverOffsetMs;
  }

  function updateServerOffset(serverTime, rttMs = 0) {
    if (!Number.isFinite(serverTime)) return;
    const estimatedNow = Date.now() - rttMs / 2;
    state.serverOffsetMs = serverTime - estimatedNow;
  }

  function rowLabel(index) {
    let label = '';
    let n = index;
    while (n >= 0) {
      label = String.fromCharCode(65 + (n % 26)) + label;
      n = Math.floor(n / 26) - 1;
    }
    return label;
  }

  function makeSeatId(r, c) {
    return `${rowLabel(r)}${c + 1}`;
  }

  function formatTimeMs(ms) {
    const d = new Date(ms);
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  }

  function formatCountdown(diffMs) {
    const clamped = Math.max(0, diffMs);
    const totalSec = Math.floor(clamped / 1000);
    const tenths = Math.floor((clamped % 1000) / 100);
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    if (hours > 0) return `${pad(hours)}:${pad(mins)}:${pad(secs)}.${tenths}`;
    return `${pad(mins)}:${pad(secs)}.${tenths}`;
  }

  function toDatetimeLocalValue(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function $(id) {
    return document.getElementById(id);
  }

  function showToast(message, type = 'default', duration = 3000) {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 200ms ease';
      setTimeout(() => el.remove(), 220);
    }, duration);
  }

  async function copyText(text, successMsg = '복사되었습니다.') {
    try {
      await navigator.clipboard.writeText(text);
      showToast(successMsg, 'success', 2000);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        showToast(successMsg, 'success', 2000);
      } catch {
        showToast('복사에 실패했습니다. 직접 선택해 복사해 주세요.', 'error');
      }
      ta.remove();
    }
  }

  async function apiFetch(url, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      'X-Session-Token': state.sessionToken,
      ...(options.headers || {}),
    };
    const t0 = Date.now();
    const res = await fetch(url, { ...options, headers });
    const rtt = Date.now() - t0;
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (data && data.serverTime) updateServerOffset(data.serverTime, rtt);
    if (!res.ok) {
      const err = new Error(data.error || `요청에 실패했습니다 (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  async function syncServerTime() {
    try {
      const t0 = Date.now();
      const res = await fetch('/api/time', { cache: 'no-store' });
      const data = await res.json();
      const rtt = Date.now() - t0;
      if (data.serverTime) updateServerOffset(data.serverTime, rtt);
    } catch {
      // ignore offline
    }
  }

  // --- Modal Helpers ---
  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
  }

  // --- Hero Ambient Preview Grid ---
  function initHeroPreview() {
    const grid = $('hero-preview-grid');
    if (!grid) return;
    const layout = [
      ['A1', 'A2', 'aisle', 'A3', 'A4', 'A5'],
      ['B1', 'B2', 'aisle', 'B3', 'B4', 'B5'],
      ['C1', 'C2', 'aisle', 'C3', 'C4', 'C5'],
      ['D1', 'D2', 'aisle', 'D3', 'D4', 'D5'],
    ];
    const initialTaken = new Set(['A1', 'A4', 'B2', 'C4', 'D1']);
    const mySeat = 'B3';

    grid.textContent = '';
    const seatEls = [];
    for (const row of layout) {
      for (const cell of row) {
        const div = document.createElement('div');
        if (cell === 'aisle') {
          div.className = 'preview-seat aisle';
        } else {
          div.className = 'preview-seat';
          div.textContent = cell;
          div.dataset.seat = cell;
          if (cell === mySeat) div.classList.add('mine');
          else if (initialTaken.has(cell)) div.classList.add('taken');
          seatEls.push(div);
        }
        grid.appendChild(div);
      }
    }

    // Subtle calm animation toggling 1 open seat every ~2.8s
    if (state.previewTimer) clearInterval(state.previewTimer);
    const togglePool = seatEls.filter((el) => el.dataset.seat !== mySeat);
    state.previewTimer = setInterval(() => {
      if ($('lobby-view').classList.contains('hidden')) return;
      const pick = togglePool[Math.floor(Math.random() * togglePool.length)];
      if (pick) pick.classList.toggle('taken');
    }, 2800);
  }

  // --- Routing ---
  function parseRoute() {
    const match = window.location.pathname.match(/^\/room\/([A-Za-z0-9_-]{3,12})\/?$/);
    if (match) return { view: 'room', code: match[1].toUpperCase() };
    return { view: 'lobby' };
  }

  function navigateTo(path, replace = false) {
    if (replace) window.history.replaceState({}, '', path);
    else window.history.pushState({}, '', path);
    handleRoute();
  }

  function handleRoute() {
    const route = parseRoute();
    if (route.view === 'room') {
      enterRoomView(route.code);
    } else {
      enterLobbyView();
    }
  }

  // --- Lobby View ---
  function disconnectRoom() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    if (state.countdownTimer) {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
    }
    state.editMode = false;
    state.currentRoom = null;
    state.currentRoomCode = null;
  }

  async function enterLobbyView() {
    disconnectRoom();
    document.title = '자리콕 — 실시간 선착순 자리뽑기';
    $('lobby-view').classList.remove('hidden');
    $('room-view').classList.add('hidden');
    await loadRoomsList();
  }

  async function loadRoomsList() {
    const listEl = $('rooms-list');
    try {
      const data = await apiFetch('/api/rooms');
      const rooms = data.rooms || [];
      listEl.textContent = '';

      if (rooms.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'empty-note';
        empty.textContent = '아직 열린 방이 없습니다. 새 방을 만들어 시작해 보세요.';
        listEl.appendChild(empty);
        return;
      }

      for (const room of rooms) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'room-card';
        btn.addEventListener('click', () => navigateTo(`/room/${room.code}`));

        const top = document.createElement('div');
        top.className = 'room-card-top';

        const statusTag = document.createElement('span');
        statusTag.className = `room-status-tag ${room.status}`;
        if (room.status === 'open') statusTag.textContent = room.isDemo ? '체험 가능 · 오픈' : '선택 가능';
        else if (room.status === 'scheduled') statusTag.textContent = '오픈 대기';
        else if (room.status === 'locked') statusTag.textContent = '잠금됨';
        else statusTag.textContent = '마감';

        const codeSpan = document.createElement('span');
        codeSpan.className = 'room-card-code';
        codeSpan.textContent = room.code;
        top.append(statusTag, codeSpan);

        const body = document.createElement('div');
        const title = document.createElement('h3');
        title.className = 'room-card-title';
        title.textContent = room.title;
        body.appendChild(title);
        if (room.description) {
          const desc = document.createElement('p');
          desc.className = 'room-card-desc';
          desc.textContent = room.description;
          body.appendChild(desc);
        }

        const foot = document.createElement('div');
        foot.className = 'room-card-foot';
        const stats = document.createElement('div');
        stats.className = 'room-card-stats';
        const remSpan = document.createElement('span');
        remSpan.textContent = '잔여 ';
        const remStrong = document.createElement('strong');
        remStrong.textContent = `${room.stats.remaining}`;
        remSpan.append(remStrong, ` / ${room.stats.total}석`);

        const viewers = document.createElement('span');
        viewers.textContent = room.stats.viewers > 0 ? `실시간 ${room.stats.viewers}명` : `${room.rows}×${room.cols} 배치`;
        stats.append(remSpan, viewers);

        const track = document.createElement('div');
        track.className = 'progress-track';
        const fill = document.createElement('div');
        fill.className = 'progress-fill';
        const pct = room.stats.total > 0 ? Math.round((room.stats.taken / room.stats.total) * 100) : 0;
        fill.style.width = `${pct}%`;
        track.appendChild(fill);

        foot.append(stats, track);
        btn.append(top, body, foot);
        listEl.appendChild(btn);
      }
    } catch (err) {
      listEl.textContent = '';
      const p = document.createElement('p');
      p.className = 'empty-note';
      p.textContent = err.message || '방 목록을 불러오지 못했습니다.';
      listEl.appendChild(p);
    }
  }

  // --- Room View ---
  async function enterRoomView(code) {
    disconnectRoom();
    state.currentRoomCode = code;
    $('lobby-view').classList.add('hidden');
    $('room-view').classList.remove('hidden');
    $('room-title').textContent = '불러오는 중...';
    $('room-code-text').textContent = code;
    $('participant-name-input').value = state.myName;
    setConnStatus('연결 중...', false);

    try {
      const data = await apiFetch(`/api/rooms/${encodeURIComponent(code)}`);
      state.myOwnerId = data.myOwnerId;
      state.currentRoom = data.room;
      state.wasWaitingForOpen = serverNow() < data.room.openAt;
      renderRoom();
      connectSSE(code);
      startCountdownLoop();
    } catch (err) {
      showToast(err.message || '방을 찾을 수 없습니다.', 'error', 4000);
      navigateTo('/', true);
    }
  }

  function setConnStatus(text, isOnline) {
    const el = $('room-conn-status');
    el.textContent = text;
    el.classList.toggle('offline', !isOnline);
  }

  function connectSSE(code) {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    const url = `/api/rooms/${encodeURIComponent(code)}/events?session=${encodeURIComponent(state.sessionToken)}`;
    const es = new EventSource(url);
    state.eventSource = es;

    es.onopen = () => {
      setConnStatus('실시간 연결됨', true);
    };

    es.addEventListener('snapshot', (e) => {
      try {
        const payload = JSON.parse(e.data);
        if (payload.serverTime) updateServerOffset(payload.serverTime, 0);
        if (payload.myOwnerId) state.myOwnerId = payload.myOwnerId;
        state.currentRoom = payload.room;
        setConnStatus('실시간 연결됨', true);
        renderRoom();
      } catch {
        // ignore parse error
      }
    });

    es.addEventListener('room_update', (e) => {
      try {
        const payload = JSON.parse(e.data);
        if (payload.serverTime) updateServerOffset(payload.serverTime, 0);
        if (payload.room) {
          state.currentRoom = payload.room;
          renderRoom();
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener('viewers', (e) => {
      try {
        const payload = JSON.parse(e.data);
        if (state.currentRoom) {
          state.currentRoom.stats.viewers = payload.viewers;
          $('room-viewer-count').textContent = `접속 ${Math.max(1, payload.viewers)}명`;
        }
      } catch {
        // ignore
      }
    });

    es.onerror = () => {
      setConnStatus('재연결 중...', false);
    };
  }

  function isRoomCurrentlyOpen(room) {
    if (!room) return false;
    return !room.locked && serverNow() >= room.openAt;
  }

  function startCountdownLoop() {
    if (state.countdownTimer) clearInterval(state.countdownTimer);
    state.countdownTimer = setInterval(() => {
      const room = state.currentRoom;
      if (!room) return;
      updateStatusBanner(room);
    }, 100);
  }

  function updateStatusBanner(room) {
    const banner = $('status-banner');
    const label = $('status-banner-label');
    const sub = $('status-banner-sub');
    const clock = $('countdown-clock');
    const now = serverNow();

    if (room.locked) {
      banner.classList.remove('hidden', 'urgent');
      banner.classList.add('locked');
      label.textContent = '관리자가 좌석 선택을 일시 잠금했습니다';
      sub.textContent = '잠금이 해제되면 바로 다시 선택할 수 있습니다.';
      clock.textContent = '잠금 중';
      state.wasWaitingForOpen = true;
      return;
    }

    const diff = room.openAt - now;
    if (diff > 0) {
      banner.classList.remove('hidden', 'locked');
      banner.classList.toggle('urgent', diff <= 10_000);
      label.textContent = diff <= 10_000 ? '곧 오픈됩니다! 이름을 미리 확인하세요' : '오픈 대기 중 (서버 시각 기준)';
      const openDateStr = new Date(room.openAt).toLocaleString('ko-KR', {
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      sub.textContent = `오픈 예정: ${openDateStr}`;
      clock.textContent = formatCountdown(diff);
      state.wasWaitingForOpen = true;
      return;
    }

    banner.classList.add('hidden');
    if (state.wasWaitingForOpen) {
      state.wasWaitingForOpen = false;
      showToast('좌석 선택이 오픈되었습니다! 지금 바로 클릭하세요.', 'success', 3200);
      renderSeatGrid(room);
    }
  }

  function getMySeat(room) {
    if (!room || !state.myOwnerId) return null;
    for (const seat of Object.values(room.seats)) {
      if (seat.occupant && seat.occupant.ownerId === state.myOwnerId) return seat;
    }
    return null;
  }

  function renderRoom() {
    const room = state.currentRoom;
    if (!room) return;

    document.title = `${room.title} — 자리콕`;
    $('room-title').textContent = room.title;
    $('room-code-text').textContent = room.code;
    $('room-description').textContent = room.description || '원하는 좌석을 클릭해 선착순으로 선택하세요.';
    $('room-front-label').textContent = room.frontLabel || '스크린 · 전면';
    $('room-viewer-count').textContent = `접속 ${Math.max(1, room.stats.viewers || 1)}명`;

    $('edit-mode-banner').classList.toggle('hidden', !state.editMode);

    updateStatusBanner(room);
    renderSeatGrid(room);
    renderMySeatTicket(room);
    renderStats(room);
    renderActivityFeed(room);
    renderOccupantsList(room);
    syncAdminModalFields(room);

    const hintEl = $('identity-hint');
    if (!room.allowChange) {
      hintEl.textContent = '이 방은 1회 확정 후 자리 변경·취소가 제한됩니다. 신중히 선택해 주세요.';
    } else if (!room.showOccupantNames) {
      hintEl.textContent = '익명 모드가 켜져 있어 다른 참여자의 이름은 표시되지 않습니다.';
    } else {
      hintEl.textContent = '이름을 미리 입력해 두고 원하는 좌석을 클릭하면 즉시 선점됩니다.';
    }
  }

  function renderSeatGrid(room) {
    const grid = $('seat-grid-wrap');
    grid.textContent = '';
    grid.classList.toggle('compact', room.cols >= 9);
    grid.style.gridTemplateColumns = `24px repeat(${room.cols}, auto)`;

    // Top-left corner
    const corner = document.createElement('div');
    corner.className = 'grid-corner';
    grid.appendChild(corner);

    // Column headers
    for (let c = 0; c < room.cols; c++) {
      const ch = document.createElement('div');
      ch.className = 'col-header';
      ch.textContent = String(c + 1);
      grid.appendChild(ch);
    }

    const canClaimNow = isRoomCurrentlyOpen(room);

    for (let r = 0; r < room.rows; r++) {
      const rh = document.createElement('div');
      rh.className = 'row-header';
      rh.textContent = rowLabel(r);
      grid.appendChild(rh);

      for (let c = 0; c < room.cols; c++) {
        const id = makeSeatId(r, c);
        const seat = room.seats[id];

        if (!seat || seat.disabled) {
          if (state.editMode) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'seat-btn aisle-edit editing';
            btn.dataset.seatId = id;
            btn.title = `${id} 통로 → 좌석으로 복구`;
            btn.textContent = '+';
            btn.addEventListener('click', () => handleAdminToggleSeat(id, false));
            grid.appendChild(btn);
          } else {
            const empty = document.createElement('div');
            empty.className = 'seat-slot-empty';
            empty.setAttribute('aria-hidden', 'true');
            grid.appendChild(empty);
          }
          continue;
        }

        const occ = seat.occupant;
        const isMine = occ && state.myOwnerId && occ.ownerId === state.myOwnerId;
        const isTaken = Boolean(occ) && !isMine;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = `seat-${id}`;
        btn.dataset.seatId = id;
        btn.className = 'seat-btn';

        const codeSpan = document.createElement('span');
        codeSpan.className = 'seat-code';
        codeSpan.textContent = id;

        const subSpan = document.createElement('span');
        subSpan.className = 'seat-sub';

        if (state.editMode) {
          btn.classList.add('editing');
          if (occ) {
            btn.classList.add(isMine ? 'mine' : 'taken');
            subSpan.textContent = isMine && state.myName ? state.myName : occ.name;
          } else {
            subSpan.textContent = '비우기';
          }
          btn.title = `${id} 클릭 시 통로로 전환`;
          btn.addEventListener('click', () => handleAdminToggleSeat(id, true));
        } else if (isMine) {
          btn.classList.add('mine');
          subSpan.textContent = room.showOccupantNames ? occ.name : (state.myName || '내 자리');
          btn.title = `내 자리 (${id}) · #${occ.seq}번째 · ${formatTimeMs(occ.claimedAt)}`;
          btn.setAttribute('aria-label', `${id} 내 자리`);
          btn.addEventListener('click', () => {
            showToast(`이미 선택하신 내 자리(${id}, #${occ.seq}번째)입니다.`, 'default', 2200);
          });
        } else if (isTaken) {
          btn.classList.add('taken');
          btn.disabled = true;
          subSpan.textContent = occ.name;
          btn.title = `${id} · ${occ.name} · #${occ.seq}번째 (${formatTimeMs(occ.claimedAt)})`;
          btn.setAttribute('aria-label', `${id} 선점됨 (${occ.name})`);
        } else {
          subSpan.textContent = canClaimNow ? '가능' : '대기';
          if (!canClaimNow) {
            btn.classList.add('locked-wait');
          }
          btn.title = canClaimNow ? `${id} 선착순 선택` : '오픈 시각 후 선택할 수 있습니다';
          btn.setAttribute('aria-label', `${id} 선택 가능`);
          btn.addEventListener('click', () => handleClaimSeat(id));
        }

        if (state.lastJustClaimedSeat === id) {
          btn.classList.add('seat-pop');
        }
        if (state.lastShakeSeat === id) {
          btn.classList.add('seat-shake');
        }

        btn.append(codeSpan, subSpan);
        grid.appendChild(btn);
      }
    }

    // Clear one-shot animation markers
    state.lastJustClaimedSeat = null;
    state.lastShakeSeat = null;
  }

  function renderMySeatTicket(room) {
    const mySeat = getMySeat(room);
    const emptyEl = $('my-seat-empty');
    const filledEl = $('my-seat-filled');
    const seqBadge = $('my-seat-seq');
    const releaseBtn = $('release-my-seat-btn');

    if (!mySeat) {
      emptyEl.classList.remove('hidden');
      filledEl.classList.add('hidden');
      seqBadge.classList.add('hidden');
      return;
    }

    emptyEl.classList.add('hidden');
    filledEl.classList.remove('hidden');
    seqBadge.classList.remove('hidden');
    seqBadge.textContent = `#${mySeat.occupant.seq}번째`;
    $('my-seat-id').textContent = mySeat.id;
    $('my-seat-name').textContent = room.showOccupantNames ? mySeat.occupant.name : (state.myName || '내 자리');
    $('my-seat-time').textContent = formatTimeMs(mySeat.occupant.claimedAt);
    releaseBtn.classList.toggle('hidden', !room.allowChange);
  }

  function renderStats(room) {
    $('stat-remaining').textContent = String(room.stats.remaining);
    $('stat-taken').textContent = String(room.stats.taken);
    $('stat-total').textContent = String(room.stats.total);
    const pct = room.stats.total > 0 ? Math.round((room.stats.taken / room.stats.total) * 100) : 0;
    $('room-progress-fill').style.width = `${pct}%`;
  }

  function renderActivityFeed(room) {
    const ul = $('activity-feed');
    ul.textContent = '';
    const logs = room.logs || [];

    if (logs.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty-note';
      li.textContent = '아직 기록이 없습니다.';
      ul.appendChild(li);
      return;
    }

    for (const item of logs.slice(0, 30)) {
      const li = document.createElement('li');
      li.className = `activity-item ${item.type}`;

      const main = document.createElement('span');
      main.className = 'activity-main';

      if (item.type === 'claim') {
        const seatSpan = document.createElement('span');
        seatSpan.className = 'activity-seat';
        seatSpan.textContent = item.seatId;
        main.append(seatSpan, ` · ${item.name} 선점`);
      } else if (item.type === 'move') {
        const seatSpan = document.createElement('span');
        seatSpan.className = 'activity-seat';
        seatSpan.textContent = item.seatId;
        main.append(`${item.name} `, `${item.previousSeatId} → `, seatSpan);
      } else if (item.type === 'release' || item.type === 'admin_release') {
        const seatSpan = document.createElement('span');
        seatSpan.className = 'activity-seat';
        seatSpan.textContent = item.seatId;
        main.append(seatSpan, ` · ${item.name} 취소`);
      } else if (item.type === 'reset') {
        main.textContent = '관리자가 전체 좌석을 초기화했습니다';
      } else {
        main.textContent = '설정이 업데이트되었습니다';
      }

      const time = document.createElement('span');
      time.className = 'activity-time';
      time.textContent = formatTimeMs(item.at);

      li.append(main, time);
      ul.appendChild(li);
    }
  }

  function renderOccupantsList(room) {
    const ul = $('occupants-list');
    ul.textContent = '';
    const query = ($('occupant-search').value || '').trim().toLowerCase();

    const list = Object.values(room.seats)
      .filter((s) => !s.disabled && s.occupant)
      .filter((s) => {
        if (!query) return true;
        return (
          s.id.toLowerCase().includes(query) ||
          (s.occupant.name || '').toLowerCase().includes(query)
        );
      })
      .sort((a, b) => (a.occupant.seq || 0) - (b.occupant.seq || 0));

    if (list.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty-note';
      li.textContent = query ? '검색 결과가 없습니다.' : '아직 선점된 좌석이 없습니다.';
      ul.appendChild(li);
      return;
    }

    for (const s of list) {
      const li = document.createElement('li');
      li.className = 'occupant-item';

      const left = document.createElement('div');
      left.className = 'occupant-left';

      const seatTag = document.createElement('span');
      seatTag.className = 'occ-seat';
      seatTag.textContent = s.id;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'occ-name';
      nameSpan.textContent = s.occupant.name;
      left.append(seatTag, nameSpan);

      const seqSpan = document.createElement('span');
      seqSpan.className = 'occ-seq';
      seqSpan.textContent = `#${s.occupant.seq}`;

      li.append(left, seqSpan);
      ul.appendChild(li);
    }
  }

  // --- Seat Actions ---
  async function handleClaimSeat(seatId) {
    const room = state.currentRoom;
    if (!room || state.pendingSeatId) return;

    if (room.locked) {
      showToast('현재 관리자가 좌석 선택을 잠가 두었습니다.', 'error');
      return;
    }
    if (serverNow() < room.openAt) {
      showToast('오픈 시각 전입니다. 카운트다운이 끝나면 바로 눌러 주세요!', 'default');
      return;
    }

    const nameInput = $('participant-name-input');
    const name = nameInput.value.trim();
    if (!name) {
      showToast('먼저 상단 "내 이름" 칸에 이름이나 닉네임을 입력해 주세요.', 'error');
      nameInput.focus();
      return;
    }

    state.myName = name;
    localStorage.setItem(NAME_KEY, name);
    state.pendingSeatId = seatId;

    try {
      const data = await apiFetch(`/api/rooms/${encodeURIComponent(room.code)}/claim`, {
        method: 'POST',
        body: JSON.stringify({
          seatId,
          name,
          sessionToken: state.sessionToken,
        }),
      });
      state.myOwnerId = data.ownerId || state.myOwnerId;
      state.lastJustClaimedSeat = seatId;
      if (data.room) state.currentRoom = data.room;
      renderRoom();

      if (data.previousSeatId) {
        showToast(`${data.previousSeatId} → ${seatId} 자리로 변경 완료! (#${data.occupant.seq}번째)`, 'success');
      } else {
        showToast(`${seatId} 자리 선점 성공! (#${data.occupant.seq}번째)`, 'success');
      }
    } catch (err) {
      state.lastShakeSeat = seatId;
      showToast(err.message || '좌석 선택에 실패했습니다.', 'error', 3600);
      if (err.status === 409) {
        const el = $(`seat-${seatId}`);
        if (el) {
          el.classList.remove('seat-shake');
          void el.offsetWidth;
          el.classList.add('seat-shake');
        }
      }
    } finally {
      state.pendingSeatId = null;
    }
  }

  async function handleReleaseMySeat() {
    const room = state.currentRoom;
    const mySeat = getMySeat(room);
    if (!room || !mySeat) return;

    try {
      const data = await apiFetch(`/api/rooms/${encodeURIComponent(room.code)}/release`, {
        method: 'POST',
        body: JSON.stringify({
          seatId: mySeat.id,
          sessionToken: state.sessionToken,
        }),
      });
      if (data.room) state.currentRoom = data.room;
      renderRoom();
      showToast(`${mySeat.id} 자리 선택을 취소했습니다.`, 'default');
    } catch (err) {
      showToast(err.message || '취소에 실패했습니다.', 'error');
    }
  }

  // --- Room Creator ---
  function applyCreatorPreset(presetKey) {
    state.creatorPreset = presetKey;
    const p = PRESETS[presetKey];
    if (!p) return;

    $('new-room-rows').value = String(p.rows);
    $('new-room-cols').value = String(p.cols);
    $('rows-val').textContent = String(p.rows);
    $('cols-val').textContent = String(p.cols);
    $('new-room-front').value = p.frontLabel;

    state.creatorDisabled.clear();
    for (let r = 0; r < p.rows; r++) {
      for (let c = 0; c < p.cols; c++) {
        if (p.aisles(r, c)) state.creatorDisabled.add(makeSeatId(r, c));
      }
    }
    document.querySelectorAll('#preset-chips .chip').forEach((chip) => {
      chip.classList.toggle('active', chip.dataset.preset === presetKey);
    });
    renderCreatorMiniGrid();
  }

  function renderCreatorMiniGrid() {
    const rows = Number($('new-room-rows').value);
    const cols = Number($('new-room-cols').value);
    $('rows-val').textContent = String(rows);
    $('cols-val').textContent = String(cols);

    const grid = $('creator-mini-grid');
    grid.textContent = '';
    grid.style.gridTemplateColumns = `repeat(${cols}, 28px)`;

    let activeCount = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const id = makeSeatId(r, c);
        const disabled = state.creatorDisabled.has(id);
        if (!disabled) activeCount += 1;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `mini-cell${disabled ? ' disabled' : ''}`;
        btn.title = `${id} 클릭하여 통로 전환`;
        btn.textContent = disabled ? '' : id;
        btn.addEventListener('click', () => {
          if (state.creatorDisabled.has(id)) state.creatorDisabled.delete(id);
          else state.creatorDisabled.add(id);
          renderCreatorMiniGrid();
        });
        grid.appendChild(btn);
      }
    }
    $('creator-seat-count').textContent = String(activeCount);
  }

  function openCreateModal() {
    applyCreatorPreset('seminar');
    $('new-room-title').value = '';
    $('new-room-desc').value = '';
    $('new-room-pin').value = '';
    $('new-room-timing').value = 'now';
    $('custom-time-field').style.display = 'none';
    $('new-room-open-at').value = toDatetimeLocalValue(Date.now() + 5 * 60_000);
    openModal('create-modal');
    setTimeout(() => $('new-room-title').focus(), 60);
  }

  async function handleCreateRoom(e) {
    e.preventDefault();
    const title = $('new-room-title').value.trim();
    if (!title) return;

    const timing = $('new-room-timing').value;
    const payload = {
      title,
      description: $('new-room-desc').value.trim(),
      frontLabel: $('new-room-front').value.trim() || '스크린 · 전면',
      preset: state.creatorPreset,
      rows: Number($('new-room-rows').value),
      cols: Number($('new-room-cols').value),
      disabledSeats: Array.from(state.creatorDisabled),
      allowChange: $('new-allow-change').checked,
      allowDuplicateNames: $('new-allow-dup').checked,
      showOccupantNames: $('new-show-names').checked,
      adminPin: $('new-room-pin').value.trim(),
    };

    if (timing === '10') payload.openDelaySeconds = 10;
    else if (timing === '60') payload.openDelaySeconds = 60;
    else if (timing === 'custom') {
      const val = $('new-room-open-at').value;
      if (!val) {
        showToast('오픈 일시를 지정해 주세요.', 'error');
        return;
      }
      payload.openAt = new Date(val).getTime();
    }

    const submitBtn = $('create-room-submit');
    submitBtn.disabled = true;
    try {
      const data = await apiFetch('/api/rooms', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const code = data.room.code;
      state.adminTokens[code] = data.adminToken;
      state.adminPins[code] = data.adminPin;
      saveJsonMap(ADMIN_TOKENS_KEY, state.adminTokens);
      saveJsonMap(ADMIN_PINS_KEY, state.adminPins);

      closeModal('create-modal');
      navigateTo(`/room/${code}`);
      openShareModal(code, data.adminPin);
      showToast('새 방이 생성되었습니다!', 'success');
    } catch (err) {
      showToast(err.message || '방 생성에 실패했습니다.', 'error');
    } finally {
      submitBtn.disabled = false;
    }
  }

  // --- Admin Console ---
  function getAdminToken() {
    return state.currentRoomCode ? state.adminTokens[state.currentRoomCode] || '' : '';
  }

  function openAdminModal() {
    if (!state.currentRoom) return;
    const hasToken = Boolean(getAdminToken());
    $('admin-auth-section').classList.toggle('hidden', hasToken);
    $('admin-controls-section').classList.toggle('hidden', !hasToken);
    const errEl = $('admin-auth-error');
    if (errEl) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
    if (hasToken) syncAdminModalFields(state.currentRoom);
    openModal('admin-modal');
  }

  function syncAdminModalFields(room) {
    if (!room) return;
    $('adm-toggle-lock').textContent = room.locked ? '잠금 해제' : '일시 잠금';
    $('adm-allow-change').checked = Boolean(room.allowChange);
    $('adm-show-names').checked = Boolean(room.showOccupantNames);
    $('adm-allow-dup').checked = Boolean(room.allowDuplicateNames);
    const savedPin = state.adminPins[room.code];
    if (savedPin) {
      $('adm-created-pin-box').style.display = 'flex';
      $('adm-created-pin-val').textContent = savedPin;
    } else {
      $('adm-created-pin-box').style.display = 'none';
    }
    if (!$('adm-open-at-input').value) {
      $('adm-open-at-input').value = toDatetimeLocalValue(Math.max(room.openAt, serverNow() + 60_000));
    }
  }

  async function handleAdminLogin(e) {
    e.preventDefault();
    const room = state.currentRoom;
    if (!room) return;
    const pin = $('admin-pin-input').value.trim();
    const errEl = $('admin-auth-error');
    if (errEl) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
    try {
      const data = await apiFetch(`/api/rooms/${encodeURIComponent(room.code)}/admin-auth`, {
        method: 'POST',
        body: JSON.stringify({ adminPin: pin }),
      });
      state.adminTokens[room.code] = data.adminToken;
      state.adminPins[room.code] = pin;
      saveJsonMap(ADMIN_TOKENS_KEY, state.adminTokens);
      saveJsonMap(ADMIN_PINS_KEY, state.adminPins);
      $('admin-pin-input').value = '';
      $('admin-auth-section').classList.add('hidden');
      $('admin-controls-section').classList.remove('hidden');
      syncAdminModalFields(room);
      showToast('관리자 모드가 활성화되었습니다.', 'success');
    } catch (err) {
      const msg = err.message || '비밀번호가 일치하지 않습니다.';
      if (errEl) {
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
      }
      showToast(msg, 'error');
    }
  }

  async function adminPatchSettings(patch, toastMsg) {
    const room = state.currentRoom;
    if (!room) return;
    try {
      const data = await apiFetch(`/api/rooms/${encodeURIComponent(room.code)}/settings`, {
        method: 'PATCH',
        headers: { 'X-Admin-Token': getAdminToken() },
        body: JSON.stringify(patch),
      });
      if (data.room) {
        state.currentRoom = data.room;
        renderRoom();
      }
      if (toastMsg) showToast(toastMsg, 'success');
    } catch (err) {
      if (err.status === 401) {
        delete state.adminTokens[room.code];
        saveJsonMap(ADMIN_TOKENS_KEY, state.adminTokens);
        $('admin-auth-section').classList.remove('hidden');
        $('admin-controls-section').classList.add('hidden');
      }
      showToast(err.message || '설정 변경에 실패했습니다.', 'error');
    }
  }

  async function handleAdminToggleSeat(seatId, disabled) {
    const room = state.currentRoom;
    if (!room) return;
    try {
      const data = await apiFetch(`/api/rooms/${encodeURIComponent(room.code)}/toggle-seat`, {
        method: 'POST',
        headers: { 'X-Admin-Token': getAdminToken() },
        body: JSON.stringify({ seatId, disabled }),
      });
      if (data.room) {
        state.currentRoom = data.room;
        renderRoom();
      }
    } catch (err) {
      showToast(err.message || '좌석 변경에 실패했습니다.', 'error');
    }
  }

  async function handleAdminReset() {
    const room = state.currentRoom;
    if (!room) return;
    const btn = $('adm-reset-room');
    if (Date.now() > state.resetConfirmUntil) {
      state.resetConfirmUntil = Date.now() + 4000;
      btn.textContent = '한 번 더 눌러 초기화 확정';
      setTimeout(() => {
        if (Date.now() >= state.resetConfirmUntil) btn.textContent = '전체 좌석 초기화';
      }, 4100);
      return;
    }
    state.resetConfirmUntil = 0;
    btn.textContent = '전체 좌석 초기화';

    try {
      const data = await apiFetch(`/api/rooms/${encodeURIComponent(room.code)}/reset`, {
        method: 'POST',
        headers: { 'X-Admin-Token': getAdminToken() },
      });
      if (data.room) {
        state.currentRoom = data.room;
        renderRoom();
      }
      showToast('모든 좌석이 초기화되었습니다.', 'success');
    } catch (err) {
      showToast(err.message || '초기화에 실패했습니다.', 'error');
    }
  }

  function openShareModal(code, newAdminPin = null) {
    const url = `${window.location.origin}/room/${code}`;
    $('share-room-code').textContent = code;
    $('share-url-input').value = url;
    const pinBanner = $('share-new-pin-banner');
    if (newAdminPin) {
      pinBanner.classList.remove('hidden');
      $('share-new-pin-val').textContent = newAdminPin;
    } else {
      pinBanner.classList.add('hidden');
    }
    openModal('share-modal');
  }

  // --- Wire Events ---
  function bindEvents() {
    $('brand-link').addEventListener('click', (e) => {
      e.preventDefault();
      navigateTo('/');
    });

    $('nav-rooms-btn').addEventListener('click', () => {
      if ($('lobby-view').classList.contains('hidden')) navigateTo('/');
      setTimeout(() => {
        $('open-rooms-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 40);
    });

    $('nav-create-btn').addEventListener('click', openCreateModal);
    $('hero-create-btn').addEventListener('click', openCreateModal);
    $('hero-try-demo').addEventListener('click', () => navigateTo('/room/DEMO01'));
    $('refresh-rooms-btn').addEventListener('click', () => loadRoomsList());

    $('join-room-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = $('join-code-input').value.trim().toUpperCase();
      if (!code) {
        showToast('방 코드를 입력해 주세요.', 'error');
        return;
      }
      try {
        await apiFetch(`/api/rooms/${encodeURIComponent(code)}`);
        $('join-code-input').value = '';
        navigateTo(`/room/${code}`);
      } catch (err) {
        showToast(err.message || '해당 방 코드를 찾을 수 없습니다.', 'error');
      }
    });

    $('back-to-lobby-btn').addEventListener('click', () => navigateTo('/'));
    $('copy-code-btn').addEventListener('click', () => {
      if (state.currentRoomCode) copyText(state.currentRoomCode, `방 코드 ${state.currentRoomCode} 복사됨`);
    });
    $('share-room-btn').addEventListener('click', () => {
      if (state.currentRoomCode) openShareModal(state.currentRoomCode);
    });
    $('share-copy-btn').addEventListener('click', () => {
      copyText($('share-url-input').value, '참여 링크가 복사되었습니다.');
    });

    $('participant-name-input').addEventListener('input', (e) => {
      state.myName = e.target.value;
      localStorage.setItem(NAME_KEY, state.myName.trim());
    });

    $('release-my-seat-btn').addEventListener('click', handleReleaseMySeat);
    $('copy-ticket-btn').addEventListener('click', () => {
      const room = state.currentRoom;
      const mySeat = getMySeat(room);
      if (!room || !mySeat) return;
      const msg = `[${room.title}] 좌석 확정: ${mySeat.id} (${mySeat.occupant.name}, #${mySeat.occupant.seq}번째, ${formatTimeMs(mySeat.occupant.claimedAt)})`;
      copyText(msg, '확정 내역이 복사되었습니다.');
    });

    // Tabs
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tab;
        state.activeTab = target;
        document.querySelectorAll('.tab-btn').forEach((b) => {
          const active = b.dataset.tab === target;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', String(active));
        });
        $('panel-logs').classList.toggle('hidden', target !== 'logs');
        $('panel-occupants').classList.toggle('hidden', target !== 'occupants');
      });
    });

    $('occupant-search').addEventListener('input', () => {
      if (state.currentRoom) renderOccupantsList(state.currentRoom);
    });

    // Creator modal
    document.querySelectorAll('#preset-chips .chip').forEach((chip) => {
      chip.addEventListener('click', () => applyCreatorPreset(chip.dataset.preset));
    });
    $('new-room-rows').addEventListener('input', renderCreatorMiniGrid);
    $('new-room-cols').addEventListener('input', renderCreatorMiniGrid);
    $('new-room-timing').addEventListener('change', (e) => {
      $('custom-time-field').style.display = e.target.value === 'custom' ? 'flex' : 'none';
    });
    $('create-room-form').addEventListener('submit', handleCreateRoom);

    // Admin modal
    $('admin-open-btn').addEventListener('click', openAdminModal);
    $('admin-login-form').addEventListener('submit', handleAdminLogin);
    $('adm-open-now').addEventListener('click', () =>
      adminPatchSettings({ openDelaySeconds: 0, locked: false }, '지금 즉시 오픈했습니다.')
    );
    $('adm-countdown-10').addEventListener('click', () => {
      adminPatchSettings({ openDelaySeconds: 10, locked: false }, '10초 카운트다운이 시작되었습니다.');
      closeModal('admin-modal');
    });
    $('adm-countdown-60').addEventListener('click', () => {
      adminPatchSettings({ openDelaySeconds: 60, locked: false }, '1분 카운트다운이 시작되었습니다.');
      closeModal('admin-modal');
    });
    $('adm-toggle-lock').addEventListener('click', () => {
      if (!state.currentRoom) return;
      const nextLocked = !state.currentRoom.locked;
      adminPatchSettings({ locked: nextLocked }, nextLocked ? '좌석 선택을 일시 잠금했습니다.' : '잠금을 해제했습니다.');
    });
    $('adm-save-open-at').addEventListener('click', () => {
      const val = $('adm-open-at-input').value;
      if (!val) return showToast('오픈 일시를 선택해 주세요.', 'error');
      adminPatchSettings({ openAt: new Date(val).getTime(), locked: false }, '오픈 일시가 예약되었습니다.');
    });
    $('adm-allow-change').addEventListener('change', (e) =>
      adminPatchSettings({ allowChange: e.target.checked }, '자리 변경 옵션이 저장되었습니다.')
    );
    $('adm-show-names').addEventListener('change', (e) =>
      adminPatchSettings({ showOccupantNames: e.target.checked }, '이름 공개 옵션이 저장되었습니다.')
    );
    $('adm-allow-dup').addEventListener('change', (e) =>
      adminPatchSettings({ allowDuplicateNames: e.target.checked }, '중복 이름 옵션이 저장되었습니다.')
    );
    $('adm-edit-layout').addEventListener('click', () => {
      state.editMode = true;
      closeModal('admin-modal');
      renderRoom();
      showToast('좌석을 클릭해 통로/사용가능으로 편집하세요.', 'default', 3000);
    });
    $('exit-edit-mode-btn').addEventListener('click', () => {
      state.editMode = false;
      renderRoom();
    });
    $('adm-export-csv').addEventListener('click', () => {
      if (!state.currentRoomCode) return;
      const token = getAdminToken();
      window.location.href = `/api/rooms/${encodeURIComponent(state.currentRoomCode)}/export?token=${encodeURIComponent(token)}`;
    });
    $('adm-reset-room').addEventListener('click', handleAdminReset);

    // Close modals via button or backdrop or ESC
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) backdrop.classList.add('hidden');
      });
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach((m) => m.classList.add('hidden'));
      }
    });
    window.addEventListener('popstate', handleRoute);
  }

  // --- Boot ---
  initHeroPreview();
  bindEvents();
  syncServerTime();
  handleRoute();
})();
