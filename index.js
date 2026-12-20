(() => {
  // ---- settings (edit here) ----
  const SERVER = "https://fedora.tail6838a9.ts.net/correct";
  const TIMEOUT_MS = 10000;   // max wait for the server: 10s
  const MAX_LEN = 1000;
  const DEBUG = true;         // shows small toasts about what the batching does (set false when done testing)
  const DOUBLE_TAP_MS = 450;  // two taps on the same message within this time = show original

  const { findByName, findByProps, findByStoreName } = vendetta.metro;
  let MessageStore = null;
  try { MessageStore = findByStoreName("MessageStore"); } catch (e) {}
  const { before, after } = vendetta.patcher;
  const { FluxDispatcher, React, ReactNative } = vendetta.metro.common;

  // skip messages with mentions, custom emoji, links, code (server would mangle them)
  const SKIP = /<[@#:a\/][^>]*>|https?:\/\/|`|@everyone|@here/;
  const eligible = (t) =>
    typeof t === "string" && t.length >= 3 && t.length <= MAX_LEN &&
    /[A-Za-z\u00C0-\u00FF]{2}/.test(t) && !SKIP.test(t);

  const cache = new Map();    // original text -> info
  const fixes = new Map();    // message id -> { orig, info }
  const pending = new Set();  // message ids being requested
  const bcache = new Map();   // joined multi-message text -> corrected lines
  let failUntil = 0;
  let warned = false;
  let lastTap = { id: null, t: 0 };
  const patches = [];

  function toast(text) {
    try { vendetta.ui.toasts.showToast(text); } catch (e) {}
  }

  // debug popup that stays until you tap OK (toasts vanish too fast to read)
  function debugAlert(text) {
    try {
      vendetta.ui.alerts.showConfirmationAlert({
        title: "Korrektor debug", content: text, confirmText: "OK", onConfirm: () => {}, isDismissable: true,
      });
    } catch (e) { toast(text); }
  }

  // bold + underline in Discord's own markdown (words with markdown chars are left alone)
  const highlightWord = (w) => (/[_*~|\\]/.test(w) ? w : "__**" + w + "**__");

  // ---- diff: which words changed? ----
  function analyse(orig, plain) {
    const a = orig.trim().split(/\s+/).filter(Boolean);
    const parts = plain.split(/(\s+)/);
    const b = parts.filter((p) => p && !/^\s+$/.test(p));
    const n = a.length, m = b.length;
    const sameA = new Set(), sameB = new Set();
    if (n * m > 40000) {
      b.forEach((t, i) => { if (a[i] === t) { sameA.add(i); sameB.add(i); } });
    } else {
      const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
      for (let i = n - 1; i >= 0; i--)
        for (let j = m - 1; j >= 0; j--)
          dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      for (let i = 0, j = 0; i < n && j < m; ) {
        if (a[i] === b[j]) { sameA.add(i); sameB.add(j); i++; j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
        else j++;
      }
    }
    let k = -1;
    const shown = parts
      .map((p) => {
        if (!p || /^\s+$/.test(p)) return p;
        k++;
        return sameB.has(k) ? p : highlightWord(p);
      })
      .join("");
    return { a, b, sameA, sameB, shown, plain };
  }

  async function ask(text) {
    const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = setTimeout(() => ctl && ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(SERVER, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: ctl ? ctl.signal : undefined,
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      if (typeof data.corrected !== "string") throw new Error("bad reply");
      return data.corrected;
    } finally {
      clearTimeout(timer);
    }
  }

  function makeInfo(orig, fixedText) {
    fixedText = (fixedText || "").trim() || orig;
    if (fixedText === orig) return { shown: orig, changed: false };
    const info = analyse(orig, fixedText);
    info.changed = true;
    return info;
  }

  // push the marked-up text into Discord's store so it re-parses the markdown
  function rerender(msg, shownText) {
    try {
      FluxDispatcher.dispatch({
        type: "MESSAGE_UPDATE",
        message: {
          id: msg.id,
          channel_id: msg.channel_id || msg.channelId,
          guild_id: msg.guild_id || msg.guildId,
          content: shownText,
        },
        log_edit: false,
      });
    } catch (e) {
      console.log("[Korrektor] rerender failed", e);
    }
  }

  function request(msg) {
    const id = msg.id;
    const orig = msg.content;
    if (!id || pending.has(id) || Date.now() < failUntil) return;
    pending.add(id);
    ask(orig)
      .then((fixedText) => {
        const info = makeInfo(orig, fixedText);
        cache.set(orig, info);
        if (cache.size > 2000) cache.delete(cache.keys().next().value);
        const prev = fixes.get(id);
        if (prev && prev.n) return; // a row request already decided this message
        fixes.set(id, { orig, info });
        if (info.changed) rerender(msg, info.shown);
      })
      .catch((e) => {
        failUntil = Date.now() + 15000;
        console.log("[Korrektor] server error", String(e));
        if (!warned) { warned = true; toast("Korrektor: server not reachable"); }
      })
      .finally(() => pending.delete(id));
  }

  // ---- context: earlier messages in a row from the same person ("der" + "auto") ----
  const MAX_CONTEXT = 100;      // how many earlier messages of the same person to send along (whole row)
  const CONTEXT_WINDOW_MS = Infinity; // no time limit: a row from one person counts as one text until someone else writes
  const runs = new Map();       // channel id -> { aid, items } : the current row of messages from one person
  const DEBOUNCE_MS = 700;      // live messages: wait this long after the last message of a row, then send the row once
  const rowTimers = new Map();  // first message id of a row -> timer
  const cmpId = (a, b) => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0);
  const timeOf = (m) => { try { const t = new Date(m.timestamp).getTime(); return isNaN(t) ? null : t; } catch (e) { return null; } };

  function priorsOf(msg, channelId, extra) {
    const cid = msg.channel_id || msg.channelId || channelId;
    const aid = msg.author && msg.author.id;
    if (!cid || !aid || /\n/.test(msg.content)) return [];
    const all = new Map();
    try {
      const col = MessageStore && MessageStore.getMessages(cid);
      const arr = col ? (col.toArray ? col.toArray() : col._array || []) : [];
      arr.forEach((m) => all.set(m.id, m));
    } catch (e) {}
    (extra || []).forEach((m) => { if (m && m.id) all.set(m.id, m); });
    const list = Array.from(all.values())
      .filter((m) => cmpId(m.id, msg.id) < 0)
      .sort((x, y) => cmpId(y.id, x.id));
    const tMsg = timeOf(msg);
    const out = [];
    for (const m of list) {
      if (!(m.author && m.author.id === aid)) break;
      const f = fixes.get(m.id);
      // FIX: trim content before checking eligibility/newlines (iOS may add trailing newline)
      const orig = ((f ? f.orig : m.content) || "").trim();
      if (!eligible(orig) || /\n/.test(orig)) break;
      const tm = timeOf(m);
      if (tMsg !== null && tm !== null && Math.abs(tMsg - tm) > CONTEXT_WINDOW_MS) break;
      out.unshift({ id: m.id, orig, channel_id: cid, guild_id: m.guild_id || m.guildId || msg.guild_id || msg.guildId });
      if (out.length >= MAX_CONTEXT) break;
    }
    return out;
  }

  // apply corrected lines to the messages of one batch
  // onlyLast: update just the newest message (used when the reply could not be split)
  function applyBatch(items, lines, onlyLast, rawMsg, sync) {
    const n = onlyLast ? 1 : items.length;
    items.forEach((it, i) => {
      const cur = i === items.length - 1;
      if (onlyLast && !cur) return;
      const prev = fixes.get(it.id);
      if (prev && (prev.n || 0) > n) return; // a batch with more context already decided this message
      const info = makeInfo(it.orig, lines[i]);
      const prevShown = prev ? prev.info.shown : it.orig;
      fixes.set(it.id, { orig: it.orig, info, n });
      if (cur && sync) {
        if (info.changed) rawMsg.content = info.shown;
      } else if (info.shown !== prevShown) {
        rerender(it, info.shown);
      }
    });
  }

  // cut the corrected text back into one piece per message, using each message's word count
  function splitByWordCount(items, corrected) {
    const words = corrected.trim().split(/\s+/).filter(Boolean);
    const counts = items.map((it) => it.orig.trim().split(/\s+/).filter(Boolean).length);
    if (words.length !== counts.reduce((a, b) => a + b, 0)) return null;
    const out = [];
    let idx = 0;
    for (const c of counts) { out.push(words.slice(idx, idx + c).join(" ")); idx += c; }
    return out;
  }

  async function requestBatch(msg, items, live, key) {
    if (!msg.id || pending.has(msg.id) || Date.now() < failUntil) return;
    pending.add(msg.id);
    try {
      // joined with spaces so the server reads "der auto" as one phrase
      const sent = items.map((i) => i.orig.trim()).join(" ");
      const out = await ask(sent);
      if (DEBUG) debugAlert("path: " + (live ? "live" : "render") + "\nmessages in row: " + items.length + "\nsent: " + sent + "\ngot: " + out);
      const lines = splitByWordCount(items, out);
      if (lines) {
        bcache.set(key, lines);
        if (bcache.size > 500) bcache.delete(bcache.keys().next().value);
        applyBatch(items, lines, false, null, false);
      } else {
        // word count changed, can't split reliably: fix only this message on its own
        console.log("[Korrektor] word count changed, using single message");
        const single = await ask(msg.content);
        const only = items.map((it, i) => (i === items.length - 1 ? single : it.orig));
        applyBatch(items, only, true, null, false);
      }
    } catch (e) {
      failUntil = Date.now() + 15000;
      console.log("[Korrektor] server error", String(e));
      if (!warned) { warned = true; toast("Korrektor: server not reachable"); }
    } finally {
      pending.delete(msg.id);
    }
  }

  function handleBatch(msg, priors, channelId, live) {
    const items = priors.concat([{
      id: msg.id, orig: msg.content,
      channel_id: msg.channel_id || msg.channelId || channelId,
      guild_id: msg.guild_id || msg.guildId,
    }]);
    const key = items.map((i) => i.orig).join("\n");
    const lines = bcache.get(key);
    if (lines) applyBatch(items, lines, false, msg, true);
    else if (live) scheduleBatch(msg, items, key);
    else requestBatch(msg, items, live, key);
  }

  // live messages: one request per row, sent after a short pause instead of one per message
  function scheduleBatch(msg, items, key) {
    const rowKey = items[0].id;
    const old = rowTimers.get(rowKey);
    if (old) clearTimeout(old);
    const last = { id: msg.id, content: msg.content };
    rowTimers.set(rowKey, setTimeout(() => {
      rowTimers.delete(rowKey);
      requestBatch(last, items, true, key);
    }, DEBOUNCE_MS));
  }

  // loaded history: group each row of messages from one person and send it as one text
  function processHistory(messages, channelId) {
    const sorted = messages.filter((m) => m && m.id).sort((x, y) => cmpId(x.id, y.id));
    let run = [];
    const flush = () => {
      for (let s = 0; s < run.length; s += MAX_CONTEXT + 1) {
        const chunk = run.slice(s, s + MAX_CONTEXT + 1);
        if (chunk.length === 1) { processRawMessage(chunk[0].msg, channelId, null, false); continue; }
        if (chunk.every((it) => fixes.has(it.id))) {
          chunk.forEach((it) => processRawMessage(it.msg, channelId, null, false));
          continue;
        }
        const key = chunk.map((it) => it.orig).join("\n");
        const lines = bcache.get(key);
        if (lines) {
          chunk.forEach((it, i) => {
            const info = makeInfo(it.orig, lines[i]);
            fixes.set(it.id, { orig: it.orig, info, n: chunk.length });
            if (info.changed) it.msg.content = info.shown;
          });
        } else {
          const last = chunk[chunk.length - 1];
          requestBatch({ id: last.id, content: last.orig }, chunk, true, key);
        }
      }
      run = [];
    };
    for (const m of sorted) {
      const f = fixes.get(m.id);
      // FIX: trim before checking (iOS may add trailing newline)
      const orig = ((f ? f.orig : m.content) || "").trim();
      const aid = m.author && m.author.id;
      const ok = orig && eligible(orig) && !/\n/.test(orig);
      if (!ok || (run.length && run[0].aid !== aid)) flush();
      if (!ok) continue;
      run.push({ msg: m, id: m.id, aid, orig, channel_id: m.channel_id || m.channelId || channelId, guild_id: m.guild_id || m.guildId });
    }
    flush();
  }

  // ---- runs on raw messages BEFORE Discord parses their markdown ----
  function processRawMessage(msg, channelId, extra, live) {
    if (!msg || typeof msg.content !== "string" || !msg.id) return;
    // your own messages arrive twice: first a temporary copy while sending, then the real one. Ignore the copy.
    if (msg.state === "SENDING" || msg.state === "SEND_FAILED" || (msg.nonce && msg.id === msg.nonce)) return;

    // FIX: normalize content — iOS keyboards may add a trailing newline/whitespace.
    // Without this, /\n/.test(...) makes the message ineligible for batching, so
    // "der" and "auto" in separate messages never get joined and corrected together.
    if (msg.content !== msg.content.trim()) msg.content = msg.content.trim();
    if (!msg.content) return;

    // track the current row of messages from one person (works without MessageStore)
    let runPriors = null;
    if (live) {
      const cid = msg.channel_id || msg.channelId || channelId;
      const aid = msg.author && msg.author.id;
      let run = runs.get(cid);
      if (!run || run.aid !== aid) { run = { aid, items: [] }; runs.set(cid, run); }
      runPriors = run.items.slice(-MAX_CONTEXT);
      if (eligible(msg.content) && !/\n/.test(msg.content) && !run.items.some((i) => i.id === msg.id)) {
        run.items.push({ id: msg.id, orig: msg.content, channel_id: cid, guild_id: msg.guild_id || msg.guildId });
        if (run.items.length > 150) run.items.shift();
      }
    }

    const e = fixes.get(msg.id);
    if (e) {
      if (msg.content === e.orig || msg.content === e.info.shown) {
        if (e.info.changed) msg.content = e.info.shown;
        return;
      }
      fixes.delete(msg.id); // message was really edited -> check again
    }
    if (!eligible(msg.content)) return;
    const priors = runPriors && runPriors.length ? runPriors : priorsOf(msg, channelId, extra);
    if (priors.length) { handleBatch(msg, priors, channelId, !!live); return; }
    if (DEBUG && live) toast("no earlier messages found for context");
    const c = cache.get(msg.content);
    if (c !== undefined) {
      fixes.set(msg.id, { orig: msg.content, info: c });
      if (c.changed) msg.content = c.shown;
      return;
    }
    request({
      id: msg.id,
      content: msg.content,
      channel_id: msg.channel_id || msg.channelId || channelId,
      guild_id: msg.guild_id || msg.guildId,
    });
  }

  // ---- the cute popup ----
  const C = {
    card: "#1c0a12", border: "#ff6b8b", text: "#ffe3ea", dim: "#b88a96",
    badBg: "#4a1626", bad: "#ff7a95", goodBg: "#12372c", good: "#7ff0c3", pill: "#ff6b8b",
  };
  function Card({ e, close, showCloseBtn }) {
    const { View, Text, TouchableOpacity } = ReactNative;
    const h = React.createElement;
    const info = e.info;
    const words = (tokens, same, goodStyle) =>
      tokens.map((t, i) =>
        h(Text, { key: i }, h(Text, {
          style: same.has(i)
            ? { color: C.text }
            : { color: goodStyle ? C.good : C.bad, backgroundColor: goodStyle ? C.goodBg : C.badBg, fontWeight: "700" },
        }, t), " "));
    const label = (s) => h(Text, { style: { color: C.dim, fontSize: 12, letterSpacing: 1.2, marginBottom: 6 } }, s);
    return h(View, {
      style: {
        alignSelf: "center", width: 310, backgroundColor: C.card, borderRadius: 24,
        borderWidth: 1.5, borderColor: C.border, padding: 20,
      },
    },
      showCloseBtn !== false && h(TouchableOpacity, { onPress: close, style: { position: "absolute", right: 14, top: 10, padding: 6, zIndex: 2 } },
        h(Text, { style: { color: C.dim, fontSize: 20 } }, "\u00D7")),
      h(Text, { style: { color: C.pill, fontSize: 16, fontWeight: "700", textAlign: "center", marginBottom: 14 } }, "\u2727  original  \u2727"),
      label("you wrote"),
      h(Text, { style: { fontSize: 16, lineHeight: 24, marginBottom: 16 } }, words(info.a, info.sameA, false)),
      label("fixed \u2713"),
      h(Text, { style: { fontSize: 16, lineHeight: 24, marginBottom: 18 } }, words(info.b, info.sameB, true)),
      showCloseBtn !== false && h(TouchableOpacity, {
        onPress: close,
        style: { alignSelf: "center", backgroundColor: C.pill, borderRadius: 999, paddingVertical: 8, paddingHorizontal: 26 },
      }, h(Text, { style: { color: "#2a0a14", fontWeight: "700" } }, "ok \u2661")));
  }

  function openCard(e) {
    const h = React.createElement;
    const plainText = "You wrote:\n" + e.orig + "\n\nFixed:\n" + e.info.plain;

    // 1) the styled card inside Kettu's confirmation alert (stays until you tap ok)
    try {
      const alerts = vendetta.ui.alerts;
      if (alerts && typeof alerts.showConfirmationAlert === "function") {
        const card = h(Card, { e, close: () => {}, showCloseBtn: false });
        alerts.showConfirmationAlert({
          title: "\u2727  original  \u2727",
          content: card,
          children: card,
          confirmText: "ok \u2661",
          onConfirm: () => {},
          isDismissable: true,
        });
        return;
      }
    } catch (x) {
      console.log("[Korrektor] styled alert failed", String(x));
    }

    // 2) openAlert with the card (closes by itself after 10s)
    try {
      const AA = findByProps("openAlert", "dismissAlert");
      const key = "korrektor-card";
      const close = () => { try { AA.dismissAlert(key); } catch (x) {} };
      AA.openAlert(key, h(Card, { e, close }));
      setTimeout(close, 10000);
      return;
    } catch (x) {
      console.log("[Korrektor] openAlert failed", String(x));
    }

    // 3) plain text alert: you wrote / fixed
    try {
      vendetta.ui.alerts.showConfirmationAlert({
        title: "Original vs fixed", content: plainText, confirmText: "OK", onConfirm: () => {}, isDismissable: true,
      });
    } catch (y) { toast("Original: " + e.orig); }
  }

  function entryOf(message) {
    const e = message && fixes.get(message.id);
    return e && e.info.changed ? e : null;
  }

  // ---- double tap a corrected message -> original ----
  function checkDoubleTap(id) {
    if (!id || !fixes.has(id)) return;
    const now = Date.now();
    if (lastTap.id === id && now - lastTap.t < DOUBLE_TAP_MS) {
      lastTap = { id: null, t: 0 };
      const e = fixes.get(id);
      if (e && e.info.changed) openCard(e);
    } else {
      lastTap = { id, t: now };
    }
  }
  function idFromArgs(args) {
    for (const a of args) {
      if (typeof a === "string" && fixes.has(a)) return a;
      if (a && a.message && a.message.id && fixes.has(a.message.id)) return a.message.id;
      if (a && a.messageId && fixes.has(a.messageId)) return a.messageId;
      if (a && a.id && fixes.has(a.id)) return a.id;
    }
    return null;
  }
  function patchDoubleTap() {
    const names = ["onTapMessage", "handleTapMessage", "tapMessage", "onPressMessage"];
    const done = new Set();
    let count = 0;
    for (const fn of names) {
      let mod;
      try { mod = findByProps(fn); } catch (e) {}
      if (!mod || typeof mod[fn] !== "function" || done.has(mod + fn)) continue;
      done.add(mod + fn);
      count++;
      patches.push(before(fn, mod, (args) => { try { checkDoubleTap(idFromArgs(args)); } catch (x) {} }));
    }
    if (!count) {
      console.log("[Korrektor] no tap handler found, double tap disabled");
      toast("Korrektor: double tap not available (use hold menu)");
    }
  }

  // ---- hold menu: "Show original" row ----
  function patchHoldMenu() {
    let Sheet;
    try { Sheet = findByProps("openLazy", "hideActionSheet"); } catch (e) {}
    if (!Sheet) return;
    patches.push(
      before("openLazy", Sheet, ([component, key, args]) => {
        try {
          if (key !== "MessageLongPressActionSheet") return;
          const e = entryOf(args && args.message);
          if (!e || !component || typeof component.then !== "function") return;
          component.then((instance) => {
            try {
              const unpatch = after("default", instance, (_, res) => {
                try {
                  React.useEffect(() => () => { unpatch(); }, []);
                  const hasText = (el) => el && el.props && (typeof el.props.label === "string" || typeof el.props.message === "string");
                  const isCopy = (el) => el && el.props && (el.props.message === "Copy Text" || el.props.label === "Copy Text");
                  const rows = vendetta.utils.findInReactTree(res, (x) => Array.isArray(x) && x.some(hasText));
                  if (!rows) return;
                  let idx = rows.findIndex(isCopy);
                  const tpl = idx >= 0 ? rows[idx] : rows.find(hasText);
                  if (idx < 0) idx = -1; // no Copy row: put ours first
                  rows.splice(idx + 1, 0, React.cloneElement(tpl, {
                    key: "korrektor-original",
                    message: "Show original",
                    label: "Show original",
                    onPress: () => { try { Sheet.hideActionSheet(); } catch (x) {} openCard(e); },
                  }));
                } catch (x) {}
              });
            } catch (x) {}
          });
        } catch (x) {}
      })
    );
  }

  return {
    onLoad() {
      // 1) change the raw message before Discord parses its markdown
      patches.push(
        before("dispatch", FluxDispatcher, ([event]) => {
          try {
            if (!event || !event.type) return;
            if ((event.type === "MESSAGE_CREATE" || event.type === "MESSAGE_UPDATE") && event.message) {
              processRawMessage(event.message, event.channelId, null, event.type === "MESSAGE_CREATE");
            } else if (event.type === "LOAD_MESSAGES_SUCCESS" && Array.isArray(event.messages)) {
              processHistory(event.messages, event.channelId);
            }
          } catch (e) {}
        })
      );

      // 2) fallback for messages that were already loaded before the plugin started
      try {
        const RowManager = findByName("RowManager");
        if (RowManager) {
          patches.push(
            before("generate", RowManager.prototype, ([data]) => {
              if (!data || data.rowType !== 1 || !data.message) return;
              try { processRawMessage(data.message); } catch (e) {}
            })
          );
        }
      } catch (e) {}

      patchHoldMenu();
      patchDoubleTap();
      toast("Korrektor loaded");
      if (DEBUG && !MessageStore) toast("Korrektor: MessageStore not found, no context possible");
    },
    onUnload() {
      patches.forEach((u) => u());
      patches.length = 0;
      cache.clear();
      bcache.clear();
      rowTimers.forEach((t) => clearTimeout(t));
      rowTimers.clear();
      runs.clear();
      fixes.clear();
      pending.clear();
    },
  };
})()
