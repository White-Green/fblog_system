(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const fields = ["kind", "article", "author", "search", "domain", "cursor"];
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
    if (value === null || value === undefined) return "日時不明";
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
    navigate({ article: slug, author: "", search: "", domain: "" });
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
    dl.append(node("dt", `受信処理日時（${timeZone}）`), node("dd", date(item.received_at)));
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
    const time = node("time", `受信処理 ${date(item.received_at)}`);
    if (item.received_at != null) time.dateTime = new Date(item.received_at).toISOString();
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
      : "記事を選んでコメントとリアクションを確認できます。";
    document.querySelectorAll("[data-view]").forEach((a) => {
      if (a.dataset.view === view()) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    $("kind-filters").hidden = followers || !p.get("article");
    $("article").required = !followers;
    $("article-field").hidden = followers;
    $("search-field").hidden = !followers;
    $("domain-field").hidden = !followers;
    $("author-field").hidden = !followers || (catalog.authors.length < 2 && !p.get("author"));
    if (p.get("author") && ![...$("author").options].some((o) => o.value === p.get("author")))
      $("author").append(new Option(p.get("author"), p.get("author")));
    for (const field of ["article", "author", "search", "domain"]) $(field).value = p.get(field) || "";
    document
      .querySelectorAll("[data-kind]")
      .forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.kind === (p.get("kind") || "comment"))));
    const selected = $("selected-article");
    selected.replaceChildren();
    selected.hidden = followers || !p.get("article");
    if (!selected.hidden)
      selected.append(
        node("strong", title(p.get("article"))),
        externalLink("公開記事 ↗", articleUrl(p.get("article"))),
        button("記事を選び直す", () => selectArticle(""), "quiet"),
      );
    $("first-page").hidden = !p.get("cursor");
  }
  function renderArticleChooser() {
    page = null;
    syncControls();
    $("summary").textContent = "確認する記事を選んでください";
    $("updated").textContent = "";
    $("next-page").hidden = true;
    $("first-page").hidden = true;
    $("order-note").hidden = true;
    $("data-warning").hidden = true;
    $("detail").hidden = true;
    document.body.classList.remove("detail-open");
    const results = $("results");
    results.replaceChildren();
    for (const article of catalog.articles) {
      const card = node("article", undefined, "entry");
      card.append(button(article.title, () => selectArticle(article.slug), "article-button"));
      card.append(node("p", article.slug, "subtext"));
      if (article.author) card.append(node("p", authorName(article.author), "authors"));
      results.append(card);
    }
    if (!catalog.articles.length) results.append(node("p", "上の記事欄に記事パスを入力して表示できます。", "empty"));
    results.setAttribute("aria-busy", "false");
    $("refresh").disabled = false;
  }
  function render(result) {
    page = result.data;
    syncControls();
    const followers = view() === "followers";
    const comments = !followers && params().get("kind") !== "reaction";
    $("summary").textContent = comments
      ? "このページに " + page.items.length + "件を表示（総件数は未集計）"
      : page.items.length + "件を表示 / 対象 " + page.total.toLocaleString() + (followers ? "アカウント" : "件");
    $("updated").textContent = "最終取得 " + date(result.at) + "（" + timeZone + "）";
    $("order-note").hidden = followers;
    $("order-note").textContent = comments
      ? "コメントは保存キー順です。新着順ではありません。1回に最大20件の保存データを確認します。"
      : "現在有効なリアクションをアカウントURL順で表示します。";
    $("data-warning").hidden = followers || !page.skipped;
    $("data-warning").textContent =
      "このページには読み取れない保存データが" + (page.skipped || 0) + "件あります。表示件数には含まれていません。";
    const results = $("results");
    results.replaceChildren(...page.items.map(followers ? renderFollower : renderActivity));
    if (!page.items.length) {
      let message;
      if (comments) {
        message = page.next_cursor
          ? "このページに表示できるコメントはありません。次のページも確認してください。"
          : params().get("cursor") || page.skipped
            ? "このページに表示できるコメントはありません。"
            : "この記事のコメントはありません。";
      } else if (followers) {
        message = ["author", "search", "domain", "cursor"].some((name) => params().get(name))
          ? "この条件に一致するフォロワーはいません。"
          : "まだフォロワーはいません。";
      } else
        message = params().get("cursor")
          ? "このページにリアクションはありません。"
          : "この記事に有効なリアクションはありません。";
      results.append(node("p", message, "empty"));
    }
    $("next-page").hidden = !page.next_cursor;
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
    if (view() === "activities" && !params().get("article")) {
      $("error").hidden = true;
      renderArticleChooser();
      return;
    }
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
      $("data-warning").hidden = true;
      $("order-note").hidden = true;
      $("detail").hidden = true;
      document.body.classList.remove("detail-open");
    }
    $("results").setAttribute("aria-busy", "true");
    $("refresh").disabled = true;
    try {
      const query = new URLSearchParams();
      const relevant =
        view() === "followers" ? ["author", "search", "domain", "cursor"] : ["article", "kind", "cursor"];
      for (const field of relevant) if (params().get(field)) query.set(field, params().get(field));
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
    .forEach((b) => b.addEventListener("click", () => navigate({ kind: b.dataset.kind })));
  $("filter-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const articleValue = $("article").value.trim();
    const article = catalog.articles.find((a) => a.title === articleValue)?.slug || articleValue;
    navigate(
      view() === "followers"
        ? { search: $("search").value.trim(), domain: $("domain").value.trim(), author: $("author").value }
        : { article, author: "", search: "", domain: "" },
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
      if (view() === "activities" && !params().get("article")) renderArticleChooser();
      else if (cached) render(cached);
      else syncControls();
    })
    .catch(() => {
      $("catalog-warning").hidden = false;
    });
})();
