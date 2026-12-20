(() => {
  const SERVER = "https://ts.net";
  const TIMEOUT_MS = 10000;
  const MAX_LEN = 1000;
  const MAX_STREAK = 8; // max consecutive messages from the same speaker to combine

  const { findByProps } = vendetta.metro;
  const { before, after } = vendetta.patcher;
  const { FluxDispatcher, React } = vendetta.metro.common;

  const SKIP = /<[@#:a\/][^>]*>|https?:\/\/|`|@everyone|@here/;
  const eligible = (t) =>
    typeof t === "string" &&
    t.trim().length >= 2 &&
    t.length <= MAX_LEN &&
    /[A-Za-z\u00C0-\u00FF]{2}/.test(t) &&
    !SKIP.test(t);

  const fixes = new Map();     // msgId -> { orig, info }
  const streaks = new Map();   // channelId -> { authorId, msgs: [{ id, orig, channel_id, guild_id }] }
  const seenCreates = new Set();
  let failUntil = 0;
  let warned = false;
  const patches = [];

  function toast(text) {
    try { vendetta.ui.toasts.showToast(text); } catch (e) {}
  }

  // Highlight changed words with ⟦word⟧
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
          channel_id: msg.channel_id,
          guild_id: msg.guild_id,
          content: shownText,
        },
        log_edit: false,
      });
    } catch (e) {}
  }

  // Split corrected full streak back into individual messages by each message's word count
  function splitByWordCount(items, correctedFull) {
    const words = correctedFull.trim().split(/\s+/).filter(Boolean);
    const counts = items.map((it) => it.orig.trim().split(/\s+/).filter(Boolean).length);
    const total = counts.reduce((a, b) => a + b, 0);
    if (words.length !== total) return null;

    const pieces = [];
    let idx = 0;
    for (const c of counts) {
      pieces.push(words.slice(idx, idx + c).join(" "));
      idx += c;
    }
    return pieces;
  }

  async function evaluateStreak(itemsSnapshot) {
    if (!itemsSnapshot.length || Date.now() < failUntil) return;
    try {
      const combined = itemsSnapshot.map((m) => m.orig.trim()).join(" ");
      const correctedFull = await ask(combined);

      let pieces = splitByWordCount(itemsSnapshot, correctedFull);
      if (!pieces) {
        // Fallback if server added/removed words: correct only the newest message on its own
        const latest = itemsSnapshot[itemsSnapshot.length - 1];
        const singleFixed = await ask(latest.orig);
        pieces = itemsSnapshot.map((m, idx) => (idx === itemsSnapshot.length - 1 ? singleFixed : m.orig));
      }

      itemsSnapshot.forEach((item, i) => {
        const info = makeInfo(item.orig, pieces[i]);
        const prev = fixes.get(item.id);
        const prevShown = prev ? prev.info.shown : item.orig;
        fixes.set(item.id, { orig: item.orig, info });
        if (info.shown !== prevShown) {
          rerender(item, info.shown);
        }
      });
    } catch (e) {
      failUntil = Date.now() + 15000;
      if (!warned) { warned = true; toast("Korrektor: server not reachable"); }
    }
  }

  function onNewMessage(msg, channelId) {
    if (!msg || !msg.id || typeof msg.content !== "string") return;
    if (seenCreates.has(msg.id)) return;
    seenCreates.add(msg.id);
    if (seenCreates.size > 3000) seenCreates.delete(seenCreates.keys().next().value);

    const cid = msg.channel_id || msg.channelId || channelId;
    const aid = msg.author && msg.author.id;
    if (!cid || !aid) return;

    // Reset streak whenever a different user speaks in this channel
    let streak = streaks.get(cid);
    if (!streak || streak.authorId !== aid) {
      streak = { authorId: aid, msgs: [] };
      streaks.set(cid, streak);
    }

    if (!eligible(msg.content)) {
      // Non-text/link/code breaks the sentence streak
      streak.msgs = [];
      return;
    }

    streak.msgs.push({
      id: msg.id,
      orig: msg.content,
      channel_id: cid,
      guild_id: msg.guild_id || msg.guildId,
    });
    if (streak.msgs.length > MAX_STREAK) streak.msgs.shift();

    // Evaluate the speaker's entire active streak together
    evaluateStreak([...streak.msgs]);
  }

  // ---- Persistent Popup ("Show original") ----
  function openCard(e) {
    const plainText = `YOU WROTE:\n${e.orig}\n\nFIXED ✓:\n${e.info.plain}`;
    try {
      const alerts = vendetta?.ui?.alerts || bunny?.ui?.alerts;
      if (alerts && typeof alerts.showConfirmationAlert === "function") {
        alerts.showConfirmationAlert({
          title: "✧ Korrektor ✧",
          content: plainText,
          confirmText: "OK",
          onConfirm: () => {},
          isDismissable: true,
        });
        return;
      }
    } catch (err) {}
    try { alert("✧ Korrektor ✧\n\n" + plainText); } catch (y) { toast("Original: " + e.orig); }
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
            // Only trigger on actual new messages (ignore Discord's internal MESSAGE_UPDATE noise)
            if (event.type === "MESSAGE_CREATE" && event.message) {
              onNewMessage(event.message, event.channelId);
            }
          } catch (e) {}
        })
      );

      patchHoldMenu();
      toast("Korrektor streak mode loaded ✓");
    },
    onUnload() {
      patches.forEach((u) => u());
      patches.length = 0;
      fixes.clear();
      streaks.clear();
      seenCreates.clear();
    },
  };
})()
s
