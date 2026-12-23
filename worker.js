// ============================================================
//  Система «Пульс» — панель управления «Мастерская Сегодня».
//  © 2026. Все права защищены.
// ============================================================
// worker.js — серверный расчёт ДЗ/КЗ прямо в Cloudflare.
// Читает публичную Google-таблицу, считает и отдаёт /dz_kz.js.
// Обновляется по расписанию (cron) и по запросу — компьютер не нужен.

const SHEET_ID = "13iFd16Hah1Yi5y2QptmyUrw51rSFfAmtnzhf0U2g_wc";
const KZ_GID = "2005257911";
const DZ_GID = "597090672";
const CACHE_KEY = "https://internal.cache/dz_kz.js?v=2";
const CACHE_TTL = 3600; // секунд

// Файлы данных, которые пересобирает ежедневный прогон. Их нельзя кэшировать:
// имя не меняется, а содержимое меняется по нескольку раз в день.
// (*_meta.js ловится отдельно регулярным выражением.)
const DATA_FILES = new Set([
  "/zakup_data.js", "/dz_kz.js", "/kz_ana.js", "/opiu_audit.js", "/opiu_iiko.js", "/ddsp_days.js",
  "/sku_live.js", "/sku_analytics.js", "/contractor_items.js", "/contractors.js",
  "/sales_live.js", "/opiu_rev.js",
  // 09.09.2026: эти пересобираются каждым прогоном, но в списке их не было —
  // Cloudflare отдавал их из кэша, и страница рисовала вчерашние цифры.
  "/opiu_detail.js", "/sales_sum.js", "/sku_margin.js",
]);

// ── Метрики посещений («что смотрят») ──
const M_KEY = "metrics:v1";
// SHA-256 пароля вкладки «Метрики» (сам пароль в репозиторий не попадает)
const METRICS_HASH = "2391eadda6fbf6a5907d84883fdd4e84da1614f7de7db7dd74e4eb7e7ed1d67b";
/* Запасная вставка счётчика в <head>. На деле до страниц она не доезжает:
   Cloudflare отдаёт файлы из [assets] в обход скрипта воркера, и HTMLRewriter
   ниже срабатывает только для HTML, собранного самим воркером. Настоящий
   счётчик живёт в nav.js, который подключён на каждом дашборде, — там же
   собирается и паспорт устройства. Оставляем на случай, если маршрутизация
   ассетов изменится и HTML снова пойдёт через воркер. */
const METRICS_BEACON = `<script>try{(function(){
var K='pulse_did',d='';
try{d=localStorage.getItem(K)||'';if(!d){d=(self.crypto&&crypto.randomUUID?crypto.randomUUID():(Date.now().toString(36)+Math.random().toString(36).slice(2)));localStorage.setItem(K,d)}}catch(e){}
var n=navigator,s=screen,o={};try{o=Intl.DateTimeFormat().resolvedOptions()}catch(e){}
var q='p='+encodeURIComponent(location.pathname)
+'&d='+encodeURIComponent(String(d).slice(0,40))
+'&sw='+(s.width||0)+'&sh='+(s.height||0)+'&vw='+(innerWidth||0)+'&vh='+(innerHeight||0)
+'&dpr='+(devicePixelRatio||1)+'&cd='+(s.colorDepth||0)
+'&cc='+(n.hardwareConcurrency||0)+'&dm='+(n.deviceMemory||0)+'&tp='+(n.maxTouchPoints||0)
+'&pf='+encodeURIComponent(n.platform||'')+'&lg='+encodeURIComponent(n.language||'')
+'&tz='+encodeURIComponent(o.timeZone||'')
+'&rf='+encodeURIComponent((document.referrer||'').slice(0,120));
fetch('/track?'+q,{method:'GET',keepalive:true})})()}catch(e){}</script>`;


// ── Личная галерея «Мальдивы» (доступ по коду) ───────────────────────────────
const GAL_HASH = "f8a5da214f3f6c281e008924914e7decf9a13637737204589eed04379dc600a8";
const GAL_PREFIX = "gal:";

function galOk(request, url) {
  const t = url.searchParams.get("t") || request.headers.get("x-gal-token") || "";
  return t === GAL_HASH;
}
function galJson(o, status) {
  return new Response(JSON.stringify(o), { status: status || 200, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
async function handleGallery(request, env, url) {
  const path = url.pathname.replace(/^\/api\/gal\/?/, "");

  if (path === "auth") {
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const ok = String(body.p || "") === GAL_HASH;
    return galJson(ok ? { ok: true, t: GAL_HASH } : { ok: false }, ok ? 200 : 401);
  }

  if (!galOk(request, url)) return galJson({ error: "нет доступа" }, 401);

  if (path === "list") {
    const out = [];
    let cursor;
    do {
      const r = await env.PLAN.list({ prefix: GAL_PREFIX, cursor, limit: 1000 });
      for (const k of r.keys) out.push(Object.assign({ key: k.name }, k.metadata || {}));
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
    out.sort((a, b) => String(a.d || "").localeCompare(String(b.d || "")));
    return galJson({ items: out, count: out.length });
  }

  if (path === "up" && request.method === "POST") {
    const name = url.searchParams.get("n") || "file";
    const ct = url.searchParams.get("ct") || "application/octet-stream";
    const d = url.searchParams.get("d") || new Date().toISOString();
    const kind = ct.indexOf("video") === 0 ? "video" : "photo";
    const buf = await request.arrayBuffer();
    if (!buf.byteLength) return galJson({ error: "пустой файл" }, 400);
    if (buf.byteLength > 24 * 1024 * 1024) return galJson({ error: "файл больше 24 МБ" }, 413);
    const key = GAL_PREFIX + d.slice(0, 19).replace(/[:T]/g, "-") + "_" +
                Math.random().toString(36).slice(2, 8);
    await env.PLAN.put(key, buf, { metadata: { n: name.slice(0, 120), ct, d, k: kind, s: buf.byteLength } });
    return galJson({ ok: true, key });
  }

  if (path === "rm" && request.method === "POST") {
    const key = url.searchParams.get("k") || "";
    if (key.indexOf(GAL_PREFIX) !== 0) return galJson({ error: "нет такого файла" }, 400);
    await env.PLAN.delete(key);
    return galJson({ ok: true });
  }

  if (path.indexOf("f/") === 0) {
    const key = decodeURIComponent(path.slice(2));
    if (key.indexOf(GAL_PREFIX) !== 0) return galJson({ error: "нет такого файла" }, 400);
    const r = await env.PLAN.getWithMetadata(key, { type: "arrayBuffer" });
    if (!r || !r.value) return galJson({ error: "файл не найден" }, 404);
    const m = r.metadata || {};
    const h = { "content-type": m.ct || "application/octet-stream", "cache-control": "private, max-age=86400" };
    if (url.searchParams.get("dl")) h["content-disposition"] = 'attachment; filename="' + encodeURIComponent(m.n || "file") + '"';
    return new Response(r.value, { headers: h });
  }

  return galJson({ error: "неизвестный запрос" }, 404);
}


// ── Сайт Астаны /astana/: вход по паролю (23.12.2026, решение Ольги) ──
// В репозитории только SHA-256 пароля. После входа — cookie на 30 дней для /astana.
const ASTANA_HASH = "91a73fd806ab2c005c13b4dc19130a884e909dea3f72d46e30266fe1a1f588d8";
const ASTANA_COOKIE = "fza_astana";
function astanaLoginPage(msg) {
  const html = '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Вход — ФЗ Астана</title>'
    + '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f7fb;font:16px/1.5 system-ui,sans-serif;color:#0f172a}'
    + 'form{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px 26px;width:min(92vw,340px);box-shadow:0 10px 30px -20px rgba(15,23,42,.4)}'
    + 'h1{font-size:22px;margin:0 0 4px}p{margin:0 0 16px;color:#64748b;font-size:14px}input{width:100%;box-sizing:border-box;font:inherit;padding:12px 14px;border:1px solid #cbd5e1;border-radius:10px}'
    + 'button{margin-top:12px;width:100%;font:inherit;font-weight:600;padding:12px;border:0;border-radius:10px;background:#7c3aed;color:#fff;cursor:pointer}.e{color:#dc2626;font-size:14px;margin-top:10px}</style></head>'
    + '<body><form method="POST" action="/astana/__login"><h1>ФЗ Астана</h1><p>Финансы проекта. Введите пароль.</p>'
    + '<input type="password" name="p" autocomplete="current-password" autofocus aria-label="Пароль"><button type="submit">Войти</button>'
    + (msg ? '<div class="e">' + msg + '</div>' : '') + '</form></body></html>';
  return new Response(html, { status: 401, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
async function astanaGate(request, url) {
  const token = await sha256hex("fza-astana|" + ASTANA_HASH);
  if (url.pathname === "/astana/__login" && request.method === "POST") {
    let p = "";
    try { const f = await request.formData(); p = String(f.get("p") || ""); } catch (e) {}
    if ((await sha256hex(p)) !== ASTANA_HASH) return astanaLoginPage("Неверный пароль");
    return new Response(null, { status: 303, headers: {
      "location": "/astana/", "cache-control": "no-store",
      "set-cookie": ASTANA_COOKIE + "=" + token + "; Path=/astana; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax" } });
  }
  const ck = request.headers.get("cookie") || "";
  const ok = ck.split(/;\s*/).some((c) => c === ASTANA_COOKIE + "=" + token);
  return ok ? null : astanaLoginPage("");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/astana" || url.pathname.indexOf("/astana/") === 0) {
      const _g = await astanaGate(request, url);
      if (_g) return _g;
    }
    if (url.pathname === "/dz_kz.js") {
      /* Файл из репозитория главнее сборки воркера. Ночная сборка
         (parse_dz_kz.py) считает по той же книге, но отдаёт заметно больше:
         остаток прошлой недели по каждому контрагенту (колонка «Δ нед.»),
         снятых как безнадёжные, недельную аналитику ana/anaWeeks для вкладок
         «Кто нам недоплатил» и соседних, и берёт итог из строки ИТОГО, а не
         суммой всех строк. Пока здесь работала только сборка воркера, эти
         блоки на странице молча пропадали, а вкладки показывали зашитый
         в код запасной набор за 04–10.07. Сборка воркера осталась запасным
         вариантом — на случай, если файла в репозитории нет. */
      if (!url.searchParams.has("nocache")) {
        try {
          const fromRepo = await env.ASSETS.fetch(new Request(new URL("/dz_kz.js", url.origin), request));
          if (fromRepo && fromRepo.status === 200) {
            const body = await fromRepo.text();
            if (body.includes("window.DZ_KZ") && body.includes("\"dynamics\"")) {
              return new Response(body, {
                headers: {
                  "content-type": "application/javascript; charset=utf-8",
                  "cache-control": "no-store, must-revalidate",
                },
              });
            }
          }
        } catch (e) { /* файла нет или не прочитался — считаем сами, ниже */ }
      }
      const cache = caches.default;
      const noCache = url.searchParams.has("nocache");
      let resp = noCache ? null : await cache.match(CACHE_KEY);
      if (!resp) {
        const js = await buildJs();
        resp = new Response(js, {
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "cache-control": `public, max-age=${CACHE_TTL}`,
          },
        });
        ctx.waitUntil(cache.put(CACHE_KEY, resp.clone()));
      }
      return resp;
    }
    if (url.pathname === "/api/erp") return handleErp(request, env, url)
      .catch((e) => jsonResp({ error: String(e).slice(0, 300) }, 500));
    if (url.pathname === "/api/plan") {
      return handlePlan(request, env);
    }
    if (url.pathname === "/sales_live.js") {
      return salesJs(env, url);
    }
    if (url.pathname === "/sales_today.js") {
      return salesTodayJs(env);
    }
    if (url.pathname === "/revisions.js") {
      return revisionsJs(env);
    }
    if (url.pathname === "/sales_core.json") {
      return salesCore(env, url);
    }
    if (url.pathname === "/sku_live.js") {
      /* Файл ночной сборки главнее сборки воркера — как и для dz_kz.js.
         Сбор SKU в воркере лежит в хранилище и пересобирается только когда
         ключ пуст: с 24.07.2026 он отдавал июльский снимок, из-за чего
         «SKU 360», «Повышение цен» и «Себестоимость и маржа» показывали
         данные четырёхмесячной давности, а ежедневный прогон падал на
         проверке свежести. Сборка воркера осталась запасным вариантом. */
      if (url.searchParams.get("rebuild") !== "1") {
        try {
          const fromRepo = await env.ASSETS.fetch(new Request(new URL("/sku_live.js", url.origin), request));
          if (fromRepo && fromRepo.status === 200) {
            const body = await fromRepo.text();
            if (body.includes("window.SKU_DATA_LIVE") && body.includes("SKU_LIVE_META")) {
              return new Response(body, { headers: {
                "content-type": "application/javascript; charset=utf-8",
                "cache-control": "no-store, must-revalidate" } });
            }
          }
        } catch (e) { /* файла нет — считаем сами, ниже */ }
      }
      return skuJs(env, url);
    }
    if (url.pathname === "/sku_totals.json") {
      const p = JSON.parse((await env.PLAN.get(SKU_KEY)) || "null");
      const out = { updated: p?.meta?.pulled, through: p?.meta?.through,
                    sku_count: p?.skus?.length || 0,
                    selfcheck: p?.meta?.selfcheck || null, changes: p?.meta?.changes || [],
                    mo_labels: p?.mo_labels || [], months: {} };
      if (p) p.mo_labels.forEach((lab, i) => {
        out.months[lab] = {
          rev: p.skus.reduce((s, x) => s + (x.monthly_rev[i] || 0), 0),
          vp: p.skus.reduce((s, x) => s + (x.monthly_vp[i] || 0), 0),
        };
      });
      return new Response(JSON.stringify(out), { headers: {
        "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
    if (url.pathname === "/balance") {
      return ctrBalance(env, url).catch((e) =>
        new Response("error," + String(e).slice(0, 200), { status: 500,
          headers: { "content-type": "text/csv; charset=utf-8",
                     "access-control-allow-origin": "*" } }));
    }
    if (url.pathname === "/iiko_probe") {
      return iikoApiProbe(env, url).catch((e) =>
        new Response(String(e).slice(0, 200), { status: 500,
          headers: { "content-type": "text/plain; charset=utf-8",
                     "access-control-allow-origin": "*" } }));
    }
    if (url.pathname === "/pay_week") {
      return payWeek(env, url).catch((e) =>
        new Response("error," + String(e).slice(0, 120), { status: 500,
          headers: { "content-type": "text/csv; charset=utf-8" } }));
    }
    if (url.pathname === "/returns_week") {
      return returnsWeek(env, url).catch((e) =>
        new Response("error," + String(e).slice(0, 150), { status: 500,
          headers: { "content-type": "text/csv; charset=utf-8",
                     "access-control-allow-origin": "*" } }));
    }
    if (url.pathname === "/sales_week") {
      return salesWeek(env, url).catch((e) =>
        new Response("error," + String(e).slice(0, 120), { status: 500,
          headers: { "content-type": "text/csv; charset=utf-8" } }));
    }
    if (url.pathname === "/sales_totals.json") {
      const yNow = new Date(Date.now() - 86400000).getUTCFullYear();
      const p = JSON.parse((await env.PLAN.get(salesKey(yNow))) || "null");
      const out = { updated: p?.meta?.pulled, through: p?.meta?.through, months: {} };
      if (p) for (const k of Object.keys(p.DS)) {
        if (!/^\d{4}-\d{2}$/.test(k)) continue;
        const m = p.DS[k];
        out.months[k] = { label: m.label, rev: m.total_rev, gp: m.total_gp,
                          cogs: m.total_cogs || null, sku: m.sku_count };
      }
      return new Response(JSON.stringify(out), { headers: {
        "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
    if (url.pathname.indexOf("/api/gal") === 0) {
      return handleGallery(request, env, url).catch((e) =>
        new Response(JSON.stringify({ error: String(e).slice(0, 160) }), { status: 500,
          headers: { "content-type": "application/json; charset=utf-8" } }));
    }
    if (url.pathname === "/api/halal") {
      return handleHalal(request, env);
    }
    if (url.pathname === "/track") return handleTrack(url, request, env, ctx);
    if (url.pathname === "/mstats") return handleStats(url, env);
    if (url.pathname === "/mlabel") return handleLabel(url, env);
    // отдаём статику, а в HTML тихо вставляем счётчик просмотров
    const _res = await env.ASSETS.fetch(request);
    const _ct = _res.headers.get("content-type") || "";
    // Свежесть: страницы (HTML) и все файлы данных не кэшируем на edge,
    // иначе Cloudflare может «залипнуть» на старой версии после деплоя,
    // а дашборд будет рисовать вчерашние цифры со свежей датой обновления.
    const _noStore = _ct.includes("text/html")
      || DATA_FILES.has(url.pathname)
      || /_(meta|data)\.js$/.test(url.pathname);   // upak_data.js, production_data.js и все будущие *_data.js
    if (_ct.includes("text/html")) {
      const _t = new HTMLRewriter()
        .on("head", { element(e) { e.append(METRICS_BEACON, { html: true }); } })
        .transform(_res);
      const _r = new Response(_t.body, _t);
      _r.headers.set("cache-control", "no-store, must-revalidate");
      return _r;
    }
    if (_noStore) {
      const _r = new Response(_res.body, _res);
      _r.headers.set("cache-control", "no-store, must-revalidate");
      return _r;
    }
    return _res;
  },

  async scheduled(event, env, ctx) {
    // 03:00 UTC = 08:00 по Алматы — обновляем продажи из айко
    if (event.cron === "0 3 * * *") {
      ctx.waitUntil(buildSales(env).catch((e) => console.error("продажи:", String(e))));
      ctx.waitUntil(buildSku(env).catch((e) => console.error("sku:", String(e))));
      // buildDays здесь НЕ вызываем: 03:00 UTC покрывает часовой крон ниже.
      // Два параллельных вызова читали и писали бы одни и те же ключи, и тот,
      // кто закончит вторым, затёр бы только что найденные правки.
      return;
    }
    // Каждые 5 минут — только выручка текущего дня. Один запрос к айко,
    // отдельный ключ хранения: тяжёлый годовой пересчёт он не трогает.
    if (event.cron === "*/5 * * * *") {
      ctx.waitUntil(buildToday(env).catch((e) => console.error("сегодня:", String(e))));
      return;
    }
    // Раз в час ищем правки задним числом: за час их набирается немного,
    // но если ловить раз в сутки — не видно, когда именно правили.
    if (event.cron === "0 * * * *") {
      ctx.waitUntil(buildDays(env).catch((e) => console.error("правки:", String(e))));
    }
    ctx.waitUntil((async () => {
      const js = await buildJs();
      const resp = new Response(js, {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": `public, max-age=${CACHE_TTL}`,
        },
      });
      await caches.default.put(CACHE_KEY, resp);
    })());
  },
};

/* ══════════════════════════════════════════════════════════════════
   ПРОДАЖИ ИЗ АЙКО — обновление прямо в облаке, без компьютера.

   Берём OLAP-отчёт по проводкам (TRANSACTIONS), тип «Выручка расходной
   накладной» (OUTGOING_INVOICE_REVENUE) — это то же, что «I Отчет ПРОДАЖИ».
   Важно: айко считает верхнюю дату периода исключительно, поэтому конец
   периода задаём следующим днём.

   Валовой прибыли в этом отчёте нет — она приходит из учёта, поэтому
   переносим её из предыдущего расчёта, а для незакрытого месяца оцениваем
   по средней марже двух последних закрытых месяцев (как и раньше).
   ══════════════════════════════════════════════════════════════════ */
const IIKO = { url: "https://fudzavod.iiko.it", login: "GerassimenkoO", pass: "1234" };
const salesKey = (y) => `sales-live-${y}`;   // хранение по годам, история не теряется
const TODAY_KEY = "sales-today";   // выручка текущего дня, обновляется каждые 5 минут
const DAYS_KEY = "sales-days";        // снимок выручки по дням — для поиска правок задним числом
const REVS_KEY = "sales-revisions";   // журнал: что и когда изменилось в уже прошедших днях
const DOCS_KEY = "sales-docs";        // документы последних дней — чтобы видеть, ЧТО именно правили
const DOC_FIELD_KEY = "olap-doc-field";  // как в этой базе называется поле «номер документа»
const RU_MONTHS = ["", "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
                   "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
// ВП по месяцам из учёта (в отчёте продаж её нет). Обновляется при пересчёте.
const GP_SEED = { "2026-05": 136665071, "2026-06": 141938558 };

async function sha1hex(s) {
  const b = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/* ── Отладчик OLAP (временный): узнать поля/значения и калибровать запрос. */
async function iikoProbe(url) {
  const J = (o, st = 200) => new Response(JSON.stringify(o, null, 1), {
    status: st, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  try {
    const token = await iikoAuth();
    const cols = url.searchParams.get("cols");
    if (cols) {
      const r = await fetch(`${IIKO.url}/resto/api/v2/reports/olap/columns?reportType=${encodeURIComponent(cols)}`,
        { headers: { Cookie: `key=${token}` } });
      const t = await r.text(); let p; try { p = JSON.parse(t); } catch { p = t; }
      return J({ status: r.status, columns: p });
    }
    const q = url.searchParams.get("q");
    if (q) {
      const body = JSON.parse(decodeURIComponent(escape(atob(q.replace(/-/g, "+").replace(/_/g, "/")))));
      const r = await fetch(`${IIKO.url}/resto/api/v2/reports/olap`, {
        method: "POST", headers: { Cookie: `key=${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body) });
      const t = await r.text(); let p; try { p = JSON.parse(t); } catch { p = t; }
      const data = p && p.data;
      const sum = Array.isArray(data)
        ? data.reduce((s, x) => { for (const k in x) if (typeof x[k] === "number") (s[k] = (s[k] || 0) + x[k]); return s; }, {})
        : null;
      return J({ status: r.status, rows: Array.isArray(data) ? data.length : null, sums: sum,
                 sample: Array.isArray(data) ? data.slice(0, 120) : p });
    }
    return J({ hint: "?cols=TRANSACTIONS | ?q=<base64url olap>" });
  } catch (e) { return J({ error: String(e && e.stack || e) }, 500); }
}

/* Токен авторизации живёт в памяти инстанса ~20 минут. До кэша каждый
   пятиминутный прогон открывал новую сессию resto API — за сутки больше
   трёхсот. Число одновременных сессий ограничено лицензией, и лишние
   мешают работать людям в офисе. */
let IIKO_TOK = { v: null, till: 0 };
/* ── ЕРП-отчёты «по запросу в айко» (/api/erp): восстановлено из 33cba396,
   утрачено при «Починке деплоя» 02.11.2026. Зависит от jsonResp,
   iikoAuthCached, IIKO, iikoGet, env.PLAN — все есть в этом воркере. */
const ERP_REPORTS = {
  osv: { n: "Оборотно-сальдовая ведомость по счетам",
    group: ["Account.Name"], agg: ["Sum.Incoming", "Sum.Outgoing"],
    cols: [["Account.Name", "Счёт", "l"], ["Sum.Incoming", "Приход", "n"], ["Sum.Outgoing", "Расход", "n"]] },
  cash: { n: "Движение денежных средств по статьям",
    types: ["PAYIN", "PAYOUT"], group: ["Account.Name"], agg: ["Sum.Incoming", "Sum.Outgoing"],
    cols: [["Account.Name", "Статья", "l"], ["Sum.Incoming", "Поступление", "n"], ["Sum.Outgoing", "Выплата", "n"]] },
  ship: { n: "Отгрузка по контрагентам",
    types: ["OUTGOING_INVOICE_REVENUE"], group: ["Counteragent.Name"], agg: ["Sum.Outgoing"],
    cols: [["Counteragent.Name", "Покупатель", "l"], ["Sum.Outgoing", "Отгружено, ₸", "n"]] },
  shipit: { n: "Отгрузка по номенклатуре",
    types: ["OUTGOING_INVOICE_REVENUE"], group: ["Product.Name"], agg: ["Amount", "Sum.Outgoing"],
    cols: [["Product.Name", "Номенклатура", "l"], ["Amount", "Количество", "q"], ["Sum.Outgoing", "Сумма, ₸", "n"]] },
  buy: { n: "Закупки по поставщикам",
    types: ["INVOICE"], group: ["Counteragent.Name"], agg: ["Sum.Incoming"],
    cols: [["Counteragent.Name", "Поставщик", "l"], ["Sum.Incoming", "Приход, ₸", "n"]] },
  buyit: { n: "Закупки по номенклатуре",
    types: ["INVOICE"], group: ["Product.Name"], agg: ["Amount", "Sum.Incoming"],
    cols: [["Product.Name", "Номенклатура", "l"], ["Amount", "Количество", "q"], ["Sum.Incoming", "Сумма, ₸", "n"]] },
  prod: { n: "Выпуск продукции",
    types: ["PRODUCTION"], group: ["Product.Name"], agg: ["Amount", "Sum.Incoming"],
    cols: [["Product.Name", "Продукция", "l"], ["Amount", "Выпущено", "q"], ["Sum.Incoming", "Себестоимость, ₸", "n"]] },
  gp: { n: "Валовая прибыль по позициям",
    /* Расходная накладная создаёт в айко две проводки: выручку
       (OUTGOING_INVOICE_REVENUE) и списание себестоимости со склада
       (OUTGOING_INVOICE). Берём обе и вычитаем — это и есть валовая
       прибыль по позиции. Сверено за сентябрь: 267,6 млн выручки
       против 127,1 млн себестоимости, то есть 47,5 % — ровно норматив
       «1.1.Себестоимость продуктовая» из ОПиУ. */
    two: { a: { types: ["OUTGOING_INVOICE_REVENUE"], agg: ["Sum.Outgoing"], as: "rev" },
           b: { types: ["OUTGOING_INVOICE"], agg: ["Sum.Outgoing"], as: "cost" } },
    group: ["Product.Name"],
    cols: [["Product.Name", "Номенклатура", "l"], ["rev", "Выручка, ₸", "n"],
           ["cost", "Себестоимость, ₸", "n"], ["gp", "Валовая прибыль, ₸", "n"],
           ["mp", "Маржа, %", "p"]] },
  cat: { n: "Категории SKU: спорные и непроставленные",
    /* В айко у каждой позиции есть папка и отдельно «категория». Папка —
       это место в дереве номенклатуры, категория — разрез для отчётности,
       и проставляют её руками. Считаем для каждой папки преобладающую
       категорию и показываем тех, кто из неё выбивается, плюс тех, у кого
       категории нет вовсе. Это не приговор: бывает, что папка смешанная
       намеренно, — но проверять надо именно эти строки. */
    kind: "cat", types: ["OUTGOING_INVOICE_REVENUE"],
    group: ["Product.Name", "Product.Category", "Product.Hierarchy"],
    agg: ["Sum.Outgoing"],
    cols: [["name", "Номенклатура", "l"], ["path", "Классификация", "l"],
           ["cat", "Категория сейчас", "l"], ["dom", "Должна быть", "l"],
           ["act", "Действие", "l"], ["rec", "Что сделать", "l"],
           ["sum", "Отгрузка за период, ₸", "n"]] },
  stock: { n: "Остатки на складах на дату",
    kind: "api", path: "/resto/api/v2/reports/balance/stores",
    cols: [["store", "Склад", "l"], ["product", "Номенклатура", "l"],
           ["amount", "Количество", "q"], ["sum", "Сумма, ₸", "n"]] },
  shipday: { n: "Отгрузка по дням",
    types: ["OUTGOING_INVOICE_REVENUE"], group: ["DateTime.DateTyped"], agg: ["Sum.Outgoing"], bydate: 1,
    cols: [["DateTime.DateTyped", "Дата", "l"], ["Sum.Outgoing", "Отгружено, ₸", "n"]] },
  buyday: { n: "Закупки по дням",
    types: ["INVOICE"], group: ["DateTime.DateTyped"], agg: ["Sum.Incoming"], bydate: 1,
    cols: [["DateTime.DateTyped", "Дата", "l"], ["Sum.Incoming", "Приход, ₸", "n"]] },
  cashday: { n: "Движение денежных средств по дням",
    types: ["PAYIN", "PAYOUT"], group: ["DateTime.DateTyped"], agg: ["Sum.Incoming", "Sum.Outgoing"], bydate: 1,
    cols: [["DateTime.DateTyped", "Дата", "l"], ["Sum.Incoming", "Поступление", "n"], ["Sum.Outgoing", "Выплата", "n"]] },
  prodstore: { n: "Выпуск по складам",
    types: ["PRODUCTION"], group: ["Store"], agg: ["Amount", "Sum.Incoming"],
    cols: [["Store", "Склад", "l"], ["Amount", "Выпущено", "q"], ["Sum.Incoming", "Себестоимость, ₸", "n"]] },
  movestore: { n: "Обороты по складам",
    group: ["Store"], agg: ["Sum.Incoming", "Sum.Outgoing"],
    cols: [["Store", "Склад", "l"], ["Sum.Incoming", "Приход, ₸", "n"], ["Sum.Outgoing", "Расход, ₸", "n"]] },
  chess: { n: "Обороты: счёт и корреспондирующий счёт",
    group: ["Account.Name", "Contr-Account.Name"], agg: ["Sum.Incoming"],
    cols: [["Account.Name", "Счёт", "l"], ["Contr-Account.Name", "Корр. счёт", "l"],
           ["Sum.Incoming", "Оборот, ₸", "n"]] },
  docs: { n: "Журнал документов",
    group: ["TransactionType", "Document"], agg: ["Sum.Incoming"],
    cols: [["TransactionType", "Вид операции", "l"], ["Document", "Документ", "l"],
           ["Sum.Incoming", "Сумма, ₸", "n"]] },
  wo: { n: "Списания, брак и недостачи",
    types: ["WRITEOFF"], group: ["Account.Name", "Product.Name"], agg: ["Amount", "Sum.Outgoing"],
    cols: [["Account.Name", "Склад / статья", "l"], ["Product.Name", "Номенклатура", "l"],
           ["Amount", "Количество", "q"], ["Sum.Outgoing", "Сумма, ₸", "n"]] },
};

/* Кэш ответов на 10 минут. Отчёты тяжёлые — «Валовая прибыль» это две
   выгрузки из айко, — а за десять минут цифры в учёте не меняются
   настолько, чтобы гонять запрос заново на каждое нажатие кнопки. */
async function handleErp(request, env, url) {
  if (url.searchParams.get("raw")) return handleErpRaw(request, env, url);
  const ck = new Request("https://erp.cache" + url.pathname + url.search);
  const hit = await caches.default.match(ck);
  if (hit) return hit;
  const resp = await handleErpRaw(request, env, url);
  if (resp.status === 200) {
    const body = await resp.clone().text();
    const cached = new Response(body, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "max-age=600" },
    });
    await caches.default.put(ck, cached.clone());
    return cached;
  }
  return resp;
}

async function handleErpRaw(request, env, url) {
  const key = String(url.searchParams.get("r") || "");
  const d = ERP_REPORTS[key];
  if (!d) return jsonResp({ error: "неизвестный отчёт" }, 400);

  const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
  /* На экране хватает 300 строк, для выгрузки в Excel нужен весь список. */
  const LIM = url.searchParams.get("all") === "1" ? 100000 : 300;
  const today = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);  // Алматы
  const to = ok(url.searchParams.get("to")) ? url.searchParams.get("to") : today;
  const from = ok(url.searchParams.get("from")) ? url.searchParams.get("from") : to.slice(0, 8) + "01";
  if (from > to) return jsonResp({ error: "начало периода позже конца" }, 400);

  /* Остатки берём не из OLAP, а из отчёта остатков айко: OLAP по всей
     истории проводок кладёт и запрос, и склад. */
  if (d.kind === "api") {
    const token = await iikoAuthCached();
    const ts = to + "T23:59:59";
    const ru = `${IIKO.url}${d.path}?timestamp=${encodeURIComponent(ts)}`;
    const rr = await fetch(ru, { headers: { Cookie: `key=${token}` } });
    if (!rr.ok) return jsonResp({ error: "айко ответил " + rr.status }, 502);
    let raw = null; try { raw = await rr.json(); } catch (e) { return jsonResp({ error: "айко вернул не JSON" }, 502); }
    if (url.searchParams.get("raw")) return jsonResp({ raw: Array.isArray(raw) ? raw.slice(0, 3) : raw });
    const arr = Array.isArray(raw) ? raw : [];
    const [dS, dP] = await Promise.all([erpDict(env, "stores"), erpDict(env, "products")]);
    const nm = (map, id) => (map && map[id]) || String(id || "").slice(0, 8);
    const rows = arr.map((x) => ({
      store: x.storeName || nm(dS, x.store || x.storeId),
      product: x.productName || nm(dP, x.product || x.productId),
      amount: Number(x.amount != null ? x.amount : x.quantity) || 0,
      sum: Number(x.sum != null ? x.sum : x.cost) || 0,
    })).filter((x) => x.amount || x.sum);
    rows.sort((a, b) => b.sum - a.sum);
    const sums = { amount: rows.reduce((s2, x) => s2 + x.amount, 0),
                   sum: rows.reduce((s2, x) => s2 + x.sum, 0) };
    return jsonResp({ n: d.n, cols: d.cols, rows: rows.slice(0, LIM), total: rows.length,
                      sums: sums, from: to, to: to });
  }

  /* В айко граница «to» у DateRange НЕ включается: запросив по 20-е, получишь
     по 19-е. Поэтому в фильтр отдаём следующий день, а пользователю
     возвращаем ту дату, которую он выбрал. */
  const nextDay = (s) => {
    const d0 = new Date(s + "T00:00:00Z");
    d0.setUTCDate(d0.getUTCDate() + 1);
    return d0.toISOString().slice(0, 10);
  };
  const filters = { "DateTime.DateTyped": { filterType: "DateRange", periodType: "CUSTOM", from: from, to: nextDay(to) } };
  if (d.types) filters.TransactionType = { filterType: "IncludeValues", values: d.types };

  /* Разбор категорий: одна выгрузка, вся работа — после неё. */
  if (d.kind === "cat") {
    const tok = await iikoAuthCached();
    const rr = await fetch(`${IIKO.url}/resto/api/v2/reports/olap`, {
      method: "POST", headers: { Cookie: `key=${tok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ reportType: "TRANSACTIONS", buildSummary: "true",
        groupByRowFields: d.group, aggregateFields: d.agg, filters: filters }) });
    if (!rr.ok) return jsonResp({ error: "айко ответил " + rr.status }, 502);
    const pp = await rr.json();
    const src = Array.isArray(pp && pp.data) ? pp.data : [];
    const NO = "(не проставлена)";
    const items = src.map((x) => ({
      name: String(x["Product.Name"] || ""),
      cat: x["Product.Category"] || NO,
      /* Полный путь по дереву номенклатуры — это и есть классификация;
         папка (последний уровень) используется для сравнения категорий. */
      path: String(x["Product.Hierarchy"] || ""),
      folder: String(x["Product.Hierarchy"] || "").split("/").pop() || "",
      sum: Number(x["Sum.Outgoing"]) || 0,
    }));
    const fold = {};
    items.forEach((i) => {
      const f = (fold[i.folder] = fold[i.folder] || { n: 0, c: {} });
      f.n++; f.c[i.cat] = (f.c[i.cat] || 0) + 1;
    });
    Object.keys(fold).forEach((f) => {
      const e = Object.entries(fold[f].c).sort((a, b) => b[1] - a[1]);
      /* Преобладающей считаем только проставленную категорию: если в папке
         больше всего пустых, ориентиром служит самая частая из заполненных. */
      const named = e.filter((x) => x[0] !== NO);
      fold[f].dom = named.length ? named[0][0] : NO;
      fold[f].mixed = e.length > 1;
    });
    /* Задвоенные категории: «Десерты» и «СН Десерты» — это одно и то же,
       пока живут обе, любой разрез разваливается надвое. Ищем пары, где
       одно имя получается из другого отбрасыванием приставки. */
    const allCats = [...new Set(items.map((i) => i.cat))].filter((c) => c !== NO);
    const base = (c) => String(c).toLowerCase().replace(/ё/g, "е")
      .replace(/^(сн|сп|пп)\s+/, "").replace(/[*_\s.]/g, "");
    const dupes = [];
    allCats.forEach((a) => allCats.forEach((b) => {
      if (a < b && base(a) === base(b)) dupes.push(a + " / " + b);
    }));

    const rows2 = items
      .filter((i) => i.cat === NO || (fold[i.folder].mixed && i.cat !== fold[i.folder].dom))
      .map((i) => {
        const dom = fold[i.folder].dom;
        let rec;
        if (i.cat === NO) {
          rec = dom === NO ? "Завести категорию для папки и проставить"
                           : "Проставить категорию «" + dom + "»";
        } else if (dupes.some((p) => p.split(" / ").indexOf(i.cat) >= 0)) {
          rec = "Сначала объединить задвоенные категории, затем поставить «" + dom + "»";
        } else {
          rec = "Проверить: сменить «" + i.cat + "» на «" + dom + "» или перенести в свою папку";
        }
        /* Варианты замены — категории, которые реально встречаются в этой же
           папке: выбирать надо из них, а не из всего справочника. */
        const alts = Object.entries(fold[i.folder].c)
          .filter((e) => e[0] !== NO).sort((a, b) => b[1] - a[1])
          .map((e) => e[0] + " (" + e[1] + ")");
        const act = i.cat === NO ? "Проставить"
                  : (dupes.some((q) => q.split(" / ").indexOf(i.cat) >= 0) ? "Объединить" : "Сменить");
        return { name: i.name, cat: i.cat, dom: dom, act: act, rec: rec, alts: alts,
                 path: i.path, folder: i.folder, sum: i.sum };
      })
      .sort((a, b) => b.sum - a.sum);

    /* Справочник папок: что в каждой лежит и какие категории в ней встречаются. */
    const folders = Object.keys(fold).sort().map((f) => ({
      folder: f, n: fold[f].n, dom: fold[f].dom, mixed: !!fold[f].mixed,
      cats: Object.entries(fold[f].c).sort((a, b) => b[1] - a[1])
              .map((e) => ({ c: e[0], n: e[1] })),
      sum: items.filter((i) => i.folder === f).reduce((a, i) => a + i.sum, 0),
    }));

    const noCat = rows2.filter((r) => r.cat === NO);
    return jsonResp({ n: d.n, cols: d.cols, rows: rows2.slice(0, 1000), total: rows2.length,
      sums: { sum: rows2.reduce((a, x) => a + x.sum, 0) },
      note: "позиций с отгрузкой " + items.length + " · папок " + Object.keys(fold).length
          + " · без категории " + noCat.length
          + " · спорных " + (rows2.length - noCat.length)
          + (dupes.length ? " · задвоенные категории: " + dupes.join(", ") : ""),
      dupes: dupes, folders: folders, allCats: allCats.sort(),
      from: from, to: to });
  }

  /* Отчёт из двух выгрузок: считаем обе и складываем по ключу группировки. */
  if (d.two) {
    const token2 = await iikoAuthCached();
    const key = d.group[0];
    const pull = async (part) => {
      const f2 = JSON.parse(JSON.stringify(filters));
      f2.TransactionType = { filterType: "IncludeValues", values: part.types };
      const rr = await fetch(`${IIKO.url}/resto/api/v2/reports/olap`, {
        method: "POST", headers: { Cookie: `key=${token2}`, "Content-Type": "application/json" },
        body: JSON.stringify({ reportType: "TRANSACTIONS", buildSummary: "true",
          groupByRowFields: d.group, aggregateFields: part.agg, filters: f2 }) });
      if (!rr.ok) throw new Error("айко ответил " + rr.status);
      const pp = await rr.json();
      return Array.isArray(pp && pp.data) ? pp.data : [];
    };
    /* Последовательно, а не параллельно: два тяжёлых OLAP-запроса в одной
       сессии resto API айко обслуживает по очереди, и параллельный вызов
       только держит соединение дольше. */
    const ra = await pull(d.two.a);
    const rb = await pull(d.two.b);
    const m = new Map();
    const put = (list, part) => list.forEach((x) => {
      const k = String(x[key] || "");
      const o = m.get(k) || { [key]: k, rev: 0, cost: 0 };
      o[part.as] += Number(x[part.agg[0]]) || 0;
      m.set(k, o);
    });
    put(ra, d.two.a); put(rb, d.two.b);
    let rows2 = [...m.values()].map((o) => {
      o.gp = o.rev - o.cost;
      o.mp = o.rev ? (o.gp / o.rev) * 100 : 0;
      return o;
    }).filter((o) => o.rev || o.cost);
    rows2.sort((a, b) => b.gp - a.gp);
    const sRev = rows2.reduce((s2, x) => s2 + x.rev, 0);
    const sCost = rows2.reduce((s2, x) => s2 + x.cost, 0);
    return jsonResp({ n: d.n, cols: d.cols, rows: rows2.slice(0, LIM), total: rows2.length,
      sums: { rev: sRev, cost: sCost, gp: sRev - sCost, mp: sRev ? ((sRev - sCost) / sRev) * 100 : 0 },
      from: from, to: to });
  }

  const body = { reportType: "TRANSACTIONS", buildSummary: "true",
    groupByRowFields: d.group, aggregateFields: d.agg, filters: filters };

  const token = await iikoAuthCached();
  const r = await fetch(`${IIKO.url}/resto/api/v2/reports/olap`, {
    method: "POST", headers: { Cookie: `key=${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body) });
  if (!r.ok) return jsonResp({ error: "айко ответил " + r.status }, 502);
  let p = null; try { p = await r.json(); } catch (e) { return jsonResp({ error: "айко вернул не JSON" }, 502); }
  let rows = Array.isArray(p && p.data) ? p.data : [];
  if (d.bydate) {
    const k0 = d.group[0];
    rows.sort((a, b) => String(a[k0] || "").localeCompare(String(b[k0] || "")));
  } else {
    const sortKey = d.agg[d.agg.length - 1];
    rows.sort((a, b) => (b[sortKey] || 0) - (a[sortKey] || 0));
  }
  const sums = {};
  d.agg.forEach((k) => { sums[k] = rows.reduce((s, x) => s + (x[k] || 0), 0); });
  return jsonResp({ n: d.n, cols: d.cols, rows: rows.slice(0, LIM), total: rows.length,
                    sums: sums, from: from, to: to });
}

/* Справочники складов и номенклатуры: отчёт остатков айко отдаёт одни
   идентификаторы. Держим карты id → имя в KV сутки — перечитывать их
   на каждый отчёт слишком дорого, а меняются они редко. */
const DICT_PATHS = {
  stores: ["/resto/api/v2/entities/list?rootType=Store&includeDeleted=false",
           "/resto/api/corporation/stores"],
  products: ["/resto/api/v2/entities/products/list",
             "/resto/api/v2/entities/list?rootType=Product&includeDeleted=false"],
};
async function erpDict(env, kind) {
  const key = "dict:" + kind;
  try {
    const c = JSON.parse((await env.PLAN.get(key)) || "null");
    if (c && c.till > Date.now() && c.m) return c.m;
  } catch (e) {}
  const token = await iikoAuthCached();
  const m = {};
  for (const path of DICT_PATHS[kind]) {
    try {
      const txt = (await iikoGet(token, path)).trim();
      if (txt.startsWith("{") || txt.startsWith("[")) {
        const j = JSON.parse(txt);
        const arr = Array.isArray(j) ? j : (j.items || []);
        for (const x of arr) if (x && x.id) m[x.id] = String(x.name || x.code || x.id).trim();
      } else {
        const re = /<(corporateItemDto|storeDto|productDto|item|store|product)\b[^>]*>([\s\S]*?)<\/\1>/g;
        let mm;
        while ((mm = re.exec(txt))) {
          const b = mm[2];
          const id = (b.match(/<id>([^<]+)<\/id>/) || [])[1];
          const nm = (b.match(/<name>([^<]*)<\/name>/) || [])[1];
          if (id) m[id] = (nm || id).trim();
        }
      }
      if (Object.keys(m).length) break;
    } catch (e) {}
  }
  if (Object.keys(m).length) {
    try { await env.PLAN.put(key, JSON.stringify({ till: Date.now() + 864e5, m: m })); } catch (e) {}
  }
  return m;
}

async function iikoAuthCached() {
  if (IIKO_TOK.v && Date.now() < IIKO_TOK.till) return IIKO_TOK.v;
  const t = await iikoAuth();
  IIKO_TOK = { v: t, till: Date.now() + 20 * 60000 };
  return t;
}

async function iikoAuth() {
  const p = await sha1hex(IIKO.pass);
  const r = await fetch(`${IIKO.url}/resto/api/auth?login=${encodeURIComponent(IIKO.login)}&pass=${p}`);
  if (!r.ok) throw new Error("авторизация айко: " + r.status);
  return (await r.text()).trim().replace(/^"|"$/g, "");
}

async function iikoMonth(token, from, toExcl) {
  const r = await fetch(`${IIKO.url}/resto/api/v2/reports/olap`, {
    method: "POST",
    headers: { Cookie: `key=${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      reportType: "TRANSACTIONS",
      buildSummary: "true",
      groupByRowFields: ["Counteragent.Name", "Product.Name"],
      aggregateFields: ["Amount", "Sum.Incoming"],
      filters: {
        "DateTime.DateTyped": { filterType: "DateRange", periodType: "CUSTOM",
                                from, to: toExcl, includeLow: true, includeHigh: true },
        TransactionType: { filterType: "IncludeValues", values: ["OUTGOING_INVOICE_REVENUE"] },
      },
    }),
  });
  if (!r.ok) throw new Error(`OLAP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).data || [];
}

/* Себестоимость отгрузок за период: тот же отчёт по проводкам,
   тип «Расходная накладная» (OUTGOING_INVOICE) — списание со склада. */
async function iikoCogs(token, from, toExcl) {
  const r = await fetch(`${IIKO.url}/resto/api/v2/reports/olap`, {
    method: "POST",
    headers: { Cookie: `key=${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      reportType: "TRANSACTIONS",
      buildSummary: "true",
      groupByRowFields: ["TransactionType"],
      aggregateFields: ["Sum.Incoming"],
      filters: {
        "DateTime.DateTyped": { filterType: "DateRange", periodType: "CUSTOM",
                                from, to: toExcl, includeLow: true, includeHigh: true },
        TransactionType: { filterType: "IncludeValues", values: ["OUTGOING_INVOICE"] },
      },
    }),
  });
  if (!r.ok) return null;
  const d = (await r.json()).data || [];
  return d.reduce((s, x) => s + (x["Sum.Incoming"] || 0), 0);
}

/* Классификатор категорий — держать синхронно с skuCat() в sku_analytics.js */
function skuCatW(name) {
  const n = String(name).toUpperCase();
  const has = (...w) => w.some((x) => n.includes(x));
  if (has("КОМПОТ","МОРС","ЛИМОНАД","СОК ","ЧАЙ ","КОФЕ","ВОДА","НАПИТ","СМУЗИ","АЙРАН","КВАС")) return "Напитки";
  if (has("ТОРТ","БЕНТО")) return "Торты";
  if (has("КИМПАБ","ОНИГИР","УДОН","РАМЕН","СУШИ","ГИОЗА","ПОКЕ","ЯПОН","ВОК ","ЯННЕМ","ТОКПОК")) return "Япония";
  if (has("БЛИН","СЫРНИК","КАША","ОМЛЕТ","ЗАВТРАК","ГРАНОЛА","ХЛОПЬ")) return "Завтраки";
  if (has("САЛАТ","ШУБА","ВИНЕГРЕТ")) return "Салаты";
  if (has("СЭНДВИЧ","СЕНДВИЧ","БУРГЕР","ХОТ-ДОГ","ХОТДОГ","ДОГ (","ШАУРМА","ЧИАБАТТА","БАГЕТ С","ТОСТ")) return "Сэндвичи";
  if (has("ЧИЗКЕЙК","ТИРАМИСУ","БРАУНИ","МЕДОВИК","НАПОЛЕОН","ПИРОЖН","ЭКЛЕР","ДЕСЕРТ","ЧИА ",
          "ПУДДИНГ","ПУДИНГ","МАФФИН","КУКИС","ОРЕШКИ","СИННАБОН","МОРОЖ","ШАРЛОТКА","ПАХЛАВА",
          "ЗЕФИР","МАКАРУН")) return "Десерты";
  if (has("СОСИСКА В ТЕСТЕ","ПИРОЖОК","ПИРОГ","САМСА","СЛОЙК","КРУАССАН","БУЛОЧК","ХЛЕБ","ЛАВАШ",
          "БРЕЦЕЛЬ","СОЧНИК","ЛЕПЁШ","ЛЕПЕШ","ХАЧАПУРИ","ВЫПЕЧК","БАГЕТ","ШТРУДЕЛЬ","РУЛЕТ")) return "Выпечка";
  if (has("П/Ф","ПП*","КУРИЦ","ГОВЯД","СВИН","ИНДЕЙК","КОТЛЕТ","ШНИЦЕЛЬ","МАНТЫ","ПЛОВ","ПАСТА",
          "ПЕННЕ","ФУЗИЛЛИ","ЛАГМАН","ГУЙРУ","ЦОМЯН","ПЕЛЬМЕН","ВАРЕНИК","ТЕФТЕЛ","БРИЗОЛЬ","ЛЮЛЯ",
          "БЕФСТРОГ","ЗРАЗ","СУП ","БОРЩ","ТОМ ЯМ","КРЫЛЬЯ","ЗАПЕКАНК","ПЮРЕ","ГРЕЧК","РИС ","РАГУ",
          "ЖАРЕН","БИФШТЕКС","ГУЛЯШ","ТУЧИКЕН","ГАРНИР","ГОЛУБЦ","ФАРШ","ШАШЛЫК","СТЕЙК","НАГГЕТС",
          "КАРТОФ")) return "Горячее";
  return "Прочее";
}
const isMagnumW = (n) => /MAGNUM|МАГНУМ/i.test(String(n));

function buildMonth(items) {
  const cat = {}; let total = 0;
  for (const [name, v] of items) {
    const c = skuCatW(name);
    total += v.rev;
    (cat[c] ||= { rev: 0, qty: 0, count: 0 });
    cat[c].rev += v.rev; cat[c].qty += v.qty; cat[c].count++;
  }
  const categories = Object.entries(cat)
    .sort((a, b) => b[1].rev - a[1].rev)
    .map(([c, x]) => ({ cat: c, rev: Math.round(x.rev), qty: Math.round(x.qty),
                        count: x.count, pct: total ? +(x.rev / total * 100).toFixed(1) : 0 }));
  const ranked = [...items].sort((a, b) => b[1].rev - a[1].rev);
  const top20 = ranked.slice(0, 20).map(([n, v]) => ({
    name: n, cat: skuCatW(n), rev: Math.round(v.rev), qty: Math.round(v.qty), magnum: isMagnumW(n) }));
  const mag = ranked.filter(([n]) => isMagnumW(n));
  const magRev = mag.reduce((s, [, v]) => s + v.rev, 0);
  return {
    total_rev: Math.round(total),
    mag_rev: Math.round(magRev),
    mag_pct: total ? +(magRev / total * 100).toFixed(1) : 0,
    sku_count: items.size,
    categories, top20,
    magnum_items: mag.slice(0, 30).map(([n, v]) => ({ name: n, rev: Math.round(v.rev), qty: Math.round(v.qty) })),
  };
}

/* Список контрагентов в том же виде, что раньше отдавал contractor_items.js:
   [{num, name, rev, pct, points, items:[{n,q,r}]}] — sku_analytics.js ждёт массив. */
function ctrList(map, monthRev) {
  return Object.values(map)
    .sort((a, b) => b.rev - a.rev)
    .map((c) => ({
      num: c.num,
      name: c.name,
      rev: Math.round(c.rev),
      pct: monthRev ? +((c.rev / monthRev) * 100).toFixed(1) : 0,
      points: c.pts.size,
      items: Object.values(c.items)
        .sort((a, b) => b.r - a.r)
        .map((i) => ({ n: i.n, q: Math.round(i.q), r: Math.round(i.r) })),
    }));
}

const ctrKey = (name) => {
  const m = String(name).match(/^\s*(\d+)/);
  return m ? m[1] : String(name).trim();
};

/* Поступление денег по контрагентам за период — зеркало salesWeek, но по
   движению денег: статья «1.Выручка» на действующих счетах. Нужно, чтобы
   сверять графу «Поступление ДС» в ДЗ-таблице с тем, что видит айко.
   Важно: первоисточник по деньгам — банк, айко лишь отражает проводки.
   Поэтому это инструмент сверки, а не эталон для слепой замены. */
const PAY_ACCOUNTS = ["99Главная касса", "Касса Взаиморасчеты", "ФЗ Айдана каспи",
  "ФЗ Жусан Банк", "ФЗ Каспи", "ФЗ Каспи копилка", "ФЗ ДЕПОЗИТ каспи",
  "ФЗ РБК Каламкас", "Цой Д.Л.Каспи", "ФЗ Ермагамбет отдел продаж"];
const PAY_CATEGORY = "1.Выручка";

/* ── Сверка с отчётом «Баланс по поставщикам» из iikoOffice ──────────────
   /balance?on=YYYY-MM-DD&t=… отдаёт CSV: контрагент × счёт × сумма на дату.
   Это ровно то, что видно в iikoOffice на вкладке «Баланс по поставщикам»,
   только свёрнутое по префиксу имени (ctrKey) — как в ДЗ-таблице.
   ?raw=1 — без свёртки, каждая точка отдельной строкой.
   ?ts=…   — произвольная отметка времени вместо конца дня.               */
const IIKO_ACC_PATHS = [
  "/resto/api/v2/entities/accounts/list",
  "/resto/api/v2/entities/list?rootType=Account&includeDeleted=false",
];
const IIKO_CTR_PATHS = [
  "/resto/api/v2/entities/list?rootType=Supplier&includeDeleted=false",
  "/resto/api/suppliers",
];

async function iikoGet(token, path) {
  const sep = path.includes("?") ? "&" : "?";
  const r = await fetch(`${IIKO.url}${path}${sep}key=${encodeURIComponent(token)}`,
                        { headers: { Cookie: `key=${token}` } });
  const txt = await r.text();
  if (!r.ok) throw new Error(`${path.split("?")[0]} → ${r.status}: ${txt.slice(0, 120)}`);
  return txt;
}
async function iikoJson(token, path) {
  const txt = await iikoGet(token, path);
  try { return JSON.parse(txt); }
  catch { throw new Error(`${path.split("?")[0]}: не JSON — ${txt.slice(0, 120)}`); }
}
async function iikoJsonAny(token, paths) {
  let last = null;
  for (const p of paths) {
    try { return await iikoJson(token, p); } catch (e) { last = e; }
  }
  throw last || new Error("нет рабочего пути");
}

async function ctrBalance(env, url) {
  const p = url.searchParams;
  if (p.get("t") !== "fzw2026") return new Response("forbidden", { status: 403 });
  const on = p.get("on") || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on) && !p.get("ts"))
    return new Response("need on=YYYY-MM-DD", { status: 400 });
  const ts = p.get("ts") || `${on}T23:59:59`;
  const token = await iikoAuthCached();

  const [accs, ctrs, bal] = await Promise.all([
    iikoJsonAny(token, IIKO_ACC_PATHS),
    iikoJsonAny(token, IIKO_CTR_PATHS),
    iikoJson(token, `/resto/api/v2/reports/balance/counteragents?timestamp=${encodeURIComponent(ts)}`),
  ]);
  const nameOf = (list) => {
    const m = {};
    for (const x of (Array.isArray(list) ? list : (list?.items || []))) {
      if (x && x.id) m[x.id] = String(x.name || x.code || x.id).trim();
    }
    return m;
  };
  const aName = nameOf(accs), cName = nameOf(ctrs);
  const raw = p.get("raw") === "1";
  const agg = {};                                   // ключ → { счёт: сумма }
  for (const b of (Array.isArray(bal) ? bal : (bal?.items || []))) {
    const nm = cName[b.counteragent] || String(b.counteragent || "");
    if (!nm) continue;
    const k = raw ? nm : ctrKey(nm);
    const acc = aName[b.account] || String(b.account || "");
    (agg[k] = agg[k] || {})[acc] = (agg[k][acc] || 0) + (Number(b.sum) || 0);
  }
  const cols = [...new Set(Object.values(agg).flatMap((o) => Object.keys(o)))].sort();
  const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
  let csv = `НА:${ts}\n` + ["контрагент", ...cols, "итого"].map(q).join(",") + "\n";
  for (const k of Object.keys(agg).sort()) {
    const row = cols.map((c) => Math.round(agg[k][c] || 0));
    const sum = row.reduce((x, y) => x + y, 0);
    if (row.every((v) => v === 0)) continue;
    csv += [q(k), ...row, sum].join(",") + "\n";
  }
  return new Response(csv, { headers: {
    "content-type": "text/csv; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*" } });
}

/* Окно для разведки по справочникам и балансам айко — только чтение и только
   по этим префиксам. Нужно, чтобы не публиковать воркер заново ради каждой
   мелкой правки пути. Когда сверка будет отлажена — маршрут можно убрать. */
const PROBE_OK = ["/resto/api/v2/reports/balance", "/resto/api/v2/entities", "/resto/api/suppliers"];
async function iikoApiProbe(env, url) {
  const p = url.searchParams;
  if (p.get("t") !== "fzw2026") return new Response("forbidden", { status: 403 });
  const path = p.get("path") || "";
  if (!PROBE_OK.some((x) => path.startsWith(x)))
    return new Response("путь не разрешён", { status: 400 });
  const token = await iikoAuthCached();
  let body, status = 200;
  try { body = await iikoGet(token, path); }
  catch (e) { body = String(e); status = 502; }
  return new Response(body.slice(0, 800000), { status, headers: {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*" } });
}

async function payWeek(env, url) {
  const p = url.searchParams;
  if (p.get("t") !== "fzw2026") return new Response("forbidden", { status: 403 });
  const from = p.get("from"), to = p.get("to");
  if (!from || !to) return new Response("need from & to", { status: 400 });
  const toExcl = new Date(Date.parse(to) + 86400000).toISOString().slice(0, 10);
  const token = await iikoAuthCached();
  const r = await fetch(`${IIKO.url}/resto/api/v2/reports/olap`, {
    method: "POST",
    headers: { Cookie: `key=${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      reportType: "TRANSACTIONS", buildSummary: "true",
      groupByRowFields: ["Counteragent.Name"],
      aggregateFields: ["Sum.Incoming", "Sum.Outgoing"],
      filters: {
        "DateTime.DateTyped": { filterType: "DateRange", periodType: "CUSTOM",
                                from, to: toExcl, includeLow: true, includeHigh: false },
        "Account.Name": { filterType: "IncludeValues", values: PAY_ACCOUNTS },
        CashFlowCategory: { filterType: "IncludeValues", values: [PAY_CATEGORY] },
      },
    }),
  });
  if (!r.ok) throw new Error(`OLAP ${r.status}: ${(await r.text()).slice(0, 150)}`);
  const agg = {};
  for (const row of (await r.json()).data || []) {
    const ca = String(row["Counteragent.Name"] || "").trim();
    if (!ca) continue;
    const net = (row["Sum.Incoming"] || 0) - (row["Sum.Outgoing"] || 0);
    agg[ctrKey(ca)] = (agg[ctrKey(ca)] || 0) + net;
  }
  let csv = `prefix,sum\nПЕРИОД:${from}..${to},0\n`;
  for (const [k, v] of Object.entries(agg))
    if (Math.round(v) !== 0) csv += `${k},${Math.round(v)}\n`;
  return new Response(csv, { headers: {
    "content-type": "text/csv; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*" } });
}

/* Продажи по контрагентам за неделю (CSV для Google-таблицы: IMPORTDATA+ВПР).
   Формат ответа: строки "префикс,сумма". Префикс = ведущее число имени
   контрагента (тот же ctrKey, по которому сходится сверка).
   Параметры: ?from=YYYY-MM-DD&to=YYYY-MM-DD (включительно), &t=токен. */
/* Возвраты покупателей за период, по контрагентам. Два канала, оба нужны:
   1) обратная реализация — INCOMING_RETURNED_INVOICE_REVENUE;
   2) с июля 2026 часть возвратов проводят актом приёма услуг (INCOMING_SERVICE)
      со счётом «Торговая выручка» — в номенклатуре они не расписаны, видно
      только по контрагенту. Без второго канала август показывал 20 тысяч
      возвратов вместо пяти с половиной миллионов (см. iiko_export.py).      */
const RET_TYPE_INVOICE = "INCOMING_RETURNED_INVOICE_REVENUE";
const RET_TYPE_SERVICE = "INCOMING_SERVICE";
const RET_SERVICE_ACCOUNT = "Торговая выручка";

async function olapReturns(token, from, toExcl) {
  const ask = async (types, groupAccount) => {
    const r = await fetch(`${IIKO.url}/resto/api/v2/reports/olap`, {
      method: "POST",
      headers: { Cookie: `key=${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        reportType: "TRANSACTIONS", buildSummary: "true",
        groupByRowFields: groupAccount
          ? ["Counteragent.Name", "Account.Name"] : ["Counteragent.Name"],
        aggregateFields: ["Sum.Incoming"],
        filters: {
          "DateTime.DateTyped": { filterType: "DateRange", periodType: "CUSTOM",
                                  from, to: toExcl, includeLow: true, includeHigh: true },
          TransactionType: { filterType: "IncludeValues", values: types },
        },
      }),
    });
    if (!r.ok) throw new Error(`OLAP возвраты ${r.status}: ${(await r.text()).slice(0, 150)}`);
    return (await r.json()).data || [];
  };
  const agg = {};
  const add = (name, v) => {
    const ca = String(name || "").trim();
    if (!ca || !(v > 0.5)) return;
    agg[ctrKey(ca)] = (agg[ctrKey(ca)] || 0) + v;
  };
  for (const x of await ask([RET_TYPE_INVOICE], false))
    add(x["Counteragent.Name"], x["Sum.Incoming"] || 0);
  for (const x of await ask([RET_TYPE_SERVICE], true)) {
    if (String(x["Account.Name"] || "").trim() !== RET_SERVICE_ACCOUNT) continue;
    add(x["Counteragent.Name"], x["Sum.Incoming"] || 0);
  }
  return agg;
}

/* Только возвраты, без отгрузки — чтобы было видно, из чего складывается нетто. */
async function returnsWeek(env, url) {
  const p = url.searchParams;
  if (p.get("t") !== "fzw2026") return new Response("forbidden", { status: 403 });
  const from = p.get("from"), to = p.get("to");
  if (!from || !to) return new Response("need from & to", { status: 400 });
  const toExcl = new Date(Date.parse(to) + 86400000).toISOString().slice(0, 10);
  const ret = await olapReturns(await iikoAuthCached(), from, toExcl);
  let csv = `prefix,sum\nПЕРИОД:${from}..${to},0\n`;
  for (const [k, v] of Object.entries(ret))
    if (Math.round(v) !== 0) csv += `${k},${Math.round(v)}\n`;
  return new Response(csv, { headers: {
    "content-type": "text/csv; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*" } });
}

async function salesWeek(env, url) {
  const p = url.searchParams;
  if (p.get("t") !== "fzw2026")
    return new Response("forbidden", { status: 403 });
  const isoD = (d) => d.toISOString().slice(0, 10);
  let from = p.get("from"), to = p.get("to");
  if (!from || !to) {
    // последняя завершённая неделя сб–пт относительно вчера
    const y = new Date(Date.now() - 86400000);
    const dow = y.getUTCDay();                 // 0=вс..6=сб; пятница=5
    const back = (dow - 5 + 7) % 7;            // до ближайшей прошедшей пятницы
    const fri = new Date(Date.UTC(y.getUTCFullYear(), y.getUTCMonth(), y.getUTCDate() - back));
    const sat = new Date(fri.getTime() - 6 * 86400000);
    from = isoD(sat); to = isoD(fri);
  }
  const toExcl = isoD(new Date(Date.parse(to) + 86400000));
  const token = await iikoAuth();
  const rows = await iikoMonth(token, from, toExcl);
  const agg = {};
  for (const r of rows) {
    const ca = String(r["Counteragent.Name"] || "").trim();
    if (!ca) continue;
    agg[ctrKey(ca)] = (agg[ctrKey(ca)] || 0) + (r["Sum.Incoming"] || 0);
  }
  /* Отгрузка нетто: из реализации вычитаем возвраты. Без этого ДЗ в таблице
     росла на всю сумму возвращённого товара — долг, которого нет.
     ?gross=1 — прежнее поведение, без вычета, если нужно сравнить. */
  if (p.get("gross") !== "1") {
    const ret = await olapReturns(token, from, toExcl);
    for (const [k, v] of Object.entries(ret)) agg[k] = (agg[k] || 0) - v;
  }
  let csv = `prefix,sum\nПЕРИОД:${from}..${to},0\n`;
  for (const [k, v] of Object.entries(agg))
    if (Math.round(v) !== 0) csv += `${k},${Math.round(v)}\n`;
  return new Response(csv, { headers: {
    "content-type": "text/csv; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*" } });
}

async function buildSales(env) {
  const token = await iikoAuth();
  const now = new Date();
  const lastFull = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  lastFull.setUTCDate(lastFull.getUTCDate() - 1);          // последний полный день
  const iso = (d) => d.toISOString().slice(0, 10);

  const YEAR = lastFull.getUTCFullYear();            // год берём от даты, не прибит гвоздями
  const prev = JSON.parse((await env.PLAN.get(salesKey(YEAR))) || "null") || {};
  const DS = {}, CTR = {}, yearItems = new Map();
  const yearCtr = {};

  for (let m = 1; m <= 12; m++) {
    const d1 = new Date(Date.UTC(YEAR, m - 1, 1));
    if (d1 > lastFull) break;
    const eom = new Date(Date.UTC(YEAR, m, 0));
    const d2 = eom < lastFull ? eom : lastFull;
    const rows = await iikoMonth(token, iso(d1), iso(new Date(d2.getTime() + 86400000)));
    if (!rows.length) continue;

    const items = new Map(), ctr = {};
    for (const r of rows) {
      const nm = String(r["Product.Name"] || "").trim();
      const ca = String(r["Counteragent.Name"] || "").trim();
      if (!nm) continue;
      const rev = r["Sum.Incoming"] || 0, qty = Math.abs(r["Amount"] || 0);
      if (!items.has(nm)) items.set(nm, { rev: 0, qty: 0 });
      const it = items.get(nm); it.rev += rev; it.qty += qty;
      if (!yearItems.has(nm)) yearItems.set(nm, { rev: 0, qty: 0 });
      const yi = yearItems.get(nm); yi.rev += rev; yi.qty += qty;
      const key = ctrKey(ca);
      (ctr[key] ||= { num: key, name: ca, rev: 0, pts: new Set(), items: {} });
      ctr[key].rev += rev; ctr[key].pts.add(ca);
      (ctr[key].items[nm] ||= { n: nm, q: 0, r: 0 });
      ctr[key].items[nm].q += qty; ctr[key].items[nm].r += rev;
      (yearCtr[key] ||= { num: key, name: ca, rev: 0, pts: new Set(), items: {} });
      yearCtr[key].rev += rev; yearCtr[key].pts.add(ca);
      (yearCtr[key].items[nm] ||= { n: nm, q: 0, r: 0 });
      yearCtr[key].items[nm].q += qty; yearCtr[key].items[nm].r += rev;
    }

    const mk = `${YEAR}-${String(m).padStart(2, "0")}`;
    const md = buildMonth(items);
    const partial = d2 < eom;
    md.label = partial ? `${RU_MONTHS[m]} (1–${d2.getUTCDate()})` : RU_MONTHS[m];
    md.partial = partial;
    md.days = d2.getUTCDate();
    md.dim = eom.getUTCDate();
    // себестоимость и валовая прибыль — из того же отчёта по проводкам
    const cogs = await iikoCogs(token, iso(d1), iso(new Date(d2.getTime() + 86400000)));
    if (cogs && cogs > 0) {
      md.total_cogs = Math.round(cogs);
      md.total_gp = Math.round(md.total_rev - cogs);
      md.gp_margin = md.total_rev ? +((md.total_gp / md.total_rev) * 100).toFixed(1) : 0;
      md.gp_source = "отчёт";
    } else {
      md.total_gp = (prev.DS?.[mk]?.gp_est ? 0 : prev.DS?.[mk]?.total_gp) || GP_SEED[mk] || 0;
    }
    md.contractors = Object.values(ctr)
      .sort((a, b) => b.rev - a.rev)
      .map((c) => ({ name: c.name, rev: Math.round(c.rev) }));
    DS[mk] = md;
    CTR[mk] = ctrList(ctr, md.total_rev);
  }

  // валовая прибыль незакрытого месяца — по марже двух последних закрытых
  const keys = Object.keys(DS).sort();
  const closed = keys.filter((k) => !DS[k].partial && DS[k].total_gp && DS[k].total_rev);
  const base = closed.slice(-2);
  if (base.length) {
    const margin = base.reduce((s, k) => s + DS[k].total_gp, 0) /
                   base.reduce((s, k) => s + DS[k].total_rev, 0);
    for (const k of keys) {
      if (!DS[k].total_gp && DS[k].total_rev) {
        DS[k].total_gp = Math.round(DS[k].total_rev * margin);
        DS[k].gp_est = true;
        DS[k].gp_margin = +(margin * 100).toFixed(1);
      }
    }
  }

  const ya = buildMonth(yearItems);
  ya.label = `Год ${YEAR}`;
  ya.is_year = true;
  ya.total_gp = keys.reduce((s, k) => s + (DS[k].total_gp || 0), 0);
  ya.total_cogs = keys.reduce((s, k) => s + (DS[k].total_cogs || 0), 0);
  ya.gp_margin = ya.total_rev ? +((ya.total_gp / ya.total_rev) * 100).toFixed(1) : 0;
  ya.contractors = Object.values(yearCtr).sort((a, b) => b.rev - a.rev)
    .map((c) => ({ name: c.name, rev: Math.round(c.rev) }));
  DS.year = ya;
  CTR.year = ctrList(yearCtr, ya.total_rev);

  // Обнаружение расхождений: сравниваем свежую выручку каждого месяца
  // с прошлым расчётом. Если закрытый месяц изменился — значит в айке
  // правили документы задним числом; фиксируем это, чтобы было видно.
  const curMk = `${YEAR}-${String(lastFull.getUTCMonth() + 1).padStart(2, "0")}`;
  const changes = [];
  for (const k of keys) {
    const was = Math.round(prev.DS?.[k]?.total_rev || 0);
    const now = Math.round(DS[k].total_rev || 0);
    if (was && Math.abs(now - was) >= 1) {
      changes.push({ mk: k, label: DS[k].label, was, now, delta: now - was,
                     closed: k !== curMk });
    }
  }

  const meta = {
    pulled: (() => {                       // время по Алматы, формат дд.мм.гггг чч:мм
      const t = new Date(Date.now() + 5 * 3600e3);
      const p = (x) => String(x).padStart(2, "0");
      return `${p(t.getUTCDate())}.${p(t.getUTCMonth() + 1)}.${t.getUTCFullYear()} ` +
             `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
    })(),
    through: `${String(lastFull.getUTCDate()).padStart(2, "0")}.${String(lastFull.getUTCMonth() + 1).padStart(2, "0")}.${lastFull.getUTCFullYear()}`,
    source: "iiko",
    report: "I Отчет ПРОДАЖИ · выручка расходных накладных (обновление в облаке)",
    fullPeriod: true,          // каждое утро пересобираются все месяцы года
    changes,                   // что изменилось против прошлого расчёта
  };
  const payload = { DS, CTR, meta };
  await env.PLAN.put(salesKey(YEAR), JSON.stringify(payload));
  return payload;
}

/* ══════════════════════════════════════════════════════════════════
   SKU-АНАЛИЗ ГОТОВОЙ ПРОДУКЦИИ — «Отчёт о продажах за период» из айко,
   помесячно 2025→текущий, склады готовой продукции (ГП), прямо в облаке.

   Выручка   = проводки «Выручка расходной накладной» (OUTGOING_INVOICE_REVENUE)
   Себестоим = проводки «Расходная накладная» (OUTGOING_INVOICE, списание)
   ВП        = выручка − себестоимость,  наценка = ВП/выручка.
   Фильтр по складам ГП и по типу транзакции. Категории сырья/упаковки/цехов
   исключаем — это готовая продукция (как в исходном отчёте).
   ══════════════════════════════════════════════════════════════════ */
const SKU_KEY = "sku-live";
const SKU_START_YEAR = 2025;
const GP_STORES = ["Склад ГП ФЗ", "Склад ГП -25 C° ФЗ"];
const RU_SHORT = ["", "янв", "фев", "мар", "апр", "май", "июн",
                  "июл", "авг", "сен", "окт", "ноя", "дек"];
// не готовая продукция — в SKU-анализ не берём
const SKU_SKIP_CAT = new Set(["", "сырье", "сырьё", "несъедобные", "упаковка",
  "мясной цех", "овощной цех", "общий цех", "фасовочный цех", "тара"]);

async function olapTx(token, { from, toExcl, ttypes, group, agg }) {
  const r = await fetch(`${IIKO.url}/resto/api/v2/reports/olap`, {
    method: "POST",
    headers: { Cookie: `key=${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      reportType: "TRANSACTIONS", buildSummary: "false",
      groupByRowFields: group, aggregateFields: agg,
      filters: {
        "DateTime.DateTyped": { filterType: "DateRange", periodType: "CUSTOM",
                                from, to: toExcl, includeLow: true, includeHigh: true },
        TransactionType: { filterType: "IncludeValues", values: ttypes },
        Store: { filterType: "IncludeValues", values: GP_STORES },
      },
    }),
  });
  if (!r.ok) throw new Error(`OLAP ${r.status}: ${(await r.text()).slice(0, 150)}`);
  return (await r.json()).data || [];
}

function skuTrend(rev) {                       // импульс: последние 3 мес vs предыдущие 3
  const nz = rev.map((v, i) => [i, v]).filter(([, v]) => v > 0);
  if (nz.length < 2) return 0;
  const idx = nz.map(([i]) => i);
  const last3 = idx.slice(-3), prev3 = idx.slice(-6, -3);
  const s = (arr) => arr.reduce((a, i) => a + rev[i], 0) / (arr.length || 1);
  const a = s(prev3), b = s(last3);
  if (!a) return 0;
  return Math.round((b - a) / a * 100);
}

async function buildSku(env) {
  const token = await iikoAuth();
  const now = new Date();
  const lastFull = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  lastFull.setUTCDate(lastFull.getUTCDate() - 1);
  const iso = (d) => d.toISOString().slice(0, 10);
  const prev = JSON.parse((await env.PLAN.get(SKU_KEY)) || "null") || {};

  const months = [];
  for (let y = SKU_START_YEAR; y <= lastFull.getUTCFullYear(); y++) {
    for (let m = 1; m <= 12; m++) {
      const d1 = new Date(Date.UTC(y, m - 1, 1));
      if (d1 > lastFull) break;
      const eom = new Date(Date.UTC(y, m, 0));
      const d2 = eom < lastFull ? eom : lastFull;
      months.push({ y, m, d1, d2, eom, partial: d2 < eom });
    }
  }
  const N = months.length;
  const skus = new Map();
  const ensure = (name, cat) => {
    let o = skus.get(name);
    if (!o) { o = { name, cat: cat || "—", rev: Array(N).fill(0), cost: Array(N).fill(0),
                    qty: Array(N).fill(0) }; skus.set(name, o); }
    if (cat && (o.cat === "—" || !o.cat)) o.cat = cat;
    return o;
  };

  for (let i = 0; i < N; i++) {
    const { d1, d2 } = months[i];
    const toExcl = iso(new Date(d2.getTime() + 86400000));
    const [rev, cost] = await Promise.all([
      olapTx(token, { from: iso(d1), toExcl, ttypes: ["OUTGOING_INVOICE_REVENUE"],
                      group: ["Product.Category", "Product.Name"], agg: ["Sum.Incoming", "Amount"] }),
      olapTx(token, { from: iso(d1), toExcl, ttypes: ["OUTGOING_INVOICE"],
                      group: ["Product.Name"], agg: ["Sum.Incoming"] }),
    ]);
    for (const row of rev) {
      const nm = String(row["Product.Name"] || "").trim();
      const cat = String(row["Product.Category"] || "").trim();
      if (!nm) continue;
      if (SKU_SKIP_CAT.has(cat.toLowerCase())) continue;
      const o = ensure(nm, cat || "—");
      o.rev[i] += row["Sum.Incoming"] || 0;
      o.qty[i] += Math.abs(row["Amount"] || 0);
    }
    for (const row of cost) {
      const nm = String(row["Product.Name"] || "").trim();
      if (!nm || !skus.has(nm)) continue;       // себестоимость только для позиций с выручкой
      skus.get(nm).cost[i] += row["Sum.Incoming"] || 0;
    }
  }

  const mo_labels = months.map(({ y, m }) => `${RU_SHORT[m]}'${String(y).slice(2)}`);
  const arr = [];
  for (const o of skus.values()) {
    const monthly_rev = o.rev.map((x) => Math.round(x));
    const monthly_qty = o.qty.map((x) => Math.round(x));
    const monthly_vp = o.rev.map((r, i) => Math.round(r - (o.cost[i] || 0)));
    const total_rev = monthly_rev.reduce((s, x) => s + x, 0);
    if (total_rev <= 0) continue;
    const total_vp = monthly_vp.reduce((s, x) => s + x, 0);
    const total_qty = monthly_qty.reduce((s, x) => s + x, 0);
    const active_months = monthly_rev.filter((x) => x > 0).length;
    const margin = total_rev ? +((total_vp / total_rev) * 100).toFixed(1) : 0;
    arr.push({ name: o.name, cat: o.cat, total_rev, total_vp, total_qty, margin,
               active_months, trend: skuTrend(monthly_rev), monthly_rev, monthly_vp, monthly_qty });
  }
  arr.sort((a, b) => b.total_rev - a.total_rev);

  // ── помесячные итоги построенного набора
  const builtByMo = mo_labels.map((_, i) => Math.round(arr.reduce((s, x) => s + x.monthly_rev[i], 0)));
  const builtTotal = builtByMo.reduce((s, x) => s + x, 0);

  // ── САМОПРОВЕРКА №1: независимый пересчёт всей суммы одним запросом к iiko
  //    (другая группировка — по категории за весь период). Если сходится с
  //    построчной сборкой — значит цикл не потерял и не задвоил ни одного месяца.
  let selfcheck = { ok: true, built: builtTotal, control: builtTotal, diff: 0 };
  try {
    const ctrlRows = await olapTx(token, {
      from: iso(months[0].d1),
      toExcl: iso(new Date(months[months.length - 1].d2.getTime() + 86400000)),
      ttypes: ["OUTGOING_INVOICE_REVENUE"], group: ["Product.Category"], agg: ["Sum.Incoming"] });
    let control = 0;
    for (const r of ctrlRows) {
      const cat = String(r["Product.Category"] || "").trim();
      if (SKU_SKIP_CAT.has(cat.toLowerCase())) continue;
      control += r["Sum.Incoming"] || 0;
    }
    control = Math.round(control);
    const diff = builtTotal - control;
    selfcheck = { ok: Math.abs(diff) <= Math.max(50, control * 0.005), built: builtTotal, control, diff,
                  pct: control ? +(diff / control * 100).toFixed(2) : 0 };
  } catch (e) { selfcheck = { ok: null, error: String(e).slice(0, 120), built: builtTotal }; }

  // ── САМОПРОВЕРКА №2: сравнение с прошлым снимком. Если закрытый месяц
  //    изменился — значит в iiko правили документы задним числом. Показываем.
  const changes = [];
  if (prev && Array.isArray(prev.skus) && Array.isArray(prev.mo_labels)) {
    const prevByLabel = {};
    prev.mo_labels.forEach((lab, i) => {
      prevByLabel[lab] = Math.round(prev.skus.reduce((s, x) => s + (x.monthly_rev[i] || 0), 0));
    });
    const lastLabel = mo_labels[mo_labels.length - 1];   // текущий (незакрытый) месяц
    mo_labels.forEach((lab, i) => {
      const was = prevByLabel[lab];
      const nowV = builtByMo[i];
      if (was != null && Math.abs(nowV - was) >= 1) {
        changes.push({ mo: lab, was, now: nowV, delta: nowV - was, closed: lab !== lastLabel });
      }
    });
  }

  const almaty = new Date(Date.now() + 5 * 3600e3);
  const p2 = (x) => String(x).padStart(2, "0");
  const meta = {
    pulled: `${p2(almaty.getUTCDate())}.${p2(almaty.getUTCMonth() + 1)}.${almaty.getUTCFullYear()} ` +
            `${p2(almaty.getUTCHours())}:${p2(almaty.getUTCMinutes())}`,
    through: `${p2(lastFull.getUTCDate())}.${p2(lastFull.getUTCMonth() + 1)}.${lastFull.getUTCFullYear()}`,
    source: "iiko", report: "Отчёт о продажах · склады ГП · готовая продукция (обновление в облаке 08:00)",
    partial_last: months.length ? months[months.length - 1].partial : false,
    selfcheck, changes,
  };
  const payload = { skus: arr, mo_labels, meta };
  await env.PLAN.put(SKU_KEY, JSON.stringify(payload));
  return payload;
}

async function skuJs(env, url) {
  let p = JSON.parse((await env.PLAN.get(SKU_KEY)) || "null");
  if (!p || url.searchParams.get("rebuild") === "1") {
    try { p = await buildSku(env); }
    catch (e) { return new Response(`/* sku build error: ${String(e)} */`, {
      status: 200, headers: { "content-type": "application/javascript; charset=utf-8" } }); }
  }
  const js = `window.SKU_DATA_LIVE=${JSON.stringify({ skus: p.skus, mo_labels: p.mo_labels })};\n` +
             `window.SKU_LIVE_META=${JSON.stringify(p.meta)};\n`;
  return new Response(js, { headers: {
    "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store" } });
}

/* Ядро ассортимента месяца: позиции, дающие первые 80% выручки.
   Считаем на сервере и отдаём компактный JSON — для выгрузки в Excel. */
/* ══════════════════════════════════════════════════════════════════
   ВЫРУЧКА ТЕКУЩЕГО ДНЯ — обновление каждые 5 минут.

   Отдельно от годового расчёта: один запрос к айко за сегодняшний день,
   свой ключ в хранилище. Если айко недоступен или ответил пусто —
   НИЧЕГО НЕ ПЕРЕЗАПИСЫВАЕМ. 04.09.2026 на сайт уже уезжали пустые данные,
   и это хуже, чем данные часовой давности: пустой график читается как
   «продаж нет». Поэтому прошлое значение остаётся, а рядом с ним
   показывается время последнего удачного обновления и отметка о сбое.
   ────────────────────────────────────────────────────────────────── */
function almatyNow() { return new Date(Date.now() + 5 * 3600000); }
function almatyISO(d) { return d.toISOString().slice(0, 10); }

async function buildToday(env) {
  let prev = {};
  try { prev = JSON.parse((await env.PLAN.get(TODAY_KEY)) || "null") || {}; } catch (e) {}
  const now = almatyNow();
  const day = almatyISO(now);
  const hhmm = now.toISOString().slice(11, 16);
  const save = (o) => env.PLAN.put(TODAY_KEY, JSON.stringify(o));

  let rows;
  try {
    const token = await iikoAuthCached();
    const next = almatyISO(new Date(now.getTime() + 86400000));
    rows = await iikoMonth(token, day, next);
  } catch (e) {
    // Сбой связи с айко: сохраняем ровно то, что было, и помечаем неудачу.
    await save({ ...prev, failed: String(e).slice(0, 160), failedAt: hhmm });
    return;
  }

  let rev = 0, qty = 0;
  const ctr = {};
  for (const r of rows) {
    const v = r["Sum.Incoming"] || 0;
    rev += v;
    qty += Math.abs(r["Amount"] || 0);
    const ca = String(r["Counteragent.Name"] || "").trim();
    if (ca) ctr[ca] = (ctr[ca] || 0) + v;
  }

  // Пустой ответ в середине дня, когда выручка уже была, — почти наверняка сбой
  // выгрузки, а не отсутствие продаж. Старое значение важнее свежего нуля.
  if (rev === 0 && prev.day === day && prev.rev > 0) {
    await save({ ...prev, failed: "айко вернул пусто", failedAt: hhmm });
    return;
  }

  const top = Object.entries(ctr).sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([n, v]) => ({ n, v: Math.round(v) }));
  // rows — это строки отчёта (контрагент × товар), а не документы. Считать их
  // «накладными» было бы неправдой, поэтому наружу отдаём число контрагентов.
  const same = prev.day === day && prev.rev === Math.round(rev)
               && prev.buyers === Object.keys(ctr).length && !prev.failed;
  // «updated» — когда выручка последний раз менялась, «checked» — когда мы
  // последний раз смотрели. Ночью продаж нет, и без второй отметки блок
  // выглядит зависшим: «обновлено 02:40» в девять утра читается как поломка.
  const out = { day, rev: Math.round(rev), qty: Math.round(qty),
                buyers: Object.keys(ctr).length, top,
                updated: same ? (prev.updated || hhmm) : hhmm,
                checked: hhmm, failed: null, failedAt: null };
  // Пишем при изменении цифр и не реже раза в полчаса — 288 прогонов в сутки
  // против лимита записей в хранилище, записи стоит беречь.
  if (same) {
    const pc = String(prev.checked || "");
    const mins = (x) => (+x.slice(0, 2)) * 60 + (+x.slice(3, 5));
    if (pc && Math.abs(mins(hhmm) - mins(pc)) < 30) return;
  }
  await save(out);
}

async function salesTodayJs(env) {
  let p = null;
  try { p = JSON.parse((await env.PLAN.get(TODAY_KEY)) || "null"); } catch (e) {}
  const body = "window.SALES_TODAY=" + JSON.stringify(p) + ";\n";
  return new Response(body, { headers: {
    "content-type": "application/javascript; charset=utf-8",
    "cache-control": "no-store, must-revalidate",
    "access-control-allow-origin": "*" } });
}

/* ══════════════════════════════════════════════════════════════════
   ПРАВКИ ЗАДНИМ ЧИСЛОМ — что изменилось в уже прошедших днях.

   Раз в час снимаем выручку по каждому дню за последние 62 дня и сверяем
   со вчерашним снимком. Если день, который уже прошёл, изменил сумму —
   значит в айко правили, добавляли или удаляли документы задним числом.
   Такие правки не видны ни в одном обычном отчёте: цифра просто тихо
   становится другой, и месяц, который вы уже отсмотрели, больше не тот.

   Журнал: когда заметили, за какой день, было, стало, разница.
   Храним последние 800 записей — этого хватает на несколько месяцев.
   При сбое айко снимок не перезаписываем — иначе следующая сверка решит,
   что «всё изменилось», и журнал забьётся мусором.
   ────────────────────────────────────────────────────────────────── */
const REV_WINDOW = 62;      // сколько дней назад смотрим
const REV_KEEP   = 800;     // сколько последних записей журнала храним
const DOC_WINDOW = 14;      // на сколько дней назад держим разрез по документам

/* Поле с номером документа в разных сборках айко называется по-разному.
   Перебираем кандидатов один раз и запоминаем рабочий — дальше без перебора. */
const DOC_FIELDS = ["DocumentNumber", "Document.Number", "TransactionDocumentNumber", "Document"];

async function olapDocs(token, from, toExcl, field) {
  const r = await fetch(`${IIKO.url}/resto/api/v2/reports/olap`, {
    method: "POST",
    headers: { Cookie: `key=${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      reportType: "TRANSACTIONS", buildSummary: "false",
      groupByRowFields: ["DateTime.DateTyped", field, "Counteragent.Name"],
      aggregateFields: ["Sum.Incoming"],
      filters: {
        "DateTime.DateTyped": { filterType: "DateRange", periodType: "CUSTOM",
                                from, to: toExcl, includeLow: true, includeHigh: true },
        TransactionType: { filterType: "IncludeValues", values: ["OUTGOING_INVOICE_REVENUE"] },
      },
    }),
  });
  if (!r.ok) throw new Error(`OLAP(${field}) ${r.status}`);
  const data = (await r.json()).data || [];
  const out = {};
  for (const row of data) {
    const d = revDate(row["DateTime.DateTyped"]);
    if (!d) continue;
    const num = String(row[field] || "").trim() || "—";
    const ca = String(row["Counteragent.Name"] || "").trim() || "без контрагента";
    (out[d] || (out[d] = {}));
    const k = num + "|" + ca;
    const prev = out[d][k] ? out[d][k].v : 0;
    out[d][k] = { d: num, c: ca, v: Math.round(prev + (row["Sum.Incoming"] || 0)) };
  }
  return out;
}

/* Снимок документов за последние DOC_WINDOW дней. null — если ни одно из имён
   поля не подошло; тогда работаем на уровне контрагентов, как раньше. */
async function docsSnapshot(env, token, from, toExcl) {
  let field = null;
  try { field = await env.PLAN.get(DOC_FIELD_KEY); } catch (e) {}
  const order = field ? [field].concat(DOC_FIELDS.filter((f) => f !== field)) : DOC_FIELDS;
  for (const f of order) {
    try {
      const out = await olapDocs(token, from, toExcl, f);
      if (f !== field) { try { await env.PLAN.put(DOC_FIELD_KEY, f); } catch (e) {} }
      return { field: f, days: out };
    } catch (e) { /* пробуем следующее имя поля */ }
  }
  return null;
}

/* Дата из ответа айко. Поле группировки может прийти и как «2026-09-10»,
   и как «10.09.2026» — принимаем оба вида, иначе тихо отсеются все строки
   и журнал будет вечно пустым без единого признака поломки. */
function revDate(v) {
  const t = String(v || "").trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{2})[.\/](\d{2})[.\/](\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return null;
}

async function olapByDay(token, from, toExcl) {
  const r = await fetch(`${IIKO.url}/resto/api/v2/reports/olap`, {
    method: "POST",
    headers: { Cookie: `key=${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      reportType: "TRANSACTIONS", buildSummary: "false",
      groupByRowFields: ["DateTime.DateTyped", "Counteragent.Name"],
      aggregateFields: ["Sum.Incoming"],
      filters: {
        "DateTime.DateTyped": { filterType: "DateRange", periodType: "CUSTOM",
                                from, to: toExcl, includeLow: true, includeHigh: true },
        TransactionType: { filterType: "IncludeValues", values: ["OUTGOING_INVOICE_REVENUE"] },
      },
    }),
  });
  if (!r.ok) throw new Error(`OLAP ${r.status}: ${(await r.text()).slice(0, 160)}`);
  const data = (await r.json()).data || [];
  const out = {}, byCtr = {}; let bad = 0;
  for (const row of data) {
    const d = revDate(row["DateTime.DateTyped"]);
    if (!d) { bad++; continue; }
    const v = row["Sum.Incoming"] || 0;
    out[d] = Math.round((out[d] || 0) + v);
    const ca = String(row["Counteragent.Name"] || "").trim() || "без контрагента";
    (byCtr[d] || (byCtr[d] = {}));
    byCtr[d][ca] = Math.round((byCtr[d][ca] || 0) + v);
  }
  return { days: out, byCtr, rows: data.length, bad };
}

async function buildDays(env) {
  const now = almatyNow();
  const today = almatyISO(now);
  const yday = almatyISO(new Date(now.getTime() - 86400000));
  const from = almatyISO(new Date(now.getTime() - REV_WINDOW * 86400000));
  const toExcl = almatyISO(new Date(now.getTime() + 86400000));
  const stamp = `${today} ${now.toISOString().slice(11, 16)}`;

  let snap = { base: {}, days: {} };
  try { snap = JSON.parse((await env.PLAN.get(DAYS_KEY)) || "null") || snap; } catch (e) {}
  snap.base = snap.base || {};
  snap.baseC = snap.baseC || {};   // тот же срез, но с разбивкой по контрагентам
  let log = { rows: [] };
  try { log = JSON.parse((await env.PLAN.get(REVS_KEY)) || "null") || log; } catch (e) {}
  log.rows = Array.isArray(log.rows) ? log.rows : [];
  // Время прошлой удачной сверки. Точного момента правки в айко мы не знаем,
  // но знаем интервал: правку сделали между прошлой сверкой и этой.
  const prevAt = log.updated || null;

  let res;
  try {
    res = await olapByDay(await iikoAuthCached(), from, toExcl);
  } catch (e) {
    log.updated = stamp; log.error = String(e).slice(0, 160);
    await env.PLAN.put(REVS_KEY, JSON.stringify(log));
    return;                              // снимок не трогаем
  }
  const cur = res.days;
  if (!Object.keys(cur).length) {
    // Ни одной строки не разобрали. Либо айко отдал пусто, либо поле даты
    // пришло в неизвестном виде. Пишем это в диагностику, а не молчим.
    log.updated = stamp;
    log.error = res.rows
      ? `дата в ответе не распознана (строк ${res.rows}, из них негодных ${res.bad})`
      : "айко вернул пустой ответ";
    await env.PLAN.put(REVS_KEY, JSON.stringify(log));
    return;
  }

  // Разрез по документам за последние две недели — чтобы видеть не только
  // «кому», но и «что»: какая накладная появилась, исчезла или изменилась.
  let docsNow = null, docPrev = {};
  try { docPrev = JSON.parse((await env.PLAN.get(DOCS_KEY)) || "null") || {}; } catch (e) {}
  try {
    const dFrom = almatyISO(new Date(now.getTime() - DOC_WINDOW * 86400000));
    docsNow = await docsSnapshot(env, await iikoAuthCached(), dFrom, toExcl);
  } catch (e) { docsNow = null; }

  const added = [];
  // База сравнения фиксируется, когда день уже закончился и «отстоялся»:
  // берём его значение не раньше следующих суток. Иначе каждое утро в журнал
  // сыпались бы ложные правки — накладные вчерашнего дня штатно проводят утром.
  for (const [d, v] of Object.entries(cur)) {
    if (d >= yday) continue;                       // сегодня и вчера ещё живые
    if (snap.base[d] === undefined) {              // первая фиксация
      snap.base[d] = v;
      snap.baseC[d] = res.byCtr[d] || {};
    }
  }
  for (const d of Object.keys(snap.base)) {
    if (d < from) { delete snap.base[d]; delete snap.baseC[d]; continue; }   // вышел из окна
    if (d >= yday) continue;
    const was = snap.base[d];
    // День пропал из ответа целиком — значит документы за него удалили.
    const nowV = cur[d] === undefined ? 0 : cur[d];
    if (nowV !== was) {
      // Кому именно правили. Разбивку по контрагентам знаем только если она
      // была снята при фиксации базы; у дней, зафиксированных до появления
      // этой разбивки, её нет — тогда пишем правку без имени, но не молчим.
      const wasC = snap.baseC[d], nowC = res.byCtr[d] || {};
      let who = [], more = 0;
      if (wasC) {
        const names = new Set(Object.keys(wasC).concat(Object.keys(nowC)));
        const parts = [];
        for (const n of names) {
          const a = wasC[n] || 0, b = nowC[n] || 0;
          if (b !== a) parts.push({ n, was: a, now: b, delta: b - a });
        }
        parts.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
        who = parts.slice(0, 8);
        more = Math.max(0, parts.length - 8);
      }
      // Что именно изменилось: сравниваем документы этого дня.
      let docs = [], docsMore = 0;
      if (docsNow && docPrev.days && docPrev.days[d]) {
        const A = docPrev.days[d] || {}, B = (docsNow.days && docsNow.days[d]) || {};
        const keys = new Set(Object.keys(A).concat(Object.keys(B)));
        const dd = [];
        for (const k of keys) {
          const a = A[k], b = B[k];
          const av = a ? a.v : 0, bv = b ? b.v : 0;
          if (av === bv) continue;
          dd.push({ num: (b || a).d, ctr: (b || a).c, was: av, now: bv, delta: bv - av,
                    gone: bv === 0 ? true : undefined, born: av === 0 ? true : undefined });
        }
        dd.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
        docs = dd.slice(0, 12); docsMore = Math.max(0, dd.length - 12);
      }
      added.push({ at: stamp, from: prevAt, d, was, now: nowV, delta: nowV - was,
                   who, more: more || undefined,
                   docs: docs.length ? docs : undefined,
                   docsMore: docsMore || undefined,
                   appeared: was === 0 ? true : undefined,
                   wiped: nowV === 0 ? true : undefined });
      snap.base[d] = nowV;                 // новая точка отсчёта
      snap.baseC[d] = nowC;
    }
  }

  log.updated = stamp; log.error = null;
  if (added.length) log.rows = added.concat(log.rows).slice(0, REV_KEEP);
  await env.PLAN.put(REVS_KEY, JSON.stringify(log));
  snap.days = cur; snap.updated = stamp;
  await env.PLAN.put(DAYS_KEY, JSON.stringify(snap));
  if (docsNow) await env.PLAN.put(DOCS_KEY, JSON.stringify(docsNow));
}

async function revisionsJs(env) {
  let log = null, snap = null;
  try { log = JSON.parse((await env.PLAN.get(REVS_KEY)) || "null"); } catch (e) {}
  try { snap = JSON.parse((await env.PLAN.get(DAYS_KEY)) || "null"); } catch (e) {}
  const body = "window.REVISIONS=" + JSON.stringify({
    rows: (log && log.rows) || [], updated: (log && log.updated) || null,
    error: (log && log.error) || null,
    days: (snap && snap.days) || {}, window: REV_WINDOW, docWindow: DOC_WINDOW }) + ";\n";
  return new Response(body, { headers: {
    "content-type": "application/javascript; charset=utf-8",
    "cache-control": "no-store, must-revalidate",
    "access-control-allow-origin": "*" } });
}

async function salesCore(env, url) {
  const yNow = new Date(Date.now() - 86400000).getUTCFullYear();
  const p = JSON.parse((await env.PLAN.get(salesKey(yNow))) || "null");
  if (!p) return new Response("{}", { headers: { "content-type": "application/json; charset=utf-8" } });
  const mk = url.searchParams.get("mk") ||
             Object.keys(p.DS).filter((k) => /^\d{4}-\d{2}$/.test(k)).sort().pop();
  const share = +(url.searchParams.get("share") || "0.8");
  const items = {};
  for (const c of (p.CTR[mk] || [])) {
    for (const it of c.items) {
      (items[it.n] ||= { n: it.n, q: 0, r: 0 });
      items[it.n].q += it.q; items[it.n].r += it.r;
    }
  }
  const arr = Object.values(items).sort((a, b) => b.r - a.r);
  const total = arr.reduce((s, x) => s + x.r, 0);
  // tail=1 — вернуть «хвост»: позиции ЗА пределами доли share (последние 100-share% выручки)
  const tail = url.searchParams.get("tail") === "1";
  let cum = 0, coreEnd = 0;
  for (const x of arr) { cum += x.r; coreEnd++; if (cum >= total * share) break; }
  const slice = tail ? arr.slice(coreEnd) : arr.slice(0, coreEnd);
  let run = tail ? (cum - (arr.slice(coreEnd - 0, coreEnd).length ? 0 : 0)) : 0;
  // накопительный процент считаем от начала всего списка
  cum = 0; const rows = [];
  arr.forEach((x, idx) => {
    cum += x.r;
    if (tail ? idx >= coreEnd : idx < coreEnd) {
      rows.push({ rank: idx + 1, n: x.n, cat: skuCatW(x.n),
                  q: Math.round(x.q), r: Math.round(x.r),
                  pct: total ? +((x.r / total) * 100).toFixed(3) : 0,
                  cum: total ? +((cum / total) * 100).toFixed(1) : 0,
                  avg: x.q ? Math.round(x.r / x.q) : 0 });
    }
  });
  const off = +(url.searchParams.get("off") || "0");
  const lim = +(url.searchParams.get("lim") || "0");
  const page = lim ? rows.slice(off, off + lim) : rows;
  const out = { mk, label: p.DS[mk]?.label || mk, total: Math.round(total),
                all: arr.length, share, tail, coreCount: coreEnd,
                partCount: rows.length, off, lim,
                partRev: rows.reduce((s, x) => s + x.r, 0),
                meta: p.meta, rows: page };
  return new Response(JSON.stringify(out), {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

async function salesJs(env, url) {
  const yNow = new Date(Date.now() - 86400000).getUTCFullYear();
  let p = JSON.parse((await env.PLAN.get(salesKey(yNow))) || "null");
  if (!p || url.searchParams.has("rebuild")) {
    try { p = await buildSales(env); }
    catch (e) { return new Response(`/* обновление продаж: ${String(e)} */`, {
      headers: { "content-type": "application/javascript; charset=utf-8" } }); }
  }
  const js = `window.DS_LIVE=${JSON.stringify(p.DS)};\n` +
             `window.CTR_LIVE=${JSON.stringify(p.CTR)};\n` +
             `window.SALES_META=${JSON.stringify(p.meta)};\n`;
  return new Response(js, {
    headers: { "content-type": "application/javascript; charset=utf-8",
               "cache-control": "public, max-age=120" },
  });
}

/* ── Общий план бюджета: заявки подразделений и решения директора ──
   Хранится в Cloudflare KV, поэтому виден всем сразу.               */
const PLAN_KEY = "plan-2026-08";

// ── ☪ ХАЛАЛ: ручные пометки статуса сырья (KV) ──
const HALAL_KEY = "halal-overrides-v1";
const HALAL_ST = ["ok", "meat", "warn", "risk"];

async function handleHalal(request, env) {
  if (request.method === "OPTIONS") return jsonResp({ ok: true });
  const KV = env.PLAN;
  if (!KV) return jsonResp({ error: "Хранилище не подключено" }, 500);

  if (request.method === "GET") {
    const s = await KV.get(HALAL_KEY);
    return jsonResp(s ? JSON.parse(s) : { items: {}, log: [], seen: [], updated: null });
  }

  if (request.method === "POST") {
    let body;
    try { body = await request.json(); }
    catch (e) { return jsonResp({ error: "Некорректные данные" }, 400); }

    const raw = await KV.get(HALAL_KEY);
    const cur = raw ? JSON.parse(raw) : { items: {}, log: [], seen: [] };
    cur.items = cur.items || {}; cur.log = cur.log || []; cur.seen = cur.seen || [];
    const ts = new Date().toISOString();
    const fio = (body.fio || "").toString().trim();
    const action = (body.action || "set").toString();

    // отметить текущий список сырья как «просмотренный» (для подсветки новинок)
    if (action === "seen") {
      const names = Array.isArray(body.names) ? body.names.map((x) => String(x)) : [];
      cur.seen = Array.from(new Set(names));
      cur.updated = ts;
      await KV.put(HALAL_KEY, JSON.stringify(cur));
      return jsonResp({ ok: true, seen: cur.seen.length, updated: ts });
    }

    const product = (body.product || "").toString().trim();
    if (!product) return jsonResp({ error: "Не указан товар" }, 400);
    if (!fio) return jsonResp({ error: "Не указано ФИО" }, 400);

    // снять ручную пометку (вернуть авто-статус)
    if (action === "remove") {
      delete cur.items[product];
      cur.log.push({ product, fio, ts, action: "remove" });
      if (cur.log.length > 800) cur.log = cur.log.slice(cur.log.length - 800);
      cur.updated = ts;
      await KV.put(HALAL_KEY, JSON.stringify(cur));
      return jsonResp({ ok: true, updated: ts });
    }

    // задать/изменить статус (+ сертификат и срок)
    const status = (body.status || "").toString().trim();
    if (HALAL_ST.indexOf(status) < 0) return jsonResp({ error: "Неверный статус" }, 400);
    const supplier = (body.supplier || "").toString().trim();
    const cert = (body.cert || "").toString().trim();
    const expiry = (body.expiry || "").toString().trim();
    cur.items[product] = { status, supplier, fio, ts, cert, expiry };
    cur.log.push({ product, supplier, status, fio, ts, cert, expiry });
    if (cur.log.length > 800) cur.log = cur.log.slice(cur.log.length - 800);
    cur.updated = ts;
    await KV.put(HALAL_KEY, JSON.stringify(cur));
    return jsonResp({ ok: true, updated: ts });
  }

  return jsonResp({ error: "Метод не поддерживается" }, 405);
}

function jsonResp(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "GET,POST,OPTIONS",
    },
  });
}

async function handlePlan(request, env) {
  if (request.method === "OPTIONS") return jsonResp({ ok: true });
  const KV = env.PLAN;
  if (!KV) return jsonResp({ error: "Хранилище не подключено" }, 500);

  if (request.method === "GET") {
    const s = await KV.get(PLAN_KEY);
    return jsonResp(s ? JSON.parse(s) : { dept: {}, obu: {}, updated: null });
  }

  if (request.method === "POST") {
    let body;
    try { body = await request.json(); }
    catch (e) { return jsonResp({ error: "Некорректные данные" }, 400); }

    const raw = await KV.get(PLAN_KEY);
    const cur = raw ? JSON.parse(raw) : { dept: {}, obu: {} };
    cur.dept = cur.dept || {};

    if (body.kind === "dept" && body.dept) {
      // Подразделение сохраняет только свои строки.
      // Решение директора остаётся в силе, пока суть строки не изменилась;
      // если поменяли наименование, цену или количество — решение сбрасывается,
      // строка снова уходит на рассмотрение.
      const old = cur.dept[body.dept] || [];
      const inc = body.rows || [];
      const sameQ = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
      inc.forEach((r, i) => {
        const o = old[i];
        const same = o && (o.nom || "") === (r.nom || "")
                       && String(o.price || "") === String(r.price || "")
                       && sameQ(o.q, r.q);
        if (same) { r.dec = o.dec || ""; r.cmt = o.cmt || ""; r.orig = o.orig; }
        else { r.dec = ""; r.cmt = o ? (o.cmt || "") : ""; delete r.orig; }
      });
      cur.dept[body.dept] = inc;

    } else if (body.kind === "decisions") {
      // Директор меняет решение, комментарий, а также цену и количество по неделям
      const inD = body.dept || {};
      Object.keys(inD).forEach((k) => {
        const inc = inD[k] || [], old = cur.dept[k] || [];
        if (!old.length) { cur.dept[k] = inc; return; }
        inc.forEach((r, i) => {
          const o = old[i];
          if (!o) return;
          o.dec = r.dec || ""; o.cmt = r.cmt || "";
          if (r.orig) { o.orig = r.orig; o.price = r.price; o.q = r.q; }
          else if (o.orig) { delete o.orig; o.price = r.price; o.q = r.q; }
        });
        cur.dept[k] = old;
      });

    } else if (body.kind === "obu") {
      cur.obu = body.obu || {};

    } else {
      return jsonResp({ error: "Неизвестный тип запроса" }, 400);
    }

    cur.updated = new Date().toISOString();
    await KV.put(PLAN_KEY, JSON.stringify(cur));
    return jsonResp({ ok: true, updated: cur.updated });
  }

  return jsonResp({ error: "Метод не поддерживается" }, 405);
}

async function buildJs() {
  try {
    const [kzRows, dzRows] = await Promise.all([fetchCsv(KZ_GID), fetchCsv(DZ_GID)]);
    const kz = parseKz(kzRows);
    const dz = parseDz(dzRows);
    const result = {
      updated: nowStr(),
      kz: kz || { total: 0, date: "", dynamics: [], top: [] },
      dz: dz || { total: 0, date: "", dynamics: [], top: [] },
    };
    return "window.DZ_KZ = " + JSON.stringify(result) + ";\n";
  } catch (e) {
    return "window.DZ_KZ = null; /* error: " + String(e).replace(/\*\//g, "") + " */\n";
  }
}

async function fetchCsv(gid) {
  const u = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/export?format=csv&gid=${gid}`;
  const r = await fetch(u, { cf: { cacheTtl: 0 } });
  if (!r.ok) throw new Error("csv " + gid + " status " + r.status);
  let text = await r.text();
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return parseCsv(text);
}

function parseCsv(t) {
  const R = []; let row = [], cur = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else {
      if (c === '"') q = true;
      else if (c === ",") { row.push(cur); cur = ""; }
      else if (c === "\n") { row.push(cur); R.push(row); row = []; cur = ""; }
      else if (c === "\r") {}
      else cur += c;
    }
  }
  if (cur !== "" || row.length) { row.push(cur); R.push(row); }
  return R;
}

function num(v) {
  if (v == null) return null;
  let s = String(v).replace(/[\s ]/g, "").replace(/,/g, ".").trim();
  if (s === "") return null;
  const f = parseFloat(s);
  return isNaN(f) ? null : f;
}

function fmtDate(s) {
  s = String(s).trim().replace(/\.+$/, "");
  const p = s.split(".");
  if (p.length === 3) {
    let [d, m, y] = p;
    if (y.trim().length === 2) y = "20" + y.trim();
    return `${d.padStart(2, "0")}.${m.padStart(2, "0")}.${y}`;
  }
  return s;
}

function dateKey(lbl) {
  const p = lbl.split(".");
  if (p.length === 3) {
    let [d, m, y] = p; if (y.length === 2) y = "20" + y;
    const yi = +y, mi = +m, di = +d;
    if (!isNaN(yi) && !isNaN(mi) && !isNaN(di)) return yi * 10000 + mi * 100 + di;
  }
  return 0;
}

function isCompany(name) {
  if (!name || !name.trim() || name.trim().length < 3) return false;
  const skip = ["итого", "всего", "поставщик", "кредит", "ставят", "стоп",
    "нам должны", "мы должны", "дебитор", "статус", "---"];
  const nl = name.toLowerCase();
  return !skip.some((k) => nl.includes(k));
}

function findHeaderRow(rows, rx, maxScan = 15) {
  for (let i = 0; i < Math.min(maxScan, rows.length); i++) {
    if (rows[i].some((c) => rx.test(String(c)))) return [i, rows[i]];
  }
  return [null, null];
}

function parseKz(rows) {
  let [hi, header] = findHeaderRow(rows, /задолженность\s+на/i);
  if (header === null) [hi, header] = findHeaderRow(rows, /задолж/i);
  if (header === null) [hi, header] = findHeaderRow(rows, /кз\s+на\s+\d/i);
  if (header === null) return null;
  const data = rows.slice(hi + 1);

  let itogo = null;
  for (const row of data) {
    if (row && String(row[0]).trim().toUpperCase() === "ИТОГО") { itogo = row; break; }
  }

  const debtCols = [];
  header.forEach((cell, i) => {
    const c = String(cell).trim();
    let m = null;
    if (/задолженность\s+на\s+\d/i.test(c)) m = c.match(/(\d{1,2}\.\d{2}\.\d{2,4})/);
    else if (/кз\s+на\s+\d/i.test(c)) m = c.match(/(\d{1,2}\.\d{2}\.\d{2,4})/);
    if (m) debtCols.push([i, fmtDate(m[1])]);
  });
  if (!debtCols.length) return null;
  debtCols.sort((a, b) => dateKey(a[1]) - dateKey(b[1]));

  const itogoTotal = (ci) => {
    if (itogo && ci < itogo.length) {
      const v = num(itogo[ci]);
      if (v != null && Math.abs(v) > 1000000) return Math.abs(v);
    }
    return null;
  };

  const dynCand = [];
  for (const [ci, lbl] of debtCols) {
    const t = itogoTotal(ci);
    if (t && t > 50000000) dynCand.push([ci, lbl, t]);
  }
  const dynCols = dynCand.slice(-8);
  const dynamics = dynCols.map(([, lbl, t]) => ({ date: lbl, total: Math.round(t) }));

  let latestTotal = 0, lastDate = debtCols[debtCols.length - 1][1];
  let lastCol = debtCols[debtCols.length - 1][0];
  if (dynCols.length) { [lastCol, lastDate, latestTotal] = dynCols[dynCols.length - 1]; }
  else {
    for (const row of data) {
      if (!isCompany(row[0] || "")) continue;
      const v = lastCol < row.length ? num(row[lastCol]) : null;
      if (v && v > 0) latestTotal += v;
    }
  }

  const kzOnly = debtCols.filter(([i]) => /кз\s+на/i.test(header[i]));
  const topCol = kzOnly.length ? kzOnly[kzOnly.length - 1][0] : lastCol;

  // Кредиторка = ОТРИЦАТЕЛЬНЫЕ остатки (мы должны). Положительные — авансы, не КЗ.
  const kzPrevCol = kzOnly.length > 1 ? kzOnly[kzOnly.length - 2][0]
                  : (debtCols.length > 1 ? debtCols[debtCols.length - 2][0] : -1);
  const top = [];
  for (const row of data) {
    const name = (row[0] || "").trim();
    if (!isCompany(name)) continue;
    const v = topCol < row.length ? num(row[topCol]) : null;
    if (v && v < 0) {
      const pv = (kzPrevCol >= 0 && kzPrevCol < row.length) ? num(row[kzPrevCol]) : null;
      top.push({ name, debt: Math.round(-v), prev: (pv && pv < 0) ? Math.round(-pv) : 0 });
    }
  }
  top.sort((a, b) => b.debt - a.debt);

  return { total: Math.round(latestTotal), date: lastDate, dynamics, top: top.slice(0, 30) };
}

/* Колонку остатка дебиторки в книге называют по-разному: старые недели —
   «ДЗ на дд.мм.гг», с 11.09.2026 — «Баланс по поставщикам и дебиторам на …».
   Пока здесь был только первый вариант, воркер видел колонки лишь по
   04.09.2026: график «нам должны» рисовался пустым, а итог показывал
   позапрошлую цифру как сегодняшнюю. Тот же шаблон — в parse_dz_kz.py. */
/* Контрагенты, снятые с учёта как безнадёжно просроченные — решение
   финдиректора от 05.09.2026. Остаток у них не менялся ни на тенге месяцами:
   ни отгрузок, ни оплат. В сумме «нам должны» их не держим — это не оборотная
   дебиторка, а замороженные деньги, по которым нужен резерв и взыскание.
   Исключаем во ВСЕХ периодах, иначе на графике был бы фальшивый обвал в день
   снятия. Сопоставляем по коду в начале названия: имена пишут по-разному,
   код стабилен. Тот же список — в parse_dz_kz.py. */
const EXCLUDED_DZ_CODES = ["84", "89", "95"];
const EXCLUDED_DZ_NOTE = "сняты как безнадёжно просроченные: остаток не менялся месяцами, ни отгрузок, ни оплат";
function dzCode(name) {
  const m = String(name || "").match(/^\s*(\d{1,4})\s*[-–—.]/);
  return m ? m[1] : null;
}
function isExcludedDz(name) { return EXCLUDED_DZ_CODES.includes(dzCode(name)); }

const DZ_COL_PAT = /дз\s+на|д\/з\s+на|д\.з\.\s*на|баланс\s+по\s+поставщикам.{0,40}?\s+на\s*\d/i;

function parseDz(rows) {
  let [hi, header] = findHeaderRow(rows, DZ_COL_PAT);
  if (header === null) [hi, header] = findHeaderRow(rows, /дз|д\/з/i);
  if (header === null) return null;

  const dzCols = [];
  header.forEach((cell, i) => {
    const c = String(cell).trim();
    if (DZ_COL_PAT.test(c)) {
      const m = c.match(/(\d{1,2}\.\d{2}\.\d{2,4})/);
      dzCols.push([i, m ? fmtDate(m[1]) : c.slice(0, 20)]);
    }
  });
  if (!dzCols.length) return null;
  const data = rows.slice(hi + 1);

  const dynCols = dzCols.slice(-8);
  const dynamics = [];
  for (const [ci, lbl] of dynCols) {
    let total = 0;
    for (const row of data) {
      if (!isCompany(row[0] || "")) continue;
      if (isExcludedDz(row[0])) continue;
      const v = ci < row.length ? num(row[ci]) : null;
      if (v && v > 0) total += v;
    }
    if (total > 0) dynamics.push({ date: lbl, total: Math.round(total) });
  }

  const [lastCol, lastDate] = dzCols[dzCols.length - 1];
  /* Остаток на прошлую дату нужен странице для колонки «Δ нед.»: без него
     она молча пустая. Так же это делает parse_dz_kz.py. */
  const prevCol = dzCols.length > 1 ? dzCols[dzCols.length - 2][0] : -1;
  const top = [], excluded = []; let latestTotal = 0, excludedTotal = 0;
  for (const row of data) {
    const name = (row[0] || "").trim();
    if (!isCompany(name)) continue;
    const v = lastCol < row.length ? num(row[lastCol]) : null;
    if (v && v > 0) {
      const pv = (prevCol >= 0 && prevCol < row.length) ? num(row[prevCol]) : null;
      const item = { name, debt: Math.round(v), prev: (pv && pv > 0) ? Math.round(pv) : 0 };
      if (isExcludedDz(name)) { excluded.push(item); excludedTotal += v; }
      else { latestTotal += v; top.push(item); }
    }
  }
  top.sort((a, b) => b.debt - a.debt);

  // ---- Консигнация: остаток ДЗ (14 дней) + отгрузка/оплата последней недели ----
  // Структура листа ДЗ по каждому периоду: [ДЗ на prev][Отгрузка нед][Поступление нед][ДЗ на now].
  // Консигнация каждого контрагента = ДЗ на последнюю дату (вся непогашенная задолженность
  // в 14-дневном окне). Отдельно даём отгрузку и оплату последней недели.
  const li = dzCols.length - 1;
  const lastDzCol = dzCols[li][0];
  const prevDzCol = li > 0 ? dzCols[li - 1][0] : -1;
  const prevDzCol2 = li > 1 ? dzCols[li - 2][0] : -1;
  let shipCol = -1, payCol = -1, shipPrevCol = -1, shipLabel = "", payLabel = "";
  header.forEach((cell, i) => {
    const c = String(cell);
    if (i > prevDzCol && i < lastDzCol) {
      if (/отгрузк/i.test(c)) { shipCol = i; shipLabel = c.trim(); }
      if (/поступл/i.test(c)) { payCol = i; payLabel = c.trim(); }
    }
    if (i > prevDzCol2 && i < prevDzCol && /отгрузк/i.test(c)) shipPrevCol = i;
  });
  const cell = (row, ci) => (ci >= 0 && ci < row.length ? num(row[ci]) : null);
  /* Вкладки «Кто нам недоплатил», «Кому недоплатили мы» и соседние берут
     данные из поля ana: отгрузка и поступление за последнюю закрытую неделю
     по каждому контрагенту. Пока воркер его не отдавал, страница подставляла
     зашитый в код запасной набор за 04–10.07 — выглядело как свежая
     аналитика, а показывало июль. Считаем теми же колонками, что консигнацию. */
  const ana = [];
  const consign = [];
  for (const row of data) {
    const name = (row[0] || "").trim();
    if (!isCompany(name)) continue;
    const dz = cell(row, lastDzCol) || 0;
    const dzPrev = cell(row, prevDzCol) || 0;
    const ship = cell(row, shipCol) || 0;
    const pay = cell(row, payCol) || 0;
    const shipPrev = cell(row, shipPrevCol) || 0;
    /* Снятых с учёта в аналитику не мешаем: у них нет ни отгрузок, ни оплат,
       и в таблицах они были бы вечными строками с нулями. */
    if (!isExcludedDz(name) && (ship > 0 || pay > 0)) {
      ana.push({ name, kc: Math.round(ship), kd: Math.round(pay) });
    }
    if (dz <= 0 && ship <= 0 && pay <= 0) continue;
    consign.push({
      name,
      dz: Math.round(dz),
      dzPrev: Math.round(dzPrev),
      ship: Math.round(ship),
      pay: Math.round(pay),
      shipPrev: Math.round(shipPrev),
    });
  }
  consign.sort((a, b) => b.dz - a.dz);
  const prevDate = prevDzCol >= 0 ? dzCols[li - 1][1] : "";
  const consignMeta = { date: lastDate, prevDate, shipLabel, payLabel };
  /* Подпись периода — две даты из заголовка колонки отгрузки: «04.09–10.09». */
  const periodLabel = (txt) => {
    const ds = String(txt || "").match(/\d{1,2}\.\d{2}/g) || [];
    return ds.length >= 2 ? ds[0] + "–" + ds[1] : (ds[0] || "");
  };
  const anaMeta = {
    period: periodLabel(shipLabel),
    totalShip: Math.round(ana.reduce((s2, a) => s2 + a.kc, 0)),
    totalPay: Math.round(ana.reduce((s2, a) => s2 + a.kd, 0)),
  };

  return {
    total: Math.round(latestTotal), date: lastDate, dynamics, top: top.slice(0, 30),
    /* Блок «Сняты как безнадёжно просроченные» на странице рисуется только
       если эти поля есть: без них он молча исчезает. */
    excluded, excludedTotal: Math.round(excludedTotal), excludedNote: EXCLUDED_DZ_NOTE,
    prevDate,
    ana, anaMeta,
    consign: consign.slice(0, 60), consignMeta,
  };
}

function nowStr() {
  const d = new Date(Date.now() + 5 * 3600 * 1000); // Алматы UTC+5
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// ── Метрики посещений: запись просмотра и выдача статистики ──
/* Один и тот же отчёт приходит под разными адресами: Cloudflare отдаёт
   ассеты без «.html» (страница открыта как /путеводитель.html, а браузер
   показывает /путеводитель), а главная — то «/», то «/index.html». Без
   приведения к одному виду один отчёт разъезжался в метриках на две строки
   с разными цифрами. */
function normPath(raw) {
  let p = String(raw || "/").split("?")[0].split("#")[0];
  if (!p.startsWith("/")) p = "/" + p;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  if (p === "" || p === "/") return "/index.html";
  const last = p.slice(p.lastIndexOf("/") + 1);
  if (last && last.indexOf(".") < 0) p += ".html";
  return p;
}

async function handleTrack(url, request, env, ctx) {
  const p = normPath(url.searchParams.get("p")).slice(0, 160);
  const ua = request.headers.get("user-agent") || "";
  if (/bot|crawl|spider|slurp|preview|monitor|headless|curl|wget|python-requests|facebookexternalhit|whatsapp|telegrambot/i.test(ua)) {
    return new Response("", { status: 204 });
  }
  ctx.waitUntil(recordView(p, request, env, url).catch(() => {}));
  // Client hints (модель телефона, версия системы, разрядность) браузер
  // присылает только после заголовка Accept-CH, и просить их надо у того
  // ответа, который реально проходит через воркер: статику Cloudflare
  // отдаёт мимо скрипта, поэтому ставим заголовок здесь. Настройка живёт
  // на весь домен, так что следующий заход придёт уже с подробностями.
  return new Response("", { status: 204, headers: {
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "accept-ch": "sec-ch-ua, sec-ch-ua-mobile, sec-ch-ua-platform, sec-ch-ua-platform-version, sec-ch-ua-model, sec-ch-ua-arch, sec-ch-ua-bitness",
  } });
}

/* Разбор User-Agent: марка браузера, система, модель. Библиотеку сюда тянуть
   не за чем — на завод заходят с пяти-шести устройств, и этих правил хватает.
   Порядок проверок важен: Яндекс.Браузер и Edge представляются Chrome, а
   Chrome на айфоне — Safari, поэтому частное проверяем раньше общего. */
function parseUA(ua) {
  const u = String(ua || "");
  let os = "", osv = "", model = "", br = "", bv = "", kind = "компьютер", eng = "";
  let m;
  if ((m = u.match(/iPhone OS (\d+[_\d]*)/))) { os = "iOS"; osv = m[1].replace(/_/g, "."); model = "iPhone"; kind = "телефон"; }
  else if (/iPad/.test(u)) { os = "iPadOS"; model = "iPad"; kind = "планшет";
    if ((m = u.match(/CPU OS (\d+[_\d]*)/))) osv = m[1].replace(/_/g, "."); }
  else if ((m = u.match(/Android (\d+(?:\.\d+)*)/))) {
    os = "Android"; osv = m[1]; kind = /Mobile/.test(u) ? "телефон" : "планшет";
    const mm = u.match(/;\s*([^;()]+?)\s+Build\//) || u.match(/Android [^;]+;\s*([^;()]+?)\)/);
    if (mm) model = mm[1].trim();
  }
  else if ((m = u.match(/Windows NT ([\d.]+)/))) {
    os = "Windows"; osv = { "10.0": "10 или 11", "6.3": "8.1", "6.2": "8", "6.1": "7" }[m[1]] || m[1];
  }
  else if ((m = u.match(/Mac OS X (\d+[_\d]*)/))) { os = "macOS"; osv = m[1].replace(/_/g, "."); model = "Mac"; }
  else if (/CrOS/.test(u)) { os = "ChromeOS"; }
  else if (/Linux/.test(u)) { os = "Linux"; }

  if ((m = u.match(/YaBrowser\/([\d.]+)/))) { br = "Яндекс.Браузер"; bv = m[1]; }
  else if ((m = u.match(/(?:OPR|OPiOS|Opera)\/([\d.]+)/))) { br = "Opera"; bv = m[1]; }
  else if ((m = u.match(/Edg(?:iOS|A)?\/([\d.]+)/))) { br = "Edge"; bv = m[1]; }
  else if ((m = u.match(/SamsungBrowser\/([\d.]+)/))) { br = "Samsung Internet"; bv = m[1]; }
  else if ((m = u.match(/(?:CriOS|Chrome)\/([\d.]+)/))) { br = "Chrome"; bv = m[1]; }
  else if ((m = u.match(/(?:FxiOS|Firefox)\/([\d.]+)/))) { br = "Firefox"; bv = m[1]; }
  else if ((m = u.match(/Version\/([\d.]+)[^)]*Safari/))) { br = "Safari"; bv = m[1]; }
  else if (/Safari/.test(u)) { br = "Safari"; }

  if (/Firefox|FxiOS/.test(u)) eng = "Gecko";
  else if (/Chrome|CriOS|Edg|OPR|YaBrowser|SamsungBrowser/.test(u)) eng = "Blink";
  else if (/AppleWebKit/.test(u)) eng = "WebKit";

  return { os, osv, model, br, bv, eng, kind };
}

async function recordView(p, request, env, trackUrl) {
  const now = new Date();
  const alm = new Date(now.getTime() + 5 * 3600 * 1000); // Алматы UTC+5
  const day = alm.toISOString().slice(0, 10);
  const hour = alm.getUTCHours();
  const cf = request.cf || {};
  const country = cf.country || "??";
  // Город даёт Cloudflare по адресу посетителя. Иногда его нет — тогда «—».
  const city = String(cf.city || "").trim() || "—";
  const ua = request.headers.get("user-agent") || "";
  const isMob = /Mobile|Android|iPhone|iPad|iPod|Opera Mini|IEMobile/i.test(ua);

  // «Компьютер» считаем как связку адреса и браузера. Храним только короткий
  // хэш: сам IP в базу не попадает, а одинаковые заходы с одной машины
  // схлопываются в одну запись за день.
  const ip = request.headers.get("cf-connecting-ip") || "";
  const ipHash = (await sha256hex("pulse|" + ip)).slice(0, 8);
  // Постоянный номер из localStorage надёжнее связки «адрес + браузер»:
  // у телефона адрес меняется по дороге, и одна и та же трубка распадалась
  // на три разных «устройства» за день. Если номера нет (старая вкладка,
  // приватный режим) — как раньше, по хэшу адреса и браузера.
  const qs = (trackUrl && trackUrl.searchParams) || new URLSearchParams();
  const did = String(qs.get("d") || "").slice(0, 40).replace(/[^A-Za-z0-9_-]/g, "");
  const vid = did ? "d" + did.slice(0, 11)
                  : (await sha256hex("pulse|" + ip + "|" + ua)).slice(0, 12);

  const raw = await env.PLAN.get(M_KEY);
  const m = raw ? JSON.parse(raw) : { pages: {}, days: {}, updated: "" };
  if (!m.days) m.days = {};

  // ── разрез по страницам (как было) ──────────────────────────────
  const pg = m.pages[p] || (m.pages[p] = { t: 0, d: {}, h: new Array(24).fill(0), c: {}, dev: { m: 0, d: 0 }, last: "" });
  if (!pg.h || pg.h.length !== 24) pg.h = new Array(24).fill(0);
  pg.t = (pg.t || 0) + 1;
  pg.d[day] = (pg.d[day] || 0) + 1;
  pg.h[hour] = (pg.h[hour] || 0) + 1;
  pg.c[country] = (pg.c[country] || 0) + 1;
  if (isMob) pg.dev.m = (pg.dev.m || 0) + 1; else pg.dev.d = (pg.dev.d || 0) + 1;
  pg.last = now.toISOString();

  // ── разрез по дням: устройства, страницы, города ────────────────
  const dd = m.days[day] || (m.days[day] = { v: 0, u: [], p: {}, city: {}, ctry: {}, h: new Array(24).fill(0), dev: { m: 0, d: 0 } });
  if (!dd.h || dd.h.length !== 24) dd.h = new Array(24).fill(0);
  if (!Array.isArray(dd.u)) dd.u = [];
  dd.v = (dd.v || 0) + 1;
  if (dd.u.indexOf(vid) < 0 && dd.u.length < 5000) dd.u.push(vid);
  dd.p[p] = (dd.p[p] || 0) + 1;
  dd.city[city] = (dd.city[city] || 0) + 1;
  // Сколько РАЗНЫХ устройств открывало каждую страницу и заходило из каждого
  // города. Раньше по странице считались только открытия, и было не понять:
  // девятнадцать заходов — это девятнадцать человек или один, обновлявший
  // страницу. Храним те же короткие хэши, что и в dd.u, — адреса в базу
  // по-прежнему не попадают.
  if (!dd.pu) dd.pu = {};
  if (!dd.cu) dd.cu = {};
  // Момент, с которого в этот день считаются устройства по страницам. В день
  // включения разбивка охватывает не все сутки, и без этой отметки цифры
  // выглядят противоречиво: «за день 3 устройства», а по страницам одно.
  if (!dd.puFrom) dd.puFrom = now.toISOString();
  const pl = dd.pu[p] || (dd.pu[p] = []);
  if (pl.indexOf(vid) < 0 && pl.length < 300) pl.push(vid);
  const cl = dd.cu[city] || (dd.cu[city] = []);
  if (cl.indexOf(vid) < 0 && cl.length < 300) cl.push(vid);
  if (!dd.ctry) dd.ctry = {};
  dd.ctry[country] = (dd.ctry[country] || 0) + 1;
  dd.h[hour] = (dd.h[hour] || 0) + 1;
  if (isMob) dd.dev.m = (dd.dev.m || 0) + 1; else dd.dev.d = (dd.dev.d || 0) + 1;

  // ── ПАСПОРТ УСТРОЙСТВА ──────────────────────────────────────────
  // Сводные счётчики отвечали «сколько заходов», но не «кто именно смотрел».
  // Здесь на каждое устройство копится карточка: что за техника, какой
  // браузер, экран, откуда заходит и какие отчёты открывает.
  if (!m.devs) m.devs = {};
  const P = parseUA(ua);
  const n0 = (v) => { const x = parseFloat(v); return isFinite(x) && x > 0 ? x : 0; };
  const st = (v, lim) => String(v || "").slice(0, lim || 40);
  const ch = (h) => st(request.headers.get(h) || "", 60).replace(/^"|"$/g, "");
  const dv = m.devs[vid] || (m.devs[vid] = { name: "", first: now.toISOString(), n: 0, pages: {}, days: {} });
  dv.n = (dv.n || 0) + 1;
  dv.last = now.toISOString();
  dv.pages[p] = (dv.pages[p] || 0) + 1;
  dv.days[day] = (dv.days[day] || 0) + 1;
  dv.kind = P.kind; dv.os = P.os; dv.osv = P.osv; dv.model = P.model;
  dv.br = P.br; dv.bv = P.bv; dv.eng = P.eng;
  dv.ua = st(ua, 300);
  dv.mob = isMob;
  dv.stable = !!did;                       // номер из localStorage, а не хэш адреса
  dv.ipHash = ipHash;                      // сам адрес в базу не попадает
  // то, что прислала страница о себе
  const sw = n0(qs.get("sw")), sh = n0(qs.get("sh"));
  if (sw && sh) { dv.sw = sw; dv.sh = sh; }
  const vw = n0(qs.get("vw")), vh = n0(qs.get("vh"));
  if (vw && vh) { dv.vw = vw; dv.vh = vh; }
  const dpr = n0(qs.get("dpr")); if (dpr) dv.dpr = Math.round(dpr * 100) / 100;
  const cd = n0(qs.get("cd")); if (cd) dv.cd = cd;
  const cc = n0(qs.get("cc")); if (cc) dv.cc = cc;
  const dm = n0(qs.get("dm")); if (dm) dv.dm = dm;
  const tp = n0(qs.get("tp")); if (tp || tp === 0) dv.tp = tp;
  const pf = st(qs.get("pf"), 40); if (pf) dv.pf = pf;
  const lg = st(qs.get("lg"), 20); if (lg) dv.lg = lg;
  const tz = st(qs.get("tz"), 40); if (tz) dv.tz = tz;
  const rf = st(qs.get("rf"), 120); if (rf) dv.rf = rf;
  // client hints — точнее User-Agent там, где браузер их отдаёт
  const chModel = ch("sec-ch-ua-model"); if (chModel) dv.chModel = chModel;
  const chPlat = ch("sec-ch-ua-platform"); if (chPlat) dv.chPlat = chPlat;
  const chPlatV = ch("sec-ch-ua-platform-version"); if (chPlatV) dv.chPlatV = chPlatV;
  // Windows 10 и 11 неотличимы по User-Agent — обе пишутся как «Windows NT 10.0».
  // Различает их только client hint: у одиннадцатой версия платформы 13 и выше.
  if (dv.os === "Windows" && chPlatV) {
    const maj = parseInt(String(chPlatV).split(".")[0], 10);
    if (maj >= 13) dv.osv = "11"; else if (maj >= 1) dv.osv = "10";
  }
  const chArch = ch("sec-ch-ua-arch"); if (chArch) dv.chArch = chArch;
  const chBits = ch("sec-ch-ua-bitness"); if (chBits) dv.chBits = chBits;
  // сеть и география — от Cloudflare
  dv.city = city; dv.ctry = country;
  const reg = st(cf.region || "", 40); if (reg) dv.region = reg;
  const isp = st(cf.asOrganization || "", 60); if (isp) dv.isp = isp;
  if (cf.asn) dv.asn = cf.asn;
  const colo = st(cf.colo || "", 8); if (colo) dv.colo = colo;
  const proto = st(cf.httpProtocol || "", 12); if (proto) dv.proto = proto;
  const tls = st(cf.tlsVersion || "", 12); if (tls) dv.tls = tls;
  const al = st(request.headers.get("accept-language") || "", 40); if (al) dv.al = al;

  // ── ЖУРНАЛ: во сколько какое устройство какую страницу открыло ───
  // Пишем компактно: минута от начала суток и номера в словарях дня.
  // Развёрнутые строки за две недели раздули бы запись в KV в разы.
  if (!dd.dv) dd.dv = [];
  if (!dd.pv) dd.pv = [];
  if (!dd.ev) dd.ev = [];
  let di = dd.dv.indexOf(vid); if (di < 0) { dd.dv.push(vid); di = dd.dv.length - 1; }
  let pi = dd.pv.indexOf(p); if (pi < 0) { dd.pv.push(p); pi = dd.pv.length - 1; }
  // Потолок на день: запись в KV читается и пишется на каждый просмотр,
  // и раздувать её ради тысячного открытия одной и той же страницы незачем.
  if (dd.ev.length < 2500) dd.ev.push([hour * 60 + alm.getUTCMinutes(), di, pi]);

  // Подробный журнал держим десять дней: он нужен, чтобы разобрать «кто что
  // смотрел вчера», а не для истории. Сводные цифры по дням живут полгода.
  const evKeep = Object.keys(m.days).sort().slice(-10);
  Object.keys(m.days).forEach(function (k) {
    if (evKeep.indexOf(k) < 0 && m.days[k]) { delete m.days[k].ev; delete m.days[k].dv; delete m.days[k].pv; }
  });
  // Устройства, не заходившие два месяца, из списка убираем.
  const cut = new Date(now.getTime() - 60 * 86400 * 1000).toISOString();
  Object.keys(m.devs).forEach(function (k) {
    const o = m.devs[k];
    if ((o.last || "") < cut) { delete m.devs[k]; return; }
    // у активного устройства список дней иначе рос бы бесконечно
    if (o.days) {
      const dk = Object.keys(o.days).sort();
      if (dk.length > 90) { const t = {}; dk.slice(-90).forEach(function (x) { t[x] = o.days[x]; }); o.days = t; }
    }
  });

  // держим полгода, чтобы запись в KV не разрасталась
  const keep = Object.keys(m.days).sort().slice(-180);
  if (keep.length < Object.keys(m.days).length) {
    const trimmed = {};
    keep.forEach(function (k) { trimmed[k] = m.days[k]; });
    m.days = trimmed;
  }

  m.updated = now.toISOString();
  await env.PLAN.put(M_KEY, JSON.stringify(m));
}
async function sha256hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
/* Назвать устройство своими словами: «мой айфон», «ноут бухгалтерии».
   Без этого в списке стоят обезличенные номера, и понять, чьё устройство
   смотрело отчёт, нельзя. Пароль тот же, что и на саму страницу метрик. */
async function handleLabel(url, env) {
  const key = url.searchParams.get("key") || "";
  if ((await sha256hex(key)) !== METRICS_HASH) return jsonResp({ error: "Неверный пароль" }, 401);
  const vid = String(url.searchParams.get("vid") || "").slice(0, 40);
  const name = String(url.searchParams.get("name") || "").slice(0, 40).trim();
  if (!vid) return jsonResp({ error: "Не указано устройство" }, 400);
  const raw = await env.PLAN.get(M_KEY);
  const m = raw ? JSON.parse(raw) : null;
  if (!m || !m.devs || !m.devs[vid]) return jsonResp({ error: "Устройство не найдено" }, 404);
  m.devs[vid].name = name;
  await env.PLAN.put(M_KEY, JSON.stringify(m));
  return jsonResp({ ok: true, vid: vid, name: name });
}

/* 02.11.2026, решение Ольги: страницу метрик открыли без пароля — там только
   счётчик просмотров, личных и финансовых данных нет. Переименование
   устройств (/mlabel) пароль по-прежнему требует: это запись, а не чтение. */
async function handleStats(url, env) {
  const raw = await env.PLAN.get(M_KEY);
  return jsonResp(raw ? JSON.parse(raw) : { pages: {}, updated: "" });
}
