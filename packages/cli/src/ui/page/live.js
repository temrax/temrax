// This script exists only in the HTTP shell. All user content comes from authenticated responses.
async function connectPage(draw, command) {
  const status = document.getElementById('live-status');
  const storage = 'temrax-ui';
  const refreshMs = 5_000;
  const waitingMs = 150;
  const fastUntil = performance.now() + 2_000;
  let generation = 0;
  let collectedAt = '';
  let right;
  let update;
  let pendingSnapshot = null;
  let leaving = false;
  let closed = false;
  let timer;
  let retryUntil;

  function hasActiveInteraction() {
    if (document.querySelector?.('[data-confirmation="required"]')) return true;
    for (const el of document.querySelectorAll?.('input[type="password"]') ?? []) {
      if (el.value || document.activeElement === el) return true;
    }
    return false;
  }
  function flushPending() {
    if (!pendingSnapshot || hasActiveInteraction()) return;
    const next = pendingSnapshot;
    pendingSnapshot = null;
    if (!update) update = draw(next, liveApi);
    else update(next);
  }

  function message(text) {
    if (!collectedAt) {
      status.textContent = update ? text + ' Collection time unknown.' : text;
      return;
    }
    const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(collectedAt)) / 60_000));
    const age = minutes + (minutes === 1 ? ' minute ago' : ' minutes ago');
    const next =
      text + ' Collected ' + collectedAt.slice(0, 16).replace('T', ' ') + ' UTC · ' + age;
    if (status.textContent !== next) status.textContent = next;
  }
  function disconnect(reason) {
    closed = true;
    document.documentElement.dataset.connection = 'closed';
    for (const action of document.querySelectorAll('[data-live-action]')) action.disabled = true;
    const report = () => message(reason || 'Live updates stopped. Run ' + command + ' again.');
    report();
    if (collectedAt) setInterval(report, 30_000);
  }
  async function sendAction(path, payload) {
    if (closed || leaving || !right || !generation) {
      return {
        status: 0,
        body: {
          ok: false,
          code: 'disconnected',
          message: 'Live updates stopped. Run temrax ui again.',
        },
      };
    }
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + right },
        body: JSON.stringify({ generation, payload }),
        cache: 'no-store',
        mode: 'same-origin',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      const body = await response.json().catch(() => null);
      if (response.status === 403 && !body?.code) {
        disconnect();
        return {
          status: 403,
          body: {
            ok: false,
            code: 'disconnected',
            message: 'Live updates stopped. Run temrax ui again.',
          },
        };
      }
      return {
        status: response.status,
        body: body ?? {
          ok: false,
          code: 'unavailable',
          message: 'The local service gave no answer.',
        },
      };
    } catch (error) {
      if (error?.name === 'TimeoutError') {
        return {
          status: 0,
          body: {
            ok: false,
            code: 'timeout',
            message: 'The request timed out. Check the page state and try again.',
          },
        };
      }
      disconnect();
      return {
        status: 0,
        body: {
          ok: false,
          code: 'disconnected',
          message: 'Live updates stopped. Run temrax ui again.',
        },
      };
    }
  }
  const liveApi = {
    isConnected: () => !closed && !leaving && Boolean(right) && generation > 0,
    saveAgents: (payload) => sendAction('/action/agents', payload),
    refreshModels: (payload) => sendAction('/action/models-refresh', payload ?? {}),
    flushPending,
    publishAgents(agents, nextGeneration) {
      if (!Number.isSafeInteger(nextGeneration) || nextGeneration < generation) return;
      if (nextGeneration > generation) generation = nextGeneration;
      if (pendingSnapshot && agents) pendingSnapshot = { ...pendingSnapshot, agents };
      if (agents && update) update({ agents });
    },
  };
  async function post(path, body, keepalive = false) {
    const headers = { 'Content-Type': 'application/json' };
    if (right) headers.Authorization = 'Bearer ' + right;
    const response = await fetch(path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      keepalive,
      cache: 'no-store',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(
        retryUntil ? Math.max(1, Math.ceil(retryUntil - performance.now())) : 15_000,
      ),
    });
    if (response.status === 409 && path === '/snapshot') return null;
    if (!response.ok) throw Error('UI unavailable');
    return response.json();
  }
  function present(data) {
    // Rendering may have happened much later. Never substitute it for a missing collection time.
    const at = data.collectedAt;
    collectedAt = typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : '';
    if (update && hasActiveInteraction()) {
      pendingSnapshot = data;
      return;
    }
    pendingSnapshot = null;
    if (!update) update = draw(data, liveApi);
    else update(data);
  }
  async function readGeneration() {
    const state = await post('/state', { since: generation });
    if (leaving) return;
    if (state.stopped) {
      leaving = true;
      disconnect(state.stopped);
      return;
    }
    if (state.generation > generation) {
      // On the first visit show the small overview without waiting for the details.
      if (!update && state.overview?.overview && !location.hash) {
        present(state.overview);
        message('Loading details.');
        if (!document.hidden)
          await new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(resolve));
            setTimeout(resolve, 100);
          });
      }
      const next = await post('/snapshot', { generation: state.generation });
      // A newer complete snapshot or action response won the race. Leave the displayed one in place.
      if (leaving) return;
      if (!next || state.generation <= generation) return waitingMs;
      present(next);
      generation = state.generation;
    }
    if (state.stale) {
      const last = generation ? ' Showing the last complete observation.' : '';
      message((state.problem || 'Refresh failed.') + last + (state.refreshing ? ' Retrying…' : ''));
    } else if (!generation) {
      message('First collection running…');
    } else {
      message(state.refreshing ? 'Updating…' : 'Live.');
    }
    return !generation && performance.now() < fastUntil ? waitingMs : refreshMs;
  }
  async function poll() {
    const started = performance.now();
    try {
      const delay = await readGeneration();
      retryUntil = undefined;
      if (!leaving) timer = setTimeout(poll, delay);
    } catch {
      if (leaving) return;
      // Retry authenticated reads only. A single-use launch must never be repeated.
      retryUntil ??= started + 15_000;
      const left = retryUntil - performance.now();
      if (left <= 0) return disconnect();
      message('Reconnecting…');
      timer = setTimeout(poll, Math.min(1_000, left));
    }
  }

  try {
    const code = location.hash.match(/^#open=([A-Za-z0-9_-]{43})$/)?.[1];
    if (code) {
      history.replaceState(null, '', '/');
      sessionStorage.removeItem(storage);
      right = (await post('/open', { code })).right;
      sessionStorage.setItem(storage, right);
    } else {
      right = sessionStorage.getItem(storage);
      if (!right) throw Error('No live page');
    }
    document.documentElement.dataset.connection = 'live';
    addEventListener(
      'pagehide',
      () => {
        leaving = true;
        clearTimeout(timer);
        void post('/close', {}, true).catch(() => {});
      },
      { once: true },
    );
    addEventListener('pageshow', (event) => {
      if (event.persisted) location.reload();
    });
    await poll();
  } catch {
    disconnect();
  }
}
