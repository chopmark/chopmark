// Chopmark's review app: the one script (design sections 26.9 and 26.14). Every page works
// without it. It adds: selection without a page load, the keyboard shortcuts and their panel,
// copy buttons, the countdown after a decision, focus handling and the one polite live region.
//
// It holds no data and no secret. It fetches only pages of this origin that the session can
// already see, and moves the server's own, already escaped markup into the page; it builds
// no markup from strings and never rewrites a link. It never reads, keeps or sends the
// passphrase: the decision forms are posted by the browser as they are. It keeps two choices
// in the browser, chopmark.shortcuts and chopmark.autoMove, and nothing else.
//
// One rule holds the swaps together (design section 26.14): the detail pane and the decision
// bar on screen always come from the same server answer and are for the same change. A bar
// is swapped alone only into a pane of the change it was asked for, and every swap is checked
// after it is made; a form whose change is not the pane's is stopped before it is sent.
'use strict';
(function () {
  var doc = document;
  var root = doc.documentElement;
  root.classList.add('js');

  // ---- preferences -------------------------------------------------------------------
  function pref(name, fallback) {
    try {
      var v = window.localStorage.getItem(name);
      return v === null ? fallback : v === 'on';
    } catch (e) {
      return fallback;
    }
  }
  function setPref(name, on) {
    try {
      window.localStorage.setItem(name, on ? 'on' : 'off');
    } catch (e) {
      /* the choice is kept for this page only */
    }
  }
  var keysOn = pref('chopmark.shortcuts', true);
  var autoMove = pref('chopmark.autoMove', true);
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
  // A width where the list and a change are pages of their own: a phone's, and up to where the
  // three panes fit (ruling R36 of the owner's decisions; the stylesheet's 1219px rule).
  function narrow() {
    return !!(window.matchMedia && window.matchMedia('(max-width: 1219px)').matches);
  }

  // ---- the live region ---------------------------------------------------------------
  function say(text) {
    var sr = doc.getElementById('sr');
    if (!sr || !text) return;
    sr.textContent = '';
    window.setTimeout(function () {
      sr.textContent = text;
    }, 60);
  }

  // ---- things only the script makes work ----------------------------------------------
  function keyHints() {
    root.classList.toggle('no-keys', !keysOn);
    doc.querySelectorAll('[data-keys]').forEach(function (el) {
      var keys = el.getAttribute('data-keys');
      var single = /^[A-Z?]$/.test(keys);
      if (keysOn || !single) el.setAttribute('aria-keyshortcuts', keys);
      else el.removeAttribute('aria-keyshortcuts');
    });
  }

  function enhance(scope) {
    scope.querySelectorAll('[data-copy][hidden],#listFoot[hidden],.r-more[hidden],[data-act=automove][hidden]').forEach(function (el) {
      if (el.matches('.r-more')) return;
      el.hidden = false;
    });
    var text = scope.querySelector('.r-text');
    var more = scope.querySelector('.r-more');
    if (text && more) {
      text.classList.add('clamp');
      if (text.scrollHeight > text.clientHeight + 2) more.hidden = false;
      else text.classList.remove('clamp');
    }
    scope.querySelectorAll('.kp-sw[data-act=keys],.decide [data-act=automove],.kp-sw[data-act=automove]').forEach(function (b) {
      var on = b.getAttribute('data-act') === 'keys' ? keysOn : autoMove;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    var list = doc.getElementById('kpList');
    if (list) list.classList.toggle('off', !keysOn);
    // The keycap of Ctrl or Cmd + Enter, as this computer names it (the server cannot know).
    if (mac) {
      scope.querySelectorAll('kbd.mod').forEach(function (k) {
        k.textContent = '⌘↵';
      });
    }
    upgradeList();
    keyHints();
    tableEdges(scope);
    waits(scope);
  }

  // ---- the list: one tab stop, arrows move, focus follows ------------------------------
  function items() {
    var list = doc.getElementById('list');
    return list ? Array.prototype.slice.call(list.querySelectorAll('a.item')) : [];
  }
  function upgradeList() {
    var list = doc.getElementById('list');
    if (!list) return;
    var all = items();
    if (!all.length) return;
    list.setAttribute('role', 'listbox');
    // The selected item is the one whose change the detail pane shows. The pane is the
    // server's own, so this holds after every swap, the bar's alone included; the server's
    // aria-current mark is read only when the pane names no change.
    var shown = shownId();
    var chosen = null;
    all.forEach(function (a) {
      if (shown ? a.getAttribute('data-id') === shown : a.getAttribute('aria-current') === 'true') chosen = a;
    });
    all.forEach(function (a) {
      a.setAttribute('role', 'option');
      var on = a === chosen;
      a.setAttribute('aria-selected', on ? 'true' : 'false');
      a.removeAttribute('aria-current');
      a.tabIndex = on || (!chosen && a === all[0]) ? 0 : -1;
    });
  }
  function selectedItem() {
    var list = doc.getElementById('list');
    return list && list.querySelector('a.item[aria-selected=true]');
  }

  // ---- requests: each one tagged, with a time limit ------------------------------------
  // A navigation the person started gives up after LIMIT and then loads the page itself; a
  // background request gives up after BACKGROUND_LIMIT and does nothing.
  var LIMIT = 10000;
  var BACKGROUND_LIMIT = 8000;
  // seq counts the navigations; nav is the one in flight, which a newer one cancels.
  var seq = 0;
  var nav = null;
  // Once a decision form is being sent, nothing swaps the page: the browser is posting it.
  var submitting = false;
  // The background requests in flight, cancelled when a navigation starts.
  var background = [];
  // The address of the page on screen, without its hash.
  var lastPage = null;

  function shownId() {
    var pane = doc.getElementById('detail');
    return pane ? pane.getAttribute('data-id') : null;
  }
  function pageKey() {
    return location.pathname + location.search;
  }
  // The page's anti-forgery token, read from its attribute: an answer is taken in only when it
  // carries the same one, which no other program on this port can know (design section 26.14).
  function tokenOf(d) {
    var input = d.querySelector('input[name=csrf]');
    return input ? input.getAttribute('value') : null;
  }
  function sameSession(next) {
    var mine = tokenOf(doc);
    return !!mine && tokenOf(next) === mine;
  }
  // One GET of this origin, as the session, that a controller can cancel and a timer ends.
  function get(href, accept, ctrl, limit) {
    var url = new URL(href, location.href);
    if (url.origin !== location.origin) return Promise.reject(new Error('origin'));
    var timer = window.setTimeout(function () {
      ctrl.abort();
    }, limit);
    var done = function (x) {
      window.clearTimeout(timer);
      return x;
    };
    return fetch(url.href, { credentials: 'same-origin', headers: { Accept: accept }, signal: ctrl.signal }).then(done, function (e) {
      done();
      throw e;
    });
  }
  function htmlOf(r) {
    if (!r.ok || r.redirected || (r.headers.get('Content-Type') || '').indexOf('text/html') !== 0) throw new Error('page');
    return r.text().then(function (text) {
      return new DOMParser().parseFromString(text, 'text/html');
    });
  }

  // ---- moving without a page load ------------------------------------------------------
  // how: {push: bool, focus: 'item' | 'title' | null, mode: bool, back, prefix, toasts}
  function load(href, how) {
    how = how || {};
    var url = new URL(href, location.href);
    if (submitting) return;
    if (url.origin !== location.origin) {
      location.href = url.href;
      return;
    }
    // A newer navigation cancels an older one, and every background request.
    if (nav) nav.ctrl.abort();
    background.forEach(function (c) {
      c.abort();
    });
    background = [];
    seq += 1;
    var mine = { seq: seq, ctrl: new AbortController(), asked: shownId() };
    nav = mine;
    // A change that is slow to arrive shows its shape, then a line that says so; a fast one
    // shows nothing in between (design section 26.12).
    var slowShape = how.mode
      ? null
      : window.setTimeout(function () {
          if (nav === mine) showSkeleton();
        }, 400);
    get(url.href, 'text/html', mine.ctrl, LIMIT)
      .then(htmlOf)
      .then(function (next) {
        if (nav !== mine) return;
        window.clearTimeout(slowShape);
        if (!next.querySelector('.app') || !sameSession(next)) throw new Error('page');
        nav = null;
        swap(next, url, how, mine.asked);
      })
      .catch(function () {
        // Cancelled by a newer navigation: that one goes on. Otherwise a load the person
        // started ends in the page itself.
        if (nav !== mine) return;
        window.clearTimeout(slowShape);
        nav = null;
        location.href = url.href;
      });
  }

  function swap(next, url, how, asked) {
    stopCountdown();
    var shown = shownId();
    var nextPane = next.getElementById('detail');
    var nextId = nextPane ? nextPane.getAttribute('data-id') : null;
    // The bar alone only when the request was made for the change on screen and the answer
    // is that same change's page; anything else swaps the whole app (design section 26.14).
    var barOnly = how.mode && asked && asked === shown && nextId === shown && doc.getElementById('decide') && next.getElementById('decide');
    if (how.push) history.pushState(null, '', url.href);
    else history.replaceState(null, '', url.href);
    lastPage = pageKey();
    if (barOnly) {
      // The bar alone: the same change in another mode.
      var bar = doc.adoptNode(next.getElementById('decide'));
      doc.getElementById('decide').replaceWith(bar);
      if (!holds()) return;
      enhance(bar);
      var field = bar.querySelector('[autofocus]');
      if (field) field.focus();
      else {
        var back = bar.querySelector('[data-act=' + (how.back || 'approve') + ']');
        if (back) back.focus();
      }
      return;
    }
    var list = doc.getElementById('list');
    var scroll = list ? list.scrollTop : 0;
    swapApp(next);
    if (!holds()) return;
    var newList = doc.getElementById('list');
    if (newList && list) newList.scrollTop = scroll;
    var main = doc.getElementById('main');
    var words = main && main.getAttribute('data-say');
    if (how.focus === 'item' && narrow() && doc.body.classList.contains('detail-open')) {
      // On a phone the list is not on screen beside a change: focus goes to its title
      // (SPEC-NOTES section 5).
      var pt = doc.getElementById('dTitle');
      if (pt) pt.focus();
    } else if (how.focus === 'item') {
      // A page with no list (Database, Agent) puts focus on its place in the sidebar.
      var it = selectedItem() || doc.querySelector('.side .nav-item[aria-current=page]');
      if (it) it.focus();
    } else if (how.focus === 'title') {
      var t = doc.getElementById('dTitle');
      if (t) t.focus();
    }
    var sel = selectedItem();
    if (sel && newList) sel.scrollIntoView({ block: 'nearest' });
    // A page with nothing of its own to say (History, Database, Agent) says where it is
    // (accessibility review, at risk 11).
    if (!words && how.nav) words = pageWords();
    if (how.toasts) showToasts(how.toasts);
    var counting = startCountdown();
    if (words) say((how.prefix || '') + words + (counting ? COUNTING : ''));
    watchUnknown();
  }
  // What the live region adds when the next change will open by itself (SPEC-NOTES section 6).
  var COUNTING = ' Next change in 5 seconds. Press Escape to stay.';
  // "History, 3 decisions.": the page's heading and the line beside it.
  function pageWords() {
    var h = doc.getElementById('listH') || doc.getElementById('pageH');
    if (!h) return '';
    var sub = h.parentNode.querySelector('.sub');
    return h.textContent + (sub && sub.textContent ? ', ' + sub.textContent : '') + '.';
  }

  // The whole app from another answer: the sidebar, the list, the pane and its bar.
  function swapApp(next) {
    var app = doc.adoptNode(next.querySelector('.app'));
    doc.querySelector('.app').replaceWith(app);
    doc.body.className = next.body.className;
    doc.title = next.title;
    var panel = next.getElementById('kbdPanel');
    if (panel) doc.getElementById('kbdPanel').replaceWith(doc.adoptNode(panel));
    enhance(doc);
  }

  // The rule, checked after every swap: the bar and each of its forms name the change the
  // pane shows. If they do not, the current address is loaded whole.
  function holds() {
    var id = shownId();
    var ok = true;
    doc.querySelectorAll('#decide,#decide form').forEach(function (el) {
      if (el.getAttribute('data-id') !== id) ok = false;
    });
    if (!ok) {
      submitting = true;
      location.reload();
    }
    return ok;
  }

  // ---- toasts (design section 26.14) --------------------------------------------------------
  // They sit low in the list pane, right after the list in the DOM, so a toast's action is one
  // Tab after the selected item. A toast stays 10 s, and never ends while it, or its action, is
  // pointed at or has focus. On a phone, where a change hides the list, they follow the change's
  // title instead.
  function armToast(t) {
    var close = t.querySelector('[data-act=toast-close]');
    if (close) close.hidden = false;
    var left = 10;
    var tick = function () {
      if (!t.isConnected || t.hidden) return;
      if (!t.matches(':hover') && !t.contains(doc.activeElement)) left -= 1;
      if (left <= 0) {
        t.hidden = true;
        return;
      }
      window.setTimeout(tick, 1000);
    };
    window.setTimeout(tick, 1000);
  }
  function placeToasts() {
    var box = doc.getElementById('toasts');
    var title = doc.getElementById('dTitle');
    if (box && title && narrow() && doc.body.classList.contains('detail-open') && box.previousElementSibling !== title) title.after(box);
  }
  // Toasts kept for after a move: taken into this page's own place for them.
  function showToasts(list) {
    var box = doc.getElementById('toasts');
    list.forEach(function (t) {
      if (box && t.parentNode !== box) box.appendChild(t);
      t.hidden = false;
      t.removeAttribute('data-after-move');
      armToast(t);
    });
    placeToasts();
  }
  // While the skeleton shows, the previous change's bar is inert and its fields and buttons
  // are off, so nothing can be decided under a pane that shows no change (design 26.14, B5).
  function showSkeleton() {
    var tpl = doc.getElementById('skeleton');
    var scroll = doc.getElementById('dscroll');
    if (!tpl || !scroll) return;
    scroll.replaceChildren(doc.importNode(tpl.content, true));
    var bar = doc.getElementById('decide');
    if (bar) {
      bar.inert = true;
      bar.querySelectorAll('input:not([type=hidden]),textarea,button').forEach(function (x) {
        x.disabled = true;
      });
    }
    window.setTimeout(function () {
      var slow = scroll.querySelector('.slow');
      if (slow) slow.hidden = false;
    }, 1100);
  }

  // ---- clicks --------------------------------------------------------------------------
  doc.addEventListener('click', function (e) {
    var open = doc.getElementById('kbdPanel');
    if (open && !open.hidden && !open.contains(e.target)) {
      e.preventDefault();
      closePanel();
      return;
    }
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var t = e.target.closest('a,button');
    if (!t) return;
    var act = t.getAttribute('data-act');
    if (t.hasAttribute('data-copy')) {
      e.preventDefault();
      copy(t);
      return;
    }
    if (t.matches('a.item')) {
      e.preventDefault();
      load(t.href, { push: true, focus: 'item' });
      return;
    }
    // The bar's modes: Approve, Reject, and the three actions that close a change Chopmark cannot
    // decide (ruling R1 of the owner's decisions); Cancel goes back to the button it came from.
    if (act === 'approve' || act === 'reject' || act === 'cancel' || (act && act.indexOf('close-') === 0)) {
      e.preventDefault();
      var from = /[?&]decide=([a-z-]+)/.exec(location.search);
      var back = !from || from[1] === 'approve' ? 'approve' : from[1] === 'reject' ? 'reject' : 'close-' + from[1];
      load(t.href, { mode: true, back: act === 'cancel' ? back : null });
      return;
    }
    if (act === 'only') {
      // "Changed columns only": the switch, or the line's "Show all". The class hides the
      // quiet columns; the address bar takes the server's address for the new state.
      e.preventDefault();
      var sw = doc.querySelector('.toggle[data-act=only]');
      var tw = doc.querySelector('.tw');
      if (!sw || !tw) return;
      var on = t.hasAttribute('data-to') ? false : sw.getAttribute('aria-pressed') !== 'true';
      tw.classList.toggle('only', on);
      sw.setAttribute('aria-pressed', on ? 'true' : 'false');
      var line = doc.getElementById('colsLine');
      if (line) line.hidden = !on;
      var to = sw.getAttribute(on ? 'data-on' : 'data-off');
      if (to) history.replaceState(null, '', new URL(to, location.href).href);
      lastPage = pageKey();
      say(on ? 'Changed columns only.' : 'All columns.');
      if (t !== sw) sw.focus();
      tableEdges(doc);
      return;
    }
    if (act === 'show') {
      var target = doc.getElementById(t.getAttribute('href').slice(1));
      if (target) {
        e.preventDefault();
        target.scrollIntoView({ block: 'center', inline: 'center' });
        target.focus({ preventScroll: true });
      }
      return;
    }
    if (act === 'more') {
      var text = doc.querySelector('.r-text');
      if (text) text.classList.remove('clamp');
      t.hidden = true;
      return;
    }
    if (act === 'toast-close') {
      var toast = t.closest('.toast');
      if (toast) toast.hidden = true;
      var sel0 = selectedItem();
      if (sel0) sel0.focus();
      return;
    }
    if (act === 'try-now') {
      e.preventDefault();
      checkHealth(true);
      return;
    }
    if (act === 'off' || act === 'refused') {
      // The greyed Approve while deciding is off says why: the bar's own sentence.
      offSay(t);
      return;
    }
    if (act === 'kbd') {
      openPanel();
      return;
    }
    if (act === 'kbd-close') {
      closePanel();
      return;
    }
    if (act === 'keys') {
      keysOn = !keysOn;
      setPref('chopmark.shortcuts', keysOn);
      enhance(doc);
      say(keysOn ? 'Single-key shortcuts on.' : 'Single-key shortcuts off.');
      return;
    }
    if (act === 'automove') {
      autoMove = !autoMove;
      setPref('chopmark.autoMove', autoMove);
      enhance(doc);
      if (!autoMove) stopCountdown('Move on automatically: off.');
      else say('Move on automatically: on.');
      return;
    }
    if (act === 'stay') {
      stopCountdown('Staying on this change.');
      var nx = doc.querySelector('.decide [data-act=next]');
      if (nx) nx.focus();
      return;
    }
    if (act === 'next' || act === 'prev' || act === 'j' || act === 'k') {
      e.preventDefault();
      load(t.href, { push: true, focus: act === 'next' ? 'item' : 'title', prefix: act === 'next' ? 'Moved to the next change: ' : '' });
      return;
    }
    if (t.matches('.pg[href],.seg a,.nav-item[href],.back,[data-act=done]') && t.href) {
      e.preventDefault();
      load(t.href, { push: true, focus: t.matches('.pg') ? null : 'item', nav: t.matches('.nav-item,.seg a') });
    }
  });

  // Back and Forward load the page of the entry, also while a load is in flight (the newer
  // one cancels it). A change of the hash alone (an in-page link) loads nothing.
  window.addEventListener('popstate', function () {
    if (pageKey() === lastPage) return;
    load(location.href, { push: false, focus: narrow() && /\/changes\//.test(location.pathname) ? 'title' : 'item' });
  });

  // ---- copy ------------------------------------------------------------------------------
  // The server writes what Copy puts on the clipboard with text tokens for what cannot be
  // seen; a second guard writes any control, hidden or direction-changing character that is
  // left as its token too, line breaks aside (design section 26.14, B3).
  function plain(text) {
    return text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]/gu, function (c) {
      return '<U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') + '>';
    });
  }
  function copy(button) {
    var text = plain(button.getAttribute('data-copy'));
    var label = button.getAttribute('data-copy-label') || 'Text';
    var done = function () {
      say(label + ' copied.');
      // The button answers in place for 1.6 s: the check icon, or "Copied" (craft S11).
      button.classList.add('copied');
      window.clearTimeout(button.copiedTimer);
      button.copiedTimer = window.setTimeout(function () {
        button.classList.remove('copied');
      }, 1600);
      if (label === 'Message for the agent') {
        var info = doc.getElementById('decInfo');
        var dismiss = doc.querySelector('.decide form.dismiss');
        if (info) info.textContent = 'Message copied. Paste it into your agent’s chat' + (dismiss ? ', then dismiss it from the Inbox. History keeps it.' : '.');
      }
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, function () {
        say('Could not copy. Select the text and copy it yourself.');
      });
    } else {
      say('Could not copy. Select the text and copy it yourself.');
    }
  }

  // ---- the decision forms --------------------------------------------------------------
  // The guard that cannot be skipped: a decision or dismiss form whose change is not the one
  // the pane shows is stopped, and the page is loaded again. Ids are read from attributes only.
  doc.addEventListener(
    'submit',
    function (e) {
      var form = e.target;
      if (!form.matches || !form.matches('form.decide,form.dismiss')) return;
      var shown = shownId();
      if (!shown || form.getAttribute('data-id') !== shown || submitting) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!submitting) {
          say('That form was not for the change on screen. Nothing was sent. The page is loading again.');
          submitting = true;
          location.reload();
        }
        return;
      }
      // From here the browser posts the form: nothing else may swap the page.
      submitting = true;
      if (nav) nav.ctrl.abort();
      nav = null;
      background.forEach(function (c) {
        c.abort();
      });
      background = [];
      var button = form.querySelector('button[type=submit]');
      var writing = form.getAttribute('data-writing');
      if (button && writing) {
        // The browser has built the request already; the button only says what happens now.
        window.setTimeout(function () {
          button.textContent = writing;
          button.disabled = true;
          var info = form.querySelector('.decide-info');
          var line = form.getAttribute('data-writing-info');
          if (info && line) {
            var label = info.querySelector('label');
            if (label) label.textContent = line;
          }
          say(form.getAttribute('data-say-writing'));
        }, 0);
      }
    },
    true
  );

  // ---- waits: "Too many tries. Wait 30 s." counts down -----------------------------------
  function waits(scope) {
    scope.querySelectorAll('[data-wait]').forEach(function (el) {
      if (el.getAttribute('data-counting')) return;
      el.setAttribute('data-counting', '1');
      var left = parseInt(el.getAttribute('data-wait'), 10) || 0;
      var tick = function () {
        if (!el.isConnected) return;
        if (left <= 0) {
          var form = el.closest('form');
          if (form) {
            form.querySelectorAll('input[type=password],button[type=submit]').forEach(function (x) {
              x.disabled = false;
              x.removeAttribute('aria-invalid');
            });
            var box = form.querySelector('.u-field,.pass');
            if (box) box.classList.remove('off', 'err');
            el.textContent = 'You can try the passphrase again.';
            say('You can try the passphrase again.');
            // Focus moves to the field only if it is still on the wait itself (B, N1).
            var field = form.querySelector('input[type=password]');
            var at = doc.activeElement;
            if (field && (!at || at === doc.body || at === el)) field.focus();
          }
          return;
        }
        // "Wait 9 min 47 s.", by the second, as the server and the live region say it (craft
        // S4; accessibility review, at risk 11).
        el.textContent = 'Too many tries. Wait ' + (left < 60 ? left + ' s' : Math.floor(left / 60) + ' min' + (left % 60 ? ' ' + (left % 60) + ' s' : '')) + '.';
        left -= 1;
        window.setTimeout(tick, 1000);
      };
      tick();
      el.focus();
    });
  }

  // ---- the countdown after a decision -----------------------------------------------------
  // Five seconds, then the next change (design sections 26.7 and 26.14). It is said once with
  // the outcome ("... Next change in 5 seconds. Press Escape to stay."), and its pause once. It
  // waits while the pointer is in the change, while focus is anywhere but where the countdown
  // put it (the list), and while the shortcuts panel is open: the first Tab towards the bar's
  // "Move on automatically" switch already holds it, so the switch is reached before it ends.
  var countdown = null;
  function holdCountdown() {
    if (countdown) countdown.sync();
  }
  function startCountdown() {
    var bar = doc.querySelector('.decide[data-fresh=true]');
    if (!bar) return false;
    bar.removeAttribute('data-fresh');
    var next = bar.querySelector('[data-act=next]');
    var info = doc.getElementById('decInfo');
    var stay = bar.querySelector('[data-act=stay]');
    // Focus goes to the selected item of the list (outside the change, so it does not hold
    // the countdown), or on a phone to the change's title; Stay here or Esc puts it on Next
    // change.
    var sel = selectedItem();
    var title = doc.getElementById('dTitle');
    if (narrow() && title) title.focus({ preventScroll: true });
    else if (sel) sel.focus({ preventScroll: true });
    else if (next) next.focus();
    if (!next || !autoMove || !info) return false;
    var head = info.querySelector('b') ? info.querySelector('b').textContent : '';
    var left = 5;
    var paused = false;
    var pointerIn = false;
    var told = false;
    var placed = doc.activeElement;
    var cd = bar.querySelector('.cd');
    if (cd && !reduced) cd.hidden = false;
    if (stay) stay.hidden = false;
    var pane = doc.getElementById('detail');
    var show = function () {
      info.textContent = head + ' Next change in ' + left + ' s' + (paused ? ', paused while you are here' : '');
    };
    var sync = function () {
      if (!countdown || countdown.sync !== sync) return;
      var at = doc.activeElement;
      var panel = doc.getElementById('kbdPanel');
      var focusHolds = !!at && at !== doc.body && at !== placed && !(at.matches && at.matches('#list a.item'));
      var hold = pointerIn || focusHolds || (!!panel && !panel.hidden);
      if (hold === paused) return;
      paused = hold;
      bar.classList.toggle('paused', paused);
      show();
      if (paused && !told) {
        told = true;
        say('Paused. The next change waits while you are here.');
      }
    };
    var onIn = function () {
      pointerIn = true;
      sync();
    };
    var onOut = function () {
      pointerIn = false;
      sync();
    };
    var onFocus = function () {
      window.setTimeout(sync, 0);
    };
    pane.addEventListener('pointerenter', onIn);
    pane.addEventListener('pointerleave', onOut);
    doc.addEventListener('focusin', onFocus);
    doc.addEventListener('focusout', onFocus);
    var detach = function () {
      pane.removeEventListener('pointerenter', onIn);
      pane.removeEventListener('pointerleave', onOut);
      doc.removeEventListener('focusin', onFocus);
      doc.removeEventListener('focusout', onFocus);
    };
    countdown = {
      timer: null,
      sync: sync,
      detach: detach,
      stop: function () {
        window.clearTimeout(this.timer);
        detach();
        bar.classList.remove('paused');
        if (cd) cd.hidden = true;
        if (stay) stay.hidden = true;
        if (info.isConnected) info.textContent = head + ' The receipt stays in History.';
      },
    };
    if (pane.matches(':hover')) pointerIn = true;
    var tick = function () {
      if (!paused) {
        if (left <= 0) {
          countdown.detach();
          countdown = null;
          if (cd) cd.hidden = true;
          load(next.href, { push: true, focus: 'item', prefix: 'Moved to the next change: ' });
          return;
        }
        show();
        left -= 1;
      }
      countdown.timer = window.setTimeout(tick, 1000);
    };
    tick();
    // The first look at what holds it comes after the outcome is said, so the two are said
    // one after the other.
    window.setTimeout(sync, 100);
    return true;
  }
  function stopCountdown(words) {
    if (!countdown) return;
    countdown.stop();
    countdown = null;
    if (words) say(words);
  }

  // ---- the shortcuts panel ------------------------------------------------------------------
  // The stylesheet places it above the list's footer (or in the middle of a phone's screen);
  // while it is open the page behind it is inert, and Esc or Close returns focus to where the
  // person was (accessibility review, F1 and at risk 5).
  var opener = null;
  function openPanel() {
    var panel = doc.getElementById('kbdPanel');
    if (!panel) return;
    opener = doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : doc.querySelector('[data-act=kbd]');
    panel.hidden = false;
    var app = doc.querySelector('.app');
    if (app) app.inert = true;
    holdCountdown();
    var first = panel.querySelector('.kp-sw') || panel.querySelector('button');
    if (first) first.focus();
  }
  function closePanel() {
    var panel = doc.getElementById('kbdPanel');
    if (!panel || panel.hidden) return false;
    panel.hidden = true;
    var app = doc.querySelector('.app');
    if (app) app.inert = false;
    if (opener && opener.isConnected) opener.focus();
    else {
      var foot = doc.querySelector('[data-act=kbd]');
      if (foot) foot.focus();
    }
    holdCountdown();
    return true;
  }

  // ---- the keyboard -------------------------------------------------------------------------
  function typing(el) {
    return el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  }
  function step(delta) {
    var all = items();
    if (!all.length) return;
    var sel = selectedItem();
    var i = sel ? all.indexOf(sel) : -1;
    var to = all[Math.max(0, Math.min(all.length - 1, i + delta))];
    if (!to || to === sel) return;
    var inList = doc.activeElement && doc.activeElement.closest && doc.activeElement.closest('#list');
    load(to.href, { push: false, focus: inList ? 'item' : 'title' });
  }
  doc.addEventListener('keydown', function (e) {
    var panel = doc.getElementById('kbdPanel');
    if (panel && !panel.hidden) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closePanel();
      } else if (e.key === 'Tab') {
        var f = panel.querySelectorAll('button');
        var first = f[0];
        var last = f[f.length - 1];
        if (e.shiftKey && doc.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && doc.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
      return;
    }
    var el = doc.activeElement;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && el && el.id === 'message') {
      var form = el.closest('form');
      if (form && form.requestSubmit) {
        e.preventDefault();
        form.requestSubmit();
      }
      return;
    }
    if (e.key === 'Escape') {
      if (countdown) {
        e.preventDefault();
        stopCountdown('Staying on this change.');
        var nx = doc.querySelector('.decide [data-act=next]');
        if (nx) nx.focus();
        return;
      }
      var cancel = doc.querySelector('.decide-wrap .dk-cancel,.decide-wrap [data-act=cancel]');
      if (cancel) {
        e.preventDefault();
        cancel.click();
        return;
      }
      if (doc.body.classList.contains('detail-open') && window.matchMedia('(max-width: 1219px)').matches) {
        var back = doc.querySelector('.dh .back');
        if (back) {
          e.preventDefault();
          back.click();
        }
      }
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var inList = el && el.closest && el.closest('#list');
    if (inList && el.matches('a.item')) {
      var all = items();
      var i = all.indexOf(el);
      var to = null;
      if (e.key === 'ArrowDown') to = all[Math.min(all.length - 1, i + 1)];
      else if (e.key === 'ArrowUp') to = all[Math.max(0, i - 1)];
      else if (e.key === 'Home') to = all[0];
      else if (e.key === 'End') to = all[all.length - 1];
      else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (el.getAttribute('aria-selected') === 'true') {
          var title = doc.getElementById('dTitle');
          if (title) title.focus();
        } else load(el.href, { push: true, focus: 'title' });
        return;
      }
      if (to) {
        e.preventDefault();
        if (to !== el) load(to.href, { push: false, focus: 'item' });
        return;
      }
    }
    if (!keysOn || typing(el)) return;
    var key = e.key;
    if (key === 'j' || key === 'J') {
      var nextBtn = doc.querySelector('.decide [data-act=next]');
      e.preventDefault();
      if (nextBtn) load(nextBtn.href, { push: true, focus: 'item' });
      else step(1);
    } else if (key === 'k' || key === 'K') {
      e.preventDefault();
      step(-1);
    } else if ((key === 'a' || key === 'A') && doc.querySelector('.decide [aria-disabled=true]')) {
      // Ruling R2 of the owner's decisions: while deciding is off only Approve is greyed; R still
      // opens the rejection.
      e.preventDefault();
      offSay(doc.querySelector('.decide [aria-disabled=true]'));
    } else if (key === 'a' || key === 'A') {
      var a = doc.querySelector('.decide [data-act=approve]');
      if (a) {
        e.preventDefault();
        a.click();
      }
    } else if (key === 'r' || key === 'R') {
      var r = doc.querySelector('.decide [data-act=reject]');
      if (r) {
        e.preventDefault();
        r.click();
      }
    } else if (key === '?') {
      e.preventDefault();
      openPanel();
    }
  });

  // ---- a wide table says there is more to the right ------------------------------------------
  function tableEdges(scope) {
    scope.querySelectorAll('.twrap').forEach(function (wrap) {
      var tw = wrap.querySelector('.tw');
      if (!tw) return;
      var update = function () {
        wrap.classList.toggle('more', tw.scrollWidth - tw.clientWidth - tw.scrollLeft > 2);
        wrap.classList.toggle('scrolled', tw.scrollLeft > 0);
      };
      tw.addEventListener('scroll', update, { passive: true });
      update();
    });
  }

  // ---- background work -------------------------------------------------------------------------
  // The live Inbox, the health of the database and an outcome being settled. Background work
  // never navigates the tab, never runs while a navigation is in flight, never replaces the
  // pane or the bar while a field in them has focus or text, takes in only an answer that
  // carries this page's own anti-forgery token, and on any failure does nothing but back off
  // (design section 26.14).
  function idle() {
    return !nav && !submitting && !doc.hidden;
  }
  // Whether a field of the pane or its bar has focus or text; read from the state the browser
  // gives the field (`:valid` for a required one, `:placeholder-shown` for the message box),
  // never from its value.
  function fieldsBusy() {
    var at = doc.activeElement;
    if (at && at.closest && at.closest('#detail') && typing(at)) return true;
    var busy = false;
    doc.querySelectorAll('#detail input:not([type=hidden]),#detail textarea').forEach(function (f) {
      if (f.disabled) return;
      if (f.matches('[required]') ? f.matches(':valid') : !f.matches(':placeholder-shown')) busy = true;
    });
    return busy;
  }
  // A GET in the background, tagged with the navigation, the address and the change on screen
  // when it was asked: its answer is used only if none of them changed since.
  function ask(href, accept) {
    if (!idle()) return Promise.reject(new Error('busy'));
    var tag = { seq: seq, page: location.href, id: shownId() };
    var ctrl = new AbortController();
    background.push(ctrl);
    var forget = function () {
      background = background.filter(function (c) {
        return c !== ctrl;
      });
    };
    return get(href, accept, ctrl, BACKGROUND_LIMIT)
      .then(function (r) {
        if (accept === 'text/html') {
          return htmlOf(r).then(function (next) {
            if (!sameSession(next)) throw new Error('foreign');
            return next;
          });
        }
        if (!r.ok || r.redirected || (r.headers.get('Content-Type') || '').indexOf('application/json') !== 0) throw new Error('health');
        return r.json();
      })
      .then(function (answer) {
        forget();
        if (tag.seq !== seq || tag.page !== location.href || tag.id !== shownId() || !idle()) throw new Error('stale');
        return answer;
      }, function (e) {
        forget();
        throw e;
      });
  }
  // The detail pane, with its bar, from a background answer: only when it shows the same
  // change and no field in the pane is in use.
  function swapPane(next) {
    var cur = doc.getElementById('detail');
    var fresh = next.getElementById('detail');
    if (!cur || !fresh || fresh.getAttribute('data-id') !== cur.getAttribute('data-id') || fieldsBusy()) return false;
    stopCountdown();
    var adopted = doc.adoptNode(fresh);
    cur.replaceWith(adopted);
    if (!holds()) return false;
    enhance(adopted);
    return true;
  }

  // ---- the live Inbox ---------------------------------------------------------------------------
  // Every 5 s while the tab is visible, the list alone is fetched (`?pane=list`, no change is
  // read) and swapped in place: selection, scroll and focus stay, and nothing under the
  // reader is replaced. A change the reader looks at that was decided elsewhere is shown with
  // its outcome. Errors back off to a minute (design section 26.12).
  function inboxRoot() {
    var a = doc.querySelector('.side .nav-item[href]');
    return a ? a.href : null;
  }
  var listDelay = 5000;
  var known = null;
  function waitingIds(scope) {
    var out = {};
    scope.querySelectorAll('#list a.item').forEach(function (a) {
      out[a.getAttribute('data-id')] = !a.querySelector('.i-l3 .chip:not(.warn)') || !!a.closest('[aria-label^="Waiting"],[aria-label^="Last hour"],[aria-label^="Earlier"],[aria-label^="Yesterday"],[aria-label^="Older"]');
    });
    return out;
  }
  function pollList() {
    var list = doc.getElementById('list');
    var inbox = inboxRoot();
    if (!list || list.getAttribute('data-list') !== 'inbox' || !inbox || !idle()) {
      window.setTimeout(pollList, listDelay);
      return;
    }
    ask(inbox + '?pane=list', 'text/html')
      .then(function (next) {
        var fresh = next.getElementById('list');
        if (!fresh) throw new Error('list');
        listDelay = 5000;
        var now = waitingIds(next);
        if (!known) known = waitingIds(doc);
        var added = Object.keys(now).filter(function (id) {
          return !(id in known);
        }).length;
        var focusedId = doc.activeElement && doc.activeElement.matches && doc.activeElement.matches('#list a.item') ? doc.activeElement.getAttribute('data-id') : null;
        var cur = doc.getElementById('list');
        var top = cur.scrollTop;
        // The new list, taken whole from an array: a live node list shrinks as its nodes are
        // adopted (design section 26.14, B2).
        var nodes = Array.prototype.slice.call(fresh.childNodes).map(function (n) {
          return doc.adoptNode(n);
        });
        cur.replaceChildren.apply(cur, nodes);
        cur.scrollTop = top;
        // The header's counts, each group's (ruling R50 of the owner's decisions): taken whole.
        var head = doc.querySelector('.list-pane .ph-t');
        var head2 = next.querySelector('.list-pane .ph-t');
        if (head && head2) {
          head.querySelectorAll('.sub').forEach(function (x) {
            x.remove();
          });
          Array.prototype.slice.call(head2.querySelectorAll('.sub')).forEach(function (x) {
            head.appendChild(doc.adoptNode(x));
          });
        }
        var count = doc.querySelector('.side .nav-item .count');
        var count2 = next.querySelector('.side .nav-item .count');
        if (count && count2) count.replaceWith(doc.adoptNode(count2));
        // The agent's block says whether it is heard from (design section 26.13).
        var agent = doc.querySelector('.side .side-agent');
        var agent2 = next.querySelector('.side .side-agent');
        if (agent && agent2) agent.replaceWith(doc.adoptNode(agent2));
        upgradeList();
        if (focusedId) {
          items().forEach(function (a) {
            if (a.getAttribute('data-id') === focusedId) a.focus({ preventScroll: true });
          });
        }
        if (added > 0) say(added === 1 ? '1 new change.' : added + ' new changes.');
        known = now;
        // The first run ends when an agent is heard from or a change arrives: the page is
        // asked for again and shown whole, as long as nothing on it is in use.
        if (doc.querySelector('#detail[data-first-run]') && !next.querySelector('#detail[data-first-run]')) {
          return ask(location.href, 'text/html').then(function (page) {
            if (fieldsBusy() || !page.querySelector('.app')) return;
            swapApp(page);
            if (!holds()) return;
            lastPage = pageKey();
            startCountdown();
            watchUnknown();
          });
        }
        // The change on screen was waiting and is not any more: it was decided elsewhere.
        var meta = doc.querySelector('#detail .d-meta');
        var shown = shownId();
        if (meta && meta.getAttribute('data-status') === 'pending' && shown && now[shown] !== true && !fieldsBusy()) {
          var u = new URL(location.href);
          u.searchParams.delete('decide');
          u.searchParams.set('elsewhere', '1');
          return ask(u.href, 'text/html').then(function (page) {
            if (swapPane(page)) {
              upgradeList();
              say('This change was decided elsewhere. Nothing more to do here.');
            }
          });
        }
      })
      .then(
        function () {
          window.setTimeout(pollList, listDelay);
        },
        function (e) {
          // An answer dropped because the person moved on is no failure: no back-off for it.
          if (!e || (e.message !== 'stale' && e.message !== 'busy')) listDelay = Math.min(listDelay * 2, 60000);
          window.setTimeout(pollList, listDelay);
        }
      );
  }

  // ---- an outcome not yet known: the server settles it by itself; the page looks again ------
  var unknownTimer = null;
  function watchUnknown() {
    window.clearTimeout(unknownTimer);
    if (!doc.querySelector('.decide[data-mode=checking],.decide[data-mode=cannot]')) return;
    unknownTimer = window.setTimeout(function () {
      var before = doc.querySelector('#detail .d-meta');
      if (!idle() || !before) return watchUnknown();
      ask(location.href, 'text/html')
        .then(function (next) {
          var after = next.querySelector('#detail .d-meta');
          var now = doc.querySelector('#detail .d-meta');
          if (!after || !now || after.getAttribute('data-status') === now.getAttribute('data-status') || !swapPane(next)) return watchUnknown();
          upgradeList();
          var info = doc.getElementById('decInfo');
          say('Settled: ' + (info ? info.textContent : after.textContent));
          watchUnknown();
        })
        .catch(function () {
          watchUnknown();
        });
    }, 3000);
  }

  // ---- the database's health: every 5 s while the tab is visible -----------------------------
  // The state the last check found: 'ok', 'down' (the database does not answer) or 'refused'
  // (serve refuses its sessions; ruling F1 of round P3), both of which turn deciding off, or
  // 'reader' (the writer answers and the reader cannot log in; ruling X2 of the page states),
  // which does not. Null until the first check, which compares with what the page was drawn with.
  var healthy = null;
  // What the bar across the app shows: the same four states.
  function shownState() {
    var bar = doc.getElementById('sysbar');
    if (!bar || bar.hidden) return 'ok';
    var drawn = bar.getAttribute('data-state');
    return drawn === 'refused' || drawn === 'reader' ? drawn : 'down';
  }
  function unreachableSay() {
    var ws = doc.querySelector('.side .ws[data-name]');
    say((ws ? ws.getAttribute('data-name') : 'The database') + ' is not reachable. You can read and reject; approving waits until it is back.');
  }
  // Ruling X2 of the page states: said once, when the state begins; deciding stays on.
  function readerSay() {
    var ws = doc.querySelector('.side .ws[data-name]');
    say((ws ? ws.getAttribute('data-name') : 'The database') + ": Chopmark's reading role cannot log in. You can still decide.");
  }
  // Ruling U1 of the page states: one short sentence of the script's own, said once when the
  // state begins; the bar is not a live region of its own (ruling V1).
  function refusedSay() {
    var ws = doc.querySelector('.side .ws[data-name]');
    say((ws ? ws.getAttribute('data-name') : 'The database') + ": the server's version changed. You can read and reject; approving waits until serve is started again.");
  }
  // The greyed Approve of the decision bar, pressed or asked for with A: the sentence that
  // describes it (aria-describedby), which says why deciding is off, in either state.
  function offSay(button) {
    var why = button && doc.getElementById(button.getAttribute('aria-describedby') || 'offWhy');
    if (why) say(why.textContent);
  }
  // When the state changes, the parts that say it are taken from the page asked for again: the
  // bar across the app, the sidebar's database, the first run's line about the database, and
  // the decision bar when nothing in it is in use (design sections 26.12 and 26.14, B7 and F5;
  // ruling U3 of the page states).
  function healthParts() {
    return ask(location.href, 'text/html').then(function (next) {
      var bar = doc.getElementById('sysbar');
      var bar2 = next.getElementById('sysbar');
      // Focus in the bar ("Try now") stays on a control once the bar is replaced (ruling R52 of
      // the owner's decisions, Addendum 11).
      var had = !!(bar && bar.contains(doc.activeElement));
      if (bar && bar2) bar.replaceWith(doc.adoptNode(bar2));
      var ws = doc.querySelector('.side .ws');
      var ws2 = next.querySelector('.side .ws');
      if (ws && ws2) ws.replaceWith(doc.adoptNode(ws2));
      var line = doc.getElementById('firstDb');
      var line2 = next.getElementById('firstDb');
      if (line && line2) line.replaceWith(doc.adoptNode(line2));
      var decide = doc.getElementById('decide');
      var decide2 = next.getElementById('decide');
      var pane2 = next.getElementById('detail');
      if (decide && decide2 && pane2 && pane2.getAttribute('data-id') === shownId() && !fieldsBusy()) {
        var adopted = doc.adoptNode(decide2);
        decide.replaceWith(adopted);
        if (!holds()) return;
        enhance(adopted);
      }
      var shown = doc.getElementById('sysbar');
      if (had && !(shown && shown.contains(doc.activeElement))) keepFocus();
    });
  }
  // A control to stand on when the one in focus went with the part it was in: the bar's own
  // "Try now", the decision bar's main action or its first, the selected change, or the page's
  // place in the sidebar.
  function keepFocus() {
    var to =
      doc.querySelector('#sysbar:not([hidden]) [data-act=try-now]') ||
      doc.querySelector('#decide .decide-actions .primary[href]') ||
      doc.querySelector('#decide .decide-actions a[href], #decide .decide-actions button:not([disabled])') ||
      selectedItem() ||
      doc.querySelector('.side .nav-item[aria-current=page]');
    if (to) to.focus();
  }
  function checkHealth(now) {
    var inbox = inboxRoot();
    if (!inbox || (doc.hidden && !now)) {
      if (!now) window.setTimeout(checkHealth, 5000);
      return;
    }
    ask(inbox + 'health', 'application/json')
      .then(function (h) {
        var refused = h.reachable !== true && typeof h.refused === 'string';
        var state = h.reachable === true ? (h.readerCanLogIn === false ? 'reader' : 'ok') : refused ? 'refused' : 'down';
        if (healthy === null) healthy = shownState();
        // "Try now" that finds the database still away says so (ruling R52 of the owner's
        // decisions, Addendum 11); focus stays on it.
        if (now && state === 'down' && healthy === 'down') say('Still not reachable.');
        // Said once, when the state begins, also on a move between "not reachable" and
        // "refused"; after refused sessions the database had answered all along, so "reachable
        // again" is not true then, nor after the reader's login was refused.
        if (state !== healthy) {
          if (state === 'ok') say(healthy === 'refused' ? 'Serve accepts sessions again.' : healthy === 'reader' ? "Chopmark's reading role can log in again." : 'The database is reachable again.');
          else if (state === 'reader') readerSay();
          else if (refused) refusedSay();
          else unreachableSay();
        }
        healthy = state;
        if (shownState() !== state) return healthParts();
      })
      .catch(function () {})
      .then(function () {
        if (!now) window.setTimeout(checkHealth, 5000);
      });
  }

  // ---- the session's end: a notice two minutes before; it is never made longer --------------
  function watchSessionEnd() {
    var main = doc.getElementById('main');
    var ends = main && parseInt(main.getAttribute('data-ends'), 10);
    if (!ends || !doc.querySelector('[data-ends-notice]')) return;
    var wait = ends - 120000 - Date.now();
    if (wait < 0) return;
    window.setTimeout(function () {
      var notice = doc.querySelector('[data-ends-notice]');
      if (!notice) return;
      notice.hidden = false;
      placeToasts();
      armToast(notice);
      say('This session locks in 2 minutes.');
    }, Math.min(wait, 2147483647));
  }

  // ---- Unlock: the card stays where it first stood -------------------------------------------
  function placeCard() {
    var card = doc.querySelector('.unlock-card');
    if (!card) return;
    var err = card.querySelector('.u-err');
    var help = card.querySelector('.u-help');
    var h = card.offsetHeight - (err ? err.offsetHeight + 8 : 0) - (help ? help.offsetHeight + 8 : 0);
    root.style.setProperty('--unlock-top', Math.max(16, Math.round((window.innerHeight - h) / 2)) + 'px');
  }

  // ---- on load --------------------------------------------------------------------------------
  function start() {
    // A page answered at a form's address (.../approve after a wrong passphrase) stands at the
    // change's own address, which the server names: Back and a reload then ask for the change,
    // never the form's address (design section 26.14, B8).
    var pane = doc.getElementById('detail');
    var here = pane && pane.getAttribute('data-here');
    if (here && /\/(approve|reject|dismiss|close)$/.test(location.pathname)) {
      var to = new URL(here, location.href);
      if (to.origin === location.origin && to.pathname !== location.pathname) history.replaceState(null, '', to.href + location.hash);
    }
    lastPage = pageKey();
    placeCard();
    enhance(doc);
    var main = doc.getElementById('main');
    var words = main && main.getAttribute('data-say');
    var err = doc.querySelector('[data-say]:not(main)');
    if (err) words = err.getAttribute('data-say');
    // The selected change is in view in the list on every page load (craft S5).
    var sel = selectedItem();
    if (sel) sel.scrollIntoView({ block: 'nearest' });
    placeToasts();
    doc.querySelectorAll('#toasts .toast:not([hidden])').forEach(armToast);
    // A rejection moves on at once, with its toast, and is said once, with the move (design
    // section 26.12; accessibility review, at risk 2).
    var rejected = doc.querySelector('.decide[data-fresh=true][data-status=rejected] [data-act=next]');
    var bar = doc.querySelector('.decide[data-fresh=true]');
    if (rejected) {
      bar.removeAttribute('data-fresh');
      var waiting = Array.prototype.slice.call(doc.querySelectorAll('#toasts [data-after-move]'));
      load(rejected.href, { push: true, focus: 'item', prefix: 'Rejected. Nothing was written. Moved to the next change: ', toasts: waiting });
      return;
    }
    if (bar) {
      var counting = startCountdown();
      if (words) say(words + (counting ? COUNTING : ''));
      return;
    }
    if (words) say(words);
    if (!doc.querySelector('[autofocus]') && words && (!doc.activeElement || doc.activeElement === doc.body)) {
      // After an action that leaves no field to type in (unlock, a change not applied, a
      // dismissal, the first run), focus goes to the selected item, or on a phone to the
      // change's title or the list's heading (a phone's list has no selected state, craft
      // S18), or the page's heading (SPEC-NOTES section 5; accessibility review F4).
      var phone = narrow();
      var open = doc.body.classList.contains('detail-open');
      var target = phone
        ? (open && doc.getElementById('dTitle')) || doc.getElementById('listH') || doc.getElementById('pageH')
        : selectedItem() || doc.getElementById('emptyH') || doc.getElementById('dTitle') || doc.getElementById('listH') || doc.getElementById('pageH');
      if (target) target.focus({ preventScroll: true });
    }
  }
  function startPolls() {
    if (!doc.querySelector('.app')) return;
    watchUnknown();
    watchSessionEnd();
    window.setTimeout(pollList, 5000);
    window.setTimeout(checkHealth, 5000);
  }
  if (doc.readyState === 'loading')
    doc.addEventListener('DOMContentLoaded', function () {
      start();
      startPolls();
    });
  else {
    start();
    startPolls();
  }
})();
