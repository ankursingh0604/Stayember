// The setup guide: see how Stayember works, pick models, connect them, test them.
// Connecting itself is done by the dialogs in app.js.
const FEW = 3; // enough for one limit never to stop everything
const STEPS = ["How it works", "Pick models", "Connect", "Ready"];
const PROVIDERS = {
  openai: { name: "ChatGPT", how: "Needs ChatGPT Plus or Pro, OpenAI doesn't allow this with the Free or Go plan" },
  "claude-code": { name: "Claude", how: "Sign in with your own Claude plan, such as Pro or Max" },
  gemini: { name: "Gemini", how: "Free, sign in with Google and copy one key", connect: "Sign in with Google" },
  zai: { name: "GLM by Z.ai", how: "Free, continue with Google and copy one key" },
  groq: { name: "Groq", how: "Free, continue with Google and copy one key" },
  openrouter: { name: "OpenRouter", how: "Free, continue with Google, then Authorize" },
  online: { name: "Free online model", how: "Nothing to sign up for" },
  local: { name: "This computer", how: "One download of 1 to 3 GB that Stayember installs for you" },
  anthropic: { name: "Claude API", how: "Paste your own API key in Models" },
};
const keyOf = (m) => `${m.provider}|${m.model}`;
// What a model runs on, in the words shown to the user.
const needs = (m) => (m.tier === "free" ? "Free" : `${PROVIDERS[m.provider].name.replace(/ API$/, "")} ${m.provider === "openai" ? "Plus or Pro" : m.needs === "plan" ? "plan" : "API key"}`);
// A connected model that can take over from the picks: another account first, since models on
// one account run out together. Never one the service bills for, or the often busy online one.
export function spareFor(picks, models) {
  const open = models.filter((m) => m.connected && m.needs !== "key" && m.provider !== "online" && !picks.some((p) => keyOf(p) === keyOf(m)));
  return open.find((m) => !picks.some((p) => p.provider === m.provider)) || open[0] || null;
}
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function createOnboarding(ctx) {
  const { $, el, logo, brandOf, api, statusLine, plain } = ctx;
  let step = 0;
  let picks = []; // catalog models, main first
  let catalog = null;
  let loadError = "";
  let filter = "all";
  let query = "";
  let extra = null; // an account to show on Connect even if none of its models is picked
  let tests = new Map(); // model key -> { busy } | { text, ms } | { error }
  let demoTimer = null;
  let loadRun = 0;
  const claude = { status: el("div", { className: "ob-status" }), btn: null };

  const most = () => ctx.getState().maxModels;
  const connected = (p) => !!ctx.getState().accounts[p]?.connected;
  const btn = (className, textContent, onclick, props = {}) => el("button", { type: "button", className, textContent, onclick, ...props });
  const save = () => sessionStorage.setItem("stayember.obstate", JSON.stringify({ step, picks, extra }));

  // ------------------------------------------------------------ opening and closing
  function open({ step: at = 0, show = null, resume = false } = {}) {
    let saved = null;
    if (resume) {
      try {
        saved = JSON.parse(sessionStorage.getItem("stayember.obstate"));
      } catch {}
    }
    const s = ctx.getState();
    const current = [s.primary, ...s.backups].filter((m) => m && m.model != null && connected(m.provider));
    picks = (saved?.picks || current).slice(0, most());
    step = saved?.step ?? at;
    extra = saved?.extra ?? show;
    filter = "all";
    query = "";
    tests = new Map();
    sessionStorage.setItem("stayember.ob", "open");
    if (!resume) $("#ob-note").textContent = "";
    $("#onboard").hidden = false;
    render();
    load();
  }
  function close() {
    clearInterval(demoTimer);
    loadRun++;
    sessionStorage.setItem("stayember.ob", "closed");
    sessionStorage.removeItem("stayember.obstate");
    $("#onboard").hidden = true;
    ctx.done();
  }

  async function load() {
    const run = ++loadRun;
    try {
      const next = await api("/api/catalog");
      if (run !== loadRun) return;
      catalog = next;
      loadError = "";
      // Accounts report their real models once connected. A pick that isn't among them
      // becomes the closest thing: the first model of the same account and kind, so a free pick
      // never turns into one the service bills for.
      const seen = new Set();
      picks = picks
        .map((p) => catalog.models.find((m) => keyOf(m) === keyOf(p)) || (catalog.missing.includes(p.provider) ? p : catalog.models.find((m) => m.provider === p.provider && m.tier === p.tier && !seen.has(keyOf(m)) && !picks.some((q) => keyOf(q) === keyOf(m)))))
        .filter((m) => m && !seen.has(keyOf(m)) && seen.add(keyOf(m)));
    } catch (e) {
      if (run !== loadRun) return;
      loadError = e.message;
    }
    if (step !== 0) render();
  }

  function go(n) {
    step = n;
    render();
    $("#ob-body").scrollTop = 0;
    $("#ob-title")?.focus();
  }

  // Called by app.js after any account connects or a download moves on.
  function accountsChanged(reload = true) {
    if (reload) load();
    if (step === 2 || (reload && step === 3)) render();
  }

  // ------------------------------------------------------------ frame
  function render() {
    clearInterval(demoTimer);
    save();
    $("#ob-steps").replaceChildren(
      ...STEPS.map((name, i) => {
        const b = btn(`ob-step${i === step ? " on" : i < step ? " past" : ""}`, "", () => go(i), { disabled: i > step && !canReach(i) });
        b.append(el("i", { textContent: i < step ? "✓" : String(i + 1) }), el("span", { textContent: name }));
        if (i === step) b.setAttribute("aria-current", "step");
        return el("li", {}, b);
      }),
    );
    const views = [viewDemo, viewPick, viewConnect, viewReady];
    const { scrollTop } = $("#ob-body");
    $("#ob-body").replaceChildren(...views[step]());
    $("#ob-body").scrollTop = scrollTop;
    renderFoot();
  }
  const ready = () => picks.filter((m) => connected(m.provider));
  const canReach = (i) => i <= 1 || (i === 2 ? picks.length > 0 || !!extra : ready().length > 0);

  function renderFoot() {
    const back = step ? btn("ghost-btn", "Back", () => go(step - 1)) : btn("ghost-btn", "Skip setup", close);
    const wait = picks.length - ready().length;
    const next = [
      () => btn("primary-btn", "Pick my models", () => go(1)),
      () => btn("primary-btn", picks.length ? `Continue with ${picks.length} model${picks.length > 1 ? "s" : ""}` : "Pick at least one", () => go(2), { disabled: !picks.length }),
      () =>
        picks.length
          ? btn("primary-btn", !ready().length ? "Connect at least one" : wait ? `Continue without ${wait === 1 ? "the last one" : `the other ${wait}`}` : "Continue", () => go(3), { disabled: !ready().length })
          : btn("primary-btn", "Pick models", () => go(1)),
      () => btn("primary-btn", "Start working", finish, { id: "ob-finish", disabled: !ready().length }),
    ][step]();
    $("#ob-foot").replaceChildren(back, el("span", { className: "grow" }), next);
  }
  const head = (title, sub) => el("div", { className: "ob-head" }, el("h2", { id: "ob-title", tabIndex: -1, textContent: title }), el("p", { className: "dim", textContent: sub }));

  // ------------------------------------------------------------ 1. how it works, as something to play with
  const STORY = "Here is your study plan. Week one covers the basics, with a short quiz every evening. Week two moves on to practice papers, and week three is for the topics you found hardest. Keep Sundays free, because rest helps you remember more. ".split(" ");
  function viewDemo() {
    const names = [["claude", "Claude"], ["gemini", "Gemini"], ["zhipu", "GLM"]];
    let on = 0; // which model is answering
    let word = 0;
    const nodes = names.map(([brand, label]) => el("div", { className: "demo-node" }, logo(brand, 40), el("b", { textContent: label }), el("span", { className: "small" })));
    const text = el("p", { className: "demo-text" });
    const say = el("p", { className: "small", role: "status" });
    const act = btn("primary-btn", "", null);
    const paint = () => {
      nodes.forEach((n, i) => {
        n.className = `demo-node${i === on ? " on" : i < on ? " out" : ""}`;
        n.lastChild.textContent = i === on ? "Answering" : i < on ? "Out of usage" : "Standing by";
      });
      act.textContent = on < 2 ? "Use up its limit" : "Reset the limits";
      say.textContent = ["Try it, use up the limit while it's writing", "Gemini carried on from the same word", "GLM took over, and Claude comes back when the limits reset"][on];
    };
    const write = () => {
      if (word >= STORY.length) {
        word = 0;
        text.replaceChildren();
      }
      let part = text.lastChild;
      if (!part || part.dataset.by !== String(on)) {
        part = el("span", { className: `by${on}` });
        part.dataset.by = String(on);
        text.append(part);
      }
      part.append(`${STORY[word++]} `);
    };
    act.onclick = () => {
      on = (on + 1) % 3;
      paint();
      if (calm()) for (let i = 0; i < 8; i++) write();
    };
    paint();
    for (let i = 0; i < 6; i++) write();
    if (!calm()) demoTimer = setInterval(write, 260);
    return [
      head("Your work keeps going when a limit runs out", "When one model runs out, the next one finishes the same reply"),
      el("div", { className: "demo" }, el("div", { className: "demo-chain" }, ...nodes), text, el("div", { className: "demo-act" }, act, say)),
    ];
  }

  // ------------------------------------------------------------ 2. every model, pick some
  function toggle(m) {
    const i = picks.findIndex((p) => keyOf(p) === keyOf(m));
    if (i >= 0) picks.splice(i, 1);
    else if (picks.length >= most()) return flash();
    else picks.push(m);
    refreshPick();
  }
  function flash() {
    const n = $("#ob-hint");
    n.textContent = `You have ${most()} already, remove one to add another`;
    n.classList.add("bad");
  }
  function refreshPick() {
    save();
    const at = document.activeElement?.dataset?.key;
    $("#ob-hint").replaceWith(hint());
    $("#ob-models").replaceWith(modelList());
    renderFoot();
    if (at) [...document.querySelectorAll("#ob-models [data-key]")].find((n) => n.dataset.key === at)?.focus();
  }
  // Models from different services, so one limit never stops them all: every account that is
  // already connected, and others until there are three. Strongest first.
  function suggest() {
    const list = catalog.models;
    const own = list.find((m) => m.needs === "plan" && m.connected);
    const first = (p) => list.find((m) => m.provider === p && m.tier === "free");
    const all = [own, ...["gemini", "openrouter", "zai", "groq", "local"].map(first)].filter(Boolean);
    const easy = [own, ...["gemini", "openrouter", "local", "zai"].map(first)].filter(Boolean); // the least to sign up for
    const use = new Set(all.filter((m) => m.connected));
    for (const m of easy) if (use.size < FEW) use.add(m);
    picks = all.filter((m) => use.has(m)).slice(0, most());
    refreshPick();
  }

  function hint() {
    const shared = new Set(picks.map((p) => p.provider)).size < picks.length;
    const text = shared ? "Some of these share one account and can run out together, so mixing services is safer" : picks.length ? `${picks.length} of ${most()} picked` : "";
    return el("p", { id: "ob-hint", className: "small dim", role: "status", textContent: text });
  }

  function tile(m) {
    const on = picks.some((p) => keyOf(p) === keyOf(m));
    const b = btn(`tile ${m.tier}${on ? " on" : ""}`, "", () => toggle(m));
    b.dataset.key = keyOf(m);
    b.setAttribute("aria-pressed", String(on));
    b.append(
      logo(brandOf(m.provider, m.model, m.name), 32),
      el("span", { className: "g" }, el("b", { textContent: m.name }), el("span", { className: "small dim", textContent: m.about })),
      el("span", { className: `tile-tag ${m.tier}`, textContent: needs(m) }),
    );
    return b;
  }
  function modelList() {
    const box = el("div", { id: "ob-models" });
    if (!catalog) {
      box.append(loadError ? el("p", { className: "bad" }, `Couldn't load the models: ${plain(loadError)} `, btn("ghost-btn", "Try again", load)) : el("p", { className: "dim" }, el("span", { className: "spinner" }), " Loading every model…"));
      return box;
    }
    const q = query.trim().toLowerCase();
    const match = (m) => !q || `${m.name} ${m.about} ${PROVIDERS[m.provider]?.name}`.toLowerCase().includes(q);
    const group = (tier, title, sub) => {
      const list = catalog.models.filter((m) => m.tier === tier && match(m));
      if (list.length && (filter === "all" || filter === tier)) box.append(el("div", { className: "tile-head" }, el("h3", { textContent: title }), el("span", { className: "small dim", textContent: sub })), el("div", { className: "tiles" }, ...list.map(tile)));
    };
    group("free", "Free", "No card needed");
    group("own", "Better models", "These run on your own plan or API key, and Stayember itself is free");
    if (!box.children.length) box.append(el("p", { className: "dim", textContent: "No model matches that" }));
    if (catalog.missing.includes("openrouter")) box.append(el("p", { className: "small dim" }, "OpenRouter's free models couldn't be loaded right now ", btn("fm-link inline", "Try again", load)));
    return box;
  }
  function viewPick() {
    const count = (t) => (catalog ? catalog.models.filter((m) => t === "all" || m.tier === t).length : "");
    const tabs = [["all", "All"], ["free", "Free"], ["own", "Better"]].map(([id, name]) => {
      const b = btn(`seg-btn${filter === id ? " active" : ""}`, `${name} ${count(id)}`.trim(), () => {
        filter = id;
        for (const t of b.parentNode.children) t.classList.toggle("active", t === b), t.setAttribute("aria-pressed", String(t === b));
        $("#ob-models").replaceWith(modelList());
      });
      b.setAttribute("aria-pressed", String(filter === id));
      return b;
    });
    const search = el("input", { type: "text", placeholder: "Search models", ariaLabel: "Search models", value: query });
    search.oninput = () => {
      query = search.value;
      $("#ob-models").replaceWith(modelList());
    };
    return [
      head(`Pick up to ${most()} models`, "Stayember uses them in the order you pick them, and moves to the next when one runs out"),
      el("div", { className: "pick-bar" }, el("div", { className: "seg" }, ...tabs), search, el("span", { className: "grow" }), btn("ghost-btn", "Pick for me", suggest, { disabled: !catalog })),
      hint(),
      modelList(),
    ];
  }

  // ------------------------------------------------------------ 3. connect what was picked
  const billedNote = (list) => el("span", { className: "small", textContent: `${list ? `${list.map((m) => m.name).join(" and ")} ${list.length > 1 ? "need" : "needs"}` : "Needs"} a key with billing turned on, and Google charges you for what you use` });
  function connectRow(p) {
    const info = PROVIDERS[p];
    const mine = picks.filter((m) => m.provider === p);
    const billed = p === "gemini" ? mine.filter((m) => m.needs === "key") : [];
    const on = connected(p);
    const st = p === "local" ? ctx.localStatus() : null;
    const busy = st && ["checking", "installing", "starting", "downloading"].includes(st.phase);
    let action;
    if (on) action = el("span", { className: "ok small", textContent: "✓ Connected" });
    else if (busy) action = el("span", { className: "spinner" });
    else if (p === "claude-code") {
      claude.btn ||= btn("primary-btn", "Connect", () => ctx.setupClaude(claude.status, claude.btn));
      action = claude.btn;
    } else action = btn("primary-btn", p === "local" ? (st.phase === "error" ? "Try again" : "Download") : p === "online" ? "Turn on" : info.connect || "Connect", () => (p === "local" ? ctx.startLocalSetup() : p === "online" ? ctx.openFreeSetup() : ctx.connect(p)));
    if (on && p === "claude-code") claude.btn = null;
    const sub = st && (busy || st.phase === "error") ? plain(st.message) : on ? mine.map((m) => m.name).join(", ") || info.name : billed.length ? "Sign in with Google and copy one key" : info.how;
    return el(
      "div",
      { className: `conn${on ? " on" : ""}` },
      logo(mine[0] ? brandOf(p, mine[0].model, mine[0].name) : brandOf(p), 40),
      el(
        "div",
        { className: "g" },
        el("b", { textContent: info.name }),
        el("span", { className: `small ${st?.phase === "error" && !on ? "bad" : "dim"}`, textContent: sub }),
        !on && mine.length ? el("span", { className: "small dim", textContent: `For ${mine.map((m) => m.name).join(", ")}` }) : null,
        billed.length ? billedNote(billed) : null,
        busy && st.phase === "downloading" ? el("div", { className: "bar" }, el("i", { style: `width:${st.pct || 0}%` })) : null,
        p === "claude-code" && !on ? claude.status : null,
      ),
      action,
    );
  }
  function viewConnect() {
    const list = [...new Set([...picks.map((m) => m.provider), ...(extra ? [extra] : [])])];
    const left = list.filter((p) => !connected(p)).length;
    return [
      head(left ? `Connect ${left === 1 ? "one account" : `${left} accounts`}` : "Everything is connected", left ? "You only do this once, and keys and sign-ins stay on this computer" : "Next, see each model answer"),
      el("div", { className: "conns" }, ...list.map(connectRow)),
      el("p", { className: "small dim" }, "Messages go only to the services you connect ", el("a", { href: "/privacy.html", target: "_blank", rel: "noopener", textContent: "How your data is handled" })),
    ];
  }

  // ------------------------------------------------------------ 4. test and start
  async function testAll() {
    const mine = tests;
    await Promise.all(
      ready().map(async (m) => {
        mine.set(keyOf(m), { busy: true });
        paintReady();
        try {
          mine.set(keyOf(m), await api("/api/setup/test", { provider: m.provider, model: m.model, name: m.name }));
        } catch (e) {
          mine.set(keyOf(m), { error: e.message });
        }
        if (mine === tests) paintReady();
      }),
    );
  }
  const paintReady = () => step === 3 && render();
  function viewReady() {
    const list = ready();
    const busy = [...tests.values()].some((t) => t.busy);
    const rows = list.map((m) => {
      const t = tests.get(keyOf(m));
      const result = !t ? null : t.busy ? statusLine("busy", "Asking it to say hello…") : t.error ? statusLine("bad", t.error) : statusLine("ok", `“${t.text}” (${(t.ms / 1000).toFixed(1)} s)`);
      return el("div", { className: `conn${t?.text ? " on" : ""}` }, logo(brandOf(m.provider, m.model, m.name), 40), el("div", { className: "g" }, el("b", { textContent: m.name }), m.provider === "gemini" && m.needs === "key" ? billedNote() : null, result ? el("div", { className: "ob-status" }, result) : null));
    });
    // With one model nothing takes over, which is what Stayember is for, so offer a second.
    let alone = null;
    if (list.length === 1 && catalog) {
      const spare = spareFor(picks, catalog.models);
      const add = spare && picks.length < most() ? btn("ghost-btn", `Add ${spare.name}`, () => (picks.push(spare), render())) : btn("ghost-btn", "Pick another model", () => go(1));
      alone = el("div", { className: "conn alone" }, el("div", { className: "g" }, el("b", { textContent: "Nothing takes over when it runs out" }), el("span", { className: "small dim", textContent: spare ? `${spare.name} is connected but not in use` : "Add a free model as a backup" })), add);
    }
    const skipped = picks.filter((m) => !connected(m.provider));
    return [
      head("You're ready", list.length > 1 ? "Stayember uses them in this order and switches by itself" : "This model does your work"),
      el("div", { className: "conns" }, ...rows, ...(alone ? [alone] : [])),
      skipped.length ? el("p", { className: "small dim", textContent: `Not connected, so left out: ${skipped.map((m) => m.name).join(", ")}` }) : null,
      el("div", { className: "ready-act" }, btn("ghost-btn", tests.size ? "Test again" : "Test my models", testAll, { disabled: busy || !list.length }), btn("ghost-btn", "Bring my old ChatGPT or Claude chats", ctx.importChats)),
    ].filter(Boolean);
  }
  async function finish() {
    const b = $("#ob-finish");
    b.disabled = true;
    try {
      ctx.setState(await api("/api/setup", { picks: ready().map(({ provider, model, name }) => ({ provider, model, name })) }));
      close();
      ctx.notice("All set, you can change your models any time in Setup or Models");
    } catch (e) {
      b.disabled = false;
      ctx.notice(e.message, true);
    }
  }

  $("#ob-skip").onclick = close;
  return { open, close, accountsChanged };
}
