(() => {
  // ---- settings (edit here) ----
  const SERVER = "https://fedora.tail6838a9.ts.net/correct";
  const TIMEOUT_MS = 8000;
  const MAX_LEN = 1000;

  const { findByName } = vendetta.metro;
  const { before } = vendetta.patcher;
  const { FluxDispatcher } = vendetta.metro.common;

  // skip messages with mentions, custom emoji, links, code (server would mangle them)
  const SKIP = /<[@#:a\/][^>]*>|https?:\/\/|`|@everyone|@here/;
  const eligible = (t) =>
    typeof t === "string" && t.length >= 3 && t.length <= MAX_LEN &&
    /[A-Za-z\u00C0-\u00FF]{2}/.test(t) && !SKIP.test(t);

  const cache = new Map();    // original text -> corrected text
  const fixes = new Map();    // message id -> { orig, fixed }
  const pending = new Set();  // message ids being requested
  let failUntil = 0;          // server down: stop hammering it for a bit
  const patches = [];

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

  function rerender(msg) {
    try {
      FluxDispatcher.dispatch({
        type: "MESSAGE_UPDATE",
        message: {
          id: msg.id,
          channel_id: msg.channelId || msg.channel_id,
          guild_id: msg.guildId || msg.guild_id,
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
    if (pending.has(id) || Date.now() < failUntil) return;
    pending.add(id);
    ask(orig)
      .then((fixed) => {
        fixed = (fixed || "").trim() || orig;
        cache.set(orig, fixed);
        if (cache.size > 2000) cache.delete(cache.keys().next().value);
        fixes.set(id, { orig, fixed });
        if (fixed !== orig) rerender(msg);
      })
      .catch((e) => {
        failUntil = Date.now() + 15000;
        console.log("[Korrektor] server error", String(e));
      })
      .finally(() => pending.delete(id));
  }

  function handle(msg) {
    const e = fixes.get(msg.id);
    if (e && (msg.content === e.orig || msg.content === e.fixed)) {
      if (msg.content !== e.fixed) msg.content = e.fixed; // display only
      return;
    }
    if (!eligible(msg.content)) return;
    const c = cache.get(msg.content);
    if (c !== undefined) {
      fixes.set(msg.id, { orig: msg.content, fixed: c });
      msg.content = c;
      return;
    }
    request(msg);
  }

  return {
    onLoad() {
      const RowManager = findByName("RowManager");
      if (!RowManager) {
        console.log("[Korrektor] RowManager not found");
        return;
      }
      patches.push(
        before("generate", RowManager.prototype, ([data]) => {
          if (!data || data.rowType !== 1 || !data.message) return;
          try { handle(data.message); } catch (e) {}
        })
      );
    },
    onUnload() {
      patches.forEach((u) => u());
      patches.length = 0;
      cache.clear();
      fixes.clear();
      pending.clear();
    },
  };
})()
