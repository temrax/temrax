// This script exists only in the HTTP shell. All user content comes from authenticated responses.
async function connectPage(draw, command) {
  const status = document.getElementById('live-status');
  const storage = 'temrax-ui';
  const refreshMs = 5_000;
  const waitingMs = 150;
  const fastUntil = performance.now() + 2_000;
  const defaultKeyNames = {
    anthropic: 'TEMRAX_ANTHROPIC_API_KEY',
    google: 'TEMRAX_GOOGLE_API_KEY',
    openai: 'TEMRAX_OPENAI_API_KEY',
  };
  let generation = 0;
  let collectedAt = '';
  let latestData = null;
  let actionInFlight = 0;
  let activeRead = null;
  let right;
  let update;
  let pendingSnapshot = null;
  let keyActionInFlight = 0;
  let leaving = false;
  let closed = false;
  let timer;
  let retryUntil;

  function hasActiveInteraction() {
    if (actionInFlight > 0 || keyActionInFlight > 0) return true;
    if (document.querySelector?.('[data-confirmation="required"]')) return true;
    for (const el of document.querySelectorAll?.('input[type="password"]') ?? []) {
      if (el.value || document.activeElement === el) return true;
    }
    return false;
  }
  function flushPending() {
    if (!pendingSnapshot || hasActiveInteraction()) return false;
    const next = pendingSnapshot;
    pendingSnapshot = null;
    if (!update) update = draw(next, liveApi);
    else update(next);
    return true;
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
  function clearPasswordInputs() {
    for (const el of document.querySelectorAll?.('input[type="password"]') ?? []) el.value = '';
  }
  function disconnect(reason) {
    closed = true;
    leaving = true;
    cancelPoll();
    document.documentElement.dataset.connection = 'closed';
    clearPasswordInputs();
    for (const action of document.querySelectorAll('[data-live-action]')) action.disabled = true;
    const report = () => message(reason || 'Live updates stopped. Run ' + command + ' again.');
    report();
    if (collectedAt) setInterval(report, 30_000);
  }
  function canRetryAction(path, payload, data) {
    if (path === '/action/agents') return typeof payload?.expect === 'string';
    if (path === '/action/models-refresh') return true;
    if (path === '/action/keys') {
      const agents = data?.agents;
      const vendor = payload?.vendor;
      if (!agents || typeof vendor !== 'string' || typeof payload?.expectedName !== 'string')
        return false;
      const names = agents.workingConfig?.credentialNames ?? defaultKeyNames;
      return names[vendor] === payload.expectedName;
    }
    return false;
  }
  function cancelPoll() {
    if (typeof clearTimeout === 'function') clearTimeout(timer);
    timer = undefined;
  }
  function schedulePoll(delay) {
    cancelPoll();
    if (!leaving && !closed) timer = setTimeout(poll, delay);
  }
  function runRead() {
    if (!activeRead) {
      activeRead = readGeneration().finally(() => {
        activeRead = null;
      });
    }
    return activeRead;
  }
  async function refreshNow(minGeneration) {
    cancelPoll();
    try {
      let delay = await runRead();
      if (!leaving && !closed && generation <= minGeneration) {
        delay = await runRead();
      }
      if (!leaving && !closed && generation <= minGeneration && delay === waitingMs) {
        delay = await runRead();
      }
      retryUntil = undefined;
      schedulePoll(delay);
      return true;
    } catch {
      if (!leaving && !closed) {
        retryUntil ??= performance.now() + 15_000;
        const left = retryUntil - performance.now();
        if (left <= 0) disconnect();
        else {
          message('Reconnecting…');
          schedulePoll(Math.min(1_000, left));
        }
      }
      return false;
    }
  }
  async function sendAction(path, payload, retried = false) {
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
    const requestGeneration = generation;
    let flushAfter = false;
    async function finishLostKeyAnswer(code) {
      const refreshed = await refreshNow(requestGeneration);
      flushAfter = true;
      return {
        status: 0,
        body: {
          ok: false,
          code: refreshed ? code : 'unavailable',
          message: refreshed
            ? 'The answer was lost. This is the current state.'
            : 'The local service did not answer. Reconnecting…',
        },
      };
    }
    async function retryAfterRefresh(requireNewerGeneration) {
      const refreshed = await refreshNow(requestGeneration);
      if (
        refreshed &&
        !closed &&
        !leaving &&
        (requireNewerGeneration
          ? generation > requestGeneration
          : generation >= requestGeneration) &&
        canRetryAction(path, payload, latestData)
      ) {
        const result = await sendAction(path, payload, true);
        if (
          (result.status === 409 && result.body?.code === 'config_changed') ||
          (path === '/action/keys' && result.status !== 200)
        ) {
          flushAfter = true;
        }
        return { retried: true, result };
      }
      return { retried: false, refreshed };
    }
    if (!retried) actionInFlight += 1;
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + right },
        body: JSON.stringify({ generation: requestGeneration, payload }),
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
      if (response.status === 409 && body?.code === 'stale_generation' && !retried) {
        const attempt = await retryAfterRefresh(true);
        if (attempt.retried) return attempt.result;
        flushAfter = true;
        return {
          status: 409,
          body: {
            ...(body ?? {
              ok: false,
              code: 'stale_generation',
              message: 'The page updated. Review the current settings and try again.',
            }),
            generation,
            ...(latestData?.agents ? { agents: latestData.agents } : {}),
          },
        };
      }
      if (!body) {
        if (path === '/action/keys') return await finishLostKeyAnswer('unavailable');
        if (!retried) {
          const attempt = await retryAfterRefresh(false);
          if (attempt.retried) return attempt.result;
          if (!attempt.refreshed) {
            return {
              status: 0,
              body: {
                ok: false,
                code: 'unavailable',
                message: 'The local service did not answer. Reconnecting…',
              },
            };
          }
        }
        flushAfter = true;
        return {
          status: response.status,
          body: {
            ok: false,
            code: 'unavailable',
            message: 'The local service gave no answer.',
          },
        };
      }
      return { status: response.status, body };
    } catch (error) {
      if (error?.name === 'TimeoutError') {
        if (path === '/action/keys') return await finishLostKeyAnswer('timeout');
        return {
          status: 0,
          body: {
            ok: false,
            code: 'timeout',
            message: 'The request timed out. Check the page state and try again.',
          },
        };
      }
      if (path === '/action/keys') return await finishLostKeyAnswer('unavailable');
      if (!retried) {
        const attempt = await retryAfterRefresh(false);
        if (attempt.retried) return attempt.result;
        if (!attempt.refreshed) {
          return {
            status: 0,
            body: {
              ok: false,
              code: 'unavailable',
              message: 'The local service did not answer. Reconnecting…',
            },
          };
        }
        flushAfter = true;
      } else if (!leaving && !closed) {
        retryUntil ??= performance.now() + 15_000;
        const left = retryUntil - performance.now();
        if (left > 0) {
          message('Reconnecting…');
          schedulePoll(Math.min(1_000, left));
        }
      }
      return {
        status: 0,
        body: {
          ok: false,
          code: 'unavailable',
          message: 'The local service gave no answer.',
        },
      };
    } finally {
      if (!retried) {
        actionInFlight -= 1;
        if (flushAfter) flushPending();
      }
    }
  }
  function renderKeyEntry({
    vendor,
    keyName,
    label,
    canRemove,
    feedback,
    onFeedback,
    h,
    code,
    show,
  }) {
    // Hidden field outside any `<form>` so browsers do not offer to save the API key.
    const input = h('input', {
      class: 'tx-input',
      type: 'password',
      name: 'temrax-vendor-key',
      'data-live-action': 'key-input',
      disabled: !liveApi.isConnected(),
      autocomplete: 'off',
      autocorrect: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      'data-1p-ignore': 'true',
      'data-lpignore': 'true',
      'data-bwignore': 'true',
      'data-form-type': 'other',
      'aria-label': `API key of ${label}`,
      placeholder: `Paste ${label} API key (hidden)`,
    });
    input.addEventListener?.('blur', () => flushPending());
    const activeFeedback = feedback && feedback.vendor === vendor ? feedback : null;
    const isBusy = activeFeedback?.kind === 'busy';
    const feedbackSlot = h(
      'div',
      { class: 'ui-ag-live-feedback' },
      activeFeedback
        ? activeFeedback.kind === 'busy'
          ? h('p', { class: 'tx-muted', role: 'status' }, activeFeedback.message)
          : h(
              'div',
              {
                class: `tx-note ${activeFeedback.kind === 'error' ? 'tx-error' : activeFeedback.kind === 'warn' ? 'tx-warn' : ''}`,
                role: 'status',
              },
              ...String(activeFeedback.message)
                .split('\n')
                .filter(Boolean)
                .map((line) => h('p', null, line)),
            )
        : null,
    );

    const saveCheckBtn = h(
      'button',
      {
        class: 'tx-btn tx-primary',
        type: 'button',
        'data-live-action': 'key-set',
        disabled: !liveApi.isConnected() || isBusy,
      },
      'Save and check',
    );
    const saveOnlyBtn = h(
      'button',
      {
        class: 'tx-btn',
        type: 'button',
        'data-live-action': 'key-set-nocheck',
        disabled: !liveApi.isConnected() || isBusy,
      },
      'Save without checking',
    );
    const removeBtn = canRemove
      ? h(
          'button',
          {
            class: 'tx-btn',
            type: 'button',
            'data-live-action': 'key-remove',
            disabled: !liveApi.isConnected() || isBusy,
          },
          'Remove from key file',
        )
      : null;

    async function submitKey(check) {
      if (!liveApi.isConnected()) return;
      const value = input.value;
      // Clear the hidden field immediately before sending so the key never lingers in DOM state.
      input.value = '';
      onFeedback?.({
        vendor,
        kind: 'busy',
        message: check ? 'Checking and storing key…' : 'Storing key…',
      });
      show?.();
      let response;
      keyActionInFlight += 1;
      try {
        response = await liveApi.applyKey({
          kind: 'set',
          vendor,
          expectedName: keyName,
          key: value,
          check,
        });
      } finally {
        keyActionInFlight -= 1;
      }
      if (response.status === 200 && response.body?.ok) {
        onFeedback?.({
          vendor,
          kind: response.body.state === 'works' ? 'ok' : 'warn',
          message: response.body.message || 'Key stored.',
        });
        if (response.body.agents) {
          liveApi.publishAgents(response.body.agents, response.body.generation);
          flushPending();
        } else if (!flushPending()) show?.();
        return;
      }
      onFeedback?.({
        vendor,
        kind: 'error',
        message: response.body?.message || 'The key was not stored.',
      });
      if (response.body?.agents) {
        liveApi.publishAgents(response.body.agents, response.body.generation);
        flushPending();
      } else if (!flushPending()) {
        show?.();
      }
    }

    saveCheckBtn.addEventListener('click', () => void submitKey(true));
    saveOnlyBtn.addEventListener('click', () => void submitKey(false));
    if (removeBtn) {
      removeBtn.addEventListener('click', async () => {
        if (!liveApi.isConnected()) return;
        input.value = '';
        onFeedback?.({
          vendor,
          kind: 'busy',
          message: 'Removing key…',
        });
        show?.();
        let response;
        keyActionInFlight += 1;
        try {
          response = await liveApi.applyKey({
            kind: 'remove',
            vendor,
            expectedName: keyName,
          });
        } finally {
          keyActionInFlight -= 1;
        }
        if (response.status === 200 && response.body?.ok) {
          onFeedback?.({
            vendor,
            kind: 'ok',
            message: response.body.message || 'Key removed.',
          });
          if (response.body.agents) {
            liveApi.publishAgents(response.body.agents, response.body.generation);
            flushPending();
          } else if (!flushPending()) show?.();
          return;
        }
        onFeedback?.({
          vendor,
          kind: 'error',
          message: response.body?.message || 'Could not remove the key.',
        });
        if (response.body?.agents) {
          liveApi.publishAgents(response.body.agents, response.body.generation);
          flushPending();
        } else if (!flushPending()) {
          show?.();
        }
      });
    }

    return h(
      'div',
      { class: 'ui-rm-setup-cmd', 'data-live-key-entry': vendor },
      h(
        'p',
        null,
        h('strong', null, `Connect ${label}. `),
        `Your key stays hidden and the field clears when you submit it. “Save and check” asks ${label} to check the key. “Save without checking” skips that step. Temrax saves the key only in `,
        code('~/.temrax/keys.env'),
        '.',
      ),
      h('div', { class: 'tx-row' }, input, saveCheckBtn, saveOnlyBtn, removeBtn),
      feedbackSlot,
    );
  }

  const liveApi = {
    isConnected: () => !closed && !leaving && Boolean(right) && generation > 0,
    saveAgents: (payload) => sendAction('/action/agents', payload),
    refreshModels: (payload) => sendAction('/action/models-refresh', payload ?? {}),
    applyKey: (payload) => sendAction('/action/keys', payload),
    renderKeyEntry,
    flushPending,
    publishAgents(agents, nextGeneration) {
      if (!Number.isSafeInteger(nextGeneration) || nextGeneration < generation) return;
      if (nextGeneration > generation) generation = nextGeneration;
      if (agents) latestData = { ...(latestData ?? {}), agents };
      if (pendingSnapshot && agents) pendingSnapshot = { ...pendingSnapshot, agents };
      if (agents && update) update({ agents });
    },
  };
  async function post(path, body, keepalive = false) {
    const headers = { 'Content-Type': 'application/json' };
    if (right) headers.Authorization = 'Bearer ' + right;
    // A throttled tab may wake after the retry deadline. Allow its last read to finish.
    const remaining = retryUntil === undefined ? 0 : Math.ceil(retryUntil - performance.now());
    const response = await fetch(path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      keepalive,
      cache: 'no-store',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(remaining > 0 ? remaining : 15_000),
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
    if (leaving) return;
    const state = await post('/state', { since: generation });
    if (leaving || closed) return;
    if (state.stopped) {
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
      if (leaving || closed) return;
      if (!next || state.generation <= generation) return waitingMs;
      generation = state.generation;
      latestData = next;
      present(next);
    }
    if (leaving || closed) return;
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
    try {
      const delay = await runRead();
      retryUntil = undefined;
      schedulePoll(delay);
    } catch {
      if (leaving || closed) return;
      // Retry authenticated reads only. A single-use launch must never be repeated.
      retryUntil ??= performance.now() + 15_000;
      const left = retryUntil - performance.now();
      if (left <= 0) return disconnect();
      message('Reconnecting…');
      schedulePoll(Math.min(1_000, left));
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
        cancelPoll();
        clearPasswordInputs();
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
