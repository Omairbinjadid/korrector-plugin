(() => {
  const SERVER = "https://fedora.tail6838a9.ts.net/correct"\;
  const TIMEOUT_MS = 10000;
  const MAX_LEN = 1000;
  const MAX_CONTEXT = 3;
  const CONTEXT_WINDOW_MS = 120000;

  const { findByProps, findByStoreName } = vendetta.metro;
  const { before, after } = vendetta.patcher;
  const { FluxDispatcher, React } = vendetta.metro.common;
  let MessageStore = null;
  try { MessageStore = findByStoreName("MessageStore"); } catch (e) {}

  const SKIP = /<[@#:a\/][^>]*>|https?:\/\/|`|@everyone|@here/;
  const eligible = (t) =>
    typeof t === "string" &&
    t.length >= 2 &&
    t.length <= MAX_LEN &&
    /[A-Za-z\u00C0-\u00FF]{2}/.test(t) &&
    !SKIP.test(t);

  const cache = new Map();
  const bcache = new Map();
  const fixes = new Map();
  const pending = new Set();
  let failUntil = 0;
  let warned = false;
  const patches = [];

  function toast(text) {
    try { vendetta.ui.toasts.showToast(text); } catch (e) {}
  }

  const highlightWord = (w) => `\u27E6${w}\u27E7`;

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

  function makeInfo(orig, fixedText) {
    fixedText = (fixedText || "").trim() || orig;
    if (fixedText === orig) return { shown: orig, changed: false, plain: orig };
    const info = analyse(orig, fixedText);
    info.changed = true;
    return info;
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
    } catch (e) {}
  }

  const cmpId = (a, b) => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0);
  const timeOf = (m) => {
    try { const t = new Date(m.timestamp).getTime(); return isNaN(t) ? null : t; } catch (e) { return null; }
  };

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
      .filter((m) => m && m.id && cmpId(m.id, msg.id) < 0)
      .sort((x, y) => cmpId(y.id, x.id));

    const tMsg = timeOf(msg);
    const out = [];
    for (const m of list) {
      if (!(m.author && m.author.id === aid)) break;
      const f = fixes.get(m.id);
      const orig = f ? f.orig : (typeof m.content === "string" ? m.content : "");
      if (!eligible(orig) || /\n/.test(orig)) break;
      const tm = timeOf(m);
      if (tMsg !== null && tm !== null && Math.abs(tMsg - tm) > CONTEXT_WINDOW_MS) break;
      out.unshift({
        id: m.id,
        orig,
        channel_id: cid,
        guild_id: m.guild_id || m.guildId || msg.guild_id || msg.guildId,
      });
      if (out.length >= MAX_CONTEXT) break;
    }
    return out;
  }

  function splitBackByWordCount(items, correctedCombined) {
    const words = correctedCombined.trim().split(/\s+/).filter(Boolean);
    const counts = items.map((it) => it.orig.trim().split(/\s+/).filter(Boolean).length);
    const totalExpected = counts.reduce((a, b) => a + b, 0);
    if (words.length !== totalExpected) return null;

    const result = [];
    let idx = 0;
    for (const c of counts) {
      result.push(words.slice(idx, idx + c).join(" "));
      idx += c;
    }
    return result;
  }

  function applyBatch(items, correctedLines, live, rawMsg, sync) {
    items.forEach((it, i) => {
      const isLast = i === items.length - 1;
      if (!isLast && !live) return;
      const info = makeInfo(it.orig, correctedLines[i]);
      const prev = fixes.get(it.id);
      const prevShown = prev ? prev.info.shown : it.orig;
      fixes.set(it.id, { orig: it.orig, info });
      if (isLast && sync && rawMsg) {
        if (info.changed) rawMsg.content = info.shown;
      } else if (info.shown !== prevShown) {
        rerender(it, info.shown);
      }
    });
  }

  async function requestBatch(msg, items, live, key) {
    if (!msg.id || pending.has(msg.id) || Date.now() < failUntil) return;
    pending.add(msg.id);
    try {
      const combinedText = items.map((i) => i.orig.trim()).join(" ");
      const correctedCombined = await ask(combinedText);
      let splitLines = splitBackByWordCount(items, correctedCombined);

      if (!splitLines) {
        const single = await ask(msg.content);
        splitLines = items.map((it, i) => (i === items.length - 1 ? single : it.orig));
      }

      bcache.set(key, splitLines);
      if (bcache.size > 500) bcache.delete(bcache.keys().next().value);
      applyBatch(items, splitLines, live, null, false);
    } catch (e) {
      failUntil = Date.now() + 15000;
      if (!warned) { warned = true; toast("Korrektor: server not reachable"); }
    } finally {
      pending.delete(msg.id);
    }
  }

  function requestSingle(msg) {
    const id = msg.id;
    const orig = msg.content;
    if (!id || pending.has(id) || Date.now() < failUntil) return;
    pending.add(id);
    ask(orig)
      .then((fixedText) => {
        const info = makeInfo(orig, fixedText);
        cache.set(orig, info);
        if (cache.size > 2000) cache.delete(cache.keys().next().value);
        fixes.set(id, { orig, info });
        if (info.changed) rerender(msg, info.shown);
      })
      .catch(() => {
        failUntil = Date.now() + 15000;
        if (!warned) { warned = true; toast("Korrektor: server not reachable"); }
      })
      .finally(() => pending.delete(id));
  }

  function processRawMessage(msg, channelId, extra, live, isEdit) {
    if (!msg || typeof msg.content !== "string" || !msg.id) return;

    const e = fixes.get(msg.id);
    if (e) {
      if (isEdit && msg.content !== e.orig && msg.content !== e.info.shown) {
        fixes.delete(msg.id);
      } else {
        if (e.info.changed) msg.content = e.info.shown;
        return;
      }
    }

    if (!eligible(msg.content)) return;

    const priors = priorsOf(msg, channelId, extra);
    if (priors.length > 0) {
      const items = priors.concat([{
        id: msg.id,
        orig: msg.content,
        channel_id: msg.channel_id || msg.channelId || channelId,
        guild_id: msg.guild_id || msg.guildId,
      }]);
      const key = items.map((i) => i.orig).join("\n");
      const cachedBatch = bcache.get(key);
      if (cachedBatch) applyBatch(items, cachedBatch, live, msg, true);
      else requestBatch(msg, items, live, key);
      return;
    }

    const c = cache.get(msg.content);
    if (c !== undefined) {
      fixes.set(msg.id, { orig: msg.content, info: c });
      if (c.changed) msg.content = c.shown;
      return;
    }

    requestSingle({
      id: msg.id,
      content: msg.content,
      channel_id: msg.channel_id || msg.channelId || channelId,
      guild_id: msg.guild_id || msg.guildId,
    });
  }

  function openCard(e) {
    const body = `YOU WROTE:\n${e.orig}\n\nFIXED ✓:\n${e.info.plain}`;
    try {
      const alerts = vendetta?.ui?.alerts || bunny?.ui?.alerts;
      if (alerts && typeof alerts.showConfirmationAlert === "function") {
        alerts.showConfirmationAlert({
          title: "✧ Korrektor ✧",
          content: body,
          confirmText: "OK",
          onConfirm: () => {},
          isDismissable: true,
        });
        return;
      }
    } catch (err) {}

    try {
      alert("✧ Korrektor ✧\n\n" + body);
    } catch (err2) {
      toast("Original: " + e.orig);
    }
  }

  function entryOf(message) {
    const e = message && fixes.get(message.id);
    return e && e.info.changed ? e : null;
  }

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
if (idx < 0) idx = -1;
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
patches.push(
before("dispatch", FluxDispatcher, ([event]) => {
try {
if (!event || !event.type) return;
if (event.type === "MESSAGE_CREATE" && event.message) {
processRawMessage(event.message, event.channelId, null, true, false);
} else if (event.type === "MESSAGE_UPDATE" && event.message) {
processRawMessage(event.message, event.channelId, null, false, true);
} else if (event.type === "LOAD_MESSAGES_SUCCESS" && Array.isArray(event.messages)) {
for (const m of event.messages) processRawMessage(m, event.channelId, event.messages, false, false);
}
} catch (e) {}
})
);
patchHoldMenu();
toast("Korrektor v2 loaded ✓");
},
onUnload() {
patches.forEach((u) => u());
patches.length = 0;
cache.clear();
bcache.clear();
fixes.clear();
pending.clear();
},
};
})()
