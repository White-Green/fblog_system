(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const fields = ["kind", "article", "author", "reaction", "search", "domain", "cursor"];
  const cache = new Map();
  let catalog = { articles: [], authors: [] };
  let page = null;
  let request = null;
  let detailTrigger = null;
  const dateFormat = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "short" });
  const timeZone = dateFormat.resolvedOptions().timeZone;
  const params = () => new URLSearchParams(location.search);
  const view = () => (params().get("view") === "followers" ? "followers" : "activities");
  const key = () => {
    const p = params();
    p.delete("item");
    p.sort();
    return p.toString();
  };
  const title = (slug) => catalog.articles.find((a) => a.slug === slug)?.title || slug;
  const authorName = (id) => catalog.authors.find((a) => a.id === id)?.name || id;
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  function button(text, onClick, className) {
    const element = node("button", text, className);
    element.type = "button";
    element.addEventListener("click", onClick);
    return element;
  }
  function safeUrl(value) {
    try {
      const url = new URL(value);
      return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
    } catch {
      return null;
    }
  }
  function externalLink(label, value, className) {
    const url = safeUrl(value);
    if (!url) return node("span", label, className);
    const a = node("a", label, className);
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  }
  function plainText(html) {
    // Template contents remain inert and are never attached to the document.
    const template = document.createElement("template");
    template.innerHTML = html || "";
    template.content.querySelectorAll("script, style, iframe, object, embed").forEach((e) => e.remove());
    template.content.querySelectorAll("br").forEach((e) => e.replaceWith("\n"));
    template.content.querySelectorAll("p, div, li, blockquote").forEach((e) => e.append("\n"));
    return template.content.textContent.trim();
  }
  function articleUrl(slug) {
    return `${location.origin}/articles/${slug.split("/").map(encodeURIComponent).join("/")}`;
  }
  function date(value) {
    const d = new Date(value);
    return Number.isNaN(d.valueOf()) ? "日時不明" : dateFormat.format(d);
  }
  function navigate(changes, { reset = true, scroll = true } = {}) {
    history.replaceState({ ...history.state, scroll: window.scrollY }, "", location.href);
    const p = params();
    if (reset) {
      p.delete("cursor");
      p.delete("item");
    }
    Object.entries(changes).forEach(([name, value]) => (value ? p.set(name, value) : p.delete(name)));
    history.pushState({ scroll: scroll ? 0 : window.scrollY }, "", `/admin${p.size ? `?${p}` : ""}`);
    load(false);
    if (scroll) window.scrollTo({ top: 0 });
  }
  function selectArticle(slug) {
    navigate({ article: slug, reaction: "" });
  }
  function openDetail(item) {
    detailTrigger = `${item.kind}:${item.id}`;
    navigate({ item: `${item.kind}:${item.id}` }, { reset: false, scroll: false });
    $("detail").focus();
  }
  function closeDetail() {
    const p = params();
    p.delete("item");
    history.replaceState(history.state, "", `/admin${p.size ? `?${p}` : ""}`);
    $("detail").hidden = true;
    $("detail").removeAttribute("aria-modal");
    document.body.classList.remove("detail-open");
    const trigger = [...document.querySelectorAll("[data-activity]")].find((e) => e.dataset.activity === detailTrigger);
    (trigger || $("page-title")).focus();
  }
  function renderDetail() {
    const selected = params().get("item");
    const item = page?.items.find((item) => `${item.kind}:${item.id}` === selected);
    const panel = $("detail");
    panel.replaceChildren();
    panel.hidden = !item;
    document.body.classList.toggle("detail-open", Boolean(item));
    panel.setAttribute("role", window.matchMedia("(max-width:900px)").matches ? "dialog" : "complementary");
    if (item && window.matchMedia("(max-width:900px)").matches) panel.setAttribute("aria-modal", "true");
    else panel.removeAttribute("aria-modal");
    if (!item) return;
    panel.tabIndex = -1;
    const head = node("div", undefined, "detail-head");
    head.append(node("h2", item.kind === "comment" ? "コメント" : "リアクション"), button("閉じる", closeDetail));
    panel.append(head, node("p", title(item.article)), externalLink(item.actor, item.actor, "actor"));
    panel.append(
      node(
        "p",
        item.unavailable
          ? "本文を取得できませんでした。再読み込みしてお試しください。"
          : item.kind === "comment"
            ? plainText(item.content)
            : item.content || "いいね",
        "entry-body",
      ),
    );
    const dl = node("dl");
    dl.append(node("dt", `取込日時（${timeZone}）`), node("dd", date(item.received_at)));
    if (item.published_at) dl.append(node("dt", `投稿日時（${timeZone}）`), node("dd", date(item.published_at)));
    panel.append(dl);
    const links = node("div", undefined, "detail-links");
    links.append(externalLink("公開記事を開く ↗", articleUrl(item.article)));
    if (item.kind === "comment") links.append(externalLink("元投稿を開く ↗", item.id));
    panel.append(links);
  }
  function renderActivity(item) {
    const card = node("article", undefined, "entry");
    const head = node("div", undefined, "entry-top");
    head.append(
      node("span", item.kind === "comment" ? "コメント" : "リアクション", "tag"),
      button(title(item.article), () => selectArticle(item.article), "article-button"),
    );
    card.append(head, externalLink(item.actor, item.actor, "actor"));
    const text = item.unavailable
      ? "本文を取得できませんでした。"
      : item.kind === "comment"
        ? plainText(item.content)
        : item.content || "いいね";
    card.append(
      node("p", text || "（本文なし）", `entry-body ${item.kind === "comment" ? "excerpt" : "reaction-content"}`),
    );
    const bottom = node("div", undefined, "entry-bottom");
    const time = node("time", `取込 ${date(item.received_at)}`);
    time.dateTime = new Date(item.received_at).toISOString();
    const detail = button(item.kind === "comment" ? "全文・詳細を読む" : "詳細を見る", () => openDetail(item));
    detail.dataset.activity = `${item.kind}:${item.id}`;
    bottom.append(time, detail);
    card.append(bottom);
    return card;
  }
  function renderFollower(item) {
    const card = node("article", undefined, "entry");
    card.append(externalLink(item.actor, item.actor, "actor"), node("p", item.domain, "subtext"));
    card.append(node("p", `フォロー先：${item.authors.map(authorName).join("、")}`, "authors"));
    return card;
  }
  function syncControls() {
    const p = params(),
      followers = view() === "followers";
    $("page-title").textContent = followers ? "フォロワー" : "反応";
    $("page-title").tabIndex = -1;
    document.title = `${$("page-title").textContent} | Fブログ 管理`;
    $("page-description").textContent = followers
      ? "ブログをフォローしているアカウント。"
      : "記事に届いたコメントとリアクション。";
    document.querySelectorAll("[data-view]").forEach((a) => {
      if (a.dataset.view === view()) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    $("kind-filters").hidden = followers;
    $("article-field").hidden = followers;
    $("search-field").hidden = !followers;
    $("domain-field").hidden = !followers;
    $("author-field").hidden = catalog.authors.length < 2 && !p.get("author");
    if (p.get("author") && ![...$("author").options].some((o) => o.value === p.get("author")))
      $("author").append(new Option(p.get("author"), p.get("author")));
    for (const field of ["article", "author", "search", "domain"]) $(field).value = p.get(field) || "";
    document
      .querySelectorAll("[data-kind]")
      .forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.kind === (p.get("kind") || ""))));
    const selected = $("selected-article");
    selected.replaceChildren();
    selected.hidden = followers || !p.get("article");
    if (!selected.hidden)
      selected.append(
        node("strong", title(p.get("article"))),
        externalLink("公開記事 ↗", articleUrl(p.get("article"))),
        button("記事の絞り込みを解除", () => selectArticle(""), "quiet"),
      );
    $("first-page").hidden = !p.get("cursor");
  }
  function render(result) {
    page = result.data;
    syncControls();
    const followers = view() === "followers";
    $("summary").textContent =
      `${page.items.length}件を表示 / 対象 ${page.total.toLocaleString()}${followers ? "アカウント" : "件"}`;
    $("updated").textContent = `最終取得 ${date(result.at)}（${timeZone}）`;
    $("history-warning").hidden = followers || page.history_complete;
    const results = $("results");
    results.replaceChildren(...page.items.map(followers ? renderFollower : renderActivity));
    if (!page.items.length) {
      const filtered = ["article", "author", "kind", "reaction", "search", "domain", "cursor"].some((name) =>
        params().get(name),
      );
      results.append(
        node(
          "p",
          filtered
            ? "この条件に一致する情報はありません。"
            : followers
              ? "まだフォロワーはいません。"
              : page.history_complete
                ? "まだ反応はありません。"
                : "取り込み済みの反応はありません。",
          "empty",
        ),
      );
    }
    $("next-page").hidden = !page.next_cursor;
    const reactions = $("reaction-filters");
    reactions.replaceChildren();
    reactions.hidden = followers || !params().get("article") || !page.reactions?.length;
    if (!reactions.hidden) {
      if (params().get("reaction")) reactions.append(button("すべての種類", () => navigate({ reaction: "" })));
      for (const entry of page.reactions) {
        const label = entry.reaction || "いいね";
        const b = button(`${label} · ${entry.count}件`, () =>
          navigate({ kind: "reaction", reaction: JSON.stringify(entry.reaction) }),
        );
        b.setAttribute("aria-pressed", String(params().get("reaction") === JSON.stringify(entry.reaction)));
        reactions.append(b);
      }
    }
    renderDetail();
  }
  async function getJson(url, signal) {
    const response = await fetch(url, { credentials: "same-origin", cache: "no-store", signal });
    if (!response.ok)
      throw new Error(
        response.status === 400
          ? "条件またはページ情報が無効です。「先頭に戻る」で再取得してください。"
          : "取得できませんでした。時間をおいて再試行してください。",
      );
    if (!response.headers.get("content-type")?.includes("application/json"))
      throw new Error("管理者認証を確認して、画面を再読み込みしてください。");
    return response.json();
  }
  async function load(force = false) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    syncControls();
    const requestKey = key();
    const previous = cache.get(requestKey);
    $("error").hidden = true;
    if (previous) {
      render(previous);
      if (!force) {
        $("results").setAttribute("aria-busy", "false");
        $("refresh").disabled = false;
        return;
      }
    } else {
      page = null;
      $("results").replaceChildren(node("p", "読み込み中…", "empty"));
      $("summary").textContent = "読み込み中…";
      $("updated").textContent = "";
      $("next-page").hidden = true;
      $("history-warning").hidden = true;
      $("reaction-filters").hidden = true;
      $("detail").hidden = true;
      document.body.classList.remove("detail-open");
    }
    $("results").setAttribute("aria-busy", "true");
    $("refresh").disabled = true;
    try {
      const query = new URLSearchParams();
      for (const field of fields) if (params().get(field)) query.set(field, params().get(field));
      const data = await getJson(`/admin/api/${view()}?${query}`, controller.signal);
      if (requestKey !== key() || controller.signal.aborted) return;
      const result = { data, at: Date.now() };
      if (cache.size >= 30) cache.delete(cache.keys().next().value);
      cache.set(requestKey, result);
      render(result);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!previous) {
        $("results").replaceChildren();
        $("summary").textContent = "取得失敗";
      }
      const box = $("error");
      box.replaceChildren(
        node("span", `${previous ? "表示中の内容を更新できませんでした。" : ""}${error.message}`),
        button("再試行", () => load(true)),
      );
      if (params().get("cursor")) box.append(button("先頭に戻る", () => navigate({ cursor: "" })));
      box.hidden = false;
    } finally {
      if (!controller.signal.aborted) {
        $("results").setAttribute("aria-busy", "false");
        $("refresh").disabled = false;
      }
    }
  }
  document.querySelectorAll("[data-view]").forEach((a) =>
    a.addEventListener("click", (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigate(
        Object.fromEntries([
          ...fields.map((f) => [f, ""]),
          ["view", a.dataset.view === "followers" ? "followers" : ""],
        ]),
      );
    }),
  );
  document
    .querySelectorAll("[data-kind]")
    .forEach((b) => b.addEventListener("click", () => navigate({ kind: b.dataset.kind, reaction: "" })));
  $("filter-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const articleValue = $("article").value.trim();
    const article = catalog.articles.find((a) => a.title === articleValue)?.slug || articleValue;
    navigate(
      view() === "followers"
        ? { search: $("search").value.trim(), domain: $("domain").value.trim(), author: $("author").value }
        : { article, author: $("author").value, reaction: "" },
    );
  });
  $("clear").addEventListener("click", () => navigate(Object.fromEntries(fields.map((f) => [f, ""]))));
  $("refresh").addEventListener("click", () => {
    const current = cache.get(key());
    cache.clear();
    if (params().get("cursor")) navigate({ cursor: "" });
    else {
      if (current) cache.set(key(), current);
      load(true);
    }
  });
  $("next-page").addEventListener("click", () => {
    if (page?.next_cursor) navigate({ cursor: page.next_cursor, item: "" }, { reset: false });
  });
  $("first-page").addEventListener("click", () => navigate({ cursor: "" }));
  window.addEventListener("popstate", () => {
    load(false);
    requestAnimationFrame(() => window.scrollTo({ top: history.state?.scroll || 0 }));
  });
  document.addEventListener("keydown", (event) => {
    if ($("detail").hidden) return;
    if (event.key === "Escape") closeDetail();
    if (event.key === "Tab" && window.matchMedia("(max-width:900px)").matches) {
      const controls = [...$("detail").querySelectorAll("button, a[href]")];
      const first = controls[0],
        last = controls.at(-1);
      if (event.shiftKey && (document.activeElement === first || document.activeElement === $("detail"))) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
  });
  load();
  getJson("/admin/api/catalog")
    .then((value) => {
      catalog = value;
      $("articles").replaceChildren(
        ...catalog.articles.map((a) => {
          const option = node("option");
          option.value = a.slug;
          option.label = a.title;
          return option;
        }),
      );
      $("author").replaceChildren(
        new Option("すべての著者", ""),
        ...catalog.authors.map((a) => new Option(a.name, a.id)),
      );
      const selectedAuthor = params().get("author");
      if (selectedAuthor && !catalog.authors.some((a) => a.id === selectedAuthor))
        $("author").append(new Option(selectedAuthor, selectedAuthor));
      const cached = cache.get(key());
      if (cached) render(cached);
      else syncControls();
    })
    .catch(() => {
      $("catalog-warning").hidden = false;
    });
})();
