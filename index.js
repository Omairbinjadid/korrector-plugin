(() => {
  // Korrektor for Kettu - works like the browser extension:
  // a row of messages from the same person (until someone else talks) is sent to the server as ONE text,
  // the corrected words are cut back into the single messages, changed words are shown bold + underlined.
 
  // ---- settings (edit here) ----
  const SERVER = "https://fedora.tail6838a9.ts.net/correct";
  const TIMEOUT_MS = 10000;   // max wait for the server: 10s
  const MAX_LEN = 1000;       // longest single message that gets corrected
  const GROUP_MAX = 10;       // max messages sent together in one request
  const MAX_JOINED = 4000;    // max characters per request
  const DOUBLE_TAP_MS = 450;  // two taps on the same message within this time = show original
  const DEBUG = true;         // the first 3 requests show a popup with what was sent / received
 
  const { findByName, findByProps, findByStoreName } = vendetta.metro;
  const { before, after } = vendetta.patcher;
  const { FluxDispatcher, React, ReactNative } = vendetta.metro.common;
 
  let MessageStore = null;
  try { MessageStore = findByStoreName("MessageStore"); } catch (e) {}
  if (!MessageStore) { try { MessageStore = findByProps("getMessages", "getMessage"); } catch (e) {} }
 
  // skip messages with mentions, custom emoji, links, code (server would mangle them)
  const SKIP = /<[@#:a\/][^>]*>|https?:\/\/|`|@everyone|@here/;
  const eligible = (t) =>
    typeof t === "string" && t.length >= 3 && t.length <= MAX_LEN &&
    /[A-Za-z\u00C0-\u00FF]{2}/.test(t) && !SKIP.test(t) && !/\n/.test(t);
 
  const cache = new Map();    // text sent -> server reply
  const fixes = new Map();    // message id -> { orig, info, key }
  const log = new Map();      // channel id -> Map(message id -> { id, aid, orig, channel_id, guild_id })
  const inflight = new Set(); // request keys being sent right now
  const tried = new Set();    // message ids already looked at by the render fallback
  let failUntil = 0;
  let warned = false;
  let dbgCount = 0;
  let lastTap = { id: null, t: 0 };
  const patches = [];
 
  function toast(text) {
    try { vendetta.ui.toasts.showToast(text); } catch (e) {}
  }
  function debugAlert(text) {
    try {
      vendetta.ui.alerts.showConfirmationAlert({
        title: "Korrektor debug", content: text, confirmText: "OK", onConfirm: () => {}, isDismissable: true,
      });
    } catch (e) { toast(text); }
  }
 
  const cmpId = (a, b) => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0);
  const words = (s) => s.trim().split(/\s+/).filter(Boolean);
 
  // ---- bold + underline in Discord's own markdown (words with markdown chars are left alone) ----
  const highlightWord = (w) => (/[_*~|\\]/.test(w) ? w : "__**" + w + "**__");
 
  // ---- diff: which words changed? ----
  function analyse(orig, plain) {
    const a = words(orig);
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
 
  function makeInfo(orig, fixedText) {
    fixedText = (fixedText || "").trim() || orig.trim();
    if (fixedText === orig.trim()) return { shown: orig, changed: false, plain: orig };
    const info = analyse(orig, fixedText);
    info.changed = true;
    return info;
  }
 
  // ---- server ----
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
 
  // text -> corrected text (cached); null = server problem
  async function getText(text) {
    if (cache.has(text)) return cache.get(text);
    if (Date.now() < failUntil) return null;
    try {
      const reply = await ask(text);
      cache.set(text, reply);
      if (cache.size > 3000) cache.delete(cache.keys().next().value);
      return reply;
    } catch (e) {
      failUntil = Date.now() + 15000;
      console.log("[Korrektor] server error", String(e));
      if (!warned) { warned = true; toast("Korrektor: server not reachable"); }
      return null;
    }
  }
 
  // write the marked-up text into Discord's store so it re-parses the markdown
  function rerender(it, shownText) {
    try {
      FluxDispatcher.dispatch({
        type: "MESSAGE_UPDATE",
        message: { id: it.id, channel_id: it.channel_id, guild_id: it.guild_id, content: shownText },
        log_edit: false,
      });
    } catch (e) {
      console.log("[Korrektor] rerender failed", e);
    }
  }
 
  // ---- message log: every message we see, with its ORIGINAL text ----
  function record(msg, channelId) {
    if (!msg || !msg.id || typeof msg.content !== "string") return null;
    // your own messages arrive twice: a temporary copy while sending, then the real one
    if (msg.state === "SENDING" || msg.state === "SEND_FAILED" || (msg.nonce && msg.id === msg.nonce)) return null;
    const cid = msg.channel_id || msg.channelId || channelId;
    if (!cid) return null;
    let ch = log.get(cid);
    if (!ch) { ch = new Map(); log.set(cid, ch); }
    const prevEntry = ch.get(msg.id);
    const aid = (msg.author && msg.author.id) || (prevEntry && prevEntry.aid);
    if (!aid) return null;
    let orig = msg.content;
    const e = fixes.get(msg.id);
    if (e) {
      if (msg.content === e.orig || msg.content === e.info.shown) {
        orig = e.orig;
        if (e.info.changed) msg.content = e.info.shown; // keep showing the corrected text
      } else {
        fixes.delete(msg.id); // message was really edited -> check again
      }
    }
    ch.set(msg.id, { id: msg.id, aid, orig, channel_id: cid, guild_id: msg.guild_id || msg.guildId || (prevEntry && prevEntry.guild_id) });
    if (ch.size > 300) ch.delete(ch.keys().next().value);
    return cid;
  }
 
  // ---- the row of messages from one person that contains message `id` ----
  function rowItems(id, cid) {
    const all = new Map(log.get(cid) || []);
    try {
      const col = MessageStore && MessageStore.getMessages(cid);
      const arr = col ? (col.toArray ? col.toArray() : col._array || []) : [];
      arr.forEach((m) => {
        if (!m || !m.id || all.has(m.id) || !m.author || typeof m.content !== "string" || m.state === "SENDING") return;
        all.set(m.id, { id: m.id, aid: m.author.id, orig: m.content, channel_id: cid, guild_id: m.guild_id || m.guildId });
      });
    } catch (e) {}
    const list = Array.from(all.values()).sort((x, y) => cmpId(x.id, y.id));
    const idx = list.findIndex((m) => m.id === id);
    if (idx < 0) return null;
    const aid = list[idx].aid;
    const ok = (m) => m.aid === aid && eligible(m.orig);
    if (!ok(list[idx])) return null;
    let s = idx, e = idx;
    while (s > 0 && ok(list[s - 1])) s--;
    while (e < list.length - 1 && ok(list[e + 1])) e++;
    const from = Math.floor((idx - s) / GROUP_MAX) * GROUP_MAX;
    return list.slice(s + from, s + from + GROUP_MAX);
  }
  const keyOf = (items) => items.map((i) => i.orig.trim()).join(" ");
 
  function apply(it, text, key) {
    const info = makeInfo(it.orig, text);
    const prev = fixes.get(it.id);
    const prevShown = prev ? prev.info.shown : it.orig;
    fixes.set(it.id, { orig: it.orig, info, key });
    if (info.shown !== prevShown) rerender(it, info.shown);
  }
 
  function splitLines(reply, n) {
    const clean = reply.replace(/\r/g, "");
    let parts = clean.replace(/\n+$/, "").split("\n");
    if (parts.length === n) return parts;
    parts = clean.split("\n").filter((l) => l.trim());
    return parts.length === n ? parts : null;
  }
 
  async function execute(job) {
    const { key, items } = job;
    const reply = await getText(key);
    if (reply === null) return;
    if (DEBUG && dbgCount < 3) {
      dbgCount++;
      debugAlert("messages in row: " + items.length + "\nsent: " + key + "\ngot: " + reply);
    }
    // the row may have grown while we waited: a newer request will handle it
    const last = items[items.length - 1];
    const cur = rowItems(last.id, last.channel_id);
    if (!cur || keyOf(cur) !== key) return;
 
    if (items.length === 1) { apply(items[0], reply, key); return; }
 
    // 1) split the corrected text back into messages by word count
    const counts = items.map((i) => words(i.orig).length);
    const total = counts.reduce((a, b) => a + b, 0);
    const toks = words(reply);
    if (toks.length === total) {
      let p = 0;
      items.forEach((it, i) => {
        apply(it, toks.slice(p, p + counts[i]).join(" "), key);
        p += counts[i];
      });
      return;
    }
    // 2) word count changed -> one message per line
    const r2 = await getText(items.map((i) => i.orig.trim()).join("\n"));
    const outs = r2 && splitLines(r2, items.length);
    if (outs) { items.forEach((it, i) => apply(it, outs[i], key)); return; }
    // 3) give up on context -> every message on its own
    for (const it of items) {
      const t = await getText(it.orig.trim());
      if (t === null) return;
      apply(it, t, key);
    }
  }
 
  function processRow(id, cid) {
    const items = rowItems(id, cid);
    if (!items) return;
    const key = keyOf(items);
    const jobs = items.length > 1 && key.length <= MAX_JOINED
      ? [{ key, items }]
      : items.map((i) => ({ key: i.orig.trim(), items: [i] }));
    for (const job of jobs) {
      const done = job.items.every((i) => { const f = fixes.get(i.id); return f && f.key === job.key; });
      if (done || inflight.has(job.key)) continue;
      inflight.add(job.key);
      execute(job).catch((e) => console.log("[Korrektor] job failed", String(e))).finally(() => inflight.delete(job.key));
    }
  }
  const schedule = (id, cid, ms) => setTimeout(() => { try { processRow(id, cid); } catch (e) {} }, ms || 30);
 
  // ---- the cute popup ----
  const C = {
    card: "#1c0a12", border: "#ff6b8b", text: "#ffe3ea", dim: "#b88a96",
    badBg: "#4a1626", bad: "#ff7a95", goodBg: "#12372c", good: "#7ff0c3", pill: "#ff6b8b",
  };
  function Card({ e, close, showCloseBtn }) {
    const { View, Text, TouchableOpacity } = ReactNative;
    const h = React.createElement;
    const info = e.info;
    const toks = (tokens, same, goodStyle) =>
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
      h(Text, { style: { fontSize: 16, lineHeight: 24, marginBottom: 16 } }, toks(info.a, info.sameA, false)),
      label("fixed \u2713"),
      h(Text, { style: { fontSize: 16, lineHeight: 24, marginBottom: 18 } }, toks(info.b, info.sameB, true)),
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
    // 3) plain text alert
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
    let count = 0;
    for (const fn of names) {
      let mod;
      try { mod = findByProps(fn); } catch (e) {}
      if (!mod || typeof mod[fn] !== "function") continue;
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
                  if (!tpl) return;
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
      // watch Discord's own events: new messages, edits, loaded history, deletes
      patches.push(
        before("dispatch", FluxDispatcher, ([event]) => {
          try {
            if (!event || !event.type) return;
            const t = event.type;
            if ((t === "MESSAGE_CREATE" || t === "MESSAGE_UPDATE") && event.message) {
              const cid = record(event.message, event.channelId);
              if (cid) schedule(event.message.id, cid, 30);
            } else if (t === "LOAD_MESSAGES_SUCCESS" && Array.isArray(event.messages)) {
              const cids = [];
              for (const m of event.messages) {
                const cid = record(m, event.channelId);
                if (cid) cids.push([m.id, cid]);
              }
              setTimeout(() => { for (const [id, cid] of cids) { try { processRow(id, cid); } catch (e) {} } }, 100);
            } else if (t === "MESSAGE_DELETE" && event.id) {
              const ch = log.get(event.channelId);
              if (ch) ch.delete(event.id);
            }
          } catch (e) {}
        })
      );
 
      // messages that were already on screen before the plugin started
      try {
        const RowManager = findByName("RowManager");
        if (RowManager) {
          patches.push(
            before("generate", RowManager.prototype, ([data]) => {
              const m = data && data.rowType === 1 && data.message;
              if (!m || !m.id || typeof m.content !== "string") return;
              try {
                const e = fixes.get(m.id);
                if (e && e.info.changed && m.content === e.orig) { m.content = e.info.shown; return; }
                if (e || tried.has(m.id)) return;
                tried.add(m.id);
                if (tried.size > 5000) tried.delete(tried.keys().next().value);
                const cid = record(m, m.channel_id || m.channelId);
                if (cid) schedule(m.id, cid, 60);
              } catch (x) {}
            })
          );
        }
      } catch (e) {}
 
      patchHoldMenu();
      patchDoubleTap();
      toast("Korrektor loaded");
      if (!MessageStore) toast("Korrektor: MessageStore not found (only new messages get context)");
    },
    onUnload() {
      patches.forEach((u) => u());
      patches.length = 0;
      cache.clear();
      fixes.clear();
      log.clear();
      inflight.clear();
      tried.clear();
    },
  };
})()
 
