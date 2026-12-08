/*
 * Tali's List — the board's code, shared by both designs (same element IDs in both pages).
 * Talks to the Apps Script API (see backend/Code.gs) with fetch().
 */
(function () {
  'use strict';

  const CONFIG = window.TL_CONFIG || {};
  const TOKEN_KEY = 'tl_session';
  const EMAIL_KEY = 'tl_email';
  const CACHE_PREFIX = 'tl_cache_';

  let tasks = [];
  let userName = '';
  let calSettings = { moodleUrl: '', geoRound: '', dynRound: '', emailNotify: false, userEmail: '' };
  let addDuePicker, editDuePicker;
  let newSubtasks = [];
  let editSubtasks = [];
  const openSubtaskDrawers = new Set();

  // Every change made on this device bumps this number. A full list coming back from the
  // server that was asked for before a change must not undo that change.
  let localVersion = 0;
  const deletedIds = new Set();
  // Cards to mark on the next render (the Tali's Notes design animates them).
  const flashIds = new Map();
  let boardShown = false;

  function hook(name) {
    const h = window.TL_HOOKS && window.TL_HOOKS[name];
    if (typeof h === 'function') {
      try { h.apply(null, Array.prototype.slice.call(arguments, 1)); } catch (e) { console.warn(e); }
    }
  }

  // ===================================================================
  //  Our own pop-up (a cloud) in place of the browser's built-in dialogs
  // ===================================================================

  // cloudPopup('text', { ok: 'מחיקה', cancel: 'ביטול', danger: true }) resolves true/false.
  // Without `cancel` it is a simple notice with one button.
  function cloudPopup(message, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      const before = document.activeElement;
      const overlay = document.createElement('div');
      overlay.className = 'cloud-pop-overlay';
      overlay.innerHTML =
        '<div class="cloud-pop" role="alertdialog" aria-modal="true">' +
          '<span class="puff puff-a"></span><span class="puff puff-b"></span><span class="puff puff-c"></span>' +
          '<div class="cloud-pop-body">' +
            '<p class="cloud-pop-text"></p>' +
            '<div class="cloud-pop-actions">' +
              '<button type="button" class="btn-primary cloud-pop-ok"></button>' +
              (opts.cancel ? '<button type="button" class="btn-secondary cloud-pop-cancel"></button>' : '') +
            '</div>' +
          '</div>' +
        '</div>';
      const box = overlay.querySelector('.cloud-pop');
      const text = overlay.querySelector('.cloud-pop-text');
      const ok = overlay.querySelector('.cloud-pop-ok');
      const cancel = overlay.querySelector('.cloud-pop-cancel');
      text.textContent = message;
      text.id = 'cloud-pop-text-' + Date.now();
      box.setAttribute('aria-describedby', text.id);
      ok.textContent = opts.ok || 'אישור';
      if (opts.danger) ok.classList.add('danger');
      if (cancel) cancel.textContent = opts.cancel;

      let done = false;
      function close(answer) {
        if (done) return;
        done = true;
        document.removeEventListener('keydown', onKey, true);
        hook('popupClose', box, answer);
        overlay.classList.add('leaving');
        setTimeout(function () { overlay.remove(); }, 320);
        if (before && before.focus) { try { before.focus({ preventScroll: true }); } catch (e) {} }
        resolve(answer);
      }
      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); close(false); }
        else if (e.key === 'Enter' && document.activeElement !== (cancel || null)) { e.preventDefault(); close(true); }
        else if (e.key === 'Tab') {   // keep the focus inside the cloud
          const items = cancel ? [ok, cancel] : [ok];
          const i = items.indexOf(document.activeElement);
          e.preventDefault();
          items[(i + (e.shiftKey ? items.length - 1 : 1)) % items.length].focus();
        }
      }
      ok.onclick = function () { close(true); };
      if (cancel) cancel.onclick = function () { close(false); };
      overlay.addEventListener('click', function (e) { if (e.target === overlay) close(false); });
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(overlay);
      ok.focus({ preventScroll: true });
    });
  }
  function cloudConfirm(message, opts) { return cloudPopup(message, Object.assign({ cancel: 'ביטול' }, opts)); }
  function cloudAlert(message) { return cloudPopup(message, {}); }

  // ===================================================================
  //  Talking to the server
  // ===================================================================

  function isConfigured() {
    return /^https?:\/\//.test(CONFIG.API_URL || '') &&
      (CONFIG.DEV_LOGIN || /\.apps\.googleusercontent\.com$/.test(CONFIG.GOOGLE_CLIENT_ID || '') &&
       CONFIG.GOOGLE_CLIENT_ID.indexOf('PASTE_') !== 0);
  }

  function api(action, data) {
    const body = Object.assign({ action: action, token: localStorage.getItem(TOKEN_KEY) || '' }, data || {});
    return fetch(CONFIG.API_URL, {
      method: 'POST',
      // text/plain keeps it a "simple" request (Apps Script can't answer CORS preflights).
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow'
    })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (res) {
        if (!res || !res.ok) {
          const err = new Error((res && res.error) || 'שגיאה לא ידועה');
          err.code = res && res.code;
          throw err;
        }
        return res;
      });
  }

  // Saves go out one at a time, in order (so quick moves land in the right order),
  // and each one is tried a second time if the network drops it.
  let writeChain = Promise.resolve();
  function apiWrite(action, data) {
    const payload = JSON.parse(JSON.stringify(data));
    const run = function () {
      return api(action, payload).catch(function (err) {
        if (err.code === 'auth') throw err;
        return new Promise(function (r) { setTimeout(r, 1500); }).then(function () { return api(action, payload); });
      });
    };
    const p = writeChain.then(run, run);
    writeChain = p.catch(function (err) {
      if (err && err.code === 'auth') showSignIn('צריך להתחבר מחדש.');
      else console.warn('Save failed:', action, err);
    });
    return p;
  }

  function addTaskServer(task) { apiWrite('addTask', { task: task }); }
  function updateTaskServer(task) { apiWrite('updateTask', { task: task }); }
  function deleteTasksServer(ids) { apiWrite('deleteTasks', { ids: ids }); }

  function touched() { localVersion++; }

  function applyServerTasks(serverTasks, sentVersion) {
    if (!Array.isArray(serverTasks)) return;
    if (sentVersion === localVersion) {
      tasks = serverTasks;
      return;
    }
    // Something changed here while the server was answering: keep this device's tasks
    // and only add the new ones the server brought (for example new Moodle tasks).
    const known = new Set(tasks.map(function (t) { return t.id; }));
    serverTasks.forEach(function (t) {
      if (!known.has(t.id) && !deletedIds.has(t.id)) tasks.push(t);
    });
  }

  // ===================================================================
  //  Sign-in (Google) and the signed-in email in the header
  // ===================================================================

  function currentEmail() { return localStorage.getItem(EMAIL_KEY) || ''; }

  function showEmail(email) {
    const el = document.getElementById('user-email-label');
    if (el) el.innerText = email || '';
    const out = document.getElementById('signout-btn');
    if (out) out.style.display = email ? '' : 'none';
  }

  function whenGsiReady(cb, tries) {
    tries = tries || 0;
    if (window.google && google.accounts && google.accounts.id) return cb();
    if (tries > 100) return setSignInMsg('לא הצלחנו לטעון את הכניסה של Google. נסו לרענן את הדף.');
    setTimeout(function () { whenGsiReady(cb, tries + 1); }, 100);
  }

  function setSignInMsg(msg) {
    const el = document.getElementById('signin-msg');
    if (el) {
      el.innerText = msg || '';
      el.style.display = msg ? 'block' : 'none';
    }
  }

  let gsiRendered = false;
  function showSignIn(msg) {
    document.getElementById('loading').style.display = 'none';
    document.getElementById('signin-modal').style.display = 'flex';
    setSignInMsg(msg || '');
    if (!isConfigured()) {
      setSignInMsg('האתר עוד לא חובר לשרת (צריך למלא את config.js — ראו README).');
      return;
    }
    const holder = document.getElementById('gsi-button');
    if (CONFIG.DEV_LOGIN) {
      holder.innerHTML = '<button type="button" class="btn-primary" style="width:260px">כניסה (בדיקה מקומית)</button>';
      holder.firstChild.onclick = function () { onGoogleCredential({ credential: 'dev' }); };
      return;
    }
    if (gsiRendered) return;
    whenGsiReady(function () {
      google.accounts.id.initialize({
        client_id: CONFIG.GOOGLE_CLIENT_ID,
        callback: onGoogleCredential,
        auto_select: false,
        cancel_on_tap_outside: true
      });
      renderGsiButton(holder);
      gsiRendered = true;
      // Match the button to day/night when the theme switch is used while the sign-in window is open.
      new MutationObserver(function () { renderGsiButton(holder); })
        .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    });
  }

  function pageIsDark() {
    const t = document.documentElement.dataset.theme;
    return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function renderGsiButton(holder) {
    holder.innerHTML = '';
    google.accounts.id.renderButton(holder, {
      theme: pageIsDark() ? 'filled_black' : 'outline',
      size: 'large', shape: 'pill', text: 'signin_with', locale: 'he', width: 260
    });
  }

  function onGoogleCredential(resp) {
    setSignInMsg('מתחברים…');
    api('login', { idToken: resp.credential })
      .then(function (res) {
        const prev = currentEmail();
        localStorage.setItem(TOKEN_KEY, res.token);
        localStorage.setItem(EMAIL_KEY, res.email);
        if (prev && prev !== res.email) {
          tasks = [];
          userName = '';
        }
        setSignInMsg('');
        closeModal('signin-modal');
        start();
      })
      .catch(function (err) {
        setSignInMsg('ההתחברות נכשלה: ' + err.message);
      });
  }

  function signOut() {
    const email = currentEmail();
    // ⁨…⁩ keep the (English) address whole inside the Hebrew sentence.
    cloudConfirm('להתנתק מהחשבון ⁨' + email + '⁩?', { ok: 'התנתקות' }).then(function (yes) {
      if (yes) finishSignOut(email);
    });
  }

  function finishSignOut(email) {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(EMAIL_KEY);
    try { localStorage.removeItem(CACHE_PREFIX + email); } catch (e) {}
    try { if (window.google && google.accounts && google.accounts.id) google.accounts.id.disableAutoSelect(); } catch (e) {}
    location.reload();
  }

  // ===================================================================
  //  The board shows at once from this device's copy, then refreshes
  // ===================================================================

  function saveCache() {
    const email = currentEmail();
    if (!email) return;
    try {
      localStorage.setItem(CACHE_PREFIX + email, JSON.stringify({ tasks: tasks, userName: userName, settings: calSettings }));
    } catch (e) {}
  }

  function loadCache(email) {
    try { return JSON.parse(localStorage.getItem(CACHE_PREFIX + email) || 'null'); } catch (e) { return null; }
  }

  function showBoard() {
    document.getElementById('loading').style.display = 'none';
    document.getElementById('board-container').style.display = 'grid';
    if (!boardShown) {
      boardShown = true;
      hook('boardShown');
    }
  }

  function start() {
    if (!localStorage.getItem(TOKEN_KEY) || !isConfigured()) return showSignIn();
    const email = currentEmail();
    showEmail(email);

    const cached = loadCache(email);
    if (cached && Array.isArray(cached.tasks)) {
      tasks = cached.tasks;
      userName = cached.userName || '';
      calSettings = cached.settings || calSettings;
      setGreeting(userName);
      renderBoard();
      showBoard();
    }

    const sentVersion = localVersion;
    api('init')
      .then(function (data) {
        if (data.token) localStorage.setItem(TOKEN_KEY, data.token);
        if (data.email) {
          localStorage.setItem(EMAIL_KEY, data.email);
          showEmail(data.email);
        }
        applyServerTasks(data.tasks || [], sentVersion);
        userName = data.userName || '';
        calSettings = data.settings || calSettings;
        setGreeting(userName);
        renderBoard();
        showBoard();
        if (!userName) {
          openNameModal();
        }
        if (calSettings.moodleUrl) backgroundSync();
      })
      .catch(function (err) {
        if (err.code === 'auth') {
          localStorage.removeItem(TOKEN_KEY);
          return showSignIn('צריך להתחבר מחדש.');
        }
        if (!cached) {
          document.getElementById('loading').innerHTML =
            '<i class="fas fa-exclamation-circle"></i> לא הצלחנו לטעון את הלוח (' + escapeHtml(err.message) + '). נסו לרענן.';
        }
      });
  }

  // Moodle sync after the board is already on screen; quiet (no popup).
  function backgroundSync() {
    const icon = document.getElementById('sync-icon');
    icon.classList.add('fa-spin');
    const sentVersion = localVersion;
    api('sync')
      .then(function (res) {
        applyServerTasks(res.tasks, sentVersion);
        renderBoard();
      })
      .catch(function (err) { console.warn('Background sync failed:', err); })
      .then(function () { icon.classList.remove('fa-spin'); });
  }

  // ===================================================================
  //  The board (same behaviour as before)
  // ===================================================================

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function addDraftSubtask(mode) {
    const input = document.getElementById(mode === 'new' ? 'new-subtask-input' : 'edit-subtask-input');
    const text = input.value.trim();
    if (!text) return;

    const targetList = mode === 'new' ? newSubtasks : editSubtasks;
    targetList.push({
      id: 'st_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      text: text,
      done: false
    });
    input.value = '';
    renderDraftSubtasks(mode);
  }

  function removeDraftSubtask(mode, index) {
    const targetList = mode === 'new' ? newSubtasks : editSubtasks;
    targetList.splice(index, 1);
    renderDraftSubtasks(mode);
  }

  function renderDraftSubtasks(mode) {
    const container = document.getElementById(mode === 'new' ? 'new-subtasks-list' : 'edit-subtasks-list');
    const targetList = mode === 'new' ? newSubtasks : editSubtasks;
    if (!container) return;

    container.innerHTML = targetList.map(function (st, idx) {
      return `
        <div class="subtask-editor-row">
          <span style="${st.done ? 'text-decoration: line-through; opacity: 0.5;' : ''}">${escapeHtml(st.text)}</span>
          <button type="button" class="subtask-remove-btn" title="הסר" onclick="removeDraftSubtask('${mode}', ${idx})">
            <i class="fas fa-times"></i>
          </button>
        </div>
      `;
    }).join('');
  }

  function toggleSubtasksDrawer(taskId, event) {
    if (event) event.stopPropagation();
    const listEl = document.getElementById('subtasks-list-' + taskId);
    const iconEl = document.getElementById('subtasks-chevron-' + taskId);
    if (!listEl) return;

    const isOpen = listEl.classList.toggle('open');
    if (isOpen) {
      openSubtaskDrawers.add(taskId);
      if (iconEl) iconEl.className = 'fas fa-chevron-up';
    } else {
      openSubtaskDrawers.delete(taskId);
      if (iconEl) iconEl.className = 'fas fa-chevron-down';
    }
  }

  function toggleSubtaskDone(taskId, subtaskId, event) {
    if (event) event.stopPropagation();
    const task = tasks.find(function (t) { return t.id === taskId; });
    if (!task || !Array.isArray(task.subtasks)) return;

    const sub = task.subtasks.find(function (s) { return s.id === subtaskId; });
    if (!sub) return;

    sub.done = !sub.done;
    touched();
    openSubtaskDrawers.add(taskId);
    renderBoard();
    updateTaskServer(task);
  }

  function createHebrewDatePicker(selector, onChangeCb) {
    return flatpickr(selector, {
      enableTime: true,
      time_24hr: true,
      locale: 'he',
      dateFormat: "Y-m-d\\TH:i",
      altInput: true,
      altFormat: "d/m/Y | H:i",
      allowInput: false,
      onChange: function (selectedDates, dateStr) {
        if (onChangeCb) onChangeCb(dateStr);
      },
      onReady: function (selectedDates, dateStr, instance) {
        // On phones flatpickr uses the phone's own date picker and has no calendar to add buttons to
        // (the old code crashed here, which broke adding and editing tasks on phones).
        if (!instance.calendarContainer) return;
        const footer = document.createElement('div');
        footer.className = 'fp-footer';

        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'fp-confirm-btn';
        confirmBtn.innerText = 'אישור';
        confirmBtn.onclick = function () { instance.close(); };

        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'fp-clear-btn';
        clearBtn.innerText = 'נקה';
        clearBtn.onclick = function () {
          instance.clear();
          instance.close();
        };

        footer.appendChild(confirmBtn);
        footer.appendChild(clearBtn);
        instance.calendarContainer.appendChild(footer);
      }
    });
  }

  function toggleDueDrawer() {
    const val = document.getElementById('task-input').value.trim();
    document.getElementById('due-drawer').style.display = val.length > 0 ? 'flex' : 'none';
  }

  function clearAddDue() {
    if (addDuePicker) addDuePicker.clear();
    document.getElementById('clear-due-btn').style.display = 'none';
  }

  function setGreeting(name) {
    const hour = new Date().getHours();
    let greeting = '', emoji = '';
    if (hour >= 4 && hour < 12) { greeting = 'בוקר טוב'; emoji = '☀️'; }
    else if (hour >= 12 && hour < 18) { greeting = 'צהריים טובים'; emoji = '🌤️'; }
    else if (hour >= 18 && hour < 21) { greeting = 'ערב טוב'; emoji = '🌇'; }
    else { greeting = 'לילה טוב'; emoji = '🌙'; }

    const displayName = name ? ', ' + name + ' ' : ' ';
    document.getElementById('greeting-title').innerText = greeting + displayName + emoji;
  }

  function closeModal(id) {
    document.getElementById(id).style.display = 'none';
  }

  function openNameModal() {
    document.getElementById('name-input').value = userName;
    document.getElementById('name-modal').style.display = 'flex';
    document.getElementById('name-input').focus();
  }

  function submitName() {
    const val = document.getElementById('name-input').value.trim();
    if (!val) return;
    userName = val;
    setGreeting(userName);
    closeModal('name-modal');
    saveCache();
    apiWrite('saveName', { name: userName });
  }

  function toggleEmailInput() {
    const checked = document.getElementById('email-notify-input').checked;
    const wrapper = document.getElementById('email-input-wrapper');
    const emailInput = document.getElementById('user-email-input');

    wrapper.style.display = checked ? 'block' : 'none';
    emailInput.required = checked;

    if (checked && !emailInput.value) {
      emailInput.focus();
    }
  }

  function openSettingsModal() {
    document.getElementById('moodle-url-input').value = calSettings.moodleUrl || '';
    document.getElementById('geo-round-input').value = calSettings.geoRound || '';
    document.getElementById('dyn-round-input').value = calSettings.dynRound || '';
    document.getElementById('email-notify-input').checked = !!calSettings.emailNotify;
    document.getElementById('user-email-input').value = calSettings.userEmail || currentEmail() || '';
    toggleEmailInput();
    document.getElementById('settings-modal').style.display = 'flex';
  }

  function submitSettings() {
    calSettings = {
      moodleUrl: document.getElementById('moodle-url-input').value.trim(),
      geoRound: document.getElementById('geo-round-input').value,
      dynRound: document.getElementById('dyn-round-input').value,
      emailNotify: document.getElementById('email-notify-input').checked,
      userEmail: document.getElementById('user-email-input').value.trim()
    };

    closeModal('settings-modal');
    saveCache();
    document.getElementById('sync-icon').classList.add('fa-spin');
    const sentVersion = localVersion;
    api('saveSettings', { settings: calSettings })
      .then(function (res) {
        applyServerTasks(res.tasks, sentVersion);
        renderBoard();
        document.getElementById('sync-icon').classList.remove('fa-spin');
        if (res && res.syncMsg) cloudAlert(res.syncMsg);
      })
      .catch(function (err) {
        document.getElementById('sync-icon').classList.remove('fa-spin');
        if (err.code === 'auth') return showSignIn('צריך להתחבר מחדש.');
        cloudAlert('שגיאה: ' + err.message);
      });
  }

  function manualSync() {
    if (!calSettings.moodleUrl) {
      openSettingsModal();
      return;
    }
    document.getElementById('sync-icon').classList.add('fa-spin');
    const sentVersion = localVersion;
    api('sync')
      .then(function (res) {
        applyServerTasks(res.tasks, sentVersion);
        renderBoard();
        document.getElementById('sync-icon').classList.remove('fa-spin');
        if (res && res.syncMsg) cloudAlert(res.syncMsg);
      })
      .catch(function (err) {
        document.getElementById('sync-icon').classList.remove('fa-spin');
        if (err.code === 'auth') return showSignIn('צריך להתחבר מחדש.');
        cloudAlert('שגיאה: ' + err.message);
      });
  }

  function openEditModal(id) {
    const task = tasks.find(function (t) { return t.id === id; });
    if (!task) return;
    document.getElementById('edit-task-id').value = task.id;
    document.getElementById('edit-task-title').value = task.title;
    if (editDuePicker) {
      if (task.dueDate) editDuePicker.setDate(task.dueDate, false);
      else editDuePicker.clear();
    }
    editSubtasks = Array.isArray(task.subtasks)
      ? task.subtasks.map(function (s) { return Object.assign({}, s); })
      : [];
    document.getElementById('edit-subtask-input').value = '';
    renderDraftSubtasks('edit');

    document.getElementById('edit-modal').style.display = 'flex';
  }

  function submitEditTask() {
    const id = document.getElementById('edit-task-id').value;
    const title = document.getElementById('edit-task-title').value.trim();
    const dueDate = document.getElementById('edit-task-due').value;
    if (!title) return;

    const task = tasks.find(function (t) { return t.id === id; });
    if (task) {
      task.title = title;
      task.dueDate = dueDate;
      task.subtasks = editSubtasks.slice();
      touched();
      renderBoard();
      updateTaskServer(task);
    }
    closeModal('edit-modal');
  }

  function isUrgent(dueDateStr, status) {
    if (!dueDateStr || status === 'done') return false;
    const due = new Date(dueDateStr);
    if (isNaN(due.getTime())) return false;
    const diffHours = (due.getTime() - Date.now()) / (1000 * 60 * 60);
    return diffHours <= 48;
  }

  function formatDisplayDate(dueDateStr) {
    if (!dueDateStr) return '';
    const d = new Date(dueDateStr);
    if (isNaN(d.getTime())) return '';
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${dd}/${mm}/${yyyy} | ${hh}:${min}`;
  }

  let renderPending = false;
  function renderBoard() {
    // Don't rebuild the cards under a finger that is dragging one; render when it lets go.
    if (drag.st && drag.st.active) {
      renderPending = true;
      return;
    }
    renderPending = false;

    ['todo', 'in-progress', 'done'].forEach(function (status) {
      const list = document.getElementById(status + '-list');
      list.innerHTML = '';
      let count = 0;

      tasks.filter(function (t) { return t.status === status; }).forEach(function (task) {
        count++;
        const el = document.createElement('div');
        el.className = 'task-card';
        el.dataset.id = task.id;
        el.draggable = true;
        el.ondragstart = function (e) { e.dataTransfer.setData('text', task.id); };
        const flash = flashIds.get(task.id);
        if (flash) el.classList.add(flash);

        const urgentHtml = isUrgent(task.dueDate, task.status)
          ? `<span class="urgent-mark" title="מתקרב למועד ההגשה!">!</span>`
          : '';

        const dueHtml = task.dueDate
          ? `<div class="task-due"><i class="far fa-clock"></i> ${formatDisplayDate(task.dueDate)}</div>`
          : '';

        const subtasks = Array.isArray(task.subtasks) ? task.subtasks : [];
        let subtasksHtml = '';
        if (subtasks.length > 0) {
          const doneCount = subtasks.filter(function (s) { return s.done; }).length;
          const isOpen = openSubtaskDrawers.has(task.id);
          const itemsHtml = subtasks.map(function (st) {
            return `
              <label class="subtask-item ${st.done ? 'done' : ''}" onclick="event.stopPropagation()">
                <input type="checkbox" ${st.done ? 'checked' : ''} onchange="toggleSubtaskDone('${task.id}', '${st.id}', event)">
                <span>${escapeHtml(st.text)}</span>
              </label>
            `;
          }).join('');

          subtasksHtml = `
            <button type="button" class="subtasks-toggle" onclick="toggleSubtasksDrawer('${task.id}', event)">
              <span>תתי-משימות (${doneCount}/${subtasks.length})</span>
              <i id="subtasks-chevron-${task.id}" class="fas fa-chevron-${isOpen ? 'up' : 'down'}"></i>
            </button>
            <div id="subtasks-list-${task.id}" class="subtasks-list ${isOpen ? 'open' : ''}">
              ${itemsHtml}
            </div>
          `;
        }

        const arrowHtml = task.status !== 'done'
          ? `<i class="fas fa-arrow-left move-btn" title="העבר שלב" onclick="moveTaskNext('${task.id}')"></i>`
          : '';

        el.innerHTML = `
          <div class="task-main">
            <input type="checkbox" class="task-checkbox" value="${task.id}" onchange="toggleBulkDeleteBtn()">
            <div class="task-content">
              <div class="task-title-row">${urgentHtml}<span>${escapeHtml(task.title)}</span></div>
              ${dueHtml}
              ${subtasksHtml}
            </div>
          </div>
          <div class="task-actions">
            <i class="fas fa-pen card-action-btn" title="ערוך משימה" onclick="openEditModal('${task.id}')"></i>
            ${arrowHtml}
          </div>
        `;
        list.appendChild(el);
      });

      document.getElementById('count-' + status).innerText = count;
    });
    flashIds.clear();
    toggleBulkDeleteBtn();
    saveCache();
  }

  function addTask() {
    const input = document.getElementById('task-input');
    const title = input.value.trim();
    const dueDate = document.getElementById('task-due-input').value || '';
    if (title) {
      const newTask = {
        id: Date.now().toString(),
        title: title,
        status: 'todo',
        dueDate: dueDate,
        subtasks: newSubtasks.slice()
      };
      tasks.push(newTask);
      touched();
      flashIds.set(newTask.id, 'just-added');
      input.value = '';
      clearAddDue();
      newSubtasks = [];
      renderDraftSubtasks('new');
      toggleDueDrawer();
      renderBoard();
      addTaskServer(newTask);
    }
  }

  function moveTaskTo(id, newStatus) {
    const task = tasks.find(function (t) { return t.id === id; });
    if (task && newStatus && task.status !== newStatus) {
      task.status = newStatus;
      touched();
      flashIds.set(task.id, 'just-moved');
      renderBoard();
      updateTaskServer(task);
    }
  }

  function moveTaskNext(id) {
    const task = tasks.find(function (t) { return t.id === id; });
    if (!task) return;

    let newStatus = '';
    if (task.status === 'todo') newStatus = 'in-progress';
    else if (task.status === 'in-progress') newStatus = 'done';

    moveTaskTo(id, newStatus);
  }

  function toggleBulkDeleteBtn() {
    const anyChecked = document.querySelectorAll('.task-checkbox:checked').length > 0;
    document.getElementById('bulk-delete-btn').style.display = anyChecked ? 'flex' : 'none';
  }

  function deleteSelectedTasks() {
    const checkboxes = document.querySelectorAll('.task-checkbox:checked');
    if (checkboxes.length === 0) return;

    const question = checkboxes.length === 1 ? 'למחוק את המשימה שסומנה?' : 'למחוק את ' + checkboxes.length + ' המשימות שסומנו?';
    cloudConfirm(question, { ok: 'מחיקה', danger: true }).then(function (yes) {
      if (!yes) return;
      const idsToDelete = Array.from(checkboxes).map(function (cb) { return cb.value; });
      hook('beforeDelete', Array.from(checkboxes).map(function (cb) { return cb.closest('.task-card'); }));
      idsToDelete.forEach(function (id) { deletedIds.add(id); });
      tasks = tasks.filter(function (t) { return idsToDelete.indexOf(t.id) === -1; });
      touched();
      renderBoard();
      deleteTasksServer(idsToDelete);
    });
  }

  // Mouse: the browser's own drag and drop (as before).
  function allowDrop(e) { e.preventDefault(); }

  function drop(e) {
    e.preventDefault();
    const id = e.dataTransfer.getData('text');
    const col = e.target.closest('.col');
    if (col && id) {
      moveTaskTo(id, col.getAttribute('data-status'));
    }
  }

  // ===================================================================
  //  Finger drag (phones and tablets, every browser: Chrome, Firefox, Safari)
  //  Hold a card ~quarter of a second, then drag it to another column.
  // ===================================================================

  const LONG_PRESS_MS = 250;
  const MOVE_TOLERANCE = 10;
  const EDGE = 70;
  const drag = { st: null };

  const INTERACTIVE = 'input, button, label, select, textarea, a, .card-action-btn, .move-btn, .subtasks-list';

  document.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' || e.button > 0) return;
    const card = e.target.closest && e.target.closest('.task-card');
    if (!card || e.target.closest(INTERACTIVE)) return;
    endDrag(false);
    const st = {
      card: card, id: card.dataset.id, pointerId: e.pointerId,
      startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY, active: false
    };
    // Keep the browser's own drag and drop out of a finger drag (Chrome starts it on a long press).
    card.draggable = false;
    st.timer = setTimeout(function () { beginDrag(st); }, LONG_PRESS_MS);
    drag.st = st;
  }, { passive: true });

  window.addEventListener('pointermove', function (e) {
    const st = drag.st;
    if (!st || e.pointerId !== st.pointerId) return;
    pointerAt(st, e.clientX, e.clientY);
  }, { passive: true });

  window.addEventListener('pointerup', function (e) {
    const st = drag.st;
    if (!st || e.pointerId !== st.pointerId) return;
    endDrag(st.active);
  });

  window.addEventListener('pointercancel', function (e) {
    const st = drag.st;
    if (!st || e.pointerId !== st.pointerId) return;
    // Before the drag starts this is a scroll: let it go. Once dragging, the touch events finish it.
    if (!st.active) endDrag(false);
  });

  // While dragging, the page must not scroll under the finger (non-passive so it can be stopped).
  document.addEventListener('touchmove', function (e) {
    const st = drag.st;
    if (!st || !st.active) return;
    if (e.cancelable) e.preventDefault();
    const t = e.touches && e.touches[0];
    if (t) pointerAt(st, t.clientX, t.clientY);
  }, { passive: false });

  document.addEventListener('touchend', function () {
    if (drag.st && drag.st.active) endDrag(true);
  });
  document.addEventListener('touchcancel', function () {
    if (drag.st && drag.st.active) endDrag(false);
  });

  // A long press opens the browser's menu or selects text on some phones; not on a card.
  document.addEventListener('contextmenu', function (e) {
    if (drag.st || (e.target.closest && e.target.closest('.task-card') && matchMedia('(hover: none)').matches)) {
      e.preventDefault();
    }
  });

  // The browser's own drag never starts from a finger.
  document.addEventListener('dragstart', function (e) {
    if (drag.st) e.preventDefault();
  }, true);

  function pointerAt(st, x, y) {
    st.x = x;
    st.y = y;
    if (!st.active) {
      if (Math.abs(x - st.startX) > MOVE_TOLERANCE || Math.abs(y - st.startY) > MOVE_TOLERANCE) endDrag(false);
      return;
    }
    placeGhost(st);
    updateDropTarget(st);
  }

  function beginDrag(st) {
    if (drag.st !== st || !document.body.contains(st.card)) return endDrag(false);
    st.active = true;
    const rect = st.card.getBoundingClientRect();
    st.offX = st.x - rect.left;
    st.offY = st.y - rect.top;

    const ghost = st.card.cloneNode(true);
    ghost.removeAttribute('id');
    ghost.classList.add('drag-ghost');
    ghost.style.position = 'fixed';
    ghost.style.left = '0';
    ghost.style.top = '0';
    ghost.style.width = rect.width + 'px';
    ghost.style.margin = '0';
    ghost.style.zIndex = '3000';
    ghost.style.pointerEvents = 'none';
    document.body.appendChild(ghost);
    st.ghost = ghost;

    st.card.classList.add('drag-source');
    document.body.classList.add('touch-dragging');
    if (navigator.vibrate) { try { navigator.vibrate(12); } catch (e) {} }
    placeGhost(st);
    updateDropTarget(st);
    hook('dragStart', st.card, ghost);
    autoScroll(st);
  }

  function placeGhost(st) {
    if (!st.ghost) return;
    st.ghost.style.left = (st.x - st.offX) + 'px';
    st.ghost.style.top = (st.y - st.offY) + 'px';
  }

  function updateDropTarget(st) {
    if (st.ghost) st.ghost.style.display = 'none';
    const under = document.elementFromPoint(st.x, st.y);
    if (st.ghost) st.ghost.style.display = '';
    const col = under && under.closest ? under.closest('.col') : null;
    if (col !== st.overCol) {
      if (st.overCol) st.overCol.classList.remove('drag-over');
      if (col) col.classList.add('drag-over');
      st.overCol = col;
    }
  }

  // Near the top or bottom of the screen the page scrolls by itself, faster closer to the edge.
  function autoScroll(st) {
    if (drag.st !== st || !st.active) return;
    const h = window.innerHeight;
    let dy = 0;
    if (st.y < EDGE) dy = -Math.ceil(((EDGE - st.y) / EDGE) * 16);
    else if (st.y > h - EDGE) dy = Math.ceil(((st.y - (h - EDGE)) / EDGE) * 16);
    if (dy) {
      window.scrollBy(0, dy);
      updateDropTarget(st);
    }
    st.raf = requestAnimationFrame(function () { autoScroll(st); });
  }

  function endDrag(doDrop) {
    const st = drag.st;
    if (!st) return;
    drag.st = null;
    clearTimeout(st.timer);
    if (st.raf) cancelAnimationFrame(st.raf);
    st.card.draggable = true;

    if (!st.active) return;

    const target = st.overCol;
    if (target) target.classList.remove('drag-over');
    if (st.ghost) st.ghost.remove();
    st.card.classList.remove('drag-source');
    document.body.classList.remove('touch-dragging');

    // The tap that ends a drag must not also press whatever is under the finger.
    const swallow = function (ev) { ev.stopPropagation(); ev.preventDefault(); };
    window.addEventListener('click', swallow, true);
    setTimeout(function () { window.removeEventListener('click', swallow, true); }, 350);

    const before = localVersion;
    if (doDrop && target) moveTaskTo(st.id, target.getAttribute('data-status'));
    if (renderPending && before === localVersion) renderBoard();
  }

  // ===================================================================
  //  Start
  // ===================================================================

  document.addEventListener('DOMContentLoaded', function () {
    addDuePicker = createHebrewDatePicker('#task-due-input', function (dateStr) {
      document.getElementById('clear-due-btn').style.display = dateStr ? 'inline-block' : 'none';
    });
    editDuePicker = createHebrewDatePicker('#edit-task-due');
    start();
  });

  // The page's onclick="..." attributes call these.
  Object.assign(window, {
    addDraftSubtask: addDraftSubtask,
    removeDraftSubtask: removeDraftSubtask,
    toggleSubtasksDrawer: toggleSubtasksDrawer,
    toggleSubtaskDone: toggleSubtaskDone,
    toggleDueDrawer: toggleDueDrawer,
    clearAddDue: clearAddDue,
    closeModal: closeModal,
    openNameModal: openNameModal,
    submitName: submitName,
    toggleEmailInput: toggleEmailInput,
    openSettingsModal: openSettingsModal,
    submitSettings: submitSettings,
    manualSync: manualSync,
    openEditModal: openEditModal,
    submitEditTask: submitEditTask,
    addTask: addTask,
    moveTaskNext: moveTaskNext,
    toggleBulkDeleteBtn: toggleBulkDeleteBtn,
    deleteSelectedTasks: deleteSelectedTasks,
    allowDrop: allowDrop,
    drop: drop,
    signOut: signOut
  });
})();
