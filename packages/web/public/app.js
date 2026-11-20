// Dispatcher UI: plain JS, no build step. Data comes from /api/state, live updates over SSE.

const STATUS = {
  queued: 'в очереди',
  running: 'работает',
  awaiting_review: 'ждёт ревью',
  failed: 'ошибка',
  cancelled: 'отменена',
  merged: 'смержена',
  rejected: 'отклонена',
};
const WINDOW_NAMES = { five_hour: '5 часов', seven_day: '7 дней' };
const ROLE = { implementer: 'исполнитель', reviewer: 'ревьюер', tester: 'тесты', human: 'ты', dispatcher: 'диспетчер' };
const KIND = { handoff: 'передача', review: 'ревью', feedback: 'фидбэк', note: 'заметка', test_report: 'E2E-тесты' };
const TEST_STATUS = { passed: 'прошли', failed: 'упали', error: 'ошибка запуска' };
const VERDICT = { approve: 'одобрено', changes_requested: 'нужны правки' };

const state = { projects: [], tasks: [], governor: null, workers: [], hub: null, selectedId: null, tab: 'log', board: [], openProjects: new Set() };
const $ = (sel) => document.querySelector(sel);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) node.append(c);
  return node;
}

function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast show${isErr ? ' err' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = 'toast'), isErr ? 7000 : 2500);
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data;
}

/** SQLite datetime('now') is UTC without a zone marker. */
const fmtDb = (s) => (s ? new Date(`${s.replace(' ', 'T')}Z`).toLocaleString('ru-RU') : '');

const fmtTime = (ms) =>
  new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

// ---------- governor ----------

function renderGovernor() {
  const g = state.governor;
  if (!g) return;
  const status = $('#gov-status');
  status.textContent = g.paused
    ? `Пауза: ${g.reason ?? ''}${g.until ? ` · до ${fmtTime(g.until)}` : ''}`
    : 'Очередь работает';
  status.classList.toggle('paused', g.paused);

  const btn = $('#gov-toggle');
  btn.textContent = g.paused ? 'Продолжить' : 'Пауза';

  const windows = Object.entries(g.limits?.unifiedWindows ?? {});
  $('#gov-windows').replaceChildren(
    ...(windows.length
      ? windows.map(([name, w]) => {
          const pct = Math.round(w.utilization * 100);
          const stale = w.resetsAt * 1000 < Date.now();
          return el(
            'div',
            { class: 'meter', title: stale ? 'окно уже сброшено, данные устарели' : '' },
            el('span', {}, `${WINDOW_NAMES[name] ?? name}: ${stale ? '—' : `${pct}%`} · сброс ${fmtTime(w.resetsAt * 1000)}`),
            el('div', { class: `meter-bar${pct >= 70 ? ' hot' : ''}` }, el('span', { style: `width:${stale ? 0 : pct}%` })),
          );
        })
      : [el('span', { class: 'muted' }, 'лимиты появятся после первого запуска')]),
  );
}

$('#gov-toggle').addEventListener('click', async () => {
  try {
    state.governor = await api('POST', state.governor?.paused ? '/api/governor/resume' : '/api/governor/pause');
    renderGovernor();
  } catch (e) {
    toast(e.message, true);
  }
});

// ---------- projects & task form ----------

function renderProjects() {
  const sel = $('#project-select');
  const current = sel.value;
  sel.replaceChildren(...state.projects.map((p) => el('option', { value: p.id }, `${p.name} (${p.baseBranch})`)));
  if (current) sel.value = current;

  $('#project-list').replaceChildren(
    ...state.projects.map((p) => {
      const save = async (patch) => {
        try {
          const updated = await api('POST', `/api/projects/${p.id}`, patch);
          Object.assign(p, updated);
          renderProjects();
        } catch (e) {
          toast(e.message, true);
        }
      };
      const check = (key, label, title) =>
        el(
          'label',
          { class: 'inline', title },
          el('input', { type: 'checkbox', checked: p[key], onchange: (ev) => save({ [key]: ev.target.checked }) }),
          label,
        );
      const num = (key, label, min, max, title, disabled) =>
        el(
          'label',
          { class: 'inline', title },
          label,
          el('input', { type: 'number', min, max, value: p[key], disabled, onchange: (ev) => save({ [key]: Number(ev.target.value) }) }),
        );
      const text = (key, label, placeholder) =>
        el(
          'label',
          {},
          label,
          el('input', { value: p[key] ?? '', placeholder, disabled: !p.testEnabled, onchange: (ev) => save({ [key]: ev.target.value }) }),
        );
      const badges = [p.testEnabled ? `E2E ×${p.testShards}` : null, p.reviewEnabled ? 'ревью' : null].filter(Boolean).join(' · ');
      return el(
        'li',
        {},
        el(
          'details',
          { class: 'project-row', open: state.openProjects.has(p.id), ontoggle: (ev) => (ev.target.open ? state.openProjects.add(p.id) : state.openProjects.delete(p.id)) },
          el('summary', {}, el('span', { class: 'p-name', title: p.repoPath }, p.name), el('span', { class: 'muted' }, badges || 'только исполнитель')),
          el(
            'div',
            { class: 'p-settings' },
            el('div', { class: 'p-line' },
              check('testEnabled', 'E2E-тесты', 'Запускать Playwright после каждого раунда исполнителя (токены не тратит)'),
              num('testShards', 'шардов', 1, 16, 'На сколько шардов делить прогон', !p.testEnabled),
            ),
            el('div', { class: 'p-line' },
              check('reviewEnabled', 'ревью-агент', 'Вторая сессия Claude после тестов: читает diff и отчёт'),
              num('maxReviewRounds', 'авто-возвратов', 0, 5, 'Сколько раз тесты или ревьюер могут сами вернуть задачу исполнителю до передачи тебе'),
            ),
            text('testInstall', 'Команда установки зависимостей', 'по умолчанию npm ci, если нет node_modules'),
            text('testArgs', 'Аргументы playwright test', 'например --project=chromium'),
            el('p', { class: 'muted small' }, `Репозиторий: ${p.repoPath}`),
          ),
        ),
      );
    }),
  );
}

$('#task-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  try {
    const task = await api('POST', '/api/tasks', {
      projectId: Number(f.get('projectId')),
      title: f.get('title'),
      prompt: f.get('prompt'),
    });
    ev.target.reset();
    renderProjects();
    upsertTask(task);
    select(task.id);
    toast(`Задача #${task.id} в очереди`);
  } catch (e) {
    toast(e.message, true);
  }
});

$('#project-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = new FormData(ev.target);
  try {
    const p = await api('POST', '/api/projects', Object.fromEntries(f));
    if (!state.projects.some((x) => x.id === p.id)) state.projects.push(p);
    renderProjects();
    $('#project-select').value = p.id;
    ev.target.reset();
    toast(`Проект ${p.name} подключён`);
  } catch (e) {
    toast(e.message, true);
  }
});

// ---------- task list ----------

function upsertTask(task) {
  const i = state.tasks.findIndex((t) => t.id === task.id);
  if (i >= 0) state.tasks[i] = task;
  else state.tasks.unshift(task);
  renderTaskList();
  if (task.id === state.selectedId) renderDetailHead(task);
}

function projectName(id) {
  return state.projects.find((p) => p.id === id)?.name ?? `#${id}`;
}

function renderTaskList() {
  const list = $('#task-list');
  if (!state.tasks.length) {
    list.replaceChildren(el('li', { class: 'muted' }, 'Пока пусто'));
    return;
  }
  list.replaceChildren(
    ...state.tasks.map((t) =>
      el(
        'li',
        {},
        el(
          'button',
          { type: 'button', 'aria-current': t.id === state.selectedId ? 'true' : 'false', onclick: () => select(t.id) },
          el('span', { class: 't-title' }, `#${t.id} ${t.title}`),
          el('span', { class: `chip s-${t.status}` }, STATUS[t.status] ?? t.status),
          el(
            'span',
            { class: 't-meta' },
            `${projectName(t.projectId)} · попыток: ${t.attempts}` +
              (['queued', 'running'].includes(t.status) ? ` · следующий: ${ROLE[t.nextRole] ?? t.nextRole}` : ''),
          ),
        ),
      ),
    ),
  );
}

// ---------- task detail ----------

async function select(id) {
  state.selectedId = id;
  renderTaskList();
  try {
    const { task, runs, board } = await api('GET', `/api/tasks/${id}`);
    state.board = board;
    renderDetail(task, runs);
  } catch (e) {
    toast(e.message, true);
  }
}

function renderDetail(task, runs) {
  const log = el('pre', { class: 'log', id: 'log' });
  for (const r of runs) {
    log.append(el('span', { class: 'run-sep' }, `── run ${r.id} · ${ROLE[r.role] ?? r.role} · ${r.status} · ${fmtDb(r.startedAt)}\n`));
    log.append(r.lines.join('\n') + '\n');
  }
  if (!runs.length) log.append('Запусков ещё не было.\n');

  const tab = (id, label) =>
    el('button', { type: 'button', role: 'tab', 'aria-selected': state.tab === id ? 'true' : 'false', onclick: () => switchTab(id) }, label);

  $('#detail').replaceChildren(
    el('div', { id: 'detail-head' }),
    el('div', { class: 'tabs', role: 'tablist' }, tab('log', 'Лог'), tab('board', `Доска (${state.board.length})`), tab('diff', 'Diff')),
    state.tab === 'board' ? el('div', { class: 'board', id: 'board' }, renderBoard(state.board)) : log,
  );
  renderDetailHead(task);
  if (state.tab === 'diff') loadDiff(task.id);
  else if (state.tab === 'log') log.scrollTop = log.scrollHeight;
}

function renderBoard(entries) {
  if (!entries.length) return [el('p', { class: 'muted' }, 'На доске пока пусто: здесь появятся передачи исполнителя, ревью и твой фидбэк.')];
  return entries.map(renderBoardEntry);
}

function renderBoardEntry(e) {
  const p = e.payload;
  const body = [];
  if (e.kind === 'handoff') {
    body.push(el('p', {}, p.summary));
    if (p.filesChanged.length) body.push(el('p', { class: 'muted' }, `Файлы: ${p.filesChanged.join(', ')}`));
    const list = (title, items) => (items.length ? el('div', {}, el('strong', {}, title), el('ul', {}, items.map((x) => el('li', {}, x)))) : null);
    body.push(list('Открытые вопросы', p.openQuestions), list('Дальнейшие шаги', p.nextSteps));
  } else if (e.kind === 'review') {
    body.push(el('p', {}, el('span', { class: `chip v-${p.verdict}` }, VERDICT[p.verdict] ?? p.verdict), ' ', p.summary));
    if (p.findings.length) {
      body.push(
        el(
          'ul',
          { class: 'findings' },
          p.findings.map((f) =>
            el('li', {}, el('span', { class: `sev sev-${f.severity}` }, f.severity), ` ${f.file}${f.line ? `:${f.line}` : ''} — ${f.message}`),
          ),
        ),
      );
    }
  } else if (e.kind === 'test_report') {
    const secs = (ms) => `${(ms / 1000).toFixed(1)} с`;
    body.push(
      el(
        'p',
        {},
        el('span', { class: `chip t-${p.status}` }, TEST_STATUS[p.status] ?? p.status),
        ` ${p.passed}/${p.total} прошли · ${p.failed} упали · ${p.flaky} flaky · ${p.skipped} пропущено · ${secs(p.durationMs)}`,
        p.reportUrl ? el('span', {}, ' · ', el('a', { href: p.reportUrl, target: '_blank', rel: 'noopener' }, 'HTML-отчёт')) : null,
      ),
      el(
        'table',
        { class: 'shards' },
        el('thead', {}, el('tr', {}, el('th', {}, 'шард'), el('th', {}, 'воркер'), el('th', {}, 'статус'), el('th', {}, 'тестов'), el('th', {}, 'время'))),
        el(
          'tbody',
          {},
          p.shards.map((s) =>
            el('tr', {}, el('td', {}, `${s.index}/${s.total}`), el('td', {}, s.worker), el('td', {}, TEST_STATUS[s.status] ?? s.status), el('td', {}, String(s.tests)), el('td', {}, secs(s.durationMs))),
          ),
        ),
      ),
    );
    if (p.error) body.push(el('p', { class: 'error' }, p.error));
    if (p.failures.length) {
      body.push(
        el(
          'ul',
          { class: 'findings' },
          p.failures.map((f) => el('li', {}, el('span', { class: 'sev sev-blocker' }, 'FAIL'), ` ${f.title} — ${f.file}${f.line ? `:${f.line}` : ''}`, el('pre', { class: 'fail-msg' }, f.error))),
        ),
      );
    }
  } else {
    body.push(el('p', { class: 'pre' }, p.text));
  }
  return el(
    'article',
    { class: `entry k-${e.kind}` },
    el('header', {}, el('strong', {}, `${KIND[e.kind] ?? e.kind}`), ` · ${ROLE[e.author] ?? e.author}${e.runId ? ` · run ${e.runId}` : ''} · ${fmtDb(e.createdAt)}`),
    body,
  );
}

function renderDetailHead(task) {
  const head = $('#detail-head');
  if (!head) return;
  const canRetry = ['awaiting_review', 'failed', 'cancelled'].includes(task.status);
  const feedback = canRetry
    ? el('textarea', { id: 'feedback', rows: 3, placeholder: 'Фидбэк для доработки (агент продолжит свою сессию)' })
    : null;

  const act = (label, path, cls, confirmText) =>
    el('button', {
      type: 'button',
      class: `btn ${cls ?? ''}`,
      onclick: async (ev) => {
        if (confirmText && !confirm(confirmText)) return;
        ev.target.disabled = true;
        try {
          const body = path === 'retry' ? { feedback: $('#feedback')?.value ?? '' } : {};
          upsertTask(await api('POST', `/api/tasks/${task.id}/${path}`, body));
          if (path === 'retry' || path === 'approve') select(task.id);
        } catch (e) {
          toast(e.message, true);
        } finally {
          ev.target.disabled = false;
        }
      },
    }, label);

  const buttons = [];
  if (task.status === 'awaiting_review') buttons.push(act('Смержить', 'approve', 'primary', `Смержить ветку ${task.branch} в базовую ветку проекта?`));
  if (canRetry) buttons.push(act('Доработать', 'retry'));
  if (task.status === 'running' || task.status === 'queued') buttons.push(act('Отменить', 'cancel', 'danger'));
  if (!['running', 'merged', 'rejected'].includes(task.status)) {
    buttons.push(act('Отклонить', 'reject', 'danger', 'Удалить worktree и ветку задачи? Работа агента будет потеряна.'));
  }

  head.replaceChildren(
    ...[
    el('div', { class: 'detail-head' },
      el('h2', {}, `#${task.id} ${task.title}`),
      el('span', { class: `chip s-${task.status}` }, STATUS[task.status] ?? task.status),
    ),
    el('dl', { class: 'kv' },
      el('dt', {}, 'Проект'), el('dd', {}, projectName(task.projectId)),
      el('dt', {}, 'Следующий шаг'), el('dd', {}, `${ROLE[task.nextRole] ?? task.nextRole} · авто-возвратов: ${task.reviewRounds}`),
      el('dt', {}, 'Ветка'), el('dd', {}, task.branch ?? '—'),
      el('dt', {}, 'Worktree'), el('dd', {}, task.worktree ?? '—'),
      el('dt', {}, 'Сессия'), el('dd', {}, task.sessionId ?? '—'),
      el('dt', {}, 'Коммит'), el('dd', {}, task.commitSha?.slice(0, 10) ?? '—'),
    ),
    el('p', { class: 'prompt' }, task.prompt),
    task.error ? el('p', { class: 'error' }, task.error) : null,
    feedback,
    el('div', { class: 'actions' }, buttons),
    ].filter(Boolean), // replaceChildren would print null as text
  );
}

function switchTab(tab) {
  state.tab = tab;
  if (state.selectedId) select(state.selectedId);
}

async function loadDiff(id) {
  try {
    const text = await api('GET', `/api/tasks/${id}/diff`);
    const log = $('#log');
    if (log) log.textContent = text || 'Изменений нет (или ветка уже удалена).';
  } catch (e) {
    toast(e.message, true);
  }
}

function appendLog(taskId, line) {
  if (taskId !== state.selectedId || state.tab !== 'log') return;
  const log = $('#log');
  if (!log) return;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.append(line + '\n');
  if (atBottom) log.scrollTop = log.scrollHeight;
}

// ---------- test workers ----------

function ago(iso) {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 60 ? `${s} с назад` : `${Math.round(s / 60)} мин назад`;
}

function renderWorkers() {
  const list = state.workers.length
    ? state.workers.map((w) =>
        el(
          'li',
          { class: 'worker-row' },
          el('span', { class: `dot ${w.kind === 'local' || Date.now() - new Date(w.lastSeen).getTime() < 30_000 ? 'on' : ''}` }),
          el('span', { class: 'w-name' }, w.name),
          el('span', { class: 'w-load', title: 'Шардов сейчас / одновременно' }, `${w.active}/${w.capacity}`),
          el(
            'span',
            { class: 'w-meta' },
            w.kind === 'local' ? 'локально' : [w.address, w.platform, `связь ${ago(w.lastSeen)}`].filter(Boolean).join(' · '),
          ),
        ),
      )
    : [el('li', { class: 'muted' }, 'Нет воркеров: тесты будут ждать подключения.')];
  $('#worker-list').replaceChildren(...list);
}

function renderWorkerConnect() {
  const hub = state.hub;
  const body = $('#worker-connect-body');
  if (!hub) return body.replaceChildren(el('p', { class: 'muted' }, 'Загрузка…'));
  const url = hub.urls[0] ?? '';
  // -ExecutionPolicy Bypass applies to this one run only; Windows blocks local scripts by default.
  const cmd = (token) => `powershell -ExecutionPolicy Bypass -File .\\packages\\worker\\setup.ps1 -Url ${url} -Token ${token} -Name laptop`;
  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Скопировано');
    } catch {
      toast('Не удалось скопировать', true);
    }
  };
  body.replaceChildren(
    hub.lan
      ? el('p', { class: 'muted' }, 'Диспетчер принимает воркеров из сети: ', el('code', {}, hub.urls.join(', ')))
      : el(
          'p',
          { class: 'warn-text' },
          'Сейчас воркеры принимаются только с этого ПК. Перезапусти диспетчер с ',
          el('code', {}, 'npm start -- --lan'),
          ', чтобы ноутбук смог подключиться.',
        ),
    el('p', { class: 'muted' }, 'На ноутбуке в папке harness (PowerShell):'),
    el('pre', { class: 'cmd' }, cmd('<токен>')),
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => copy(cmd(hub.token)) }, 'Скопировать команду с токеном'),
      el(
        'button',
        {
          class: 'btn danger',
          type: 'button',
          title: 'Отключит все воркеры; на ноутбуке нужно будет снова запустить setup.ps1',
          onclick: async () => {
            if (!confirm('Сменить токен? Подключённые воркеры отключатся.')) return;
            try {
              const r = await api('POST', '/api/workers/rotate-token');
              state.hub.token = r.token;
              renderWorkerConnect();
            } catch (e) {
              toast(e.message, true);
            }
          },
        },
        'Сменить токен',
      ),
    ),
  );
}

async function loadWorkers() {
  try {
    const w = await api('GET', '/api/workers');
    state.workers = w.workers;
    state.hub = { token: w.token, urls: w.urls, lan: w.lan };
    renderWorkers();
    renderWorkerConnect();
  } catch (e) {
    toast(e.message, true);
  }
}

// ---------- live updates ----------

function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => {
    $('#conn-dot').classList.add('on');
    refresh();
  };
  es.onerror = () => $('#conn-dot').classList.remove('on');
  es.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.kind === 'task') {
      const prev = state.tasks.find((t) => t.id === msg.task.id);
      upsertTask(msg.task);
      const runStateChanged = (prev?.status === 'running') !== (msg.task.status === 'running');
      if (msg.task.id === state.selectedId && runStateChanged) {
        select(msg.task.id); // run started or finished: reload to refresh its header line
      }
    } else if (msg.kind === 'run_event') appendLog(msg.taskId, msg.line);
    else if (msg.kind === 'board') {
      if (msg.entry.taskId === state.selectedId) {
        state.board.push(msg.entry);
        const tabBtn = document.querySelectorAll('.tabs button')[1];
        if (tabBtn) tabBtn.textContent = `Доска (${state.board.length})`;
        $('#board')?.append(renderBoardEntry(msg.entry));
      }
    }
    else if (msg.kind === 'workers') {
      state.workers = msg.workers;
      renderWorkers();
    }
    else if (msg.kind === 'governor') {
      state.governor = msg.state;
      renderGovernor();
    }
  };
}

async function refresh() {
  try {
    const s = await api('GET', '/api/state');
    Object.assign(state, { projects: s.projects, tasks: s.tasks, governor: s.governor });
    renderProjects();
    renderTaskList();
    renderGovernor();
    loadWorkers();
  } catch (e) {
    toast(e.message, true);
  }
}

setInterval(renderGovernor, 60_000); // keep "stale window" hints current
refresh();
connect();
