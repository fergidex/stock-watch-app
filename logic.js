// Pure helpers for the product view. No page or network code here.
export const STATE_RANK = { buyable: 4, preorder: 3, unavailable: 2, gone: 1, unknown: 0 };
export const STATE_LABEL = { buyable: "In stock", preorder: "Preorder open", unavailable: "Sold out", gone: "Listing removed", unknown: "Check failed" };
const STALE_MS = 20 * 60000;
const HEARTBEAT_LATE_MS = 5 * 60000;

// The state a shop watch contributes: paused watches are left out; never-checked or
// stale watches count as unknown (never as sold out).
export function effectiveState(w, now = Date.now()) {
  if (!w.checked_at || isStale(w, now)) return "unknown";
  return w.state in STATE_RANK ? w.state : "unknown";
}

export function rollup(watches, now = Date.now()) {
  const shops = watches.filter((w) => w.kind !== "range");
  const live = shops.filter((w) => !w.paused);
  let state = "unknown";
  for (const w of live) { const s = effectiveState(w, now); if (STATE_RANK[s] > STATE_RANK[state]) state = s; }
  const prices = live.filter((w) => effectiveState(w, now) !== "unknown" && w.price !== null && w.price !== undefined)
    .map((w) => Number(w.price));
  // kind is the badge colour class: a product with nothing live or never checked is neutral, not a failure.
  const neverChecked = live.length > 0 && live.every((w) => !w.checked_at);
  const kind = !live.length || neverChecked ? "new" : state;
  const label = !live.length ? "Not checking" : neverChecked ? "Not checked yet" : STATE_LABEL[state];
  return { state, kind, label, price: prices.length ? Math.min(...prices) : null, shops: shops.length };
}

export function groupWatches(products, watches) {
  const ids = new Set(products.map((p) => p.id));
  const groups = products.map((product) => ({ product, watches: watches.filter((w) => w.product_id === product.id) }));
  const others = watches.filter((w) => !w.product_id || !ids.has(w.product_id));
  return { groups, others };
}

// The database also enforces these terms on every write.
export function shopRow(product, { url, reader, kind, keywords }) {
  return { product_id: product.id, name: product.name, ceiling: product.ceiling, url,
           reader: kind === "range" ? null : reader || null, kind: kind || "product", keywords: kind === "range" ? keywords : null };
}

export function pluralShops(n) { return n === 1 ? "1 shop" : n + " shops"; }

export function watchingSummary(pages, now = Date.now()) {
  const shops = new Set();
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London" });
  const today = day.format(now);
  let added = 0;
  for (const page of pages) {
    if (page.kind === "range") continue;
    if (!page.paused) {
      try { shops.add(new URL(page.url).hostname.replace(/^www\./, "")); } catch { /* Invalid address */ }
    }
    const at = Date.parse(page.created_at);
    if (page.automatic && Number.isFinite(at) && day.format(at) === today) added++;
  }
  return "Watching " + pluralShops(shops.size) + (added ? " · " + added + " added automatically today" : "");
}

export function barcodeChoices(pages, suggest = false) {
  const codes = new Map(), shops = new Set();
  for (const page of pages) {
    const code = page.published_barcode;
    // The same code with or without leading zeroes is one barcode, not a disagreement.
    const bare = String(code ?? "").replace(/^0+/, "");
    if (page.kind === "range" || !bare || !/^[0-9]{8,14}$/.test(code)) continue;
    if (!codes.has(bare)) codes.set(bare, [code, page.url]);
    if (URL.canParse(page.url)) shops.add(new URL(page.url).hostname.replace(/^www\./, ""));
  }
  if (suggest && codes.size === 1 && shops.size) return [[codes.values().next().value[0], null, pluralShops(shops.size)]];
  return codes.size > 1 ? [...codes.values()] : [];
}

// Display the evidence from the same observation as the opaque pin.
export function identityLabel(option) {
  const comparable = text => (text || "").normalize("NFC").toLowerCase().replace(/[\p{P}\s]/gu, "");
  const visible = option.visibleTitle, version = option.title || option.version, id = option.id || option.offerId;
  return [option.heading, visible && comparable(visible) !== comparable(option.heading) && "Page heading “" + visible + "”",
    version && "Version " + version, id && "Listing " + id, ...(option.conflictingBarcodes || [option.barcode]).map(code => code && "Barcode " + code)]
    .filter(Boolean).join(" · ");
}

// Echo the fingerprint attached to the option the owner actually saw.
// Do not recompute it from possibly newer product data after a refresh.
export function confirmIdentity(address, option) {
  const values = { identity_fingerprint: option.fingerprint };
  if (!option.id) return values;
  const url = new URL(address);
  for (const key of [...url.searchParams.keys()])
    if (/^(?:variant|variation_id|variant_id|option_values)$|^attribute[_\[]/.test(key)) url.searchParams.delete(key);
  url.searchParams.set("variant", option.id);
  return { ...values, url: url.href };
}

export function sameAddress(a, b) {
  const norm = address => {
    try {
      const url = new URL(address);
      // Decode form encoding once. Sort whole tuples so order is irrelevant
      // but repeats and literal delimiters in a key or value stay distinct.
      const selected = [...url.searchParams]
        .filter(([key]) => /^(?:variant|variant_id|variation_id|option_values)$|^attribute[_\[]/.test(key))
        .map(pair => JSON.stringify(pair)).sort();
      return JSON.stringify([url.hostname.replace(/^www\./, ""), url.pathname.replace(/\/+$/, ""), selected]);
    } catch { return String(address); }
  };
  return norm(a) === norm(b);
}

// A pin belongs to one observation. Never borrow a sibling’s barcode or
// treat a paused destination as vacant. The checker still owns the verdict.
export function reviewChoice(product, w, watches, option) {
  const review = w.review;
  const blocked = reason => ({ reason });
  if (!review || w.paused || !(review.versions ?? [review]).includes(option))
    return blocked("Check the latest reading.");
  const code = value => /^[0-9]{8,14}$/.test(value) ? String(value).replace(/^0+/, "") : "";
  const expected = code(product?.barcode);
  const seen = code(option.barcode ?? (review.versions ? null : w.published_barcode));
  if (option.conflictingBarcodes?.length) return blocked("The shop gives conflicting barcodes.");
  if (expected && seen && expected !== seen)
    return blocked("The barcode doesn’t match this edition.");
  let values;
  if (review.moved) {
    const unsafe = blocked("The new address isn’t a safe shop page.");
    if (!URL.canParse(review.moved, w.url)) return unsafe;
    const url = new URL(review.moved, w.url);
    const shop = address => address.hostname.replace(/^www\./, "");
    if (url.protocol !== "https:" || url.port || url.username || url.password ||
        shop(url) !== shop(new URL(w.url)) || sameAddress(url.href, w.url) ||
        /^\/(?:cart(?:\.php)?|checkout)(?:\/|$)/i.test(url.pathname) || url.searchParams.has("add-to-cart")) return unsafe;
    values = { url: url.href, reader: null };
  } else {
    if (!option.fingerprint || !(review.versions || review.conflict)) return blocked("The shop hasn’t identified this listing.");
    values = confirmIdentity(w.url, option);
  }
  const other = watches.find(row => row.id !== w.id && sameAddress(row.url, values.url ?? w.url));
  if (other) return blocked("Already watched" + (other.name ? " as " + other.name : "") + (other.paused ? " (paused)." : "."));
  return { values };
}

const SEARCH_STATUS = {
  full: "Fully searched", partial: "In progress", failed: "Search failed", skipped: "Not searched this time"
};

export function shopSearchStatus(outcome) {
  return SEARCH_STATUS[outcome] || "Waiting";
}

function searchCounts(outcomes) {
  const count = status => outcomes.filter(outcome => outcome === status).length;
  return { full: count("full"), partial: count("partial"), failed: count("failed"), skipped: count("skipped") };
}

function fullCoverage(full, total) {
  if (full < total) return full + " of " + pluralShops(total) + " fully searched";
  return (full === 1 ? "" : "All ") + pluralShops(full) + " fully searched";
}

export function searchSummary(shops) {
  if (!shops.length) return "No shops on your Search list yet.";
  const { full, partial, failed } = searchCounts(shops.map(s => s.outcome));
  const waiting = shops.length - full - partial - failed;
  return ["Latest result per shop", full && fullCoverage(full, shops.length), partial && partial + " in progress",
    waiting && waiting + " waiting", failed && failed + " failed"].filter(Boolean).join(" · ") + ".";
}

export function savedShopSearchLabel(shop) {
  const status = shopSearchStatus(shop.outcome);
  const completed = shop.fully_searched_at || shop.searched_at;
  return shop.outcome === "full" && completed ? status + " · " + formatWhen(completed) : status;
}

export function manualSearchProgress(shops) {
  const { full, partial, failed, skipped } = searchCounts(shops.map(s => s.searched));
  return [full && fullCoverage(full, shops.length) + " for these words", partial && partial + " partly searched",
    skipped && skipped + " not searched this time", failed && failed + " failed"].filter(Boolean).join(" · ") + ".";
}

export function lastShopSearch(shop, timeZone) {
  const fullAt = shop.fully_searched_at || (shop.outcome === "full" ? shop.searched_at : null);
  return [
    shop.searched_at && shop.searched_at !== fullAt && "Latest attempt: " + formatWhen(shop.searched_at, timeZone) + ".",
    fullAt && "Last full pass: " + formatWhen(fullAt, timeZone) + ".",
    shop.reason,
    !shop.searched_at && !fullAt && !shop.outcome && "Waiting for first search."
  ].filter(Boolean);
}

export function describeShop(shop, watchedUrls) {
  const host = String(shop.host).replace(/^www\./, "");
  const candidates = ["full", "partial"].includes(shop.searched) ? (shop.candidates || [])
    .map(c => ({ ...c, watched: watchedUrls.some(u => sameAddress(u, c.url)) })) : [];
  const notice = [
    shopSearchStatus(shop.searched) + ".",
    shop.reason,
    shop.fullAt && "Last full pass: " + formatWhen(shop.fullAt) + ".",
    shop.truncated && candidates.length && "Showing the first " + candidates.length + " matches. Try more specific words."
  ].filter(Boolean).join(" ");
  return { host, candidates, notice };
}

// Rows to insert for the ticked candidates, skipping any already watched or repeated.
export function rowsForSelected(product, urls, watchedUrls) {
  const taken = [...watchedUrls];
  const rows = [];
  for (const url of urls) {
    if (taken.some((t) => sameAddress(t, url))) continue;
    taken.push(url);
    rows.push(shopRow(product, { url, reader: null, kind: "product" }));
  }
  return rows;
}

// History: one plain-words line per recorded change. Unknown/gone keep the checker's detail
// (e.g. "shop refused (429); pausing 30 min"); a missing price is simply left out.
export function formatWhen(iso, timeZone) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown time";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone })
    .formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.day} ${parts.month} ${parts.hour}:${parts.minute}`;
}

export function describeCheck(row, timeZone) {
  const label = row.decision?.level === "uncertain" ? [row.kind !== "Check this" && "Check this", ...row.decision.reasons].filter(Boolean).join(" · ")
    : row.restock_id && row.state === "unavailable" ? "Sold out again"
    : (STATE_LABEL[row.state] || String(row.state)) + (row.send_number > 1 ? `, reminder ${row.send_number} of 5` : "");
  const price = row.decision && row.item_price != null ? " · " + offerPrice(row) : row.price === null || row.price === undefined ? "" : ` at £${Number(row.price).toFixed(2)}`;
  const detail = (row.state === "unknown" || row.state === "gone") && row.detail ? `: ${row.detail}` : "";
  const seconds = row.since_previous_ok_seconds;
  let window = "";
  if (Number.isInteger(seconds) && seconds >= 0) {
    const minutes = Math.floor(seconds / 60), remainder = seconds % 60;
    const parts = [];
    if (minutes) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
    if (remainder || !minutes) parts.push(`${remainder} second${remainder === 1 ? "" : "s"}`);
    const duration = parts.join(" ");
    window = row.state === "unknown" ? ` — Previous successful check was ${duration} earlier`
      : ` — Seen within ${duration} of the previous successful check`;
  }
  return `${formatWhen(row.at, timeZone)} — ${label}${detail}${price}${row.alerted ? " — alert sent" : ""}${window}`;
}

export function describeAlert(row, nameOf, timeZone) {
  const description = describeCheck({ ...row, at: row.detected_at || row.at, alerted: false }, timeZone);
  return [`${nameOf(row.watch_id)} — ${description}`, alertDelay(row)].filter(Boolean).join(" ");
}

// "3 exact, 2 close" for the summary line; close matches are counted apart.
export function countCandidates(shops) {
  let exact = 0, close = 0;
  for (const shop of shops) for (const c of shop.candidates || []) c.close ? close++ : exact++;
  return { exact, close };
}
export const CLOSE_HEADING = "Close matches (one word missing) — check before adding";

// ---- Plain-words status. "Read OK" = the check worked, whatever the shop said. ----
const gbp = (v) => "£" + Number(v).toFixed(2);
const hasPrice = (v) => v !== null && v !== undefined;
export function compareRrp(total, rrp) {
  if (total == null || rrp == null) return "";
  // Remove floating-point noise before testing the one-penny boundary.
  const pence = Number(((total - rrp) * 100).toFixed(6));
  if (Math.abs(pence) < 1) return "at RRP";
  return `${gbp(Math.round(Math.abs(pence)) / 100)} ${pence > 0 ? "above" : "below"} RRP`;
}

export function productLimit(ceiling, rrp) {
  const limit = `Your limit ${gbp(ceiling)}`;
  return rrp == null ? `${limit} at every shop` : `RRP ${gbp(rrp)}. ${limit} (${compareRrp(ceiling, rrp)})`;
}

const noStop = (text) => String(text).trim().replace(/[.\s]+$/, "");

export function agoText(iso, now = Date.now()) {
  if (!iso) return "never";
  const minutes = Math.round((now - Date.parse(iso)) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + " min ago";
  if (minutes < 1440) return Math.round(minutes / 60) + " h ago";
  return Math.round(minutes / 1440) + " days ago";
}
// Shared boundary cases live in check/verdict.json. The stored decision is
// authoritative until this listing expires or a terms edit invalidates it.
export function offerExpiry(at, priority) {
  return Date.parse(at) + 2.5 * (priority ? 60_000 : 300_000);
}
function currentOffer(at, priority, now) {
  return now >= Date.parse(at) && now < offerExpiry(at, priority);
}
const available = w => ["buyable", "preorder"].includes(w.state);
const isStale = (w, now) => Boolean(w.checked_at) && (!currentOffer(w.checked_at, w.priority && w.kind !== "range", now) ||
  (available(w) && w.last_ok_at && !currentOffer(w.last_ok_at, w.priority, now)));
const clockTime = at => formatWhen(at, "Europe/London").slice(-5);
const lastOffer = w => "Last seen " + (w.state === "preorder" ? "open for preorder " : "in stock ") +
  clockTime(w.last_ok_at || w.checked_at) + " · not confirmed now";

export function offerPrice(w) {
  const d = w.decision, price = w.item_price ?? w.price;
  if (price == null || (d?.deliveryKnown && d.total == null)) return "Price unknown";
  if (!d) return gbp(price);
  if (d.listedDelivery != null) return gbp(price) + " + " + gbp(d.listedDelivery) + " delivery listed by the shop (not confirmed)";
  if (d.deliveryKnown && w.item_price != null && Number(d.total) === Number(price)) return gbp(price) + " delivered (free delivery)";
  if (!d.deliveryKnown) return gbp(price) + (w.state === "unavailable" ? "" : " + delivery not confirmed");
  return gbp(d.total) + " delivered" + (w.item_price == null ? "" : " (" + gbp(price) + " + " + gbp(d.total - price) + ")");
}

export function findLine(f, priority, now = Date.now()) {
  const at = f.first_read?.at || f.reviewed_at;
  if (!at) return f.state ? "Read time unknown" : "";
  const d = f.first_read?.decision;
  if (f.first_read && !d) return "This listing will be reassessed at the next search.";
  const old = !currentOffer(at, priority, now);
  const past = { buyable: "was in stock", preorder: "was open for preorder", unavailable: "was sold out",
    gone: "was removed", unknown: "stock unknown" };
  const state = old && past[f.state] ? past[f.state] + " at " + clockTime(at) :
    f.state === "preorder" ? "Shop lists a preorder" : f.state === "buyable" ? "Shop reports stock" : STATE_LABEL[f.state];
  const price = f.price == null ? "" : offerPrice({ decision: d, item_price: f.price, state: f.state });
  return [state, "Read " + formatWhen(at, "Europe/London"), price, ...(d?.reasons ?? [])].filter(Boolean).join(" · ");
}
// The check itself worked (fresh, and not "unknown"), whatever the shop said.
const successfulState = w => w.decision?.level === "uncertain" || (Object.hasOwn(STATE_RANK, w.state) && w.state !== "unknown") ||
  (w.kind === "range" && w.state === "range");
const readOk = (w, now) => Boolean(w.checked_at) && !isStale(w, now) && successfulState(w);

// [colour class, words] for the badge on a shop.
export function shopBadge(w, now = Date.now()) {
  if (w.paused) return ["paused", "Paused"];
  if (!w.checked_at) return ["new", "Not checked yet"];
  if (isStale(w, now)) return ["stale", "Checks have stopped"];
  if (w.kind === "range" && w.state === "range") return ["range", "Range"];
  return Object.hasOwn(STATE_LABEL, w.state) ? [w.state, STATE_LABEL[w.state]] : ["unknown", "Check failed"];
}

// One sentence saying what happened at the last check (null when there is nothing to say).
export function shopLine(w, now = Date.now()) {
  if (w.paused || !w.checked_at) return null;
  if (w.review && w.decision) return w.decision.reasons.join(" · ");
  const when = agoText(w.checked_at, now);
  if (available(w) && isStale(w, now)) return lastOffer(w);
  if (isStale(w, now)) return `Checks have stopped: the last read was ${when}.`;
  if (w.decision?.level === "uncertain") return w.decision.reasons.join(" · ");
  if (w.state === "unknown" || !(w.state in STATE_RANK) && w.state !== "range") {
    const why = w.decision?.reasons?.length ? " · " + w.decision.reasons.join(" · ") : w.detail ? `: ${noStop(w.detail)}` : "";
    const last = w.last_ok_at ? ` Last good read ${agoText(w.last_ok_at, now)}.` : " No good read yet.";
    return `Check failed ${when}${why}.${last}`;
  }
  const read = `Read OK ${when}:`;
  if (w.state === "range") return `${read} the range page was read.`;
  if (w.state === "gone") return `${read} the shop has removed this page.`;
  if (w.state === "unavailable") return `${read} sold out${hasPrice(w.price) ? " at " + offerPrice(w) : ""} (your limit ${gbp(w.ceiling)}).`;
  if (!w.decision) return "Waiting for the next check.";
  const reasons = w.decision.reasons.join(" · ");
  const what = w.state === "preorder" ? "preorder open" : "in stock";
  if (!hasPrice(w.price)) return `${read} ${what}, price unknown, no alert.`;
  if (w.decision.level !== "verified") return reasons || "Not confirmed";
  const allowance = !w.decision.deliveryKnown && w.decision.listedDelivery == null
    ? " Alerts use a £10 allowance. Check delivery at the shop." : "";
  return `${read} ${w.decision.note || what} at ${offerPrice(w)} — within your limit${w.decision.deliveryKnown ? "" : " before delivery"}.` + allowance;
}

// Product roll-up over its live shops.
export function productLine(watches, now = Date.now()) {
  const live = watches.filter((w) => w.kind !== "range" && !w.paused);
  if (!live.length) return "No shops are being checked.";
  const ok = live.filter((w) => readOk(w, now));
  const failed = live.filter((w) => w.checked_at && !readOk(w, now)).length;
  const unchecked = live.filter((w) => !w.checked_at).length;
  const gone = ok.filter((w) => w.state === "gone").length;
  const stocked = ok.filter((w) => w.state === "buyable" || w.state === "preorder");
  const priced = (list) => list.filter((w) => hasPrice(w.price)).map((w) => Number(w.price));
  const oldest = ok.map((w) => w.checked_at).sort()[0];
  const removed = gone ? ` (${gone} listing${gone === 1 ? "" : "s"} removed)` : "";
  const problems = [failed ? `${failed} check${failed === 1 ? "" : "s"} failed` : "", unchecked ? `${unchecked} not checked yet` : ""].filter(Boolean);
  const read = ok.length === live.length ? `${pluralShops(ok.length)} read OK ${agoText(oldest, now)}${removed}`
    : ok.length ? `${ok.length} of ${live.length} shops read OK${removed}` : `0 of ${live.length} shops read OK`;
  if (stocked.length) {
    const kinds = new Set(stocked.map((w) => w.state));
    const word = kinds.size > 1 ? "In stock or preorder open" : kinds.has("preorder") ? "Preorder open" : "In stock";
    const p = priced(stocked);
    const head = `${word} at ${stocked.length} of ${live.length} shops${p.length ? ` from ${gbp(Math.min(...p))}` : ""}`;
    return [head, ...(ok.length === live.length && !gone ? [] : [read]), ...problems].join(" · ");
  }
  const p = priced(ok);
  return [read, ...problems, ...(ok.length ? ["none in stock"] : []), ...(p.length ? [`lowest price ${gbp(Math.min(...p))}`] : [])].join(" · ");
}

// Line at the top of the page.
export function pageSummary(watches, now = Date.now(), lastRun = null, includeCounts = true) {
  const live = watches.filter((w) => !w.paused);
  if (!live.length) return "No watches are active.";
  const head = "Priority products every minute. All other watches, including ranges, every 5 minutes.";
  const checked = live.filter((w) => w.checked_at);
  const latest = lastRun || checked.map((w) => w.checked_at).sort().pop();
  const elapsed = now - Date.parse(latest);
  if (lastRun ? elapsed >= HEARTBEAT_LATE_MS : elapsed > STALE_MS) return `Checks seem to have stopped. Last check ${agoText(latest, now)}.`;
  const heartbeat = lastRun ? ` Checker last ran ${agoText(lastRun, now)}.` : "";
  if (!checked.length) return `${head}${heartbeat} Nothing has been checked yet.`;
  if (!includeCounts) return head + heartbeat;
  const { decisions, ok, removed, failed, overdue, unchecked } = readCounts(live, now);
  const counts = [`${ok} of ${pluralShops(live.length)} read OK`,
    decisions && decisions + (decisions === 1 ? " needs your decision" : " need your decision"),
    removed && removed + (removed === 1 ? " listing removed" : " listings removed"),
    failed && failed + " failed", overdue && overdue + " overdue", unchecked && unchecked + " not checked yet"].filter(Boolean);
  return `${head}${heartbeat} Latest result for each watch: ${counts.join(", ")}.`;
}

// Phone-alert problems recorded by the checker (watches.alert_problem).
const unconfirmed = w => /could not confirm delivery/i.test(w.alert_problem);
export function alertProblemLine(w) {
  if (unconfirmed(w)) return "Delivery unconfirmed. The alert may have arrived.";
  return w.alert_problem ? `Alert NOT sent: ${noStop(w.alert_problem)}. Will retry at the next check.` : null;
}
export function alertBanner(watches, routes = []) {
  const w = watches.find((x) => x.alert_problem);
  const messages = routes.filter(r => r.status === "failed")
    .map(r => `${r.route} alerts are failing: ${noStop(r.problem || "delivery failed")}.`);
  if (w) messages.push(unconfirmed(w) ? alertProblemLine(w) : `Phone alerts are failing: ${noStop(w.alert_problem)}`);
  return messages.join(" ") || null;
}

const routeNames = ["ntfy", "Telegram"];
export function routeSummary(routes, timeZone) {
  return routeNames.map(name => {
    const row = routes.find(r => r.route === name);
    if (!row) return `${name} has not been checked yet.`;
    if (row.status === "unset") return name + " is not set up yet." + (row.last_ok_at ? " Last succeeded " + formatWhen(row.last_ok_at, timeZone) + "." : "");
    const when = row.last_ok_at ? "Last succeeded " + formatWhen(row.last_ok_at, timeZone) : "No successful send yet";
    return `${name} is ${row.status === "ok" ? "working" : "failing"}. ${when}.`;
  }).join(" ");
}

export function readingMethod(reader) {
  return ({ shopify: "a Shopify shop", bigcommerce: "a BigCommerce shop", woocommerce: "a WooCommerce shop",
    imperial: "an Imperial Games shop", generic: "a standard product page" })[reader] || "automatic";
}

export function previewLine(result) {
  if (result.decision?.reasons?.length) {
    const read = result.reader ? "Read as " + readingMethod(result.reader) : "";
    const price = result.price == null ? "" : offerPrice({ ...result, item_price: result.price });
    return [read, price, result.detail, ...result.decision.reasons].filter(Boolean).join(" · ");
  }
  if (result.state === "unknown") return "This page can’t be read: " + result.detail + ".";
  if (result.state === "gone") return "The shop says this page has been removed.";
  const price = result.price == null ? "price unknown" : "£" + Number(result.price).toFixed(2);
  return `Read OK as ${readingMethod(result.reader)}: ${price}, ${STATE_LABEL[result.state].toLowerCase()}.`;
}

export function parseRoute(hash = "") {
  const path = hash.replace(/^#\/?/, "").replace(/\/$/, "");
  const [page, id, extra] = path.split("/");
  if ((page === "product" || page === "watch") && id && extra === undefined) {
    return { page, id };
  }
  return { page: ["alerts", "shops", "health"].includes(path) ? path : "products" };
}

// Failed and overdue answer different questions. An overdue page may also
// have failed its latest read. Paused and never-read pages have no current result.
export function readCounts(watches, now = Date.now()) {
  const counts = { decisions: 0, ok: 0, removed: 0, failed: 0, overdue: 0, unchecked: 0 };
  for (const w of watches.filter(w => !w.paused)) {
    if (w.review) { counts.decisions++; continue; }
    if (!w.checked_at) { counts.unchecked++; continue; }
    const overdue = isStale(w, now);
    if (overdue) counts.overdue++;
    if (w.state === "gone") counts.removed++;
    else if (!successfulState(w)) counts.failed++;
    else if (!overdue) counts.ok++;
  }
  return counts;
}

function offerBadge(w) {
  const label = STATE_LABEL[w.state];
  if (!w.decision) return ["new", "Waiting for the next check"];
  if (w.decision.level === "uncertain") return ["new", "Check this"];
  if (w.decision.level === "verified") return [w.state, w.decision.note || label];
  if (!hasPrice(w.price)) return ["new", label + " · price unknown"];
  return ["over", label + " · over limit"];
}

export function watchStatus(w, now = Date.now()) {
  if (!w.paused && available(w) && isStale(w, now)) return ["stale", lastOffer(w)];
  if (!w.paused && w.review) return ["new", w.review.moved ? "Page moved" : "Check product"];
  if (!w.paused && w.checked_at && !isStale(w, now) && w.decision?.level === "uncertain") return ["new", "Check this"];
  const [kind, label] = shopBadge(w, now);
  if (!["buyable", "preorder"].includes(kind)) return [kind, label];
  const badge = offerBadge(w);
  const left = w.units_left;
  if (Number.isInteger(left) && left > 0 && left <= 9999) badge[1] += " · " + left + " left";
  return badge;
}

// Old alerts have no saved link. Only honour a basket on this exact shop,
// in one of the three single-item formats the checker sends.
export function alertAction(w, now = Date.now()) {
  let page;
  try { page = new URL(w.url); } catch { return null; }
  if (page.protocol !== "https:") return null;
  page.username = page.password = "";
  const shop = page.hostname.replace(/^www\./, "");
  const link = !w.paused && !w.review && available(w) && readOk(w, now) && w.decision?.level === "verified" && w.decision.basket
    ? w.decision.link : null;
  if (typeof link === "string" && link.startsWith(page.origin) && link !== page.href &&
      /^\/(?:cart\/[1-9]\d*:1|cart\.php\?action=add&product_id=[1-9]\d*|cart\/\?add-to-cart=[1-9]\d*)$/.test(link.slice(page.origin.length))) {
    return { url: link, label: "Open basket at " + shop };
  }
  return { url: page.href, label: "Open page at " + shop };
}

export function productStatus(product, watches, newFinds = 0, now = Date.now()) {
  const active = watches.filter(w => !w.paused && w.kind !== "range")
    .map(w => ({ ...w, priority: product.priority ?? w.priority }));
  const fresh = active.filter(w => readOk(w, now));
  const offers = fresh.filter(w => !w.review && (available(w) || w.decision?.level === "uncertain"));
  const within = offers.filter(w => w.decision?.level === "verified");
  const uncertain = offers.filter(w => w.decision?.level === "uncertain");
  const review = active.find(w => w.review);
  const eligible = within.length ? within : uncertain.length ? uncertain : offers;
  const best = [...eligible].sort(compareOffers)[0];
  const stale = active.find(w => available(w) && isStale(w, now));
  const counts = readCounts([...active, ...watches.filter(w => w.kind === "range")], now);
  const sold = fresh.filter(w => !w.review && w.decision?.level !== "uncertain" && w.state === "unavailable" && hasPrice(w.price));
  const priced = best ?? sold.sort(compareOffers)[0];
  const amount = priced && offerAmount(priced);
  const price = hasPrice(amount) ? Number(amount) : null;
  const lastSeen = !best && price !== null;
  let badge;
  if (best) badge = offerBadge(best);
  else if (review) badge = watchStatus(review, now);
  else if (stale) badge = ["stale", lastOffer(stale)];
  else if (counts.failed) badge = ["unknown", "Check failed"];
  else if (counts.overdue) badge = ["stale", "Checks overdue"];
  else if (active.some(w => !w.checked_at)) badge = ["new", "Not checked yet"];
  else if (fresh.some(w => w.state === "unavailable")) badge = ["unavailable", "Sold out"];
  else if (fresh.length) badge = ["gone", "Listing removed"];
  else badge = watches.some(w => w.kind === "range" && !w.paused) ? ["range", "Range watch"] : ["new", "Not checking"];
  const pages = watches.length;
  const details = [pages + (pages === 1 ? " page" : " pages")];
  const toCheck = counts.decisions + uncertain.filter(w => !w.review).length;
  if (toCheck) details.push(toCheck + " to check");
  if (newFinds) details.push(newFinds + (newFinds === 1 ? " new find" : " new finds"));
  if (counts.failed) details.push(counts.failed + " failed");
  if (counts.overdue) details.push(counts.overdue + " overdue");
  return { badge, price, lastSeen, priceLabel: lastSeen ? "Last seen " + gbp(price) + " (sold out)"
    : price === null ? "Price unknown" : confirmedTotal(best) ? gbp(price) + " delivered" : offerPrice(best),
    offer: within.length ? best : null,
    within: within.length > 0, review: !!review || !!uncertain.length, ...counts, pages, newFinds, details: details.join(" · ") };
}

// Use the same summaries for the list and its attention links.
export function needsYou(entries) {
  const rank = s => {
    if (s.within) return s.offer && confirmedTotal(s.offer) ? -1 : 0;
    return s.review || s.failed || s.overdue ? 1 : s.newFinds ? 2 : 3;
  };
  return entries.filter(entry => rank(entry.summary) < 3)
    .sort((a, b) => rank(a.summary) - rank(b.summary) || a.name.localeCompare(b.name));
}

export function matchesProduct(name, query) {
  const normalize = text => text.trim().toLowerCase()
    .replace(/\bultra[ -]+premium[ -]+collection\b/g, "upc")
    .replace(/\belite[ -]+trainer[ -]+box\b/g, "etb");
  return name.toLowerCase().includes(query.trim().toLowerCase()) || normalize(name).includes(normalize(query));
}

export function collectionGroups(entries, collection = undefined, query = "") {
  const groups = new Map();
  for (const entry of entries) {
    const key = entry.collection?.trim() || null;
    if (collection !== undefined && collection !== key) continue;
    if (!matchesProduct(entry.name, query)) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return [...groups].sort(([a], [b]) => a === null ? 1 : b === null ? -1 : a.localeCompare(b));
}

export function monitoringText(data, now = Date.now()) {
  if (!Array.isArray(data?.open)) return "Could not load monitoring details.";
  const age = time => time ? agoText(time, now).replace(/^1 h ago$/, "1 hour ago").replace(" h ", " hours ") : "no run recorded";
  const visits = data.visits == null ? "visit count unavailable" :
    data.visits + (data.visits === 1 ? " shop" : " shops") + " recorded during the run";
  return [
    data.configured === false ? "Monitoring is not set up" : "Database monitor · " + age(data.tick) + ".",
    ...(data.open.length ? data.open : data.tick && data.configured !== false ? ["No problems open at the last check."] : []),
    "Outside watchdog · " + age(data.watchdog) + ". GitHub can delay or skip runs. Treat it as a backstop only. It warns if the database cannot answer or checks are over 10 minutes late.",
    "Last hourly search · " + age(data.hourly) + (data.hourly ? " · " + visits : "") + ".",
  ].join("\n");
}

export function statusBar(watches, routes, lastRun, now = Date.now(), checkerError = false) {
  const { failed, overdue, removed, decisions } = readCounts(watches, now);
  const problems = [];
  const failing = routeNames.filter(name => routes?.some(r => r.route === name && r.status === "failed"));
  if (failing.length) problems.push("Phone alerts are failing on " + failing.join(" and ") + ".");
  if (watches.some(w => w.alert_problem && !unconfirmed(w))) problems.push("A phone alert could not be sent.");
  else if (watches.some(unconfirmed)) problems.push("Phone alert delivery unconfirmed.");
  // The scheduler records a heartbeat every minute, even when no pages are due.
  if (checkerError) problems.push("Could not read the last checker run.");
  else if (lastRun && now - Date.parse(lastRun) >= HEARTBEAT_LATE_MS) {
    const minutes = Math.round((now - Date.parse(lastRun)) / 60000);
    const age = minutes < 60 ? minutes + " minutes ago" : agoText(lastRun, now).replace(/^1 h ago$/, "1 hour ago").replace(" h ", " hours ");
    problems.push("Checking seems to have stopped: last check " + age + ".");
  }
  if (decisions) problems.push(decisions + (decisions === 1 ? " page needs" : " pages need") + " your decision.");
  if (removed) problems.push(removed + (removed === 1 ? " listing" : " listings") + " removed by the shop.");
  if (failed) problems.push(failed + (failed === 1 ? " page" : " pages") + " could not be read.");
  if (overdue) problems.push(overdue + (overdue === 1 ? " page is" : " pages are") + " overdue for a check.");
  if (routes === null) problems.push("Could not read phone alert status.");
  if (problems.length) return { warning: true, text: problems.join(" ") };
  const both = routeNames.every(name => routes.some(r => r.route === name && r.status === "ok"));
  const checker = lastRun ? "checked " + agoText(lastRun, now) :
    watches.some(w => !w.paused) ? "Waiting for the first check" : "No active pages";
  return { warning: false, text: ["All good", checker, both && "both alert routes working"].filter(Boolean).join(" · ") };
}

const confirmedTotal = w => Boolean(w.decision?.deliveryKnown && w.decision.total != null);
const offerAmount = w => confirmedTotal(w) ? w.decision.total : w.item_price ?? w.price;
function compareOffers(a, b) {
  return Number(confirmedTotal(b)) - Number(confirmedTotal(a)) ||
    (offerAmount(a) ?? Infinity) - (offerAmount(b) ?? Infinity) || STATE_RANK[b.state] - STATE_RANK[a.state];
}

export function orderedPages(pages, now = Date.now()) {
  const ranks = { buyable: 0, preorder: 0, over: 1, unavailable: 2, paused: 4 };
  const rank = w => ranks[watchStatus(w, now)[0]] ?? 3;
  return [...pages].sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? compareOffers(a, b) : (a.price ?? Infinity) - (b.price ?? Infinity)));
}

export function watchEdit(previous, row) {
  const reset = previous.url !== row.url;
  return { ...row, alerted: false,
    ...(row.kind === "range" ? { seen: [], last_ok_at: null, state: null } : {}),
    ...(reset ? { state: null, price: null, detail: null, checked_at: null, last_ok_at: null, failures: 0, alert_problem: null } : {}) };
}

export function mergedAlerts(stock, finds, limit = 10) {
  return [...stock.map(row => ({ ...row, kind: row.decision?.level === "uncertain" ? "Check this" : "Stock alert" })),
    ...finds.filter(row => row.alerted_at).map(row => ({ ...row, at: row.alerted_at, kind: "Automatic search" }))]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit);
}

export function findSummary(shops) {
  if (!shops.length) return "Your Search list is empty. Add a shop there to start searching.";
  const { full, failed, skipped } = searchCounts(shops.map(s => s.searched));
  const { exact, close } = countCandidates(shops.filter(s => ["full", "partial"].includes(s.searched)));
  const count = (n, kind) => n + " " + kind + (n === 1 ? " match" : " matches");
  const matches = [exact && count(exact, "exact"), close && count(close, "close")].filter(Boolean).join(", ");
  if (full === shops.length) {
    return (matches ? matches + " found." : "No matching listings found.") + " " + fullCoverage(full, shops.length) + " for these words.";
  }
  const missed = skipped ? pluralShops(skipped) + " not searched this time." : "";
  const failure = failed ? pluralShops(failed) + " could not be searched." : "";
  const status = [missed, (!matches || !missed) && failure].filter(Boolean).join(" ") || "Search incomplete.";
  const retry = shops.some(s => s.recent) ? (matches ? "Retry in a few minutes." : "Wait a few minutes, then choose Search again.") :
    !matches ? (failed === shops.length ? "Try Search again." : "Try Search again later.") : "";
  return [matches && matches + " found.", status, retry].filter(Boolean).join(" ");
}

export function deleteQuestion(action, name, count) {
  if (action === "deleteProduct") return "Delete “" + name + "” and its " + count + " watched " + (count === 1 ? "page" : "pages") + "? This cannot be undone.";
  if (action === "removeShop") return "Remove " + name + " from the Search list? Your watched pages are kept.";
  return "Delete the watched page " + name + " and its history? This cannot be undone.";
}

export function nextCheck(priority, range = false) {
  return priority && !range ? "First check within a minute." : "First check within 5 minutes.";
}

export const actionCopy = {
  charges: ["Saving…", "Delivery saved for this shop. Applies at the next check.", "Could not save delivery. Try again."],
  acknowledge: ["Saving…", "Seen. No more alerts for this restock.", "Could not mark this alert as seen. Try again."],
  check: ["Checking…", "Check complete. The latest results are shown below.", "Could not run the check. Try Check all now again."],
  createProduct: ["Creating…", "Product created. Automatic searches will watch exact matches on your Search list.", "Could not create the product. Check the details and try again."],
  editProduct: ["Saving…", "Product saved. Your updated details are shown above.", "Could not save the product. Check the details and try again."],
  deleteProduct: ["Deleting…", "Product and its watched pages deleted. Return to Products to continue.", "Could not delete the product. Try Delete again."],
  priority: ["Saving…", "Check frequency saved.", "Could not change the check frequency. Try the checkbox again."],
  addPage: ["Adding…", "Page added.", "Could not add the page. Check its address and try again."],
  editPage: ["Saving…", "Page saved. Its settings apply at the next check.", "Could not save the page. Check its details and try again."],
  pause: ["Pausing…", "Page paused. Resume to start checking again.", "Could not pause the page. Try Pause again."],
  resume: ["Resuming…", "Page resumed. Checking restarts on its usual schedule.", "Could not resume the page. Try Resume again."],
  deletePage: ["Deleting…", "Page deleted. Checks for it have stopped.", "Could not delete the page. Try Delete again."],
  test: ["Reading the page…", "Page read. Review the result before saving.", "Could not read the page. Check the address or try another reading method."],
  watchFind: ["Adding…", "Page added to Pages watched.", "Could not add this find. Try Watch this again."],
  dismiss: ["Dismissing…", "Find dismissed. It will stay out of future suggestions.", "Could not dismiss this find. Try Not this again."],
  search: ["Searching, up to 90 seconds…", "Search complete. Review the listings below.", "Could not search the shops. Check the search words and try again."],
  selected: ["Adding pages…", "Selected pages added.", "Could not add the selected pages. Review your selections and try again."],
  addShop: ["Checking the shop…", "Shop added to the Search list.", "Could not add the shop. Check its address and try again."],
  removeShop: ["Removing…", "Shop removed from the Search list. Your watched pages are kept.", "Could not remove the shop. Try Remove again."],
  signIn: ["Signing in…", "Signed in. Your watches are available here.", "Could not sign in. Check your email and password, then try again."],
  signOut: ["Signing out…", "Signed out. Sign in again to see your watches.", "Could not sign out. Check your connection and try again."]
};

export function actionMessage(action, variant, words) {
  const index = { working: 0, done: 1, failed: 2 }[variant];
  return { variant, role: variant === "failed" ? "alert" : "status", text: words || actionCopy[action][index] };
}

export function priorityResult(enabled) {
  return "Saved. Product pages will be checked " + (enabled ? "every minute." : "every 5 minutes.");
}

export function checkResult(result) {
  if (result.busy) return "A check is already running. Any pages it misses are queued for the next run.";
  if (!result.checked.length) return "No active pages to check. Add a shop page or resume a paused page.";
  const fresh = result.checked.filter(w => !w.cached);
  if (!fresh.length) return "No pages are due yet. Showing the latest results.";
  const failed = fresh.filter(w => !w.review && w.state === "unknown" && w.decision?.level !== "uncertain").length;
  const count = fresh.length;
  return count + (count === 1 ? " page checked." : " pages checked.") + (failed
    ? " " + failed + (failed === 1 ? " page" : " pages") + " could not be read. Open the page details to see why."
    : " The latest results are shown below.");
}

export function previewMessage(result) {
  const failed = !result.moved && !result.conflict && result.decision?.level !== "uncertain" && ["unknown", "gone"].includes(result.state);
  return actionMessage("test", failed ? "failed" : "done", previewLine(result) +
    (failed ? " Check the address or try another reading method." : " Save to watch this page."));
}

export function pageSaved(edit, priority, range, testFailed) {
  const saved = edit ? actionCopy.editPage[1] : "Page added. " + nextCheck(priority, range);
  return saved + (testFailed ? " The last test failed. Open the page details after its next check." : "");
}

// Each row is one page at one target. A page may have switched priority.
export function readTotals(rows) {
  let attempts = 0, failed = 0, longest = null;
  for (const row of rows) {
    attempts += Number(row.attempts);
    failed += Number(row.failed);
    if (row.gap_seconds != null && (!longest || row.gap_seconds > longest.gap_seconds ||
        row.gap_seconds === longest.gap_seconds && Date.parse(row.gap_at) > Date.parse(longest.gap_at))) longest = row;
  }
  return { attempts, failed, longest };
}

export function gapLine(longest, host, timeZone) {
  if (!longest) return "No gap between successful reads recorded yet.";
  const seconds = longest.gap_seconds, target = longest.priority ? 1 : 5;
  const minutes = Math.floor(seconds / 60);
  const duration = [minutes && minutes + " min", (seconds % 60 || !minutes) && seconds % 60 + " sec"].filter(Boolean).join(" ");
  const shop = longest.gap_host || host;
  const where = shop ? " on " + shop : "";
  const missed = seconds > target * 60 ? " Target missed." : "";
  return `Longest wait between successful reads was ${duration}${where}, ending ${formatWhen(longest.gap_at, timeZone)}. Target ${target} min.${missed}`;
}

// A route acceptance is observable. Arrival on the phone is not.
export function alertDelay(row) {
  const detected = Date.parse(row.detected_at);
  const receipts = [row.ntfy_accepted_at, row.telegram_accepted_at].map(value => Date.parse(value)).filter(Number.isFinite);
  if (!Number.isFinite(detected) || !receipts.length) return null;
  const seconds = Math.max(0, Math.round((Math.min(...receipts) - detected) / 1000));
  return `Alert sent ${seconds} second${seconds === 1 ? "" : "s"} after the check.`;
}
