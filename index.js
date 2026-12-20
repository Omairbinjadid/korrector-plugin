(() => {
  // ---- settings (edit here) ----
  const SERVER = "https://fedora.tail6838a9.ts.net/correct";
  const TIMEOUT_MS = 8000;
  const MAX_LEN = 1000;
  const SHOW_ORIGINAL = false; // true = also add a tap-to-reveal black bar with the original under each corrected message

  const { findByName } = vendetta.metro;
  const { before, after } = vendetta.patcher;
  const { FluxDispatcher, React } = vendetta.metro.common;
  const { findByProps } = vendetta.metro;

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
  let warned = false;
  function toast(text) {
    try { vendetta.ui.toasts.showToast(text); } catch (e) {}
  }

  // underline changed words using Discord's own __underline__ markdown
  function mark(orig, fixed) {
    const a = orig.trim().split(/\s+/).filter(Boolean);
    const parts = fixed.split(/(\s+)/);
    const b = parts.filter((p) => p && !/^\s+$/.test(p));
    const n = a.length, m = b.length;
    const same = new Set();
    if (n * m > 40000) {
      b.forEach((t, i) => { if (a[i] === t) same.add(i); });
    } else {
      const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
      for (let i = n - 1; i >= 0; i--)
        for (let j = m - 1; j >= 0; j--)
          dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      for (let i = 0, j = 0; i < n && j < m; ) {
        if (a[i] === b[j]) { same.add(j); i++; j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
        else j++;
      }
    }
    let k = -1;
    return parts
      .map((p) => {
        if (!p || /^\s+$/.test(p)) return p;
        k++;
        if (same.has(k) || /[_*~|]/.test(p)) return p;
        return "__" + p + "__";
      })
      .join("");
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
        if (fixed !== orig) {
          fixed = mark(orig, fixed);
          if (SHOW_ORIGINAL && !/[|\n]/.test(orig)) fixed += "\n||" + orig + "||";
        }
        cache.set(orig, fixed);
        if (cache.size > 2000) cache.delete(cache.keys().next().value);
        fixes.set(id, { orig, fixed });
        if (fixed !== orig) rerender(msg);
      })
      .catch((e) => {
        failUntil = Date.now() + 15000;
        console.log("[Korrektor] server error", String(e));
        if (!warned) { warned = true; toast("Korrektor: server not reachable"); }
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


  // ---- hold a corrected message -> show the original ----
  function originalOf(message) {
    const e = message && fixes.get(message.id);
    return e && e.fixed !== e.orig ? e.orig : null;
  }
  function showOriginal(orig) {
    try {
      vendetta.ui.alerts.showConfirmationAlert({
        title: "Original message",
        content: orig,
        confirmText: "OK",
        onConfirm: () => {},
        isDismissable: true,
      });
    } catch (e) {
      toast("Original: " + orig);
    }
  }
  function patchHoldMenu() {
    let Sheet;
    try { Sheet = findByProps("openLazy", "hideActionSheet"); } catch (e) {}
    if (!Sheet) return;
    patches.push(
      before("openLazy", Sheet, ([component, key, args]) => {
        try {
          if (key !== "MessageLongPressActionSheet") return;
          const orig = originalOf(args && args.message);
          if (!orig) return;
          toast("Original: " + orig); // always works
          // best effort: add a "Show original" row into the menu
          if (!component || typeof component.then !== "function") return;
          component.then((instance) => {
            try {
              const unpatch = after("default", instance, (_, res) => {
                try {
                  React.useEffect(() => () => { unpatch(); }, []);
                  const rows = vendetta.utils.findInReactTree(res, (x) =>
                    Array.isArray(x) && x.some((el) => el && el.props &&
                      (el.props.message === "Copy Text" || el.props.label === "Copy Text")));
                  if (!rows) return;
                  const idx = rows.findIndex((el) => el && el.props &&
                    (el.props.message === "Copy Text" || el.props.label === "Copy Text"));
                  const base = rows[idx];
                  rows.splice(idx + 1, 0, React.cloneElement(base, {
                    key: "korrektor-original",
                    message: "Show original",
                    label: "Show original",
                    onPress: () => { try { Sheet.hideActionSheet(); } catch (e) {} showOriginal(orig); },
                  }));
                } catch (e) {}
              });
            } catch (e) {}
          });
        } catch (e) {}
      })
    );
  }

  return {
    onLoad() {
      const RowManager = findByName("RowManager");
      if (!RowManager) {
        console.log("[Korrektor] RowManager not found");
        toast("Korrektor: could not hook messages");
        return;
      }
      toast("Korrektor loaded");
      patchHoldMenu();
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
