/* Shop Clock - the screens. All data is kept inside this iPad (in the app's own storage). */
(function () {
  'use strict';
  var VERSION = '1.0';
  var PBKDF2_ITER = 150000;
  var STAFF_IDLE = 60, ADMIN_IDLE = 600;          // seconds of no touching before it logs out
  var LOGIN_RE = /^[A-Za-z0-9._-]{2,30}$/;
  var XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  var S = {
    db: null, me: null, tab: 'today', flash: null, allowBrowser: false,
    range: null, fix: { uid: null, day: null, editing: null }, resetFor: null,
    lastAct: Date.now(), doneTimer: null, busy: false, snaps: null, persisted: null
  };
  var root = document.getElementById('app');

  /* ------------------------------------------------------------ tiny helpers */
  function UErr(msg) { this.message = msg; this.user = true; }
  function h(tag, attrs) {
    var el = document.createElement(tag), later = null;
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
        else if (k === 'value') later = v;
        else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = true;
        else el.setAttribute(k, v === true ? '' : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    if (later !== null) el.value = later;
    return el;
  }
  function add(el, c) {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { add(el, x); }); return; }
    el.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  function nowSec() { return Math.floor(Date.now() / 1000); }
  function cleanName(s) { return String(s || '').replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim(); }
  function userById(db, id) { return db.users.filter(function (u) { return u.id === id; })[0] || null; }
  function findLogin(db, login) {
    var l = String(login || '').trim().toLowerCase();
    return db.users.filter(function (u) { return u.login.toLowerCase() === l; })[0] || null;
  }
  function audit(db, actor, action, detail) {
    db.audit.push({ ts: nowSec(), actor: actor, action: action, detail: String(detail || '').slice(0, 300) });
    if (db.audit.length > 5000) db.audit.splice(0, db.audit.length - 5000);
  }
  function actorName() { return S.me ? S.me.login : 'system'; }

  /* ------------------------------------------------------------ passwords (PBKDF2, done by the iPad itself) */
  function hex(bytes) { return Array.prototype.map.call(bytes, function (b) { return (b < 16 ? '0' : '') + b.toString(16); }).join(''); }
  function unhex(s) {
    var out = new Uint8Array(s.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
    return out;
  }
  function newSalt() { var a = new Uint8Array(16); crypto.getRandomValues(a); return hex(a); }
  function hashPw(pw, saltHex, iter) {
    var enc = new TextEncoder();
    return crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']).then(function (key) {
      return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unhex(saltHex), iterations: iter }, key, 256);
    }).then(function (bits) { return hex(new Uint8Array(bits)); });
  }
  function checkNewUser(login, name, pw, role) {
    login = String(login || '').trim(); name = cleanName(name);
    if (!LOGIN_RE.test(login)) throw new UErr('ID must be 2 to 30 letters or numbers (no spaces).');
    if (!name || name.length > 60) throw new UErr('Please enter the person\'s name.');
    var need = role === 'admin' ? 8 : 4;
    if (String(pw || '').length < need) throw new UErr('Password must be at least ' + need + ' characters.');
    return { login: login, name: name };
  }

  /* ------------------------------------------------------------ storage (IndexedDB) */
  var Store = (function () {
    var dbp = null;
    function open() {
      if (dbp) return dbp;
      dbp = new Promise(function (res, rej) {
        var rq = indexedDB.open('shopclock', 1);
        rq.onupgradeneeded = function () { rq.result.createObjectStore('kv'); };
        rq.onsuccess = function () { res(rq.result); };
        rq.onerror = function () { rej(rq.error || new Error('Storage is not available')); };
      });
      return dbp;
    }
    function get(key) {
      return open().then(function (idb) {
        return new Promise(function (res, rej) {
          var rq = idb.transaction('kv').objectStore('kv').get(key);
          rq.onsuccess = function () { res(rq.result || null); };
          rq.onerror = function () { rej(rq.error); };
        });
      });
    }
    function keys() {
      return open().then(function (idb) {
        return new Promise(function (res, rej) {
          var rq = idb.transaction('kv').objectStore('kv').getAllKeys();
          rq.onsuccess = function () { res(rq.result || []); };
          rq.onerror = function () { rej(rq.error); };
        });
      });
    }
    function prune(st) {
      var kr = st.getAllKeys();
      kr.onsuccess = function () {
        var snaps = (kr.result || []).filter(function (k) { return String(k).indexOf('snap-') === 0; }).sort();
        while (snaps.length > 14) st['delete'](snaps.shift());
      };
    }
    /* Read the data, let fn change it, write it back - all in one step, so two open windows can never overwrite each other. */
    function change(fn) {
      return open().then(function (idb) {
        return new Promise(function (resolve, reject) {
          var t = idb.transaction('kv', 'readwrite'), st = t.objectStore('kv');
          var result, finalDb, failed = null;
          var g = st.get('db');
          g.onsuccess = function () {
            var cur = g.result;
            if (!cur) { failed = new UErr('Nothing is set up on this iPad yet.'); t.abort(); return; }
            var snapKey = 'snap-' + Core.today();
            var sg = st.get(snapKey);
            sg.onsuccess = function () {
              try {
                if (!sg.result) { st.put(JSON.parse(JSON.stringify(cur)), snapKey); prune(st); }
                result = fn(cur);
                finalDb = cur;
                st.put(cur, 'db');
              } catch (e) { failed = e; t.abort(); }
            };
          };
          t.oncomplete = function () { resolve({ db: finalDb, result: result }); };
          t.onabort = function () { reject(failed || t.error || new Error('Could not save')); };
        });
      });
    }
    /* Put a whole new set of data in (first set-up, or restoring a backup). */
    function replace(newDb, onlyIfEmpty) {
      return open().then(function (idb) {
        return new Promise(function (resolve, reject) {
          var t = idb.transaction('kv', 'readwrite'), st = t.objectStore('kv'), failed = null;
          var g = st.get('db');
          g.onsuccess = function () {
            if (onlyIfEmpty && g.result) { failed = new UErr('This iPad is already set up.'); t.abort(); return; }
            st.put(newDb, 'db');
          };
          t.oncomplete = function () { resolve(newDb); };
          t.onabort = function () { reject(failed || t.error || new Error('Could not save')); };
        });
      });
    }
    return { open: open, get: get, keys: keys, change: change, replace: replace };
  })();

  function friendly(e) {
    if (e && e.user) return e.message;
    if (e && e.name === 'QuotaExceededError') return 'This iPad is out of space. Free some space, then try again.';
    return 'Sorry, that could not be saved. Nothing was changed. Please tell the manager.';
  }

  /* ------------------------------------------------------------ the first screens */
  function emptyDb(shop, payStart) {
    return { v: 1, users: [], events: [], audit: [], fails: {}, nextUser: 1, nextEvent: 1,
             settings: { shop: shop || 'Our Shop', payStart: payStart || '2026-08-10', lastBackup: null } };
  }

  function screen(cls) {
    clear(root);
    var s = h('div', { 'class': 'screen ' + (cls || '') });
    root.appendChild(s);
    return s;
  }
  function logo() { return h('img', { 'class': 'logo', src: 'icons/icon-192.png', alt: '' }); }
  function flashNode() {
    if (!S.flash) return null;
    var f = S.flash; S.flash = null;
    return h('div', { 'class': 'flash ' + f.kind, role: 'alert' }, f.text);
  }
  function msgBox() { return h('div', { 'class': 'msg', role: 'alert', 'aria-live': 'polite' }); }
  function showMsg(box, text, kind) { box.textContent = text || ''; box.className = 'msg' + (text ? ' ' + (kind || 'err') : ''); }

  function renderFatal(text) {
    var s = screen('center');
    s.appendChild(h('div', { 'class': 'card narrow' }, logo(), h('h1', { text: 'Shop Clock' }),
      h('p', { 'class': 'bad', text: text })));
  }

  function renderInstall() {
    var s = screen('center');
    s.appendChild(h('div', { 'class': 'card narrow' },
      logo(), h('h1', { text: 'Put Shop Clock on the Home Screen first' }),
      h('p', { text: 'On the iPad the Home Screen app keeps its own separate storage. If you use it in Safari, the clock-ins will not be in the Home Screen app.' }),
      h('ol', { 'class': 'steps' },
        h('li', { text: 'Tap the Share button in Safari (the square with an arrow).' }),
        h('li', { text: 'Tap "Add to Home Screen", then "Add".' }),
        h('li', { text: 'Close Safari. Open "Shop Clock" from the Home Screen.' })),
      h('button', { 'class': 'link small', type: 'button', text: 'Use it here anyway (testing only)',
        onclick: function () { S.allowBrowser = true; start(); } })));
  }

  function renderSetup() {
    var s = screen('center');
    var box = msgBox();
    var shop = h('input', { id: 'su-shop', type: 'text', value: 'Our Shop', maxlength: '60', autocomplete: 'off' });
    var login = h('input', { id: 'su-login', type: 'text', placeholder: 'for example: neha', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', autocomplete: 'off' });
    var name = h('input', { id: 'su-name', type: 'text', placeholder: 'Your name', maxlength: '60', autocomplete: 'off' });
    var pw1 = h('input', { id: 'su-pw1', type: 'password', autocomplete: 'new-password' });
    var pw2 = h('input', { id: 'su-pw2', type: 'password', autocomplete: 'new-password' });
    var pay = h('input', { id: 'su-pay', type: 'date', value: '2026-08-10' });
    var btn = h('button', { 'class': 'btn primary', type: 'submit', text: 'Set up' });
    var file = h('input', { id: 'su-file', type: 'file', accept: '.json,application/json', 'class': 'hidden' });
    file.addEventListener('change', function () {
      if (file.files && file.files[0]) restoreFromFile(file.files[0], true, box);
    });
    var form = h('form', { 'class': 'form', onsubmit: function (ev) {
      ev.preventDefault();
      if (S.busy) return;
      S.busy = true; btn.disabled = true;
      Promise.resolve().then(function () {
        var who = checkNewUser(login.value, name.value, pw1.value, 'admin');
        if (pw1.value !== pw2.value) throw new UErr('The two passwords are not the same.');
        if (!Core.parseKey(pay.value)) throw new UErr('Please pick the first day of a pay fortnight.');
        var salt = newSalt();
        return hashPw(pw1.value, salt, PBKDF2_ITER).then(function (hh) {
          var db = emptyDb(cleanName(shop.value) || 'Our Shop', pay.value);
          db.users.push({ id: db.nextUser++, login: who.login, name: who.name, role: 'admin', salt: salt, iter: PBKDF2_ITER, hash: hh, active: true, created: nowSec() });
          audit(db, who.login, 'setup', 'Shop set up');
          return Store.replace(db, true);
        });
      }).then(function (db) {
        S.db = db; S.busy = false; renderLogin('Set up done. Log in with your manager ID.');
      }).catch(function (e) {
        S.busy = false; btn.disabled = false; showMsg(box, friendly(e));
      });
    } },
      h('label', { 'for': 'su-shop', text: 'Shop name' }), shop,
      h('label', { 'for': 'su-login', text: 'Manager ID' }), login,
      h('label', { 'for': 'su-name', text: 'Manager name' }), name,
      h('label', { 'for': 'su-pw1', text: 'Manager password (at least 8 characters)' }), pw1,
      h('label', { 'for': 'su-pw2', text: 'Type the password again' }), pw2,
      h('label', { 'for': 'su-pay', text: 'First day of any pay fortnight (a Monday)' }), pay,
      box, btn);
    s.appendChild(h('div', { 'class': 'card' }, logo(), h('h1', { text: 'Set up Shop Clock' }),
      h('p', { text: 'Do this once. Everything you save stays on this iPad.' }), form,
      h('hr'), h('p', { 'class': 'mut', text: 'Already have a backup file?' }),
      h('label', { 'class': 'btn', 'for': 'su-file', text: 'Restore from a backup file' }), file));
  }

  /* ------------------------------------------------------------ log in */
  var clockTimer = null;
  function tickClock() {
    var el = document.getElementById('bigclock'), dl = document.getElementById('bigdate');
    if (!el) return;
    var d = new Date(), hh = d.getHours();
    el.textContent = (hh % 12 || 12) + ':' + Core.pad(d.getMinutes()) + ' ' + (hh < 12 ? 'am' : 'pm');
    if (dl) dl.textContent = Core.fmtDayLong(Core.keyOfDate(d));
  }

  function renderLogin(note) {
    S.me = null; S.tab = 'today'; S.resetFor = null; S.fix = { uid: null, day: null, editing: null };
    S.range = null; S.flash = null; S.snaps = null;
    if (S.doneTimer) { clearTimeout(S.doneTimer); S.doneTimer = null; }
    var s = screen('center');
    var box = msgBox();
    var login = h('input', { id: 'li-login', type: 'text', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Your ID' });
    var pw = h('input', { id: 'li-pw', type: 'password', autocomplete: 'off', 'aria-label': 'Your password' });
    var btn = h('button', { 'class': 'btn primary big', type: 'submit', text: 'Log in' });
    var form = h('form', { 'class': 'form', onsubmit: function (ev) {
      ev.preventDefault();
      if (S.busy) return;
      var l = login.value.trim();
      if (!l || !pw.value) { showMsg(box, 'Please type your ID and password.'); return; }
      S.busy = true; btn.disabled = true; showMsg(box, 'Checking...', 'info');
      tryLogin(l, pw.value).then(function (r) {
        S.busy = false; btn.disabled = false;
        if (r.err) { pw.value = ''; showMsg(box, r.err); return; }
        S.me = { uid: r.user.id, login: r.user.login, role: r.user.role };
        S.lastAct = Date.now();
        if (r.user.role === 'admin') { S.tab = 'today'; renderAdmin(); } else renderClock();
      }).catch(function (e) { S.busy = false; btn.disabled = false; showMsg(box, friendly(e)); });
    } },
      h('label', { 'for': 'li-login', text: 'Your ID' }), login,
      h('label', { 'for': 'li-pw', text: 'Your password' }), pw, box, btn);
    var shop = (S.db && S.db.settings && S.db.settings.shop) || 'Shop Clock';
    s.appendChild(h('div', { 'class': 'card login' },
      logo(), h('div', { 'class': 'shopname', text: shop }),
      h('div', { 'class': 'bigclock', id: 'bigclock' }), h('div', { 'class': 'bigdate', id: 'bigdate' }),
      note ? h('div', { 'class': 'msg ok', text: note }) : null,
      form));
    tickClock();
    if (!clockTimer) clockTimer = setInterval(tickClock, 1000);
    setTimeout(function () { try { login.focus(); } catch (e) { /* ignore */ } }, 50);
  }

  function failsFor(db, key) {
    var t = nowSec();
    return (db.fails[key] || []).filter(function (x) { return t - x < 300; });
  }
  function tryLogin(loginText, pw) {
    var key = loginText.toLowerCase();
    return Store.get('db').then(function (db) {
      if (!db) throw new UErr('Nothing is set up on this iPad yet.');
      S.db = db;
      var fails = failsFor(db, key);
      if (fails.length >= 5) {
        var wait = Math.max(1, Math.ceil((300 - (nowSec() - fails[0])) / 60));
        return { err: 'Too many wrong tries. Please wait ' + wait + ' minute' + (wait === 1 ? '' : 's') + ', or ask the manager.' };
      }
      var u = findLogin(db, loginText);
      var good = u && u.active;
      var p = good ? hashPw(pw, u.salt, u.iter || PBKDF2_ITER).then(function (x) { return x === u.hash; })
                   : hashPw(pw, '00000000000000000000000000000000', PBKDF2_ITER).then(function () { return false; });
      return p.then(function (ok) {
        if (!ok) {
          return Store.change(function (d) {
            d.fails[key] = failsFor(d, key).concat([nowSec()]);
            var ks = Object.keys(d.fails);
            if (ks.length > 100) delete d.fails[ks[0]];
          }).then(function () { return { err: 'Wrong ID or password.' }; });
        }
        return Store.change(function (d) {
          delete d.fails[key];
          if (u.role === 'admin') audit(d, u.login, 'admin_login', '');
        }).then(function (r) { S.db = r.db; return { user: u }; });
      });
    });
  }

  function logout(note) {
    S.me = null;
    Store.get('db').then(function (db) { S.db = db; renderLogin(note); }).catch(function () { renderLogin(note); });
  }

  /* ------------------------------------------------------------ staff: clock in / lunch / out */
  var STATE_TEXT = { out: 'You are clocked out.', working: 'You are clocked in.', lunch: 'You are on lunch.' };

  function renderClock() {
    if (!S.me) { renderLogin(); return; }
    var u = userById(S.db, S.me.uid);
    var st = Core.currentState(S.db, S.me.uid);
    var s = screen('center');
    var box = msgBox();
    var since = st.ts ? ' Since ' + Core.fmtTime(st.ts) + (Core.dayOf(st.ts) !== Core.today() ? ' on ' + Core.fmtDay(Core.dayOf(st.ts)) : '') + '.' : '';
    var buttons = [];
    function act(kind, label, cls) {
      buttons.push(h('button', { 'class': 'btn big ' + cls, type: 'button', id: 'act-' + kind, text: label,
        onclick: function () { doClock(kind, box); } }));
    }
    var eff = st.stale ? 'out' : st.state;
    if (eff === 'out') act('in', 'Clock in', 'green');
    if (st.state === 'working' && !st.stale) { act('lunch_start', 'Start lunch', 'amber'); act('out', 'Clock out', 'red'); }
    if (st.state === 'lunch' && !st.stale) { act('lunch_end', 'End lunch', 'amber'); act('out', 'Clock out', 'red'); }

    var todayKey = Core.today();
    var lo = Core.localStart(todayKey);
    var mine = S.db.events.filter(function (e) { return e.uid === S.me.uid && e.ts >= lo; })
      .sort(function (a, b) { return a.ts - b.ts || a.id - b.id; });
    s.appendChild(h('div', { 'class': 'card' },
      h('div', { 'class': 'hello', text: 'Hi, ' + (u ? u.name : '') }),
      st.stale
        ? h('div', { 'class': 'state lunch', id: 'state-text', text: 'You did not clock out last time (' + Core.fmtDay(Core.dayOf(st.ts)) + ', ' + Core.fmtTime(st.ts) + '). Please tell the manager. You can clock in now.' })
        : h('div', { 'class': 'state ' + st.state, id: 'state-text', text: STATE_TEXT[st.state] + since }),
      h('div', { 'class': 'actions' }, buttons), box,
      mine.length ? h('div', { 'class': 'today' }, h('h3', { text: 'Today' }),
        h('ul', { 'class': 'plain' }, mine.map(function (e) {
          return h('li', {}, h('b', { text: Core.fmtTime(e.ts) }), ' ' + Core.KIND_LABEL[e.kind]);
        }))) : null,
      h('button', { 'class': 'link', type: 'button', text: 'Not you? Log out', onclick: function () { logout(); } })));
  }

  function doClock(kind, box) {
    if (S.busy) return;
    S.busy = true;
    var now = nowSec(), uid = S.me.uid, label = Core.KIND_LABEL[kind];
    Store.change(function (db) {
      var cs = Core.currentState(db, uid, now);
      var st = cs.stale ? 'out' : cs.state;
      if (Core.ALLOWED[st].indexOf(kind) < 0) {
        throw new UErr({ out: 'You are not clocked in yet.', working: 'You are already clocked in.', lunch: 'You are on lunch right now.' }[st]);
      }
      var lastIpad = 0;
      db.events.forEach(function (e) { if (e.src === 'ipad' && e.ts > lastIpad) lastIpad = e.ts; });
      if (now < lastIpad - 120) throw new UErr('The iPad clock looks wrong (it is behind). Please tell the manager.');
      if (st === 'lunch' && kind === 'out') {
        db.events.push({ id: db.nextEvent++, uid: uid, kind: 'lunch_end', ts: now, src: 'ipad', note: 'Automatic: clocked out during lunch' });
      }
      db.events.push({ id: db.nextEvent++, uid: uid, kind: kind, ts: now, src: 'ipad', note: '' });
    }).then(function (r) {
      S.busy = false; S.db = r.db;
      renderDone(label, now);
    }).catch(function (e) {
      S.busy = false; showMsg(box, friendly(e));
      Store.get('db').then(function (db) { if (db) S.db = db; });
    });
  }

  function renderDone(label, ts) {
    var s = screen('center');
    var u = userById(S.db, S.me.uid);
    s.appendChild(h('div', { 'class': 'card done' },
      h('div', { 'class': 'tick', text: '✓' }),
      h('div', { 'class': 'doneline', id: 'done-text', text: label + ' at ' + Core.fmtTime(ts) }),
      h('div', { 'class': 'mut', text: u ? u.name : '' }),
      h('button', { 'class': 'btn primary big', type: 'button', text: 'Done', onclick: function () { logout(); } })));
    S.doneTimer = setTimeout(function () { logout(); }, 6000);
  }

  /* ------------------------------------------------------------ manager */
  var TABS = [['today', 'Today'], ['hours', 'Hours'], ['fix', 'Fix'], ['staff', 'Staff'], ['backup', 'Backup'], ['log', 'Log']];

  function daysSinceBackup(db) {
    var lb = db.settings.lastBackup;
    return lb ? Math.floor((nowSec() - lb) / 86400) : null;
  }

  function renderAdmin() {
    if (!S.me || S.me.role !== 'admin') { renderLogin(); return; }     // never show manager pages to anyone who is not logged in
    var s = screen('admin');
    var db = S.db;
    var d = daysSinceBackup(db);
    var needBackup = db.events.length > 0 && (d === null || d >= 7);
    s.appendChild(h('header', { 'class': 'top' },
      h('div', { 'class': 'brand' }, h('img', { 'class': 'logo sm', src: 'icons/icon-192.png', alt: '' }),
        h('span', { text: db.settings.shop + ' – Manager' })),
      h('button', { 'class': 'btn small', type: 'button', id: 'logout', text: 'Log out', onclick: function () { logout(); } })));
    s.appendChild(h('nav', { 'class': 'tabs' }, TABS.map(function (t) {
      return h('button', { 'class': 'tab' + (S.tab === t[0] ? ' on' : ''), type: 'button', id: 'tab-' + t[0], text: t[1],
        onclick: function () { S.tab = t[0]; S.snaps = null; renderAdmin(); } });
    })));
    var main = h('main', { 'class': 'pane' });
    s.appendChild(main);
    var f = flashNode();
    if (f) main.appendChild(f);
    if (needBackup) {
      main.appendChild(h('div', { 'class': 'banner', id: 'backup-banner' },
        h('b', { text: d === null ? 'No backup yet. ' : 'Last backup was ' + d + ' days ago. ' }),
        'Everything is saved only on this iPad, so please download a backup. ',
        h('button', { 'class': 'link', type: 'button', text: 'Go to Backup', onclick: function () { S.tab = 'backup'; renderAdmin(); } })));
    }
    ({ today: tabToday, hours: tabHours, fix: tabFix, staff: tabStaff, backup: tabBackup, log: tabLog })[S.tab](main);
  }

  function pill(state) {
    var t = { out: 'Out', working: 'In', lunch: 'On lunch' }[state];
    return h('span', { 'class': 'pill ' + state, text: t });
  }

  function tabToday(main) {
    var db = S.db;
    var staff = db.users.filter(function (u) { return u.role === 'staff' && u.active; })
      .sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1; });
    main.appendChild(h('h2', { text: 'Today' }));
    if (!staff.length) {
      main.appendChild(h('p', { 'class': 'mut', text: 'No staff yet. Go to the Staff tab and add your team.' }));
    } else {
      main.appendChild(h('table', { 'class': 'tbl' },
        h('thead', {}, h('tr', {}, h('th', { text: 'Person' }), h('th', { text: 'Now' }), h('th', { text: 'Since' }))),
        h('tbody', {}, staff.map(function (u) {
          var st = Core.currentState(db, u.id);
          var when = st.ts ? Core.fmtTime(st.ts) + (Core.dayOf(st.ts) !== Core.today() ? ' (' + Core.fmtDay(Core.dayOf(st.ts)) + ')' : '') : '–';
          return h('tr', {}, h('td', { text: u.name }), h('td', {}, pill(st.state)),
            h('td', {}, when, st.stale ? h('div', { 'class': 'bad small', text: 'Did not clock out? Check the Fix tab.' }) : null));
        }))));
    }
    var tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* ignore */ }
    var odd = tz && tz.indexOf('Australia/') !== 0;
    main.appendChild(h('div', { 'class': 'note' + (odd ? ' warn' : '') },
      'iPad clock: ' + Core.fmtDayLong(Core.today()) + ', ' + Core.fmtTime(nowSec()) + (tz ? ' · time zone ' + tz : ''),
      odd ? h('div', { text: 'This is not an Australian time zone. If the shop is in Australia, fix it in iPad Settings > General > Date & Time (turn on "Set Automatically").' }) : null));
  }

  /* ---- hours */
  function currentRange() {
    if (!S.range) { var p = Core.payPeriod(S.db.settings.payStart, Core.today(), 0); S.range = { from: p[0], to: p[1] }; }
    return S.range;
  }
  function tabHours(main) {
    var db = S.db, rg = currentRange();
    main.appendChild(h('h2', { text: 'Hours' }));
    function go(from, to) { S.range = { from: from, to: to }; renderAdmin(); }
    var from = h('input', { type: 'date', id: 'hr-from', value: rg.from, 'aria-label': 'From' });
    var to = h('input', { type: 'date', id: 'hr-to', value: rg.to, 'aria-label': 'To' });
    main.appendChild(h('div', { 'class': 'toolbar' },
      h('button', { 'class': 'btn', type: 'button', id: 'hr-prev', text: '◀ Earlier fortnight', onclick: function () {
        var p = Core.payPeriod(db.settings.payStart, Core.addDays(rg.from, -1), 0); go(p[0], p[1]); } }),
      h('button', { 'class': 'btn', type: 'button', id: 'hr-this', text: 'This fortnight', onclick: function () {
        var p = Core.payPeriod(db.settings.payStart, Core.today(), 0); go(p[0], p[1]); } }),
      h('button', { 'class': 'btn', type: 'button', id: 'hr-next', text: 'Later fortnight ▶', onclick: function () {
        var p = Core.payPeriod(db.settings.payStart, Core.addDays(rg.to, 1), 0); go(p[0], p[1]); } })));
    main.appendChild(h('div', { 'class': 'toolbar' },
      h('label', { 'class': 'inline' }, 'From ', from), h('label', { 'class': 'inline' }, 'To ', to),
      h('button', { 'class': 'btn', type: 'button', id: 'hr-show', text: 'Show', onclick: function () {
        if (!Core.parseKey(from.value) || !Core.parseKey(to.value) || from.value > to.value) {
          S.flash = { kind: 'err', text: 'Please pick a "From" day that is not after the "To" day.' }; renderAdmin(); return; }
        go(from.value, to.value); } }),
      h('button', { 'class': 'btn', type: 'button', id: 'hr-all', text: 'Everything so far', onclick: function () {
        var first = null;
        db.events.forEach(function (e) { var k = Core.dayOf(e.ts); if (!first || k < first) first = k; });
        go(first || Core.today(), Core.today()); } })));

    if (Core.daysBetween(rg.from, rg.to) > 1500) { main.appendChild(h('p', { 'class': 'bad', text: 'That is too many days at once. Please pick a shorter range.' })); return; }
    var groups = Core.timesheet(db, rg.from, rg.to, { includeAll: true });
    main.appendChild(h('p', { 'class': 'range', text: Core.fmtDayLong(rg.from) + '  to  ' + Core.fmtDayLong(rg.to) }));
    if (!groups.length) { main.appendChild(h('p', { 'class': 'mut', text: 'No staff yet.' })); return; }
    main.appendChild(h('table', { 'class': 'tbl', id: 'hours-table' },
      h('thead', {}, h('tr', {}, h('th', { text: 'Person' }), h('th', { 'class': 'r', text: 'Days' }), h('th', { 'class': 'r', text: 'Hours' }), h('th', { 'class': 'r', text: 'To check' }))),
      h('tbody', {}, groups.map(function (g) {
        return h('tr', {}, h('td', { text: g.user.name }), h('td', { 'class': 'r', text: String(g.days) }),
          h('td', { 'class': 'r', text: Core.fmtDec(g.work_seconds) + '  (' + Core.fmtHM(g.work_seconds) + ')' }),
          h('td', { 'class': 'r' + (g.problems ? ' bad' : ''), text: String(g.problems) }));
      }))));
    var share = canShareFiles();
    main.appendChild(h('div', { 'class': 'toolbar' },
      h('button', { 'class': 'btn primary', type: 'button', id: 'dl-excel', text: share ? 'Save or send Excel\u2026' : 'Download Excel', onclick: function () { exportExcel(share); } })));
    main.appendChild(h('p', { 'class': 'mut small', text: 'Times in the Excel are exact to the minute. Lunch is taken off only if the person tapped it.' }));

    var rows = [];
    groups.forEach(function (g) {
      g.shifts.forEach(function (sh) {
        if (sh.status === 'problem' || sh.status === 'in_progress') rows.push({ g: g, sh: sh });
      });
    });
    if (rows.length) {
      main.appendChild(h('h3', { text: 'Needs checking' }));
      main.appendChild(h('table', { 'class': 'tbl', id: 'problems' },
        h('tbody', {}, rows.map(function (x) {
          return h('tr', {}, h('td', { text: x.g.user.name }), h('td', { text: Core.fmtDay(x.sh.day) }),
            h('td', { 'class': 'bad', text: x.sh.status === 'in_progress' ? 'Still clocked in' : x.sh.flags.filter(function (f, i, arr) { return arr.indexOf(f) === i; }).join(', ') }),
            h('td', {}, h('button', { 'class': 'btn small', type: 'button', text: 'Fix', onclick: function () {
              S.fix = { uid: x.g.user.id, day: x.sh.day, editing: null }; S.tab = 'fix'; renderAdmin(); } })));
        }))));
    }
  }

  /* ---- saving files (share sheet on the iPad, normal download elsewhere) */
  function canShareFiles() {
    return typeof navigator.canShare === 'function' && typeof File === 'function' && (navigator.maxTouchPoints || 0) > 1;
  }
  function saveFile(bytesOrText, name, type, preferShare) {
    var blob = new Blob([bytesOrText], { type: type });
    function plain() {
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = name; a.className = 'hidden';
      document.body.appendChild(a); a.click();
      setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 60000);
      return Promise.resolve('downloaded');
    }
    if (preferShare && typeof navigator.canShare === 'function' && typeof File === 'function') {
      var file = new File([blob], name, { type: type });
      if (navigator.canShare({ files: [file] })) {
        return navigator.share({ files: [file], title: name }).then(function () { return 'shared'; }, function (e) {
          if (e && e.name === 'AbortError') return 'cancelled';
          return plain();
        });
      }
    }
    return plain();
  }

  function exportExcel(share) {
    var rg = currentRange();
    var groups = Core.timesheet(S.db, rg.from, rg.to, { includeAll: true }).sort(function (a, b) { return a.user.id - b.user.id; });
    if (!groups.length) { S.flash = { kind: 'err', text: 'There is no one to put in the Excel yet.' }; renderAdmin(); return; }
    var bytes = Core.hoursWorkbook(groups, rg.from, rg.to);
    saveFile(bytes, 'hours-' + rg.from + '_to_' + rg.to + '.xlsx', XLSX_TYPE, share).then(function (how) {
      if (how === 'cancelled') return;
      S.flash = { kind: 'ok', text: how === 'shared' ? 'Excel ready. (If you chose "Save to Files" it is in the Files app.)' : 'Excel downloaded. On the iPad it is in Files > Downloads.' };
      renderAdmin();
    });
  }

  /* ---- fix entries */
  function tabFix(main) {
    var db = S.db;
    var people = db.users.filter(function (u) { return u.role === 'staff'; })
      .sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1; });
    main.appendChild(h('h2', { text: 'Fix an entry' }));
    if (!people.length) { main.appendChild(h('p', { 'class': 'mut', text: 'No staff yet.' })); return; }
    var fx = S.fix;
    if (!fx.uid || !userById(db, fx.uid)) fx.uid = people[0].id;
    if (!fx.day) fx.day = Core.today();
    var sel = h('select', { id: 'fx-user', 'aria-label': 'Person' }, people.map(function (u) {
      return h('option', { value: String(u.id), text: u.name + (u.active ? '' : ' (stopped)'), selected: u.id === fx.uid });
    }));
    sel.value = String(fx.uid);
    var day = h('input', { type: 'date', id: 'fx-day', value: fx.day, 'aria-label': 'Day' });
    function reload() {
      if (!Core.parseKey(day.value)) { S.flash = { kind: 'err', text: 'Please pick a day.' }; renderAdmin(); return; }
      S.fix = { uid: +sel.value, day: day.value, editing: null }; renderAdmin();
    }
    sel.addEventListener('change', reload); day.addEventListener('change', reload);
    main.appendChild(h('div', { 'class': 'toolbar' }, h('label', { 'class': 'inline' }, 'Person ', sel), h('label', { 'class': 'inline' }, 'Day ', day)));
    var lo = Core.localStart(fx.day), hi = Core.localStart(Core.addDays(fx.day, 2));
    var evs = db.events.filter(function (e) { return e.uid === fx.uid && e.ts >= lo && e.ts < hi; })
      .sort(function (a, b) { return a.ts - b.ts || a.id - b.id; });
    main.appendChild(h('p', { 'class': 'mut small', text: 'Showing this day and the next day, so a late-night finish shows up too.' }));
    if (!evs.length) main.appendChild(h('p', { 'class': 'mut', id: 'fx-none', text: 'No entries for this person on those days.' }));
    else {
      main.appendChild(h('table', { 'class': 'tbl', id: 'fx-table' }, h('tbody', {}, evs.map(function (e) {
        if (fx.editing === e.id) return h('tr', {}, h('td', { colspan: '5' }, editForm(e)));
        return h('tr', {}, h('td', { text: Core.fmtDay(Core.dayOf(e.ts)) }), h('td', { 'class': 'b', text: Core.fmtTime(e.ts) }),
          h('td', { text: Core.KIND_LABEL[e.kind] }),
          h('td', { 'class': 'mut small', text: (e.src === 'manager' ? 'Manager' : 'iPad') + (e.note ? ' · ' + e.note : '') }),
          h('td', { 'class': 'r' }, h('button', { 'class': 'btn small', type: 'button', text: 'Change', onclick: function () { S.fix.editing = e.id; renderAdmin(); } }), ' ',
            h('button', { 'class': 'btn small danger', type: 'button', text: 'Remove', onclick: function () { S.fix.editing = 'del' + e.id; renderAdmin(); } })));
      }))));
      evs.forEach(function (e) {
        if (fx.editing === 'del' + e.id) main.appendChild(removeForm(e));
      });
    }
    main.appendChild(addForm());
  }

  function kindSelect(id, val) {
    var s = h('select', { id: id, 'aria-label': 'What happened' }, Core.KINDS.map(function (k) {
      return h('option', { value: k, text: Core.KIND_LABEL[k] });
    }));
    s.value = val;
    return s;
  }
  function editForm(e) {
    var box = msgBox();
    var kind = kindSelect('ed-kind', e.kind);
    var when = h('input', { type: 'datetime-local', id: 'ed-when', value: Core.toLocalInput(e.ts) });
    var why = h('input', { type: 'text', id: 'ed-why', placeholder: 'Reason (for example: forgot to tap)', maxlength: '200', autocomplete: 'off' });
    return h('form', { 'class': 'form inline-form', onsubmit: function (ev) {
      ev.preventDefault();
      var ts = Core.parseLocalInput(when.value);
      if (!ts) { showMsg(box, 'Please enter the date and time.'); return; }
      if (!why.value.trim()) { showMsg(box, 'Please write a short reason.'); return; }
      Store.change(function (db) {
        var x = db.events.filter(function (z) { return z.id === e.id; })[0];
        if (!x) throw new UErr('That entry no longer exists.');
        var u = userById(db, x.uid);
        audit(db, actorName(), 'event_changed', u.login + ' was ' + x.kind + ' ' + Core.dayOf(x.ts) + ' ' + Core.fmtTime24(x.ts) +
          ' -> ' + kind.value + ' ' + Core.dayOf(ts) + ' ' + Core.fmtTime24(ts) + ' | ' + why.value.trim().slice(0, 200));
        x.kind = kind.value; x.ts = ts; x.note = 'Changed by manager: ' + why.value.trim().slice(0, 200);
      }).then(function (r) { S.db = r.db; S.fix.editing = null; S.fix.day = Core.dayOf(ts); S.flash = { kind: 'ok', text: 'Changed.' }; renderAdmin(); })
        .catch(function (er) { showMsg(box, friendly(er)); });
    } }, h('div', { 'class': 'row' }, kind, when), why, box,
      h('div', { 'class': 'row' }, h('button', { 'class': 'btn primary', type: 'submit', text: 'Save change' }),
        h('button', { 'class': 'btn', type: 'button', text: 'Cancel', onclick: function () { S.fix.editing = null; renderAdmin(); } })));
  }
  function removeForm(e) {
    var box = msgBox();
    var why = h('input', { type: 'text', id: 'rm-why', placeholder: 'Reason for removing', maxlength: '200', autocomplete: 'off' });
    return h('form', { 'class': 'form card-in', onsubmit: function (ev) {
      ev.preventDefault();
      if (!why.value.trim()) { showMsg(box, 'Please write a short reason.'); return; }
      Store.change(function (db) {
        var i = db.events.findIndex(function (z) { return z.id === e.id; });
        if (i < 0) throw new UErr('That entry no longer exists.');
        var x = db.events[i], u = userById(db, x.uid);
        audit(db, actorName(), 'event_removed', u.login + ' had ' + x.kind + ' ' + Core.dayOf(x.ts) + ' ' + Core.fmtTime24(x.ts) + ' | ' + why.value.trim().slice(0, 200));
        db.events.splice(i, 1);
      }).then(function (r) { S.db = r.db; S.fix.editing = null; S.flash = { kind: 'ok', text: 'Removed.' }; renderAdmin(); })
        .catch(function (er) { showMsg(box, friendly(er)); });
    } }, h('b', { text: 'Remove "' + Core.KIND_LABEL[e.kind] + ' ' + Core.fmtTime(e.ts) + '"?' }), why, box,
      h('div', { 'class': 'row' }, h('button', { 'class': 'btn danger', type: 'submit', text: 'Yes, remove it' }),
        h('button', { 'class': 'btn', type: 'button', text: 'No, keep it', onclick: function () { S.fix.editing = null; renderAdmin(); } })));
  }
  function addForm() {
    var fx = S.fix, box = msgBox();
    var kind = kindSelect('ad-kind', 'in');
    var def = fx.day === Core.today() ? Core.toLocalInput(nowSec()) : fx.day + 'T09:00';
    var when = h('input', { type: 'datetime-local', id: 'ad-when', value: def });
    var why = h('input', { type: 'text', id: 'ad-why', placeholder: 'Reason (for example: forgot to clock out)', maxlength: '200', autocomplete: 'off' });
    return h('form', { 'class': 'form card-in', onsubmit: function (ev) {
      ev.preventDefault();
      var ts = Core.parseLocalInput(when.value);
      if (!ts) { showMsg(box, 'Please enter the date and time.'); return; }
      if (!why.value.trim()) { showMsg(box, 'Please write a short reason.'); return; }
      Store.change(function (db) {
        var u = userById(db, fx.uid);
        if (!u) throw new UErr('Person not found.');
        db.events.push({ id: db.nextEvent++, uid: u.id, kind: kind.value, ts: ts, src: 'manager', note: 'Added by manager: ' + why.value.trim().slice(0, 200) });
        audit(db, actorName(), 'event_added', u.login + ' ' + kind.value + ' ' + Core.dayOf(ts) + ' ' + Core.fmtTime24(ts) + ' | ' + why.value.trim().slice(0, 200));
      }).then(function (r) { S.db = r.db; S.fix.day = Core.dayOf(ts); S.flash = { kind: 'ok', text: 'Added.' }; renderAdmin(); })
        .catch(function (er) { showMsg(box, friendly(er)); });
    } }, h('h3', { text: 'Add a missing entry' }), h('div', { 'class': 'row' }, kind, when), why, box,
      h('button', { 'class': 'btn primary', type: 'submit', text: 'Add entry' }));
  }

  /* ---- staff */
  function tabStaff(main) {
    var db = S.db;
    main.appendChild(h('h2', { text: 'Staff' }));
    var people = db.users.filter(function (u) { return u.role === 'staff'; })
      .sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1; });
    if (!people.length) main.appendChild(h('p', { 'class': 'mut', text: 'No staff yet. Add the first person below.' }));
    else {
      main.appendChild(h('table', { 'class': 'tbl', id: 'staff-table' }, h('tbody', {}, people.map(function (u) {
        var rows = [h('tr', {}, h('td', {}, h('b', { text: u.name }), h('div', { 'class': 'mut small', text: 'ID: ' + u.login + (u.active ? '' : ' · stopped') })),
          h('td', { 'class': 'r' },
            h('button', { 'class': 'btn small', type: 'button', text: 'New password', onclick: function () { S.resetFor = S.resetFor === u.id ? null : u.id; renderAdmin(); } }), ' ',
            h('button', { 'class': 'btn small' + (u.active ? ' danger' : ''), type: 'button', text: u.active ? 'Stop' : 'Start again', onclick: function () { toggleActive(u); } })))];
        if (S.resetFor === u.id) rows.push(h('tr', {}, h('td', { colspan: '2' }, resetForm(u))));
        return rows;
      }))));
      main.appendChild(h('p', { 'class': 'mut small', text: '"Stop" is for someone who left. They cannot log in any more, but their hours stay in your records.' }));
    }
    main.appendChild(addStaffForm());
    main.appendChild(myPasswordForm());
  }
  function toggleActive(u) {
    Store.change(function (db) {
      var x = userById(db, u.id);
      x.active = !x.active;
      audit(db, actorName(), x.active ? 'user_started' : 'user_stopped', x.login);
    }).then(function (r) { S.db = r.db; renderAdmin(); }).catch(function (e) { S.flash = { kind: 'err', text: friendly(e) }; renderAdmin(); });
  }
  function resetForm(u) {
    var box = msgBox();
    var pw = h('input', { type: 'text', id: 'rp-pw', placeholder: 'New password (at least 4 characters)', autocomplete: 'off', autocapitalize: 'off' });
    return h('form', { 'class': 'form inline-form', onsubmit: function (ev) {
      ev.preventDefault();
      Promise.resolve().then(function () {
        if (pw.value.length < 4) throw new UErr('Password must be at least 4 characters.');
        var salt = newSalt();
        return hashPw(pw.value, salt, PBKDF2_ITER).then(function (hh) {
          return Store.change(function (db) {
            var x = userById(db, u.id);
            x.salt = salt; x.iter = PBKDF2_ITER; x.hash = hh; delete db.fails[x.login.toLowerCase()];
            audit(db, actorName(), 'password_reset', x.login);
          });
        });
      }).then(function (r) { S.db = r.db; S.resetFor = null; S.flash = { kind: 'ok', text: 'New password saved for ' + u.name + '.' }; renderAdmin(); })
        .catch(function (e) { showMsg(box, friendly(e)); });
    } }, pw, box, h('div', { 'class': 'row' }, h('button', { 'class': 'btn primary', type: 'submit', text: 'Save password' }),
      h('button', { 'class': 'btn', type: 'button', text: 'Cancel', onclick: function () { S.resetFor = null; renderAdmin(); } })));
  }
  function addStaffForm() {
    var box = msgBox();
    var login = h('input', { type: 'text', id: 'as-login', placeholder: 'ID (for example: rahul)', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', autocomplete: 'off' });
    var name = h('input', { type: 'text', id: 'as-name', placeholder: 'Name', maxlength: '60', autocomplete: 'off' });
    var pw = h('input', { type: 'text', id: 'as-pw', placeholder: 'Password (at least 4 characters)', autocapitalize: 'off', autocomplete: 'off' });
    return h('form', { 'class': 'form card-in', onsubmit: function (ev) {
      ev.preventDefault();
      Promise.resolve().then(function () {
        var who = checkNewUser(login.value, name.value, pw.value, 'staff');
        var salt = newSalt();
        return hashPw(pw.value, salt, PBKDF2_ITER).then(function (hh) {
          return Store.change(function (db) {
            if (findLogin(db, who.login)) throw new UErr('That ID is already used.');
            db.users.push({ id: db.nextUser++, login: who.login, name: who.name, role: 'staff', salt: salt, iter: PBKDF2_ITER, hash: hh, active: true, created: nowSec() });
            audit(db, actorName(), 'user_added', who.login + ' (' + who.name + ')');
          });
        }).then(function (r) { S.db = r.db; S.flash = { kind: 'ok', text: who.name + ' added. Tell them their ID and password.' }; renderAdmin(); });
      }).catch(function (e) { showMsg(box, friendly(e)); });
    } }, h('h3', { text: 'Add a person' }), login, name, pw, box, h('button', { 'class': 'btn primary', type: 'submit', text: 'Add person' }));
  }
  function myPasswordForm() {
    var box = msgBox();
    var cur = h('input', { type: 'password', id: 'mp-cur', placeholder: 'Your current password', autocomplete: 'off' });
    var n1 = h('input', { type: 'password', id: 'mp-new', placeholder: 'New manager password (at least 8)', autocomplete: 'new-password' });
    var n2 = h('input', { type: 'password', id: 'mp-new2', placeholder: 'New password again', autocomplete: 'new-password' });
    return h('form', { 'class': 'form card-in', onsubmit: function (ev) {
      ev.preventDefault();
      Promise.resolve().then(function () {
        if (n1.value.length < 8) throw new UErr('The new password must be at least 8 characters.');
        if (n1.value !== n2.value) throw new UErr('The two new passwords are not the same.');
        var me = userById(S.db, S.me.uid);
        return hashPw(cur.value, me.salt, me.iter || PBKDF2_ITER).then(function (x) {
          if (x !== me.hash) throw new UErr('Your current password is not right.');
          var salt = newSalt();
          return hashPw(n1.value, salt, PBKDF2_ITER).then(function (hh) {
            return Store.change(function (db) {
              var m = userById(db, me.id);
              m.salt = salt; m.iter = PBKDF2_ITER; m.hash = hh;
              audit(db, actorName(), 'admin_password_changed', m.login);
            });
          });
        });
      }).then(function (r) { S.db = r.db; S.flash = { kind: 'ok', text: 'Your manager password was changed.' }; renderAdmin(); })
        .catch(function (e) { showMsg(box, friendly(e)); });
    } }, h('h3', { text: 'Change my manager password' }), cur, n1, n2, box, h('button', { 'class': 'btn primary', type: 'submit', text: 'Change password' }));
  }

  /* ---- backup */
  function backupText() {
    return JSON.stringify({ app: 'shop-clock-ipad', version: 1, exported: new Date().toISOString(), db: S.db }, null, 1);
  }
  function doBackup(share) {
    var text = backupText();
    var name = 'shop-clock-backup-' + Core.today() + '.json';
    saveFile(text, name, 'application/json', share).then(function (how) {
      if (how === 'cancelled') return;
      return Store.change(function (db) { db.settings.lastBackup = nowSec(); audit(db, actorName(), 'backup', name); }).then(function (r) {
        S.db = r.db;
        S.flash = { kind: 'ok', text: how === 'shared' ? 'Backup ready. Please check that you saved it somewhere safe.' : 'Backup downloaded. On the iPad it is in Files > Downloads. Copy it somewhere safe.' };
        renderAdmin();
      });
    }).catch(function (e) { S.flash = { kind: 'err', text: friendly(e) }; renderAdmin(); });
  }

  function readText(file) {
    if (file.text) return file.text();
    return new Promise(function (res, rej) {
      var r = new FileReader();
      r.onload = function () { res(String(r.result)); };
      r.onerror = function () { rej(r.error); };
      r.readAsText(file);
    });
  }
  function restoreFromFile(file, firstTime, box) {
    if (!firstTime && (!S.me || S.me.role !== 'admin')) { renderLogin(); return; }
    readText(file).then(function (txt) {
      if (!firstTime && (!S.me || S.me.role !== 'admin')) { renderLogin(); return; }
      var obj;
      try { obj = JSON.parse(txt); } catch (e) { throw new UErr('That file could not be read. Is it a Shop Clock backup (.json)?'); }
      var db = Core.checkBackup(obj);
      var people = db.users.filter(function (u) { return u.role === 'staff'; }).length;
      var when = obj.exported ? new Date(obj.exported) : null;
      var s = screen('center');
      var b2 = msgBox();
      s.appendChild(h('div', { 'class': 'card narrow' }, logo(), h('h1', { text: 'Restore this backup?' }),
        h('p', { id: 'rs-summary', text: people + ' staff, ' + db.events.length + ' entries' + (when && !isNaN(when) ? ', saved on ' + Core.fmtDayLong(Core.keyOfDate(when)) : '') + '.' }),
        h('p', { 'class': 'bad', text: firstTime ? 'This iPad or computer will be set up from this file.' : 'This replaces everything on this iPad with the backup.' }),
        b2,
        h('div', { 'class': 'row' },
          h('button', { 'class': 'btn danger', type: 'button', id: 'rs-yes', text: 'Yes, restore it', onclick: function () {
            var d2 = JSON.parse(JSON.stringify(db));
            d2.fails = {}; d2.settings = d2.settings || {};
            audit(d2, 'system', 'restored', 'From a backup file');
            var go = firstTime ? Store.replace(d2, true) : Store.replace(d2, false);
            go.then(function (x) { S.db = x; S.me = null; renderLogin('Backup restored. Log in with your manager ID.'); })
              .catch(function (e) { showMsg(b2, friendly(e)); });
          } }),
          h('button', { 'class': 'btn', type: 'button', text: 'No, go back', onclick: function () {
            if (firstTime) renderSetup(); else renderAdmin(); } }))));
    }).catch(function (e) { if (box) showMsg(box, friendly(e)); else { S.flash = { kind: 'err', text: friendly(e) }; renderAdmin(); } });
  }

  function loadSnaps() {
    Store.keys().then(function (ks) {
      S.snaps = ks.filter(function (k) { return String(k).indexOf('snap-') === 0; }).sort().reverse();
      if (S.tab === 'backup' && S.me) renderAdmin();
    });
  }
  function tabBackup(main) {
    var db = S.db, d = daysSinceBackup(db);
    main.appendChild(h('h2', { text: 'Backup' }));
    main.appendChild(h('p', { text: 'All your records are saved only on this iPad. If this iPad is lost, reset, or its website data is cleared, the records are gone. A backup file is your safety copy. Please download one every week (for example each Friday) and keep it safe.' }));
    main.appendChild(h('p', { id: 'backup-status', 'class': d === null ? 'bad' : (d >= 7 ? 'bad' : 'ok'), text: d === null ? 'No backup downloaded yet.' : 'Last backup: ' + (d === 0 ? 'today' : d + ' day' + (d === 1 ? '' : 's') + ' ago') + '.' }));
    var shareB = canShareFiles();
    main.appendChild(h('div', { 'class': 'toolbar' },
      h('button', { 'class': 'btn primary', type: 'button', id: 'bk-dl', text: shareB ? 'Save or send backup\u2026' : 'Download backup', onclick: function () { doBackup(shareB); } })));
    main.appendChild(h('p', { 'class': 'mut small', text: 'The backup file has names, hours and scrambled passwords. Do not leave it where others can open it.' }));
    main.appendChild(h('div', { 'class': 'note warn' }, h('b', { text: 'Never delete the Shop Clock icon from the Home Screen, ' }),
      'and never use "Clear History and Website Data" in iPad Settings > Safari. Either one can wipe the records on this iPad.'));

    var box = msgBox();
    var file = h('input', { id: 'bk-file', type: 'file', accept: '.json,application/json', 'class': 'hidden' });
    file.addEventListener('change', function () { if (file.files && file.files[0]) restoreFromFile(file.files[0], false, box); });
    main.appendChild(h('h3', { text: 'Restore from a backup file' }));
    main.appendChild(h('p', { 'class': 'mut small', text: 'Use this to put your records back, or to open them on a laptop (open this same web address on the laptop, choose "Restore from a backup file", then download the Excel there). A laptop copy is only a copy: clock-ins still happen on the iPad.' }));
    main.appendChild(h('label', { 'class': 'btn', 'for': 'bk-file', text: 'Choose backup file…' }));
    main.appendChild(file); main.appendChild(box);

    main.appendChild(h('h3', { text: 'Automatic copies on this iPad' }));
    if (S.snaps === null) { loadSnaps(); main.appendChild(h('p', { 'class': 'mut', text: 'Loading…' })); }
    else if (!S.snaps.length) main.appendChild(h('p', { 'class': 'mut', text: 'None yet.' }));
    else {
      main.appendChild(h('p', { 'class': 'mut small', text: 'The app keeps a copy from the start of each of the last 14 days it was used. This protects you from a mistake (like restoring the wrong file). It does not protect you if the iPad is lost.' }));
      main.appendChild(h('table', { 'class': 'tbl' }, h('tbody', {}, S.snaps.map(function (k) {
        var day = String(k).slice(5);
        return h('tr', {}, h('td', { text: 'Start of ' + (Core.parseKey(day) ? Core.fmtDayLong(day) : day) }),
          h('td', { 'class': 'r' }, h('button', { 'class': 'btn small danger', type: 'button', text: 'Go back to this copy', onclick: function () { restoreSnap(k); } })));
      }))));
    }

    main.appendChild(h('h3', { text: 'This iPad' }));
    var tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* ignore */ }
    main.appendChild(h('ul', { 'class': 'plain small' },
      h('li', { text: 'Time now: ' + Core.fmtDayLong(Core.today()) + ', ' + Core.fmtTime(nowSec()) + (tz ? ' (' + tz + ')' : '') }),
      h('li', { text: 'Protected storage: ' + (S.persisted === true ? 'yes' : S.persisted === false ? 'not confirmed (keep your backups up to date)' : 'unknown') }),
      h('li', { text: 'Records: ' + db.events.length + ' entries, ' + db.users.filter(function (u) { return u.role === 'staff'; }).length + ' staff' }),
      h('li', { text: 'App version ' + VERSION })));
  }
  function restoreSnap(key) {
    if (!window.confirm('Go back to the copy from the start of ' + String(key).slice(5) + '? Anything entered since then will be removed.')) return;
    Store.get(key).then(function (snap) {
      if (!snap) throw new UErr('That copy was not found.');
      return Store.get('db').then(function (cur) {
        snap.audit = (cur && cur.audit ? cur.audit : snap.audit).slice();
        audit(snap, actorName(), 'restored_copy', String(key));
        snap.nextEvent = Math.max(snap.nextEvent || 1, cur ? cur.nextEvent || 1 : 1);
        snap.nextUser = Math.max(snap.nextUser || 1, cur ? cur.nextUser || 1 : 1);
        return Store.replace(snap, false);
      });
    }).then(function (db) { S.db = db; S.me = null; renderLogin('Restored. Please log in again.'); })
      .catch(function (e) { S.flash = { kind: 'err', text: friendly(e) }; renderAdmin(); });
  }

  /* ---- log */
  function tabLog(main) {
    main.appendChild(h('h2', { text: 'Log of changes' }));
    var rows = S.db.audit.slice(-200).reverse();
    if (!rows.length) { main.appendChild(h('p', { 'class': 'mut', text: 'Nothing yet.' })); return; }
    main.appendChild(h('table', { 'class': 'tbl small', id: 'log-table' }, h('tbody', {}, rows.map(function (a) {
      return h('tr', {}, h('td', { text: Core.fmtDay(Core.dayOf(a.ts)) + ' ' + Core.fmtTime(a.ts) }), h('td', { text: a.actor }),
        h('td', { text: a.action.replace(/_/g, ' ') }), h('td', { 'class': 'mut', text: a.detail }));
    }))));
  }

  /* ------------------------------------------------------------ quiet logout when nobody is touching it */
  ['pointerdown', 'keydown', 'touchstart'].forEach(function (ev) {
    document.addEventListener(ev, function () { S.lastAct = Date.now(); }, true);
  });
  setInterval(function () {
    if (!S.me || S.busy) return;
    var limit = (S.me.role === 'admin' ? ADMIN_IDLE : STAFF_IDLE) * 1000;
    if (Date.now() - S.lastAct > limit) logout();
  }, 5000);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { if (S.me && !S.busy) logout(); }
    else if (!S.me) { Store.get('db').then(function (db) { if (db) S.db = db; }); }
  });

  /* ------------------------------------------------------------ start */
  function start() {
    if (!window.indexedDB || !window.crypto || !crypto.subtle || typeof TextEncoder === 'undefined') {
      renderFatal('This browser cannot keep data safely. Please open Shop Clock in Safari on the iPad (from its https address).');
      return;
    }
    if (navigator.standalone === false && !S.allowBrowser) { renderInstall(); return; }
    Store.get('db').then(function (db) {
      S.db = db;
      if (navigator.storage && navigator.storage.persist) {
        navigator.storage.persist().then(function (ok) { S.persisted = ok; }, function () { /* ignore */ });
      }
      if (!db) renderSetup(); else renderLogin();
    }).catch(function () {
      renderFatal('This iPad would not let Shop Clock save data. If you are in a Private tab, open Shop Clock normally.');
    });
  }

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').then(function (reg) { if (reg && reg.update) reg.update(); }, function () { /* works without it */ });
    });
  }
  window.ShopClock = { start: start, state: S, VERSION: VERSION };   // for the tests
  start();
})();
