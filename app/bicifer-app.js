import { optimizeProductPhoto } from "./product-photos";
import { createClient } from "@supabase/supabase-js";
import { Chart, BarController, BarElement, CategoryScale, LinearScale, Tooltip } from "chart.js";
import { loadSession, saveSession, clearSession, tryLogin, hashPassword, isOwner, isCustomer } from "./auth";
import {
  getCart, clearCart, addToCart, removeFromCart, updateCartQty,
  cartTotal, cartItemCount, renderCatalogGrid, renderCartItems,
  renderCategoryChips, renderPagination, sanitizeCartAgainstProducts,
  initCartForCustomer, renderProductModal
} from "./catalog";
Chart.register(BarController, BarElement, CategoryScale, LinearScale, Tooltip);

const STORAGE_KEY = "bicifer-remitos-v1";
const PENDING_SYNC_KEY = `${STORAGE_KEY}-pending-sync`;
const SUPABASE_TABLE = "app_state";
const SUPABASE_ROW_ID = "bicifer-remitos";
const PRODUCT_PHOTOS_BUCKET = "product-photos";

const defaultState = {
  settings: {
    bizName: "BIKE STORE MDZ",
    bizPhone: "",
    bizAddress: "",
    bizFooter: "Gracias por su compra.",
    nextNumber: 1,
    ownerUsername: "pipa",
    ownerPassword: "Pipa54321"
  },
  customers: [],
  products: [],
  receipts: [],
  carts: {},
  ledger: [],
  deletedIds: { customers: [], products: [], receipts: [], ledger: [] },
  productCodeChanges: {}
};

let state = structuredClone(defaultState);
let currentReceipt = null;
let editingReceiptId = null;
let editingCustomerId = null;
let supabase = null;
let initialized = false;
let saveTimer = null;
let syncInProgress = false;
let saveRevision = 0;
let pendingProductImport = null;
let analyticsChart = null;
let analyticsPeriod = "mes";
let analyticsAsOfDate = today();
let editingProductCode = null;
let pendingNewProductPhotoUrl = null;
let catalogPage = 1;
let catalogSort = "alpha";
let catalogCategory = "";
let productStatusFilter = "all";
const CATALOG_PAGE_SIZE = 24;
let session = null;

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));
const on = (selector, eventName, handler) => {
  const element = $(selector);
  if (element) element.addEventListener(eventName, handler);
};
const moduleLabels = {
  venta: "Venta",
  clientes: "Clientes",
  productos: "Productos",
  cuentas: "Cuentas",
  remitos: "Comprobantes",
  ajustes: "Ajustes",
  analiticas: "Analíticas",
  catalogo: "Catálogo"
};

function localState() {
  const saved = window.localStorage.getItem(STORAGE_KEY);
  if (!saved) return null;
  try {
    return { ...structuredClone(defaultState), ...JSON.parse(saved) };
  } catch {
    return null;
  }
}

function saveLocalState(nextState) {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(nextState));
}

function hasPendingSync() {
  return window.localStorage.getItem(PENDING_SYNC_KEY) === "1";
}

function setPendingSync(isPending) {
  if (isPending) window.localStorage.setItem(PENDING_SYNC_KEY, "1");
  else window.localStorage.removeItem(PENDING_SYNC_KEY);
}

function createSupabaseBrowserClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  return createClient(url, key);
}

// Merges two versions of the same collection by id, keeping every record
// present on either side (so one device's overwrite can't erase another's
// data) and picking the newer copy when the same id exists on both.
function mergeById(localArr, remoteArr, idKey) {
  const map = new Map();
  (remoteArr || []).forEach((item) => map.set(item[idKey], item));
  (localArr || []).forEach((item) => {
    const existing = map.get(item[idKey]);
    if (!existing) {
      map.set(item[idKey], item);
      return;
    }
    const existingTime = existing.updatedAt || existing.createdAt || 0;
    const itemTime = item.updatedAt || item.createdAt || 0;
    map.set(item[idKey], itemTime >= existingTime ? item : existing);
  });
  return [...map.values()];
}

function unionIds(a, b) {
  return [...new Set([...(a || []), ...(b || [])])];
}

// Combines a local and a remote copy of the whole app state instead of one
// blindly overwriting the other. Deletions are tracked as tombstones
// (deletedIds) so a record removed on one device doesn't reappear when
// merged with another device that hasn't seen the deletion yet.
function mergeStates(local, remote) {
  if (!remote) return local;
  if (!local) return remote;

  const deletedIds = {
    customers: unionIds(local.deletedIds?.customers, remote.deletedIds?.customers),
    products: unionIds(local.deletedIds?.products, remote.deletedIds?.products),
    receipts: unionIds(local.deletedIds?.receipts, remote.deletedIds?.receipts),
    ledger: unionIds(local.deletedIds?.ledger, remote.deletedIds?.ledger)
  };

  const productCodeChanges = Object.fromEntries(
    unionIds(Object.keys(local.productCodeChanges || {}), Object.keys(remote.productCodeChanges || {}))
      .map((code) => {
        const localChange = local.productCodeChanges?.[code];
        const remoteChange = remote.productCodeChanges?.[code];
        const localIsNewer = localChange && remoteChange && (
          localChange.at > remoteChange.at ||
          (localChange.at === remoteChange.at && localChange.deleted)
        );
        const change = !remoteChange || localIsNewer
          ? localChange
          : remoteChange;
        return [code, change];
      })
  );
  const deletedProductCodes = new Set(deletedIds.products);
  for (const [code, change] of Object.entries(productCodeChanges)) {
    if (change.deleted) deletedProductCodes.add(code);
    else deletedProductCodes.delete(code);
  }
  deletedIds.products = [...deletedProductCodes];

  const customers = mergeById(local.customers, remote.customers, "id")
    .filter((c) => !deletedIds.customers.includes(c.id));
  const products = mergeById(local.products, remote.products, "code")
    .filter((p) => !deletedIds.products.includes(p.code));
  const receipts = mergeById(local.receipts, remote.receipts, "id")
    .filter((r) => !deletedIds.receipts.includes(r.id));
  const ledger = mergeById(local.ledger, remote.ledger, "id")
    .filter((e) => !deletedIds.ledger.includes(e.id));

  return {
    settings: {
      ...remote.settings,
      ...local.settings,
      nextNumber: Math.max(remote.settings?.nextNumber || 1, local.settings?.nextNumber || 1)
    },
    customers,
    products,
    receipts,
    ledger,
    carts: { ...remote.carts, ...local.carts },
    deletedIds,
    productCodeChanges
  };
}

function markDeleted(collection, id) {
  if (collection === "products") recordProductCodeChange(id, true);
  if (!state.deletedIds[collection].includes(id)) {
    state.deletedIds[collection].push(id);
  }
}

function unmarkDeleted(collection, id) {
  if (collection === "products") recordProductCodeChange(id, false);
  state.deletedIds[collection] = state.deletedIds[collection].filter((existing) => existing !== id);
}

function recordProductCodeChange(code, deleted) {
  const previous = Object.hasOwn(state.productCodeChanges, code) ? state.productCodeChanges[code] : null;
  state.productCodeChanges = {
    ...state.productCodeChanges,
    [code]: { at: Math.max(Date.now(), (previous?.at || 0) + 1), deleted }
  };
}

async function fetchRemoteState() {
  if (!supabase) return { data: null, ok: false };
  const { data, error } = await supabase
    .from(SUPABASE_TABLE)
    .select("data")
    .eq("id", SUPABASE_ROW_ID)
    .maybeSingle();
  if (error) {
    console.warn("No se pudo leer Supabase. Se usa respaldo local.", error);
    return { data: null, ok: false };
  }
  return { data: data?.data || null, ok: true };
}

async function loadState() {
  const fallback = localState() || structuredClone(defaultState);
  if (!supabase) return fallback;

  const { data: remote, ok } = await fetchRemoteState();
  if (!ok) return fallback;

  const merged = { ...structuredClone(defaultState), ...mergeStates(fallback, remote) };
  saveLocalState(merged);

  if (!remote || hasPendingSync()) {
    const synced = await saveStateToSupabase(merged);
    setPendingSync(!synced);
  } else {
    setPendingSync(false);
  }

  return merged;
}

async function saveStateToSupabase(nextState) {
  if (!supabase || navigator.onLine === false) return false;
  try {
    const { error } = await supabase.from(SUPABASE_TABLE).upsert({
      id: SUPABASE_ROW_ID,
      data: nextState,
      updated_at: new Date().toISOString()
    });
    if (error) {
      console.warn("No se pudo guardar en Supabase.", error);
      return false;
    }
    return true;
  } catch (error) {
    console.warn("No se pudo guardar en Supabase.", error);
    return false;
  }
}

// Pulls the latest remote state, merges it with whatever this device hasn't
// synced yet, and pushes the merged result back — instead of pushing this
// device's local copy over whatever other devices already saved.
async function flushPendingSync() {
  if (syncInProgress || !hasPendingSync() || !supabase) return;
  syncInProgress = true;
  try {
    const { data: remote, ok } = await fetchRemoteState();
    if (!ok) return;

    const merged = mergeStates(state, remote);
    const revision = saveRevision;
    const synced = await saveStateToSupabase(merged);
    if (synced) {
      if (revision !== saveRevision) {
        window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(flushPendingSync, 250);
        return;
      }
      state = merged;
      saveLocalState(state);
      setPendingSync(false);
      render();
    } else {
      setPendingSync(true);
    }
  } finally {
    syncInProgress = false;
  }
}

// For devices that made no local edits: still periodically pick up changes
// other devices already synced, so open tabs don't silently drift out of date.
async function pullRemoteAndMerge() {
  if (!supabase || syncInProgress || hasPendingSync()) return;
  const { data: remote, ok } = await fetchRemoteState();
  if (!ok || !remote || syncInProgress || hasPendingSync()) return;

  const merged = mergeStates(state, remote);
  if (JSON.stringify(merged) === JSON.stringify(state)) return;
  state = merged;
  saveLocalState(state);
  render();
}

function subscribeToRemoteChanges() {
  if (!supabase) return;
  supabase
    .channel("app_state_changes")
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: SUPABASE_TABLE, filter: `id=eq.${SUPABASE_ROW_ID}` },
      (payload) => {
        const remote = payload.new?.data;
        if (!remote || hasPendingSync()) return;
        const merged = mergeStates(state, remote);
        if (JSON.stringify(merged) === JSON.stringify(state)) return;
        state = merged;
        saveLocalState(state);
        render();
      }
    )
    .subscribe();
}

function saveState() {
  saveRevision += 1;
  saveLocalState(state);
  setPendingSync(true);
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(flushPendingSync, 250);
}

function bindConnectivityEvents() {
  const sync = () => {
    flushPendingSync();
    pullRemoteAndMerge();
  };
  window.addEventListener("online", sync);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) sync();
  });
  window.setInterval(sync, 30000);
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  if (!["http:", "https:"].includes(window.location.protocol)) return;
  if (process.env.NODE_ENV !== "production") {
    navigator.serviceWorker.getRegistrations()
      .then((registrations) => registrations.forEach((registration) => registration.unregister()))
      .catch(() => {});
    if ("caches" in window) {
      caches.keys()
        .then((keys) => Promise.all(keys
          .filter((key) => key.startsWith("bicifer-remitos-offline"))
          .map((key) => caches.delete(key))))
        .catch(() => {});
    }
    return;
  }
  navigator.serviceWorker.register("/sw.js").catch((error) => {
    console.warn("No se pudo registrar el modo offline.", error);
  });
}

function uid(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function money(value) {
  return new Intl.NumberFormat("es-AR", {
    style: "currency",
    currency: "ARS",
    maximumFractionDigits: 0
  }).format(Number(value || 0));
}

function numberValue(value) {
  return Number(String(value || "0").replace(",", ".")) || 0;
}

function integerValue(value) {
  return Math.max(0, Math.round(numberValue(value)));
}

function priceValue(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw === "-") return null;
  const cleaned = raw.replace(/[^\d,.-]/g, "");
  if (!cleaned || cleaned === "-") return null;
  let normalized = cleaned;
  if (cleaned.includes(",")) {
    normalized = cleaned.replace(/\./g, "").replace(",", ".");
  } else if (/^\d{1,3}(\.\d{3})+$/.test(cleaned)) {
    normalized = cleaned.replace(/\./g, "");
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null;
}

function normalizeHeader(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function findColumn(headers, names) {
  return headers.findIndex((header) => names.includes(normalizeHeader(header)));
}

function normalizeCode(value) {
  return String(value || "").trim().toUpperCase();
}

function normalizeDesc(value) {
  return String(value || "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

function productPhotoPath(code, fileName) {
  const name = String(fileName || "foto.webp").normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(-120);
  const safeCode = normalizeCode(code).replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 60);
  return `${crypto.randomUUID()}_${safeCode}_${name}`;
}



function parseProductsFromRows(rows) {
  const headerRowIndex = rows.findIndex((row) => {
    const headers = row.map(normalizeHeader);
    return headers.includes("codigo") && headers.includes("precio") &&
      (headers.includes("producto") || headers.includes("descripcion"));
  });

  if (headerRowIndex < 0) {
    return {
      products: [],
      issues: [],
      error: "El Excel debe tener encabezados: codigo, producto, precio"
    };
  }

  const headers = rows[headerRowIndex] || [];
  const codeIndex = findColumn(headers, ["codigo", "code"]);
  const descriptionIndex = findColumn(headers, ["producto", "descripcion", "description"]);
  const priceIndex = findColumn(headers, ["precio", "price"]);
  const categoryIndex = findColumn(headers, ["categoria", "category", "cat"]);
  const longDescriptionIndex = findColumn(headers, ["descripcion_larga", "descripcion larga"]);
  const activeIndex = findColumn(headers, ["activo", "active", "estado", "disponible", "habilitado"]);

  if (codeIndex < 0 || descriptionIndex < 0 || priceIndex < 0) {
    return {
      products: [],
      issues: [],
      error: "El Excel debe tener encabezados: codigo, producto, precio"
    };
  }

  const products = [];
  const issues = [];
  rows.slice(headerRowIndex + 1).forEach((row, index) => {
    const rowNumber = headerRowIndex + index + 2;
    const code = normalizeCode(row[codeIndex]);
    const description = String(row[descriptionIndex] || "").trim();
    const rawPrice = String(row[priceIndex] ?? "").trim();
    const price = priceValue(rawPrice);

    if (!code && !description && !rawPrice) return;
    if (!code || !description) {
      issues.push({
        rowNumber,
        code,
        description,
        price: rawPrice,
        problem: "Falta codigo o producto. No se puede importar esta fila."
      });
      return;
    }

    if (price === null) {
      issues.push({
        rowNumber,
        code,
        description,
        price: rawPrice || "-",
        problem: "Precio faltante o invalido. Se importara con precio 0."
      });
    }

    const category = categoryIndex >= 0 ? String(row[categoryIndex] || "").trim() : "";
    const longDescription = longDescriptionIndex >= 0 ? String(row[longDescriptionIndex] || "").trim() : "";
    let active = undefined;
    if (activeIndex >= 0) {
      const rawActive = String(row[activeIndex] ?? "").trim().toLowerCase();
      if (rawActive) {
        active = !["no", "false", "0", "inactivo", "desactivado", "agotado", "sin stock"].includes(rawActive);
      }
    }
    const item = { code, description, price: price ?? 0, category, longDescription };
    if (active !== undefined) item.active = active;
    products.push(item);
  });

  const byCode = new Map();
  products.forEach((product) => byCode.set(normalizeCode(product.code), product));

  return {
    products: Array.from(byCode.values()),
    issues,
    error: ""
  };
}

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function businessNameHtml() {
  return String(state.settings.bizName || "")
    .split(/\s+-\s+/)
    .filter(Boolean)
    .map((part) => `<span>${escapeHtml(part)}</span>`)
    .join("");
}

function customerById(id) {
  return state.customers.find((customer) => customer.id === id);
}

function receiptNumber() {
  return String(state.settings.nextNumber).padStart(6, "0");
}

function switchView(viewId) {
  $$(".tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.view === viewId));
  $$(".menu-button").forEach((button) => button.classList.toggle("active", button.dataset.view === viewId));
  $$(".view").forEach((view) => view.classList.toggle("active", view.id === viewId));
  if ($("#moduleMenuButton")) {
    $("#moduleMenuLabel").textContent = moduleLabels[viewId] || "Venta";
    $("#moduleMenuButton").setAttribute("aria-expanded", "false");
    $("#moduleMenuList")?.classList.add("hidden");
    $(".mobile-module-menu")?.setAttribute("data-view", viewId);
    $$("[data-module-option]").forEach((button) => button.classList.toggle("active", button.dataset.moduleOption === viewId));
  }
  render();
}

function render() {
  renderSelects();
  renderCustomers();
  renderProducts();
  renderAccount();
  renderReceipts();
  renderSettings();
  renderAnalytics();
  if ($("#homeBusinessName")) $("#homeBusinessName").textContent = state.settings.bizName || "BIKE STORE MDZ";
  $("#nextReceiptNumber").textContent = `Nro ${receiptNumber()}`;
  renderCatalog();
}

function renderSelects() {
  const selectedSaleCustomer = $("#saleCustomer").value;
  const selectedAccountCustomer = $("#accountCustomer").value;
  const options = state.customers
    .map((customer) => `<option value="${customer.id}">${escapeHtml(customer.name)}</option>`)
    .join("");
  const empty = '<option value="">Seleccionar cliente</option>';
  $("#saleCustomer").innerHTML = empty + options;
  $("#accountCustomer").innerHTML = empty + options;
  $("#saleCustomer").value = selectedSaleCustomer;
  $("#accountCustomer").value = selectedAccountCustomer;
  const checkoutCustomerEl = $("#checkoutCustomer");
  if (checkoutCustomerEl) {
    const selectedCheckout = checkoutCustomerEl.value;
    checkoutCustomerEl.innerHTML = empty + options;
    checkoutCustomerEl.value = selectedCheckout;
  }
}

function renderCustomers() {
  const list = $("#customersList");
  if (!state.customers.length) {
    list.innerHTML = `<div class="card"><p class="muted">Todavia no hay clientes cargados.</p></div>`;
    return;
  }

  list.innerHTML = state.customers
    .map((customer) => {
      const balance = getBalance(customer.id);
      return `
        <article class="card">
          <h3>${escapeHtml(customer.name)}</h3>
          <p>${escapeHtml(customer.phone || "Sin telefono")}</p>
          <p class="muted">${escapeHtml(customer.address || "Sin direccion")}</p>
          <span class="pill">Saldo ${money(balance)}</span>
          <div class="card-actions">
            <button type="button" data-edit-customer="${customer.id}">Editar</button>
            <button type="button" data-delete-customer="${customer.id}">Borrar</button>
          </div>
        </article>
      `;
    })
    .join("");
}

function renderProducts() {
  const productSearch = $("#productSearch");
  const productsList = $("#productsList");
  if (!productSearch || !productsList) return;

  const totalAll = state.products.length;
  const totalActive = state.products.filter((p) => p.active !== false).length;
  const totalInactive = totalAll - totalActive;

  if ($("#countProductsAll")) $("#countProductsAll").textContent = `(${totalAll})`;
  if ($("#countProductsActive")) $("#countProductsActive").textContent = `(${totalActive})`;
  if ($("#countProductsInactive")) $("#countProductsInactive").textContent = `(${totalInactive})`;

  const term = productSearch.value.toLowerCase().trim();
  const products = state.products
    .filter((product) => {
      const matchesTerm = !term || `${product.code} ${product.description}`.toLowerCase().includes(term);
      if (!matchesTerm) return false;
      const isActive = product.active !== false;
      if (productStatusFilter === "active") return isActive;
      if (productStatusFilter === "inactive") return !isActive;
      return true;
    })
    .sort((a, b) => a.description.localeCompare(b.description));

  productsList.innerHTML = products.length
    ? products
        .map((product) => {
          const isActive = product.active !== false;
          return `
          <article class="card ${isActive ? "" : "card-inactive"}">
            <div class="section-title">
              <div class="product-title-group">
                <h3>${escapeHtml(product.description)}</h3>
                <span class="pill ${isActive ? "pill-active" : "pill-inactive"}">${isActive ? "Activo" : "Inactivo"}</span>
              </div>
              <strong>${money(product.price)}</strong>
            </div>
            <p class="muted">Codigo: ${escapeHtml(product.code)}</p>
            ${product.category ? `<span class="pill">${escapeHtml(product.category)}</span>` : ""}
            <div class="card-actions product-card-actions">
              <label class="product-status-toggle" title="${isActive ? 'Desactivar producto (ocultar por falta de stock)' : 'Activar producto (mostrar disponible)'}">
                <input type="checkbox" data-toggle-product-active="${escapeHtml(product.code)}" ${isActive ? "checked" : ""}>
                <span>${isActive ? "En venta" : "Sin stock (inactivo)"}</span>
              </label>
              <div class="product-actions-btns">
                <button type="button" data-edit-product="${escapeHtml(product.code)}">Editar</button>
                <button type="button" data-delete-product="${escapeHtml(product.code)}">Borrar</button>
              </div>
            </div>
          </article>
        `;
        })
        .join("")
    : `<div class="card"><p class="muted">${productStatusFilter === "inactive" ? "No hay productos inactivos." : (productStatusFilter === "active" ? "No hay productos activos." : "No hay productos cargados.")}</p></div>`;
}

function getBalance(customerId) {
  return state.ledger
    .filter((entry) => entry.customerId === customerId)
    .reduce((total, entry) => total + entry.amount, 0);
}

// Same as getBalance but only counts movements up to a given date, so debt
// can be evaluated as of the end of a chosen period instead of always "today".
function getBalanceAsOf(customerId, endDate) {
  return state.ledger
    .filter((entry) => entry.customerId === customerId && entry.date <= endDate)
    .reduce((total, entry) => total + entry.amount, 0);
}

function renderAccount() {
  const customerId = $("#accountCustomer").value || state.customers[0]?.id || "";
  if (customerId) $("#accountCustomer").value = customerId;
  const customer = customerById(customerId);
  const searchInput = $("#accountCustomerSearch");
  if (searchInput && customer && document.activeElement !== searchInput) {
    searchInput.value = customer.name;
  }
  $("#accountBalance").textContent = money(getBalance(customerId));

  const entries = state.ledger
    .filter((entry) => entry.customerId === customerId)
    .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);

  $("#accountLedger").innerHTML = entries.length
    ? entries
        .map((entry) => `
          <article class="card">
            <div class="section-title">
              <h3>${entry.type === "sale" ? "Venta" : "Pago"}</h3>
              <span class="${entry.amount >= 0 ? "amount-debit" : "amount-credit"}">${money(entry.amount)}</span>
            </div>
            <p>${escapeHtml(entry.note || "")}</p>
            <div class="ledger-card-footer">
              <p class="muted" style="margin: 0;">${entry.date}</p>
              <button type="button" class="btn-delete-entry" data-delete-ledger-entry="${entry.id}">Borrar movimiento</button>
            </div>
          </article>
        `)
        .join("")
    : `<div class="card"><p class="muted">Sin movimientos para este cliente.</p></div>`;
}

function deleteAccount() {
  const customerId = $("#accountCustomer").value;
  const customer = customerById(customerId);
  if (!customer) {
    alert("Seleccioná un cliente primero.");
    return;
  }

  const customerEntries = state.ledger.filter((entry) => entry.customerId === customerId);
  if (!customerEntries.length) {
    alert(`La cuenta corriente de ${customer.name} no tiene movimientos registrados (saldo actual: $0).`);
    return;
  }

  const balance = getBalance(customerId);
  const confirmMsg = `¿Eliminar la cuenta corriente de ${customer.name}?\n\nSe borrarán los ${customerEntries.length} movimientos y pagos registrados (saldo actual: ${money(balance)}).\nEl saldo volverá a $0.\n\n¿Deseas continuar?`;
  if (!confirm(confirmMsg)) return;

  customerEntries.forEach((entry) => markDeleted("ledger", entry.id));
  state.ledger = state.ledger.filter((entry) => entry.customerId !== customerId);
  saveState();
  renderAccount();
  renderAnalytics();
  alert(`La cuenta corriente de ${customer.name} fue eliminada con éxito.`);
}

function deleteLedgerEntry(entryId) {
  const entry = state.ledger.find((e) => e.id === entryId);
  if (!entry) return;
  const typeLabel = entry.type === "sale" ? "venta" : "pago";
  const desc = entry.note ? ` ("${entry.note}")` : "";
  if (!confirm(`¿Borrar este movimiento de ${typeLabel}${desc} por ${money(entry.amount)}?`)) return;
  markDeleted("ledger", entry.id);
  state.ledger = state.ledger.filter((e) => e.id !== entryId);
  saveState();
  renderAccount();
  renderAnalytics();
}

function renderReceipts() {
  const term = $("#receiptSearch").value.toLowerCase().trim();
  const receipts = state.receipts
    .filter((receipt) => {
      const customer = customerById(receipt.customerId);
      return !term || receipt.number.includes(term) || customer?.name.toLowerCase().includes(term);
    })
    .sort((a, b) => b.createdAt - a.createdAt);

  $("#receiptsList").innerHTML = receipts.length
    ? receipts
        .map((receipt) => {
          const customer = customerById(receipt.customerId);
          return `
            <article class="card">
              <div class="section-title">
                <h3>Comprobante ${receipt.number}</h3>
                <strong>${money(receipt.total)}</strong>
              </div>
              <p>${escapeHtml(customer?.name || "Cliente eliminado")}</p>
              <p class="muted">${receipt.date} - ${receipt.condition === "cuenta" ? "Cuenta corriente" : "Contado"}</p>
              <div class="card-actions">
                <button type="button" data-open-receipt="${receipt.id}">Ver</button>
                <button type="button" data-edit-receipt="${receipt.id}">Editar</button>
                <button type="button" data-delete-receipt="${receipt.id}">Borrar</button>
                <button type="button" data-wa-receipt="${receipt.id}">WhatsApp</button>
              </div>
            </article>
          `;
        })
        .join("")
    : `<div class="card"><p class="muted">No hay comprobantes guardados.</p></div>`;
}

function renderSettings() {
  $("#bizName").value = state.settings.bizName || "";
  $("#bizPhone").value = state.settings.bizPhone || "";
  $("#bizAddress").value = state.settings.bizAddress || "";
  $("#bizFooter").value = state.settings.bizFooter || "";
  if ($("#ownerUsername")) $("#ownerUsername").value = state.settings.ownerUsername || "";
  if ($("#ownerPassword")) $("#ownerPassword").value = "";
}

function addSaleLine(item = {}, prepend = false) {
  const line = document.createElement("div");
  line.className = "line-item";
  const qty = integerValue(item.qty || 1) || 1;
  const price = item.price === "" || item.price === undefined || item.price === null ? "" : integerValue(item.price);
  line.innerHTML = `
    <label>Detalle<input class="item-name" type="text" value="${escapeHtml(item.name || "")}" placeholder="Articulo" /></label>
    <label>Cant.<input class="item-qty" inputmode="numeric" min="1" step="1" type="number" value="${qty}" /></label>
    <label>Precio<input class="item-price" inputmode="numeric" min="0" step="1" type="number" value="${price}" /></label>
    <button class="remove-line" type="button">X</button>
  `;
  if (prepend) {
    $("#saleLines").prepend(line);
  } else {
    $("#saleLines").appendChild(line);
  }
  updateSaleTotal();
}

function addProductToSale(product) {
  const price = priceValue(product.price) ?? 0;
  addSaleLine({
    name: `${product.code} - ${product.description}`,
    qty: 1,
    price
  }, true);
}

function getSaleItems() {
  return $$(".line-item")
    .map((line) => ({
      name: line.querySelector(".item-name").value.trim(),
      qty: integerValue(line.querySelector(".item-qty").value),
      price: integerValue(line.querySelector(".item-price").value)
    }))
    .filter((item) => item.name && item.qty > 0);
}

function saleTotal(items = getSaleItems()) {
  return items.reduce((total, item) => total + item.qty * item.price, 0);
}

function updateSaleTotal() {
  $("#saleTotal").textContent = money(saleTotal());
}

function saveCustomer({ name, phone = "", address = "", username = "", password = "" }) {
  if (editingCustomerId) {
    const existing = customerById(editingCustomerId);
    if (!existing) {
      editingCustomerId = null;
      return null;
    }

    existing.name = name.trim();
    existing.phone = phone.trim();
    existing.address = address.trim();
    existing.username = username.trim();
    existing.password = password.trim();
    existing.updatedAt = Date.now();
    editingCustomerId = null;
    $("#customerForm").reset();
    $("#customerPhone").value = "549";
    $("#customerForm button[type='submit']").textContent = "Guardar cliente";
    saveState();
    render();
    return existing;
  }

  const customer = {
    id: uid("cli"),
    name: name.trim(),
    phone: phone.trim(),
    address: address.trim(),
    username: username.trim(),
    password: password.trim(),
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  state.customers.push(customer);
  saveState();
  render();
  return customer;
}

function loadCustomerForEdit(customerId) {
  const customer = customerById(customerId);
  if (!customer) return;
  editingCustomerId = customer.id;
  switchView("clientes");
  $("#customerName").value = customer.name;
  $("#customerPhone").value = customer.phone || "549";
  $("#customerAddress").value = customer.address || "";
  if ($("#customerUsername")) $("#customerUsername").value = customer.username || "";
  if ($("#customerPassword")) $("#customerPassword").value = "";
  $("#customerForm button[type='submit']").textContent = "Guardar cambios";
}

function deleteCustomer(customerId) {
  const customer = customerById(customerId);
  if (!customer) return;

  const hasReceipts = state.receipts.some((receipt) => receipt.customerId === customerId);
  const hasLedger = state.ledger.some((entry) => entry.customerId === customerId);
  if (hasReceipts || hasLedger) {
    alert("No se puede borrar este cliente porque tiene comprobantes o movimientos de cuenta corriente.");
    return;
  }

  if (!confirm(`¿Borrar el cliente ${customer.name}?`)) return;
  state.customers = state.customers.filter((item) => item.id !== customerId);
  markDeleted("customers", customerId);
  if (editingCustomerId === customerId) {
    editingCustomerId = null;
    $("#customerForm").reset();
    $("#customerPhone").value = "549";
    $("#customerForm button[type='submit']").textContent = "Guardar cliente";
  }
  saveState();
  render();
}

function saveReceipt() {
  const customerId = $("#saleCustomer").value;
  const items = getSaleItems();
  const customer = customerById(customerId);

  if (!customer) {
    alert("Selecciona o agrega un cliente.");
    return;
  }

  if (!items.length) {
    alert("Agrega al menos un articulo con cantidad.");
    return;
  }

  const existingReceipt = editingReceiptId ? state.receipts.find((item) => item.id === editingReceiptId) : null;
  const receipt = {
    id: existingReceipt?.id || uid("rem"),
    number: existingReceipt?.number || receiptNumber(),
    customerId,
    date: $("#saleDate").value || today(),
    condition: $("#saleCondition").value,
    notes: $("#saleNotes").value.trim(),
    items,
    total: saleTotal(items),
    createdAt: existingReceipt?.createdAt || Date.now(),
    updatedAt: Date.now()
  };

  if (existingReceipt) {
    state.receipts = state.receipts.map((item) => item.id === existingReceipt.id ? receipt : item);
    const removedLedgerIds = state.ledger
      .filter((entry) =>
        entry.receiptId === existingReceipt.id ||
        entry.note === `Comprobante ${existingReceipt.number}`
      )
      .map((entry) => entry.id);
    state.ledger = state.ledger.filter((entry) =>
      entry.receiptId !== existingReceipt.id &&
      entry.note !== `Comprobante ${existingReceipt.number}`
    );
    removedLedgerIds.forEach((id) => markDeleted("ledger", id));
  } else {
    state.receipts.push(receipt);
  }

  if (receipt.condition === "cuenta") {
    state.ledger.push({
      id: uid("mov"),
      customerId,
      type: "sale",
      amount: receipt.total,
      date: receipt.date,
      note: `Comprobante ${receipt.number}`,
      receiptId: receipt.id,
      createdAt: Date.now()
    });
  }
  if (!existingReceipt) state.settings.nextNumber += 1;
  editingReceiptId = null;
  $("#saveSale").textContent = "Guardar y generar comprobante";
  saveState();
  resetSaleForm();
  openReceipt(receipt.id);
  render();
}

function resetSaleForm() {
  $("#saleNotes").value = "";
  $("#saleCondition").value = "cuenta";
  $("#saleLines").innerHTML = "";
  updateSaleTotal();
}

function loadReceiptForEdit(receiptId) {
  const receipt = state.receipts.find((item) => item.id === receiptId);
  if (!receipt) return;

  editingReceiptId = receipt.id;
  $("#receiptModal").classList.add("hidden");
  switchView("venta");
  $("#saleCustomer").value = receipt.customerId;
  $("#saleDate").value = receipt.date;
  $("#saleCondition").value = receipt.condition;
  $("#saleNotes").value = receipt.notes || "";
  $("#saleLines").innerHTML = "";
  receipt.items.forEach((item) => addSaleLine(item));
  $("#saveSale").textContent = `Guardar cambios comprobante ${receipt.number}`;
  updateSaleTotal();
}

function deleteReceipt(receiptId) {
  const receipt = state.receipts.find((item) => item.id === receiptId);
  if (!receipt) return;
  if (!confirm(`¿Borrar el comprobante ${receipt.number}?`)) return;

  const removedLedgerIds = state.ledger
    .filter((entry) => entry.receiptId === receiptId)
    .map((entry) => entry.id);
  state.receipts = state.receipts.filter((item) => item.id !== receiptId);
  state.ledger = state.ledger.filter((entry) => entry.receiptId !== receiptId);
  markDeleted("receipts", receiptId);
  removedLedgerIds.forEach((id) => markDeleted("ledger", id));
  if (editingReceiptId === receiptId) {
    editingReceiptId = null;
    $("#saveSale").textContent = "Guardar y generar comprobante";
    resetSaleForm();
  }
  currentReceipt = null;
  $("#receiptModal").classList.add("hidden");
  saveState();
  render();
}

function receiptText(receipt) {
  const customer = customerById(receipt.customerId);
  const lines = receipt.items
    .map((item) => `- ${item.qty} x ${item.name}: ${money(item.qty * item.price)}`)
    .join("\n");
  const balanceLine = receipt.condition === "cuenta" ? `\nSaldo actual: ${money(getBalance(receipt.customerId))}` : "";
  return `${state.settings.bizName}\nComprobante ${receipt.number} - ${receipt.date}\nCliente: ${customer?.name || ""}\n\n${lines}\n\nTotal: ${money(receipt.total)}\nCondicion: ${receipt.condition === "cuenta" ? "Cuenta corriente" : "Contado"}${balanceLine}\n${receipt.notes ? `\nObs: ${receipt.notes}` : ""}\n\n${state.settings.bizFooter || ""}`;
}

function pdfEscape(value) {
  return String(value || "")
    .replace(/ñ/g, "n")
    .replace(/Ñ/g, "N")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function splitText(text, maxLength = 78) {
  const words = String(text || "").split(/\s+/);
  const lines = [];
  let line = "";
  words.forEach((word) => {
    if ((line + " " + word).trim().length > maxLength) {
      if (line) lines.push(line);
      line = word;
    } else {
      line = `${line} ${word}`.trim();
    }
  });
  if (line) lines.push(line);
  return lines;
}

function centeredPdfX(value, size = 9) {
  const clean = String(value || "")
    .replace(/ñ/g, "n")
    .replace(/Ñ/g, "N")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E]/g, "");
  const approxWidth = clean.length * size * 0.5;
  return Math.max(40, (595 - approxWidth) / 2);
}

function buildReceiptPdf(receipt) {
  const customer = customerById(receipt.customerId);
  const streamLines = [];
  const text = (value, x, y, size = 10, color = "0 0 0") => {
    streamLines.push(`BT ${color} rg /F1 ${size} Tf 1 0 0 1 ${x} ${y} Tm (${pdfEscape(value)}) Tj ET`);
  };
  const line = (x1, y1, x2, y2, width = 1) => {
    streamLines.push(`${width} w ${x1} ${y1} m ${x2} ${y2} l S`);
  };
  const strokeRect = (x, y, width, height) => {
    streamLines.push(`${x} ${y} ${width} ${height} re S`);
  };
  const fillRect = (x, y, width, height, color = "0.06 0.46 0.43") => {
    streamLines.push(`${color} rg ${x} ${y} ${width} ${height} re f 0 0 0 rg`);
  };

  const businessLines = String(state.settings.bizName || "").split(/\s+-\s+/).filter(Boolean);
  text(businessLines[0] || state.settings.bizName, 40, 790, 18);
  if (businessLines[1]) text(businessLines.slice(1).join(" - "), 40, 770, 14);
  const businessInfoY = businessLines[1] ? 752 : 770;
  if (state.settings.bizAddress) text(state.settings.bizAddress, 40, businessInfoY, 10);
  if (state.settings.bizPhone) text(state.settings.bizPhone, 40, businessInfoY - 15, 10);
  fillRect(410, 758, 130, 42);
  text("COMPROBANTE", 430, 782, 12, "1 1 1");
  text(`Nro ${receipt.number}`, 450, 764, 10, "1 1 1");
  text(`Fecha ${receipt.date}`, 435, 748, 10);
  line(40, 735, 555, 735, 2);

  fillRect(40, 675, 515, 44, "0.97 0.98 0.99");
  strokeRect(40, 675, 515, 44);
  text("CLIENTE", 52, 704, 10);
  text(customer?.name || "", 52, 688, 12);
  if (customer?.address) text(`Direccion: ${customer.address}`, 260, 704, 9);
  if (customer?.phone) text(`Telefono: ${customer.phone}`, 260, 688, 9);

  let y = 638;
  fillRect(40, y, 515, 24, "0.09 0.13 0.16");
  text("Detalle", 50, y + 8, 10, "1 1 1");
  text("Cant.", 355, y + 8, 10, "1 1 1");
  text("Precio", 415, y + 8, 10, "1 1 1");
  text("Subtotal", 488, y + 8, 10, "1 1 1");
  y -= 22;

  receipt.items.forEach((item, index) => {
    if (y < 145) return;
    if (index % 2 === 1) fillRect(40, y - 4, 515, 20, "0.97 0.98 0.99");
    splitText(item.name, 48).forEach((descriptionLine, lineIndex) => {
      if (y < 145) return;
      text(descriptionLine, 50, y, 9);
      if (lineIndex === 0) {
        text(String(item.qty), 365, y, 9);
        text(money(item.price), 410, y, 9);
        text(money(item.qty * item.price), 490, y, 9);
      }
      y -= 14;
    });
    y -= 6;
  });

  fillRect(365, 95, 190, 34);
  text("TOTAL", 382, 107, 12, "1 1 1");
  text(money(receipt.total), 455, 107, 12, "1 1 1");
  text(`Condicion: ${receipt.condition === "cuenta" ? "Cuenta corriente" : "Contado"}`, 40, 112, 10);
  if (receipt.condition === "cuenta") text(`Saldo actual: ${money(getBalance(receipt.customerId))}`, 40, 96, 10);
  if (receipt.notes) {
    splitText(`Obs: ${receipt.notes}`, 80).slice(0, 2).forEach((noteLine, index) => text(noteLine, 40, 78 - index * 13, 9));
  }
  line(40, 55, 555, 55, 0.6);
  text(state.settings.bizFooter || "", centeredPdfX(state.settings.bizFooter || "", 9), 38, 9);

  const stream = streamLines.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });

  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;

  return new Blob([pdf], { type: "application/pdf" });
}

function downloadReceiptPdf(receipt) {
  const blob = buildReceiptPdf(receipt);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `comprobante-${receipt.number}.pdf`;
  link.click();
  URL.revokeObjectURL(url);
}

async function shareReceiptPdf(receipt) {
  const blob = buildReceiptPdf(receipt);
  const file = new File([blob], `comprobante-${receipt.number}.pdf`, { type: "application/pdf" });
  const customer = customerById(receipt.customerId);
  const shareData = {
    title: `Comprobante ${receipt.number}`,
    text: `Comprobante ${receipt.number} - ${customer?.name || ""}`,
    files: [file]
  };

  if (navigator.canShare?.(shareData) && navigator.share) {
    await navigator.share(shareData);
    return;
  }

  downloadReceiptPdf(receipt);
  alert("Tu navegador no permite adjuntar el PDF automaticamente. Se descargo el comprobante: envialo por WhatsApp como documento.");
}

function buildAccountPdf(customerId) {
  const customer = customerById(customerId);
  if (!customer) return null;

  const entries = state.ledger
    .filter((entry) => entry.customerId === customerId)
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);

  const streamLines = [];
  const text = (value, x, y, size = 10, color = "0 0 0") => {
    streamLines.push(`BT ${color} rg /F1 ${size} Tf 1 0 0 1 ${x} ${y} Tm (${pdfEscape(value)}) Tj ET`);
  };
  const line = (x1, y1, x2, y2, width = 1) => {
    streamLines.push(`${width} w ${x1} ${y1} m ${x2} ${y2} l S`);
  };
  const strokeRect = (x, y, width, height) => {
    streamLines.push(`${x} ${y} ${width} ${height} re S`);
  };
  const fillRect = (x, y, width, height, color = "0.06 0.46 0.43") => {
    streamLines.push(`${color} rg ${x} ${y} ${width} ${height} re f 0 0 0 rg`);
  };

  text(state.settings.bizName, 40, 795, 18);
  if (state.settings.bizAddress) text(state.settings.bizAddress, 40, 775, 10);
  if (state.settings.bizPhone) text(state.settings.bizPhone, 40, 760, 10);
  fillRect(380, 758, 175, 42);
  text("CUENTA CORRIENTE", 405, 782, 12, "1 1 1");
  text(`Fecha ${today()}`, 425, 764, 10, "1 1 1");
  line(40, 735, 555, 735, 2);

  fillRect(40, 675, 515, 44, "0.97 0.98 0.99");
  strokeRect(40, 675, 515, 44);
  text("CLIENTE", 52, 704, 10);
  text(customer.name || "", 52, 688, 12);
  if (customer.address) text(`Direccion: ${customer.address}`, 260, 704, 9);
  if (customer.phone) text(`Telefono: ${customer.phone}`, 260, 688, 9);

  let y = 638;
  fillRect(40, y, 515, 24, "0.09 0.13 0.16");
  text("Fecha", 50, y + 8, 10, "1 1 1");
  text("Detalle", 120, y + 8, 10, "1 1 1");
  text("Venta", 355, y + 8, 10, "1 1 1");
  text("Pago", 430, y + 8, 10, "1 1 1");
  text("Saldo", 505, y + 8, 10, "1 1 1");
  y -= 24;

  let runningBalance = 0;
  entries.forEach((entry, index) => {
    if (y < 112) return;
    runningBalance += entry.amount;
    if (index % 2 === 1) fillRect(40, y - 5, 515, 20, "0.97 0.98 0.99");
    text(entry.date, 50, y, 9);
    splitText(entry.note || (entry.type === "sale" ? "Venta" : "Pago"), 36).slice(0, 1)
      .forEach((noteLine) => text(noteLine, 120, y, 9));
    text(entry.amount > 0 ? money(entry.amount) : "-", 340, y, 9);
    text(entry.amount < 0 ? money(Math.abs(entry.amount)) : "-", 420, y, 9);
    text(money(runningBalance), 490, y, 9);
    y -= 20;
  });

  fillRect(365, 60, 190, 34);
  text("SALDO FINAL", 382, 72, 12, "1 1 1");
  text(money(getBalance(customerId)), 465, 72, 12, "1 1 1");
  line(40, 45, 555, 45, 0.6);
  text(state.settings.bizFooter || "", centeredPdfX(state.settings.bizFooter || "", 9), 28, 9);

  const stream = streamLines.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });

  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;

  return new Blob([pdf], { type: "application/pdf" });
}

function downloadAccountPdf(customerId) {
  const customer = customerById(customerId);
  const blob = buildAccountPdf(customerId);
  if (!customer || !blob) return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `cuenta-${customer.name || "cliente"}.pdf`;
  link.click();
  URL.revokeObjectURL(url);
}

async function shareAccountPdf(customerId) {
  const customer = customerById(customerId);
  const blob = buildAccountPdf(customerId);
  if (!customer || !blob) {
    alert("Selecciona un cliente para enviar su cuenta corriente.");
    return;
  }

  const file = new File([blob], `cuenta-${customer.name || "cliente"}.pdf`, { type: "application/pdf" });
  const shareData = {
    title: `Cuenta corriente - ${customer.name}`,
    text: `Estado de cuenta corriente - ${customer.name}`,
    files: [file]
  };

  if (navigator.canShare?.(shareData) && navigator.share) {
    await navigator.share(shareData);
    return;
  }

  downloadAccountPdf(customerId);
  alert("Tu navegador no permite adjuntar el PDF automaticamente. Se descargo la cuenta corriente: enviala por WhatsApp como documento.");
}

function openWhatsappText(receipt) {
  const customer = customerById(receipt.customerId);
  const phone = (customer?.phone || "").replace(/\D/g, "");
  const text = encodeURIComponent(receiptText(receipt));
  const url = phone ? `https://wa.me/${phone}?text=${text}` : `https://wa.me/?text=${text}`;
  window.open(url, "_blank");
}

function openReceipt(receiptId) {
  const receipt = state.receipts.find((item) => item.id === receiptId);
  if (!receipt) return;

  currentReceipt = receipt;
  const customer = customerById(receipt.customerId);
  $("#receiptPreview").innerHTML = `
    <div class="receipt-header">
      <div class="receipt-business">
        <h2 class="receipt-business-name">${businessNameHtml()}</h2>
        <p>${escapeHtml(state.settings.bizAddress || "")}</p>
        <p>${escapeHtml(state.settings.bizPhone || "")}</p>
      </div>
      <div class="receipt-meta">
        <h3>Comprobante</h3>
        <p>Nro ${receipt.number}</p>
        <p>${receipt.date}</p>
      </div>
    </div>
    <section class="receipt-client">
      <h3>Cliente</h3>
      <p>${escapeHtml(customer?.name || "")}</p>
      <p>${escapeHtml(customer?.address || "")}</p>
      <p>${escapeHtml(customer?.phone || "")}</p>
    </section>
    <table class="receipt-table">
      <thead>
        <tr>
          <th>Detalle</th>
          <th>Cant.</th>
          <th>Precio</th>
          <th>Subtotal</th>
        </tr>
      </thead>
      <tbody>
        ${receipt.items
          .map((item) => `
            <tr>
              <td>${escapeHtml(item.name)}</td>
              <td>${item.qty}</td>
              <td>${money(item.price)}</td>
              <td>${money(item.qty * item.price)}</td>
            </tr>
          `)
          .join("")}
      </tbody>
    </table>
    <div class="receipt-total"><span>Total</span><span>${money(receipt.total)}</span></div>
    <div class="receipt-summary">
      <p><strong>Condicion:</strong> ${receipt.condition === "cuenta" ? "Cuenta corriente" : "Contado"}</p>
      ${receipt.condition === "cuenta" ? `<p><strong>Saldo actual:</strong> ${money(getBalance(receipt.customerId))}</p>` : ""}
      ${receipt.notes ? `<p><strong>Observaciones:</strong> ${escapeHtml(receipt.notes)}</p>` : ""}
    </div>
    <p class="receipt-footer">${escapeHtml(state.settings.bizFooter || "")}</p>
  `;
  $("#receiptModal").classList.remove("hidden");
}

function readUint16(view, offset) {
  return view.getUint16(offset, true);
}

function readUint32(view, offset) {
  return view.getUint32(offset, true);
}

function decodeBytes(bytes) {
  return new TextDecoder("utf-8").decode(bytes);
}

async function inflateRaw(bytes) {
  if (!("DecompressionStream" in window)) {
    throw new Error("El navegador no puede descomprimir archivos Excel.");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function unzipXlsx(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let endOffset = -1;

  for (let index = bytes.length - 22; index >= 0; index -= 1) {
    if (readUint32(view, index) === 0x06054b50) {
      endOffset = index;
      break;
    }
  }

  if (endOffset < 0) throw new Error("No se pudo leer el archivo Excel.");

  const entriesCount = readUint16(view, endOffset + 10);
  const centralOffset = readUint32(view, endOffset + 16);
  const files = {};
  let offset = centralOffset;

  for (let entry = 0; entry < entriesCount; entry += 1) {
    if (readUint32(view, offset) !== 0x02014b50) break;
    const method = readUint16(view, offset + 10);
    const compressedSize = readUint32(view, offset + 20);
    const fileNameLength = readUint16(view, offset + 28);
    const extraLength = readUint16(view, offset + 30);
    const commentLength = readUint16(view, offset + 32);
    const localOffset = readUint32(view, offset + 42);
    const name = decodeBytes(bytes.slice(offset + 46, offset + 46 + fileNameLength));

    const localNameLength = readUint16(view, localOffset + 26);
    const localExtraLength = readUint16(view, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.slice(dataStart, dataStart + compressedSize);

    if (method === 0) files[name] = decodeBytes(compressed);
    if (method === 8) files[name] = decodeBytes(await inflateRaw(compressed));

    offset += 46 + fileNameLength + extraLength + commentLength;
  }

  return files;
}

function cellColumnIndex(reference) {
  const letters = reference.replace(/[0-9]/g, "");
  return letters.split("").reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  return Array.from(doc.querySelectorAll("si")).map((item) =>
    Array.from(item.querySelectorAll("t")).map((node) => node.textContent || "").join("")
  );
}

function parseSheetRows(xml, sharedStrings) {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  return Array.from(doc.querySelectorAll("sheetData row")).map((rowNode) => {
    const row = [];
    Array.from(rowNode.querySelectorAll("c")).forEach((cell) => {
      const index = cellColumnIndex(cell.getAttribute("r") || "A1");
      const type = cell.getAttribute("t");
      const valueNode = cell.querySelector("v");
      let value = "";

      if (type === "s") value = sharedStrings[Number(valueNode?.textContent || 0)] || "";
      else if (type === "inlineStr") value = cell.querySelector("is t")?.textContent || "";
      else value = valueNode?.textContent || "";

      row[index] = value;
    });
    return row.map((value) => String(value || "").trim());
  }).filter((row) => row.some(Boolean));
}

async function readExcelRows(file) {
  const extension = file.name.toLowerCase().split(".").pop();
  if (extension === "xls") {
    throw new Error("El formato .xls antiguo no se puede leer en esta app local. Abrilo en Excel y guardalo como .xlsx.");
  }

  const files = await unzipXlsx(await file.arrayBuffer());
  const sheetName = Object.keys(files).find((name) => name.startsWith("xl/worksheets/sheet"));
  if (!sheetName) throw new Error("No se encontro una hoja dentro del Excel.");
  return parseSheetRows(files[sheetName], parseSharedStrings(files["xl/sharedStrings.xml"]));
}

function renderProductImportPreview() {
  const preview = $("#productImportPreview");
  if (!preview) return;

  if (!pendingProductImport) {
    preview.classList.add("hidden");
    $("#productImportSummary").textContent = "";
    $("#productImportStats").textContent = "";
    $("#productImportSample").innerHTML = "";
    $("#productImportWarnings").textContent = "";
    return;
  }

  const imported = pendingProductImport.products;
  const issues = pendingProductImport.issues;
  const existingCodes = new Set(state.products.map((product) => normalizeCode(product.code)));
  const updatedCount = imported.filter((product) => existingCodes.has(normalizeCode(product.code))).length;
  const newCount = imported.length - updatedCount;
  const sample = imported.slice(0, 8);
  const issueSample = issues.slice(0, 8);

  const existingByDesc = new Map(state.products.map((p) => [normalizeDesc(p.description), p]));
  const nameConflicts = imported.filter((p) => {
    const existing = existingByDesc.get(normalizeDesc(p.description));
    return existing && normalizeCode(existing.code) !== normalizeCode(p.code);
  });

  $("#productImportSummary").textContent = `${imported.length} validos`;
  const conflictNote = nameConflicts.length ? `, ${nameConflicts.length} con nombre duplicado` : "";
  $("#productImportStats").textContent = `${newCount} nuevos, ${updatedCount} actualizan existentes${conflictNote}, ${issues.length} con observaciones.`;
  $("#productImportSample").innerHTML = sample.length
    ? sample.map((product) => `
        <div class="import-row">
          <span>${escapeHtml(product.code)}</span>
          <span>${escapeHtml(product.description)}</span>
          <strong>${money(product.price)}</strong>
        </div>
      `).join("")
    : `<p class="muted">No hay productos validos para importar.</p>`;

  const conflictHtml = nameConflicts.length
    ? `<strong style="color:var(--danger)">Nombres duplicados (distinto codigo)</strong>
       ${nameConflicts.slice(0, 5).map((p) => {
         const existing = existingByDesc.get(normalizeDesc(p.description));
         return `<span>⚠ "${escapeHtml(p.description)}" — en el Excel: ${escapeHtml(p.code)}, ya existe como: ${escapeHtml(existing.code)}</span>`;
       }).join("")}
       ${nameConflicts.length > 5 ? `<span>Y ${nameConflicts.length - 5} conflictos mas.</span>` : ""}`
    : "";
  const issueHtml = issueSample.length
    ? `<strong>Observaciones</strong>
       ${issueSample.map((item) => `
         <span>Fila ${item.rowNumber}: ${escapeHtml(item.code || "sin codigo")} - ${escapeHtml(item.description || "sin producto")} (${escapeHtml(item.problem)})</span>
       `).join("")}
       ${issues.length > issueSample.length ? `<span>Y ${issues.length - issueSample.length} observaciones mas.</span>` : ""}`
    : "No se detectaron filas con observaciones.";

  $("#productImportWarnings").innerHTML = [conflictHtml, issueHtml].filter(Boolean).join("<br>");
  preview.classList.remove("hidden");
}

function prepareProductImport(rows) {
  const parsed = parseProductsFromRows(rows);
  if (parsed.error) {
    pendingProductImport = null;
    renderProductImportPreview();
    alert(parsed.error);
    return;
  }

  pendingProductImport = parsed;
  renderProductImportPreview();
}

function confirmProductImport() {
  if (!pendingProductImport) return;
  const imported = pendingProductImport.products;
  if (!imported.length) {
    alert("No hay productos validos para importar.");
    return;
  }

  const existingByDesc = new Map(state.products.map((p) => [normalizeDesc(p.description), p]));
  const nameConflicts = imported.filter((p) => {
    const existing = existingByDesc.get(normalizeDesc(p.description));
    return existing && normalizeCode(existing.code) !== normalizeCode(p.code);
  });

  if (nameConflicts.length > 0) {
    const lines = nameConflicts.slice(0, 5).map((p) => {
      const existing = existingByDesc.get(normalizeDesc(p.description));
      return `• "${p.description}"\n  Excel: ${p.code} | Existente: ${existing.code}`;
    });
    const more = nameConflicts.length > 5 ? `\n...y ${nameConflicts.length - 5} mas.` : "";
    const msg = `Hay ${nameConflicts.length} producto(s) con un nombre que ya existe con otro codigo:\n\n${lines.join("\n\n")}${more}\n\n¿Importar igual y mantener ambos registros?`;
    if (!confirm(msg)) return;
  }

  const byCode = new Map(state.products.map((product) => [normalizeCode(product.code), product]));
  imported.forEach((product) => {
    const code = normalizeCode(product.code);
    const existing = byCode.get(code);
    const category = product.category || existing?.category || "";
    const longDescription = product.longDescription || existing?.longDescription || "";
    const active = product.active !== undefined
      ? product.active
      : (existing?.active !== undefined ? existing.active : true);
    byCode.set(code, {
      ...existing,
      ...product,
      category,
      longDescription,
      active,
      photoUrl: existing?.photoUrl || null,
      updatedAt: Date.now()
    });
    unmarkDeleted("products", code);
  });
  state.products = Array.from(byCode.values());
  sanitizeCartAgainstProducts(state.products);
  const importedCount = imported.length;
  const issueCount = pendingProductImport.issues.length;
  pendingProductImport = null;
  saveState();
  render();
  renderProductImportPreview();
  alert(`Productos importados: ${importedCount}${issueCount ? `. Filas con observaciones: ${issueCount}` : ""}`);
}

function cancelProductImport() {
  pendingProductImport = null;
  renderProductImportPreview();
}

const MAX_PRODUCT_PHOTO_BYTES = 5 * 1024 * 1024;

let bulkPhotos = [];
let bulkPhotosUploading = false;

function clearBulkPhotos() {
  bulkPhotos.forEach((row) => URL.revokeObjectURL(row.preview));
  bulkPhotos = [];
  renderBulkPhotos();
}

function bulkPhotoIssue(row) {
  if (row.error) return row.error;
  if (!row.code) return "Elegí un producto";
  const product = state.products.find((p) => normalizeCode(p.code) === row.code);
  if (!product) return "El producto ya no existe";
  if (bulkPhotos.some((other) => other !== row && other.code === row.code)) return "Hay más de una foto para este producto";
  if (product.photoUrl && !$("#bulkPhotoReplace").checked) return "Ya tiene foto (habilitá reemplazar para continuar)";
  return "";
}

function renderBulkPhotos() {
  $("#bulkPhotoReview").classList.toggle("hidden", !bulkPhotos.length);
  const options = [...state.products].sort((a, b) => a.description.localeCompare(b.description)).map((p) =>
    `<option value="${escapeHtml(normalizeCode(p.code))}">${escapeHtml(p.code)} · ${escapeHtml(p.description)}</option>`).join("");
  $("#bulkPhotoRows").innerHTML = bulkPhotos.map((row, index) => {
    const issue = row.done ? "Foto subida" : (row.failure || bulkPhotoIssue(row) || "Lista para subir");
    return `<div class="bulk-photo-row"><img src="${escapeHtml(row.preview)}" alt="" /><div><strong>${escapeHtml(row.file.name)}</strong><label>Producto<select data-bulk-photo="${index}" ${bulkPhotosUploading || row.done ? "disabled" : ""}><option value="">Seleccionar producto</option>${options}</select></label><span>${escapeHtml(issue)}</span></div></div>`;
  }).join("");
  bulkPhotos.forEach((row, index) => { $(`[data-bulk-photo="${index}"]`).value = row.code; });
  const ready = bulkPhotos.filter((row) => !row.done && !bulkPhotoIssue(row)).length;
  const done = bulkPhotos.filter((row) => row.done).length;
  $("#bulkPhotoSummary").textContent = `${bulkPhotos.length} fotos · ${ready} pendientes listas · ${done} subidas`;
  $("#bulkPhotoUpload").disabled = bulkPhotosUploading || !ready;
  $("#bulkPhotoClear").disabled = bulkPhotosUploading;
  $("#bulkProductPhotos").disabled = bulkPhotosUploading;
  $("#bulkPhotoReplace").disabled = bulkPhotosUploading;
}

function selectBulkPhotos(files) {
  clearBulkPhotos();
  bulkPhotos = Array.from(files).map((file) => {
    const name = file.name.replace(/\.[^.]+$/, "");
    const byCode = state.products.filter((p) => normalizeCode(p.code) === normalizeCode(name));
    const matches = byCode.length ? byCode : state.products.filter((p) => normalizeDesc(p.description) === normalizeDesc(name));
    const valid = /\.(jpe?g|png|webp|gif|avif)$/i.test(file.name) && (!file.type || /^image\/(jpeg|png|webp|gif|avif)$/.test(file.type));
    return { file, preview: URL.createObjectURL(file), code: matches.length === 1 ? normalizeCode(matches[0].code) : "", error: !valid ? "Formato no admitido" : file.size > MAX_PRODUCT_PHOTO_BYTES ? "Supera los 5 MB" : file.size === 0 ? "Archivo vacío" : "", done: false, failure: "" };
  });
  $("#bulkPhotoProgress").value = 0;
  renderBulkPhotos();
}

async function uploadBulkPhotos() {
  if (bulkPhotosUploading || !isOwner(session)) return;
  if (!supabase) { alert("No se pudo conectar con el almacenamiento de fotos."); return; }
  const pending = bulkPhotos.filter((row) => !row.done && !bulkPhotoIssue(row));
  bulkPhotosUploading = true;
  const progress = $("#bulkPhotoProgress");
  progress.max = pending.length || 1;
  progress.value = 0;
  renderBulkPhotos();
  try {
    for (const row of pending) {
      row.failure = "";
      if (!bulkPhotoIssue(row)) {
        const url = await uploadProductPhoto(row.code, row.file, true);
        const product = state.products.find((p) => normalizeCode(p.code) === row.code);
        if (url && product) {
          product.photoUrl = url;
          product.updatedAt = Date.now();
          row.done = true;
          saveState();
        } else { row.failure = "No se pudo subir. Podés reintentar."; }
      }
      progress.value += 1;
      renderBulkPhotos();
    }
  } finally {
    bulkPhotosUploading = false;
    renderBulkPhotos();
    render();
  }
}

async function uploadProductPhoto(code, file, quiet = false) {
  if (!supabase) {
    alert("No se pudo conectar con el almacenamiento de fotos.");
    return null;
  }
  if (file.size > MAX_PRODUCT_PHOTO_BYTES) {
    alert("La foto no puede pesar más de 5 MB.");
    return null;
  }
  try {
    const optimized = await optimizeProductPhoto(file);
    const path = productPhotoPath(code, optimized.name);
    const { error } = await supabase.storage
      .from(PRODUCT_PHOTOS_BUCKET)
      .upload(path, optimized, { upsert: false, contentType: "image/webp" });
    if (error) {
      console.warn("No se pudo subir la foto.", error);
      if (!quiet) alert("No se pudo subir la foto. Probá de nuevo.");
      return null;
    }
    const { data } = supabase.storage.from(PRODUCT_PHOTOS_BUCKET).getPublicUrl(path);
    return data?.publicUrl ? `${data.publicUrl}?v=${Date.now()}` : null;
  } catch (error) {
    console.warn("No se pudo subir la foto.", error);
    if (!quiet) alert("No se pudo subir la foto. Probá de nuevo.");
    return null;
  }
}

let photoLibraryItems = [];
let photoLibraryLoading = false;
let photoLibraryError = "";

function renderPhotoLibrary() {
  const term = normalizeDesc($("#photoLibrarySearch").value);
  const items = photoLibraryItems.filter((item) => normalizeDesc(item.label).includes(term));
  $("#photoLibraryStatus").textContent = photoLibraryLoading ? "Cargando fotos..." : photoLibraryError || `${items.length} fotos disponibles`;
  $("#refreshPhotoLibrary").disabled = photoLibraryLoading;
  $("#photoLibraryGrid").innerHTML = items.map((item) =>
    `<button type="button" class="photo-library-item" data-library-photo="${escapeHtml(item.path)}"><img loading="lazy" src="${escapeHtml(item.url)}" alt="${escapeHtml(item.label)}" /><span>${escapeHtml(item.label)}</span></button>`
  ).join("");
}

async function loadPhotoLibrary() {
  if (!isOwner(session) || photoLibraryLoading) return;
  photoLibraryLoading = true;
  photoLibraryError = "";
  photoLibraryItems = [];
  renderPhotoLibrary();
  try {
    if (!supabase) throw new Error("Sin almacenamiento");
    const files = [];
    for (let offset = 0; ; offset += 100) {
      const { data, error } = await supabase.storage.from(PRODUCT_PHOTOS_BUCKET)
        .list("", { limit: 100, offset, sortBy: { column: "name", order: "asc" } });
      if (error) throw error;
      files.push(...(data || []));
      if (!data || data.length < 100) break;
    }
    photoLibraryItems = files.filter((file) => file.id && /\.(webp|jpe?g|png|gif|avif)$/i.test(file.name)).map((file) => {
      const { data } = supabase.storage.from(PRODUCT_PHOTOS_BUCKET).getPublicUrl(file.name);
      const url = `${data.publicUrl}?v=${encodeURIComponent(file.updated_at || "1")}`;
      const assigned = state.products.filter((product) => product.photoUrl?.split("?")[0] === data.publicUrl)
        .map((product) => `${product.code} ${product.description}`);
      const name = file.name.replace(/^[0-9a-f-]{36}_/i, "");
      return { path: file.name, url, label: [name, ...assigned].join(" - ") };
    });
  } catch (error) {
    console.warn("No se pudo cargar la biblioteca de fotos.", error);
    photoLibraryError = "No se pudieron cargar las fotos. Intentá actualizar nuevamente.";
  } finally {
    photoLibraryLoading = false;
    renderPhotoLibrary();
  }
}

function assignProductPhoto(url) {
  if (!isOwner(session)) return;
  if (!editingProductCode) {
    pendingNewProductPhotoUrl = url;
  } else {
    const product = state.products.find((p) => normalizeCode(p.code) === normalizeCode(editingProductCode));
    if (!product) return;
    product.photoUrl = url;
    product.updatedAt = Date.now();
    saveState();
    render();
  }
  renderProductPhotoPreview(url);
}

function renderProductPhotoPreview(url) {
  const preview = $("#productPhotoPreview");
  if (!preview) return;
  if (url) {
    preview.src = url;
    preview.classList.remove("hidden");
  } else {
    preview.src = "";
    preview.classList.add("hidden");
  }
}

function openNewProductForm() {
  $("#photoLibrary").classList.add("hidden");
  editingProductCode = null;
  pendingNewProductPhotoUrl = null;
  $("#productEditForm").reset();
  if ($("#editProductActive")) $("#editProductActive").checked = true;
  renderProductPhotoPreview(null);
  $("#productEditPanel h2").textContent = "Nuevo producto";
  $("#productEditForm button[type='submit']").textContent = "Crear producto";
  $("#productEditPanel").classList.remove("hidden");
  $("#productEditPanel").scrollIntoView({ behavior: "smooth", block: "start" });
}

function loadProductForEdit(code) {
  $("#photoLibrary").classList.add("hidden");
  const product = state.products.find((p) => normalizeCode(p.code) === normalizeCode(code));
  if (!product) return;
  editingProductCode = product.code;
  $("#productEditPanel h2").textContent = "Editar producto";
  $("#productEditForm button[type='submit']").textContent = "Guardar cambios";
  $("#editProductCode").value = product.code;
  $("#editProductDescription").value = product.description;
  $("#editProductPrice").value = product.price;
  if ($("#editProductActive")) {
    $("#editProductActive").checked = product.active !== false;
  }
  if ($("#editProductCategory")) {
    $("#editProductCategory").value = product.category || "";
    const datalist = $("#categoryOptions");
    if (datalist) {
      const categories = [...new Set(state.products.map((p) => p.category || "").filter(Boolean))].sort();
      datalist.innerHTML = categories.map((c) => `<option value="${escapeHtml(c)}">`).join("");
    }
  }
  $("#editProductLongDescription").value = product.longDescription || "";
  renderProductPhotoPreview(product.photoUrl || null);
  $("#productEditPanel").classList.remove("hidden");
  $("#productEditPanel").scrollIntoView({ behavior: "smooth", block: "start" });
}

function saveProductEdit(event) {
  event.preventDefault();
  const newCode = normalizeCode($("#editProductCode").value);
  const newDesc = $("#editProductDescription").value.trim();
  const newPrice = integerValue($("#editProductPrice").value);
  if (!newCode || !newDesc) {
    alert("El codigo y la descripcion son obligatorios.");
    return;
  }
  const newCategory = ($("#editProductCategory")?.value || "").trim();
  const newLongDescription = $("#editProductLongDescription").value.trim();
  const newActive = $("#editProductActive") ? $("#editProductActive").checked : true;

  if (!editingProductCode) {
    const existingIndex = state.products.findIndex((p) => normalizeCode(p.code) === newCode);
    if (existingIndex >= 0 && state.products[existingIndex].active !== false) {
      alert(`Ya existe un producto con el codigo ${newCode}.`);
      return;
    }
    const product = {
      code: newCode,
      description: newDesc,
      price: newPrice,
      category: newCategory,
      longDescription: newLongDescription,
      active: newActive,
      photoUrl: pendingNewProductPhotoUrl,
      updatedAt: Date.now()
    };
    if (existingIndex < 0) state.products.push(product);
    else state.products[existingIndex] = product;
    pendingNewProductPhotoUrl = null;
    unmarkDeleted("products", newCode);
    $("#productSearch").value = "";
    productStatusFilter = "all";
    $$(".product-filter-btn").forEach((button) => {
      button.classList.toggle("active", button.dataset.productFilter === "all");
    });
    sanitizeCartAgainstProducts(state.products);
    $("#productEditPanel").classList.add("hidden");
    saveState();
    render();
    return;
  }

  const idx = state.products.findIndex((p) => normalizeCode(p.code) === normalizeCode(editingProductCode));
  if (idx < 0) return;
  const codeChanged = newCode !== normalizeCode(editingProductCode);
  if (codeChanged && state.products.some((p, i) => i !== idx && normalizeCode(p.code) === newCode)) {
    alert(`Ya existe un producto con el codigo ${newCode}.`);
    return;
  }
  state.products[idx] = {
    ...state.products[idx],
    code: newCode,
    description: newDesc,
    price: newPrice,
    category: newCategory,
    longDescription: newLongDescription,
    active: newActive,
    updatedAt: Date.now()
  };
  if (codeChanged) {
    markDeleted("products", normalizeCode(editingProductCode));
    unmarkDeleted("products", newCode);
  }
  sanitizeCartAgainstProducts(state.products);
  editingProductCode = null;
  $("#productEditPanel").classList.add("hidden");
  saveState();
  render();
}

function toggleProductActive(code, forceStatus) {
  const product = state.products.find((p) => normalizeCode(p.code) === normalizeCode(code));
  if (!product) return;
  const nextActive = typeof forceStatus === "boolean" ? forceStatus : !(product.active !== false);
  product.active = nextActive;
  product.updatedAt = Date.now();
  sanitizeCartAgainstProducts(state.products);
  saveState();
  render();
}

function deleteProduct(code) {
  const product = state.products.find((p) => normalizeCode(p.code) === normalizeCode(code));
  if (!product) return;
  if (!confirm(`¿Borrar "${product.description}"?`)) return;
  state.products = state.products.filter((p) => normalizeCode(p.code) !== normalizeCode(code));
  markDeleted("products", normalizeCode(code));
  sanitizeCartAgainstProducts(state.products);
  if (editingProductCode && normalizeCode(editingProductCode) === normalizeCode(code)) {
    editingProductCode = null;
    $("#productEditPanel").classList.add("hidden");
  }
  saveState();
  render();
}

function findProductFromPickerValue(value) {
  const term = String(value || "").trim();
  if (!term) return null;

  const codeFromOption = normalizeCode(term.split(" - ")[0]);
  const exactCode = state.products.find((product) => normalizeCode(product.code) === codeFromOption);
  if (exactCode) return exactCode;

  const normalizedTerm = term.toLowerCase();
  return state.products.find((product) =>
    normalizeCode(product.code).toLowerCase() === normalizedTerm ||
    String(product.description || "").toLowerCase() === normalizedTerm ||
    `${product.code} ${product.description}`.toLowerCase().includes(normalizedTerm)
  ) || null;
}

function exportData() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `bicifer-respaldo-${today()}.json`;
  link.click();
  URL.revokeObjectURL(url);
}

function bindEvents() {
  on("#openPhotoLibrary", "click", () => {
    $("#photoLibrary").classList.remove("hidden");
    $("#photoLibrarySearch").value = "";
    loadPhotoLibrary();
  });
  on("#closePhotoLibrary", "click", () => $("#photoLibrary").classList.add("hidden"));
  on("#refreshPhotoLibrary", "click", loadPhotoLibrary);
  on("#photoLibrarySearch", "input", renderPhotoLibrary);
  on("#photoLibraryGrid", "click", (event) => {
    const button = event.target.closest("[data-library-photo]");
    const item = photoLibraryItems.find((photo) => photo.path === button?.dataset.libraryPhoto);
    if (!item) return;
    assignProductPhoto(item.url);
    $("#photoLibrary").classList.add("hidden");
  });
  on("#bulkProductPhotos", "change", (event) => {
    selectBulkPhotos(event.target.files);
    event.target.value = "";
  });
  on("#bulkPhotoRows", "change", (event) => {
    const index = event.target.dataset.bulkPhoto;
    if (index === undefined || bulkPhotosUploading) return;
    bulkPhotos[Number(index)].code = event.target.value;
    bulkPhotos[Number(index)].failure = "";
    renderBulkPhotos();
  });
  on("#bulkPhotoReplace", "change", renderBulkPhotos);
  on("#bulkPhotoClear", "click", clearBulkPhotos);
  on("#bulkPhotoUpload", "click", uploadBulkPhotos);
  $$(".tab").forEach((tab) => tab.addEventListener("click", () => switchView(tab.dataset.view)));
  if ($("#moduleMenuButton")) {
    $("#moduleMenuButton").addEventListener("click", () => {
      const list = $("#moduleMenuList");
      const isOpen = !list.classList.contains("hidden");
      list.classList.toggle("hidden", isOpen);
      $("#moduleMenuButton").setAttribute("aria-expanded", String(!isOpen));
    });
    $("#moduleMenuList").addEventListener("click", (event) => {
      const option = event.target.closest("[data-module-option]");
      if (option) switchView(option.dataset.moduleOption);
    });
    document.addEventListener("click", (event) => {
      if (event.target.closest(".mobile-module-menu")) return;
      $("#moduleMenuList")?.classList.add("hidden");
      $("#moduleMenuButton")?.setAttribute("aria-expanded", "false");
    });
  }
  $$(".menu-button").forEach((button) => button.addEventListener("click", () => switchView(button.dataset.view)));
  $$(".back-home").forEach((button) => button.addEventListener("click", () => switchView("inicio")));

  on("#addLine", "click", () => addSaleLine({}, true));
  on("#saleLines", "input", updateSaleTotal);
  on("#saleLines", "change", (event) => {
    if (event.target.classList.contains("item-qty")) {
      event.target.value = integerValue(event.target.value) || 1;
    }
    if (event.target.classList.contains("item-price")) {
      event.target.value = integerValue(event.target.value);
    }
    updateSaleTotal();
  });
  on("#saleLines", "click", (event) => {
    if (!event.target.classList.contains("remove-line")) return;
    event.target.closest(".line-item").remove();
    updateSaleTotal();
  });

  on("#quickAddCustomer", "click", () => {
    const name = $("#quickCustomerName").value.trim();
    if (!name) return;
    const customer = saveCustomer({ name });
    $("#saleCustomer").value = customer.id;
    $("#quickCustomerName").value = "";
  });

  on("#customerForm", "submit", async (event) => {
    event.preventDefault();
    const rawPass = ($("#customerPassword")?.value || "").trim();
    let password;
    if (rawPass) {
      password = await hashPassword(rawPass);
    } else if (editingCustomerId) {
      // Keep existing password when field is left blank during edit
      password = customerById(editingCustomerId)?.password || "";
    } else {
      password = "";
    }
    saveCustomer({
      name: $("#customerName").value,
      phone: $("#customerPhone").value,
      address: $("#customerAddress").value,
      username: $("#customerUsername")?.value || "",
      password
    });
    event.target.reset();
    $("#customerPhone").value = "549";
  });

  on("#customersList", "click", (event) => {
    const editId = event.target.dataset.editCustomer;
    const deleteId = event.target.dataset.deleteCustomer;
    if (editId) loadCustomerForEdit(editId);
    if (deleteId) deleteCustomer(deleteId);
  });

  on("#analiticas", "click", (event) => {
    const btn = event.target.closest(".period-btn");
    if (!btn) return;
    analyticsPeriod = btn.dataset.period;
    $$(".period-btn").forEach((b) => b.classList.toggle("active", b.dataset.period === analyticsPeriod));
    renderAnalytics();
  });

  on("#saldoDeudorAsOf", "change", (event) => {
    analyticsAsOfDate = event.target.value || today();
    renderAnalytics();
  });

  on("#productsList", "click", (event) => {
    const editCode = event.target.dataset.editProduct;
    const deleteCode = event.target.dataset.deleteProduct;
    if (editCode) loadProductForEdit(editCode);
    if (deleteCode) deleteProduct(deleteCode);
  });
  on("#productsList", "change", (event) => {
    const toggleCode = event.target.dataset.toggleProductActive;
    if (toggleCode) {
      toggleProductActive(toggleCode, event.target.checked);
    }
  });
  on("#productos", "click", (event) => {
    const filterBtn = event.target.closest(".product-filter-btn");
    if (!filterBtn) return;
    productStatusFilter = filterBtn.dataset.productFilter || "all";
    $$(".product-filter-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.productFilter === productStatusFilter);
    });
    renderProducts();
  });
  on("#productEditForm", "submit", saveProductEdit);
  on("#editProductPhoto", "change", async (event) => {
    const file = event.target.files[0];
    if (!file) {
      event.target.value = "";
      return;
    }
    const codeForUpload = editingProductCode || normalizeCode($("#editProductCode").value);
    if (!codeForUpload) {
      alert("Ingresá el código del producto antes de subir la foto.");
      event.target.value = "";
      return;
    }
    const url = await uploadProductPhoto(codeForUpload, file);
    event.target.value = "";
    if (!url) return;
    if (!editingProductCode) {
      pendingNewProductPhotoUrl = url;
      renderProductPhotoPreview(url);
      return;
    }
    const idx = state.products.findIndex((p) => normalizeCode(p.code) === normalizeCode(editingProductCode));
    if (idx < 0) return;
    state.products[idx] = { ...state.products[idx], photoUrl: url, updatedAt: Date.now() };
    saveState();
    renderProductPhotoPreview(url);
    render();
  });
  on("#cancelProductEdit", "click", () => {
    editingProductCode = null;
    pendingNewProductPhotoUrl = null;
    $("#productEditPanel").classList.add("hidden");
  });
  on("#newProduct", "click", openNewProductForm);

  on("#saveSale", "click", saveReceipt);
  on("#accountCustomer", "change", () => {
    const customer = customerById($("#accountCustomer").value);
    if (customer && $("#accountCustomerSearch")) {
      $("#accountCustomerSearch").value = customer.name;
    }
    renderAccount();
  });
  on("#receiptSearch", "input", renderReceipts);
  on("#productSearch", "input", renderProducts);
  const productPicker = $("#productPicker");
  const productDropdown = $("#productDropdown");

  if (!productPicker || !productDropdown) {
    console.warn("productPicker or productDropdown not found");
  }

  function updateProductDropdown() {
    const term = productPicker.value.toLowerCase().trim();
    if (!term) {
      productDropdown.classList.add("hidden");
      return;
    }
    const matches = state.products
      .filter((p) => p.active !== false && `${p.code} ${p.description}`.toLowerCase().includes(term))
      .slice(0, 25);
    if (!matches.length) {
      productDropdown.innerHTML = `<div class="product-dropdown-empty">Sin resultados</div>`;
      productDropdown.classList.remove("hidden");
      return;
    }
    productDropdown.innerHTML = matches
      .map((p) => `<div class="product-dropdown-item" data-code="${escapeHtml(p.code)}"><strong>${escapeHtml(p.description)}</strong> &mdash; ${money(p.price)}<br><small class="muted">${escapeHtml(p.code)}</small></div>`)
      .join("");
    productDropdown.classList.remove("hidden");
  }

  if (productPicker && productDropdown) productPicker.addEventListener("input", updateProductDropdown);
  if (productPicker && productDropdown) productPicker.addEventListener("focus", updateProductDropdown);
  if (productPicker && productDropdown) productPicker.addEventListener("blur", () => {
    setTimeout(() => productDropdown.classList.add("hidden"), 200);
  });
  if (productDropdown) productDropdown.addEventListener("mousedown", (e) => {
    const item = e.target.closest(".product-dropdown-item");
    if (!item) return;
    e.preventDefault();
    const product = state.products.find((p) => p.code === item.dataset.code);
    if (!product) return;
    addProductToSale(product);
    productPicker.value = "";
    productDropdown.classList.add("hidden");
  });
  if (productDropdown) productDropdown.addEventListener("touchstart", (e) => {
    const item = e.target.closest(".product-dropdown-item");
    if (!item) return;
    const product = state.products.find((p) => p.code === item.dataset.code);
    if (!product) return;
    addProductToSale(product);
    productPicker.value = "";
    productDropdown.classList.add("hidden");
    productPicker.blur();
  });

  const accountCustomerSearch = $("#accountCustomerSearch");
  const accountCustomerDropdown = $("#accountCustomerDropdown");

  function updateAccountCustomerDropdown() {
    if (!accountCustomerSearch || !accountCustomerDropdown) return;
    const term = accountCustomerSearch.value.toLowerCase().trim();
    if (!term) {
      accountCustomerDropdown.classList.add("hidden");
      return;
    }
    const matches = state.customers
      .filter((c) => (c.name || "").toLowerCase().includes(term) || (c.phone || "").includes(term))
      .slice(0, 15);

    if (!matches.length) {
      accountCustomerDropdown.innerHTML = `<div class="customer-dropdown-empty">Sin resultados</div>`;
      accountCustomerDropdown.classList.remove("hidden");
      return;
    }

    accountCustomerDropdown.innerHTML = matches
      .map((c) => {
        const balance = getBalance(c.id);
        const balanceClass = balance > 0 ? "amount-debit" : (balance < 0 ? "amount-credit" : "muted");
        return `
          <div class="customer-dropdown-item" data-customer-id="${escapeHtml(c.id)}">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <strong>${escapeHtml(c.name)}</strong>
              <span class="${balanceClass}" style="font-size:13px;">${money(balance)}</span>
            </div>
            ${c.phone ? `<small class="muted">${escapeHtml(c.phone)}</small>` : ""}
          </div>
        `;
      })
      .join("");
    accountCustomerDropdown.classList.remove("hidden");
  }

  function selectCustomerForAccount(customerId) {
    const customer = customerById(customerId);
    if (!customer) return;
    $("#accountCustomer").value = customer.id;
    if (accountCustomerSearch) accountCustomerSearch.value = customer.name;
    accountCustomerDropdown?.classList.add("hidden");
    renderAccount();
  }

  if (accountCustomerSearch && accountCustomerDropdown) {
    accountCustomerSearch.addEventListener("input", updateAccountCustomerDropdown);
    accountCustomerSearch.addEventListener("focus", updateAccountCustomerDropdown);
    accountCustomerSearch.addEventListener("blur", () => {
      setTimeout(() => {
        accountCustomerDropdown.classList.add("hidden");
        const currentCustomer = customerById($("#accountCustomer")?.value);
        if (currentCustomer && accountCustomerSearch) {
          accountCustomerSearch.value = currentCustomer.name;
        }
      }, 250);
    });
    accountCustomerSearch.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const term = accountCustomerSearch.value.toLowerCase().trim();
        const match = state.customers.find((c) => (c.name || "").toLowerCase().includes(term));
        if (match) {
          selectCustomerForAccount(match.id);
          accountCustomerSearch.blur();
        }
      }
    });
    accountCustomerDropdown.addEventListener("mousedown", (e) => {
      const item = e.target.closest(".customer-dropdown-item");
      if (!item) return;
      e.preventDefault();
      selectCustomerForAccount(item.dataset.customerId);
    });
    accountCustomerDropdown.addEventListener("touchstart", (e) => {
      const item = e.target.closest(".customer-dropdown-item");
      if (!item) return;
      selectCustomerForAccount(item.dataset.customerId);
      accountCustomerSearch.blur();
    });
  }

  on("#deleteAccountBtn", "click", deleteAccount);
  on("#accountLedger", "click", (event) => {
    const entryId = event.target.dataset.deleteLedgerEntry;
    if (entryId) deleteLedgerEntry(entryId);
  });

  on("#savePayment", "click", () => {
    const customerId = $("#accountCustomer").value;
    const amount = numberValue($("#paymentAmount").value);
    if (!customerId || amount <= 0) {
      alert("Selecciona un cliente e ingresa un importe.");
      return;
    }
    state.ledger.push({
      id: uid("mov"),
      customerId,
      type: "payment",
      amount: -amount,
      date: $("#paymentDate").value || today(),
      note: $("#paymentNote").value.trim() || "Pago",
      createdAt: Date.now()
    });
    saveState();
    $("#paymentAmount").value = "";
    $("#paymentNote").value = "";
    render();
  });
  on("#shareAccountPdf", "click", () => {
    shareAccountPdf($("#accountCustomer").value);
  });

  on("#settingsForm", "submit", async (event) => {
    event.preventDefault();
    state.settings.bizName = $("#bizName").value.trim() || "BIKE STORE MDZ";
    state.settings.bizPhone = $("#bizPhone").value.trim();
    state.settings.bizAddress = $("#bizAddress").value.trim();
    state.settings.bizFooter = $("#bizFooter").value.trim();
    state.settings.ownerUsername = $("#ownerUsername")?.value.trim() || state.settings.ownerUsername;
    const rawOwnerPass = $("#ownerPassword")?.value.trim();
    if (rawOwnerPass) state.settings.ownerPassword = await hashPassword(rawOwnerPass);
    saveState();
    render();
    alert("Ajustes guardados.");
  });

  on("#receiptsList", "click", (event) => {
    const openId = event.target.dataset.openReceipt;
    const editId = event.target.dataset.editReceipt;
    const deleteId = event.target.dataset.deleteReceipt;
    const waId = event.target.dataset.waReceipt;
    if (openId) openReceipt(openId);
    if (editId) loadReceiptForEdit(editId);
    if (deleteId) deleteReceipt(deleteId);
    if (waId) {
      const receipt = state.receipts.find((item) => item.id === waId);
      if (receipt) shareReceiptPdf(receipt);
    }
  });

  on("#closeReceipt", "click", () => $("#receiptModal")?.classList.add("hidden"));
  on("#editReceipt", "click", () => currentReceipt && loadReceiptForEdit(currentReceipt.id));
  on("#deleteReceipt", "click", () => currentReceipt && deleteReceipt(currentReceipt.id));
  on("#printReceipt", "click", () => window.print());
  on("#downloadPdf", "click", () => currentReceipt && downloadReceiptPdf(currentReceipt));
  on("#whatsappReceipt", "click", () => currentReceipt && shareReceiptPdf(currentReceipt));
  on("#exportData", "click", exportData);

  on("#importData", "change", async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    const text = await file.text();
    try {
      const imported = JSON.parse(text);
      if (!imported.customers || !imported.receipts || !imported.ledger) throw new Error("Formato invalido");
      state = { ...structuredClone(defaultState), ...imported };
      saveState();
      render();
      alert("Respaldo importado.");
    } catch {
      alert("No se pudo importar el archivo.");
    }
    event.target.value = "";
  });

  on("#importProducts", "change", async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    try {
      prepareProductImport(await readExcelRows(file));
    } catch (error) {
      alert(error.message || "No se pudo leer el archivo Excel.");
    }
    event.target.value = "";
  });
  on("#confirmProductImport", "click", confirmProductImport);
  on("#cancelProductImport", "click", cancelProductImport);

  on("#clearProducts", "click", () => {
    const count = state.products.length;
    if (!count) return;
    if (!confirm(`¿Vaciar la lista de productos?\n\nEsto borrará ${count} producto${count !== 1 ? "s" : ""} de forma permanente. Esta acción no se puede deshacer.`)) return;
    state.products = [];
    pendingProductImport = null;
    saveState();
    render();
    renderProductImportPreview();
  });
  bindCatalogEvents();
}

function getPeriodRange(period) {
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  if (period === "mes") {
    const start = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
    return { start, end: todayStr };
  }
  if (period === "30d") {
    const d = new Date(now);
    d.setDate(d.getDate() - 29);
    return { start: d.toISOString().slice(0, 10), end: todayStr };
  }
  if (period === "anio") {
    return { start: `${now.getFullYear()}-01-01`, end: todayStr };
  }
  return { start: "0000-01-01", end: "9999-12-31" };
}

function buildChartData(receipts, useMonths) {
  const map = new Map();
  receipts.forEach((r) => {
    const key = useMonths ? r.date.slice(0, 7) : r.date;
    map.set(key, (map.get(key) || 0) + r.total);
  });
  const sorted = [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const monthNames = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
  const labels = sorted.map(([key]) => {
    const parts = key.split("-");
    if (useMonths) return `${monthNames[parseInt(parts[1], 10) - 1]} ${parts[0]}`;
    return `${parseInt(parts[2], 10)} ${monthNames[parseInt(parts[1], 10) - 1]}`;
  });
  const data = sorted.map(([, total]) => total);
  return { labels, data };
}

function computeAnalytics(period) {
  const { start, end } = getPeriodRange(period);
  const receiptsInPeriod = state.receipts.filter((r) => r.date >= start && r.date <= end);
  const ledgerInPeriod = state.ledger.filter((e) => e.date >= start && e.date <= end);

  const totalVendido = receiptsInPeriod.reduce((sum, r) => sum + r.total, 0);
  const cantidadRemitos = receiptsInPeriod.length;
  const contadoTotal = receiptsInPeriod.filter((r) => r.condition === "contado").reduce((sum, r) => sum + r.total, 0);
  const cuentaTotal = receiptsInPeriod.filter((r) => r.condition === "cuenta").reduce((sum, r) => sum + r.total, 0);
  // Payment ledger entries are stored as a negative amount (they reduce debt),
  // so cash actually collected via payments is -pagosTotal.
  const pagosTotal = ledgerInPeriod.filter((e) => e.type === "payment").reduce((sum, e) => sum + e.amount, 0);
  const ingresadoCaja = contadoTotal - pagosTotal;
  // Sales on account add a positive amount to the ledger and payments subtract,
  // so a customer who owes money has balance > 0 (see getBalance/getBalanceAsOf).
  // Uses its own cutoff date (analyticsAsOfDate), not the mes/30d/año/todo period:
  // those are rolling windows that always end today, so they can't express "debt as of a past date".
  const asOfDate = analyticsAsOfDate || today();
  const saldoDeudorTotal = state.customers.reduce((sum, c) => {
    const b = getBalanceAsOf(c.id, asOfDate);
    return sum + (b > 0 ? b : 0);
  }, 0);

  const totalCondicion = contadoTotal + cuentaTotal;
  const pctContado = totalCondicion > 0 ? (contadoTotal / totalCondicion) * 100 : 0;
  const pctCuenta = totalCondicion > 0 ? (cuentaTotal / totalCondicion) * 100 : 0;

  const useMonths = period === "anio" || period === "todo";
  const chartData = buildChartData(receiptsInPeriod, useMonths);

  const prodByQty = new Map();
  const prodByMonto = new Map();
  receiptsInPeriod.forEach((r) => {
    (r.items || []).forEach((item) => {
      const name = item.name || "Sin nombre";
      prodByQty.set(name, (prodByQty.get(name) || 0) + item.qty);
      prodByMonto.set(name, (prodByMonto.get(name) || 0) + item.qty * item.price);
    });
  });
  const topByQty = [...prodByQty.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const topByMonto = [...prodByMonto.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);

  const clientByCompra = new Map();
  receiptsInPeriod.forEach((r) => {
    if (r.customerId) clientByCompra.set(r.customerId, (clientByCompra.get(r.customerId) || 0) + r.total);
  });
  const topByCompra = [...clientByCompra.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([id, total]) => {
      const c = customerById(id);
      return { name: c ? c.name : "(cliente eliminado)", total };
    });

  const topByDeuda = state.customers
    .map((c) => ({ name: c.name, balance: getBalanceAsOf(c.id, asOfDate) }))
    .filter((c) => c.balance > 0)
    .sort((a, b) => b.balance - a.balance)
    .slice(0, 5)
    .map((c) => ({ name: c.name, deuda: c.balance }));

  return {
    totalVendido, cantidadRemitos, ingresadoCaja, saldoDeudorTotal,
    contadoTotal, cuentaTotal, pctContado, pctCuenta,
    chartData, useMonths, topByQty, topByMonto, topByCompra, topByDeuda
  };
}

function renderRankList(id, items, getName, getValue, valueClass) {
  const el = $(id);
  if (!el) return;
  if (!items.length) {
    el.innerHTML = `<p class="muted">Sin datos en este período.</p>`;
    return;
  }
  el.innerHTML = items.map((item) => `
    <div class="rank-row">
      <span class="rank-name">${escapeHtml(getName(item))}</span>
      <span class="rank-value ${valueClass}">${getValue(item)}</span>
    </div>
  `).join("");
}

function renderAnalytics() {
  const section = document.getElementById("analiticas");
  if (!section || !section.classList.contains("active")) return;

  const a = computeAnalytics(analyticsPeriod);

  const kpiTotalVendido = document.getElementById("kpiTotalVendido");
  if (kpiTotalVendido) kpiTotalVendido.textContent = money(a.totalVendido);
  const kpiRemitos = document.getElementById("kpiRemitos");
  if (kpiRemitos) kpiRemitos.textContent = a.cantidadRemitos;
  const kpiIngresado = document.getElementById("kpiIngresado");
  if (kpiIngresado) kpiIngresado.textContent = money(a.ingresadoCaja);
  const kpiSaldoDeudor = document.getElementById("kpiSaldoDeudor");
  if (kpiSaldoDeudor) kpiSaldoDeudor.textContent = money(a.saldoDeudorTotal);
  const saldoDeudorAsOf = document.getElementById("saldoDeudorAsOf");
  if (saldoDeudorAsOf) saldoDeudorAsOf.value = analyticsAsOfDate;

  const barContado = document.getElementById("barContado");
  const barContadoLabel = document.getElementById("barContadoLabel");
  const barCuenta = document.getElementById("barCuenta");
  const barCuentaLabel = document.getElementById("barCuentaLabel");
  if (barContado) barContado.style.width = `${a.pctContado.toFixed(1)}%`;
  if (barContadoLabel) barContadoLabel.textContent = `${Math.round(a.pctContado)}% ? ${money(a.contadoTotal)}`;
  if (barCuenta) barCuenta.style.width = `${a.pctCuenta.toFixed(1)}%`;
  if (barCuentaLabel) barCuentaLabel.textContent = `${Math.round(a.pctCuenta)}% ? ${money(a.cuentaTotal)}`;

  const chartTitle = document.getElementById("chartTitle");
  if (chartTitle) chartTitle.textContent = a.useMonths ? "Ventas por mes" : "Ventas por día";

  const chartEmpty = document.getElementById("chartEmpty");
  const chartCanvas = document.getElementById("analyticsChartCanvas");
  if (chartCanvas) {
    if (a.chartData.data.length === 0) {
      chartCanvas.style.display = "none";
      if (chartEmpty) chartEmpty.style.display = "";
    } else {
      chartCanvas.style.display = "";
      if (chartEmpty) chartEmpty.style.display = "none";
      if (analyticsChart) analyticsChart.destroy();
      analyticsChart = new Chart(chartCanvas, {
        type: "bar",
        data: {
          labels: a.chartData.labels,
          datasets: [{
            data: a.chartData.data,
            backgroundColor: "#0f766e",
            borderRadius: 4,
            borderSkipped: false
          }]
        },
        options: {
          responsive: true,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: { label: (ctx) => money(ctx.parsed.y) }
            }
          },
          scales: {
            y: {
              ticks: {
                callback: (v) => {
                  if (v >= 1000000) return `$${(v / 1000000).toFixed(1)}M`;
                  if (v >= 1000) return `$${Math.round(v / 1000)}k`;
                  return `$${v}`;
                }
              }
            }
          }
        }
      });
    }
  }

  renderRankList("#topProductosCantidad", a.topByQty, ([name]) => name, ([, v]) => `${v} u.`, "amount-credit");
  renderRankList("#topProductosMonto", a.topByMonto, ([name]) => name, ([, v]) => money(v), "rank-accent");
  renderRankList("#topClientesCompra", a.topByCompra, (c) => c.name, (c) => money(c.total), "amount-credit");
  renderRankList("#topClientesDeuda", a.topByDeuda, (c) => c.name, (c) => money(c.deuda), "amount-debit");
}

function buildPopularityMap() {
  const map = new Map();
  state.receipts.forEach((receipt) => {
    (receipt.items || []).forEach((item) => {
      const code = String(item.name || "").split(" - ")[0].trim().toUpperCase();
      if (code) map.set(code, (map.get(code) || 0) + (item.qty || 0));
    });
  });
  return map;
}

function renderCatalog() {
  const grid = $("#catalogGrid");
  if (!grid) return;

  const categories = [...new Set(state.products.filter((p) => p.active !== false).map((p) => p.category || "").filter(Boolean))].sort();
  if (catalogCategory && !categories.includes(catalogCategory)) catalogCategory = "";

  const term = ($("#catalogSearch")?.value || "").toLowerCase().trim();

  let products = state.products.filter((p) => {
    if (p.active === false) return false;
    const matchSearch = !term || `${p.code} ${p.description}`.toLowerCase().includes(term);
    const matchCategory = !catalogCategory || (p.category || "") === catalogCategory;
    return matchSearch && matchCategory;
  });

  const popularityMap = catalogSort === "popular" ? buildPopularityMap() : null;
  products = [...products].sort((a, b) => {
    switch (catalogSort) {
      case "alpha-desc": return b.description.localeCompare(a.description);
      case "price-asc":  return a.price - b.price;
      case "price-desc": return b.price - a.price;
      case "popular":    return (popularityMap.get(b.code) || 0) - (popularityMap.get(a.code) || 0);
      default:           return a.description.localeCompare(b.description);
    }
  });

  const totalPages = Math.max(1, Math.ceil(products.length / CATALOG_PAGE_SIZE));
  if (catalogPage > totalPages) catalogPage = totalPages;
  const pageProducts = products.slice((catalogPage - 1) * CATALOG_PAGE_SIZE, catalogPage * CATALOG_PAGE_SIZE);


  grid.innerHTML = renderCatalogGrid(pageProducts, money, escapeHtml);

  const categoriesEl = $("#catalogCategories");
  if (categoriesEl) categoriesEl.innerHTML = renderCategoryChips(categories, catalogCategory, escapeHtml);

  const paginationEl = $("#catalogPagination");
  if (paginationEl) paginationEl.innerHTML = renderPagination(catalogPage, totalPages);

  renderCartPanels();
}

function renderCartPanels() {
  const itemsHtml = renderCartItems(money, escapeHtml);
  const total = cartTotal();
  const count = cartItemCount();
  const hasItems = count > 0;

  const cartItemsEl = $("#cartItems");
  if (cartItemsEl) cartItemsEl.innerHTML = itemsHtml;

  const cartItemsMobileEl = $("#cartItemsMobile");
  if (cartItemsMobileEl) cartItemsMobileEl.innerHTML = itemsHtml;

  const cartTotalEl = $("#cartTotal");
  if (cartTotalEl) cartTotalEl.textContent = money(total);

  const cartTotalMobileEl = $("#cartTotalMobile");
  if (cartTotalMobileEl) cartTotalMobileEl.textContent = money(total);

  const checkoutBtn = $("#checkoutBtn");
  if (checkoutBtn) checkoutBtn.disabled = !hasItems;

  const checkoutBtnMobile = $("#checkoutBtnMobile");
  if (checkoutBtnMobile) checkoutBtnMobile.disabled = !hasItems;

  const badge = $("#cartBadge");
  if (badge) {
    badge.textContent = count;
    badge.classList.toggle("hidden", !hasItems);
  }
}

function buildAndSaveReceipt({ customerId, date, condition, items }) {
  const total = items.reduce((sum, item) => sum + item.qty * item.price, 0);
  const receipt = {
    id: uid("rem"),
    number: receiptNumber(),
    customerId,
    date: date || today(),
    condition,
    notes: "",
    items,
    total,
    createdAt: Date.now()
  };
  state.receipts.push(receipt);
  if (condition === "cuenta") {
    state.ledger.push({
      id: uid("mov"),
      customerId,
      type: "sale",
      amount: total,
      date: receipt.date,
      note: `Comprobante ${receipt.number}`,
      receiptId: receipt.id,
      createdAt: Date.now()
    });
  }
  state.settings.nextNumber += 1;
  saveState();
  render();
  return receipt;
}

function bindCatalogEvents() {
  on("#catalogSearch", "input", () => { catalogPage = 1; renderCatalog(); });

  on("#catalogSort", "change", () => {
    catalogSort = $("#catalogSort").value;
    catalogPage = 1;
    renderCatalog();
  });

  on("#catalogCategories", "click", (e) => {
    const chip = e.target.closest("[data-category]");
    if (!chip) return;
    catalogCategory = chip.dataset.category;
    catalogPage = 1;
    renderCatalog();
  });

  on("#catalogPagination", "click", (e) => {
    const btn = e.target.closest("[data-page]");
    if (!btn || btn.disabled) return;
    catalogPage = parseInt(btn.dataset.page, 10);
    renderCatalog();
    $("#catalogGrid")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  function handleCatalogInteraction(e, container) {
    const addBtn = e.target.closest("[data-add-to-cart]");
    const decBtn = e.target.closest("[data-qty-dec]");
    const incBtn = e.target.closest("[data-qty-inc]");
    const qtyInputEl = e.target.closest("[data-qty-input]");

    if (qtyInputEl) {
      return true;
    }
    if (decBtn) {
      const input = container.querySelector(`[data-qty-input="${decBtn.dataset.qtyDec}"]`);
      if (input) input.value = Math.max(1, parseInt(input.value || "1", 10) - 1);
      return true;
    }
    if (incBtn) {
      const input = container.querySelector(`[data-qty-input="${incBtn.dataset.qtyInc}"]`);
      if (input) input.value = parseInt(input.value || "1", 10) + 1;
      return true;
    }
    if (addBtn) {
      const code = addBtn.dataset.addToCart;
      const product = state.products.find((p) => p.code === code);
      if (!product) return true;
      const qtyInput = container.querySelector(`[data-qty-input="${code}"]`);
      const inputQty = Math.max(1, parseInt(qtyInput?.value || "1", 10));
      const currentInCart = getCart().find((i) => i.code === code)?.qty || 0;
      const delta = inputQty - currentInCart;
      if (delta > 0) addToCart(product, delta);
      const newTotal = getCart().find((i) => i.code === code)?.qty || inputQty;
      if (qtyInput) qtyInput.value = newTotal;
      renderCartPanels();
      persistCart();
      return true;
    }
    return false;
  }

  on("#catalogGrid", "click", (e) => {
    if (handleCatalogInteraction(e, $("#catalogGrid"))) return;
    const card = e.target.closest("[data-open-product]");
    if (card) openProductModal(card.dataset.openProduct);
  });

  function openProductModal(code) {
    const product = state.products.find((p) => p.code === code);
    if (!product) return;
    $("#productModalBody").innerHTML = renderProductModal(product, money, escapeHtml);
    $("#productModal").classList.remove("hidden");
  }

  function closeProductModal() {
    $("#productModal").classList.add("hidden");
  }

  on("#productModal", "click", (e) => {
    if (e.target === $("#productModal") || e.target.closest("[data-close-product-modal]")) {
      closeProductModal();
      return;
    }
    handleCatalogInteraction(e, $("#productModalBody"));
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#productModal").classList.contains("hidden")) closeProductModal();
  });

  const handleCartAction = (e) => {
    const removeBtn = e.target.closest("[data-remove-cart]");
    const decBtn = e.target.closest("[data-cart-dec]");
    const incBtn = e.target.closest("[data-cart-inc]");

    if (removeBtn) {
      removeFromCart(removeBtn.dataset.removeCart);
    } else if (decBtn) {
      const code = decBtn.dataset.cartDec;
      const item = getCart().find((i) => i.code === code);
      if (!item) return;
      if (item.qty <= 1) {
        removeFromCart(code);
      } else {
        updateCartQty(code, item.qty - 1);
      }
    } else if (incBtn) {
      const code = incBtn.dataset.cartInc;
      const item = getCart().find((i) => i.code === code);
      if (!item) return;
      updateCartQty(code, item.qty + 1);
    } else {
      return;
    }

    renderCartPanels();
    renderCatalog();
    persistCart();
  };

  on("#cartItems", "click", handleCartAction);
  on("#cartItemsMobile", "click", handleCartAction);

  const openCartSheet = () => {
    $("#cartBottomSheet")?.classList.remove("hidden");
    document.body.classList.add("cart-open");
  };

  const closeCartSheet = () => {
    $("#cartBottomSheet")?.classList.add("hidden");
    document.body.classList.remove("cart-open");
  };

  on("#cartFloatingBtn", "click", openCartSheet);
  on("#closeCartSheet", "click", closeCartSheet);

  const openCheckout = () => {
    const modal = $("#checkoutModal");
    if (!modal) return;
    $("#checkoutDate").value = today();
    if (isCustomer(session)) {
      $("#checkoutCustomer").value = session.customerId;
    }
    modal.classList.remove("hidden");
  };

  on("#checkoutBtn", "click", openCheckout);
  on("#checkoutBtnMobile", "click", openCheckout);

  on("#closeCheckoutModal", "click", () => {
    $("#checkoutModal")?.classList.add("hidden");
  });

  on("#confirmCheckout", "click", () => {
    const customerId = $("#checkoutCustomer").value;
    const date = $("#checkoutDate").value;
    const condition = $("#checkoutCondition").value;
    const items = getCart().map((item) => ({
      name: `${item.code} - ${item.name}`,
      qty: item.qty,
      price: item.price
    }));

    if (!customerId) { alert("Seleccioná un cliente."); return; }
    if (!items.length) { alert("El carrito está vacío."); return; }

    const receipt = buildAndSaveReceipt({ customerId, date, condition, items });
    clearCart();
    persistCart();
    renderCartPanels();
    $("#checkoutModal")?.classList.add("hidden");
    openReceipt(receipt.id);
  });
}

function applyRoleUI() {
  const ownerOnlyViews = ["venta", "clientes", "productos", "cuentas", "remitos", "ajustes", "analiticas"];
  if (isOwner(session)) {
    $$(".tab").forEach((tab) => tab.classList.remove("role-hidden"));
    $$("[data-module-option]").forEach((btn) => btn.classList.remove("role-hidden"));
  } else {
    ownerOnlyViews.forEach((view) => {
      $$(`.tab[data-view="${view}"]`).forEach((el) => el.classList.add("role-hidden"));
      $$(`[data-module-option="${view}"]`).forEach((el) => el.classList.add("role-hidden"));
    });
    switchView("catalogo");
  }
}

function bindLoginEvents() {
  on("#loginForm", "submit", async (e) => {
    e.preventDefault();
    const username = $("#loginUsername").value;
    const password = $("#loginPassword").value;
    const result = await tryLogin(username, password, state);
    if (!result) {
      $("#loginError")?.classList.remove("hidden");
      return;
    }
    session = result;
    saveSession(session);
    showApp();
  });

  on("#logoutBtn", "click", () => {
    clearSession();
    session = null;
    clearCart();
    showLogin();
  });
}

function showLogin() {
  $("#loginScreen")?.classList.remove("hidden");
  document.querySelector(".app-header")?.classList.add("hidden");
  $("main.app-shell")?.classList.add("hidden");
}

function persistCart() {
  if (!session?.customerId) return;
  state.carts = { ...state.carts, [session.customerId]: getCart() };
  saveState();
}

function showApp() {
  $("#loginScreen")?.classList.add("hidden");
  document.querySelector(".app-header")?.classList.remove("hidden");
  $("main.app-shell")?.classList.remove("hidden");
  if (session?.customerId) {
    initCartForCustomer(session.customerId, state.carts?.[session.customerId]);
    sanitizeCartAgainstProducts(state.products);
  }
  applyRoleUI();
  render();
}

function init() {
  $("#saleDate").value = today();
  if ($("#paymentDate")) $("#paymentDate").value = today();
  if ($("#moduleMenuButton")) $(".mobile-module-menu")?.setAttribute("data-view", "venta");
  bindEvents();
  bindLoginEvents();
  session = loadSession();
  if (session) {
    showApp();
  } else {
    showLogin();
  }
}

export async function initBiciferApp() {
  if (initialized) return;
  initialized = true;
  registerServiceWorker();
  bindConnectivityEvents();
  supabase = createSupabaseBrowserClient();
  state = await loadState();
  subscribeToRemoteChanges();
  sanitizeCartAgainstProducts(state.products);
  currentReceipt = null;
  editingReceiptId = null;
  editingCustomerId = null;
  editingProductCode = null;
  init();
}

