// Lógica de negocio: altas, renovaciones y créditos.
// Regla de oro: cualquier operación que toque créditos + BD va en una
// transacción SQLite. Las llamadas externas van antes. Si la BD falla tras
// crear algo fuera, se compensa. Si un servicio posterior falla (XUI creado
// y Max Player no), la fila se guarda con el id que sí existe y un error
// para poder reintentar sin volver a cobrar. HotPlayer solo carga la lista
// en la MAC del cliente: no se activa ni se borra desde aquí.

const bcrypt = require('bcryptjs');
const config = require('../config');
const db = require('../db/database');
const secret = require('./secret');
const embyServers = require('./embyServers');
const { formatExpDate, parseExpToDate } = require('./xui');

const integrations = { emby: null, xui: null, maxplayer: null, hotplayer: null };

function serverKeyOf(accountOrKey) {
  if (accountOrKey == null || accountOrKey === '') return '1';
  if (typeof accountOrKey === 'string' || typeof accountOrKey === 'number') return String(accountOrKey);
  return accountOrKey.emby_server_key || '1';
}

// Un mock inyectado en tests vale para todos los servidores, salvo que
// exponga forServer(clave) y entonces cada cuenta va a su doble.
function E(accountOrKey) {
  const injected = integrations.emby;
  if (injected) {
    if (typeof injected.forServer === 'function') return injected.forServer(serverKeyOf(accountOrKey));
    return injected;
  }
  return embyServers.clientFor(serverKeyOf(accountOrKey));
}
function X() {
  return integrations.xui || require('./xui');
}
function M() {
  return integrations.maxplayer || require('./maxplayer');
}
function H() {
  return integrations.hotplayer || require('./hotplayer');
}

function setIntegrations(next) {
  if (!next) return;
  if (Object.prototype.hasOwnProperty.call(next, 'emby')) integrations.emby = next.emby;
  if (Object.prototype.hasOwnProperty.call(next, 'xui')) integrations.xui = next.xui;
  if (Object.prototype.hasOwnProperty.call(next, 'maxplayer')) integrations.maxplayer = next.maxplayer;
  if (Object.prototype.hasOwnProperty.call(next, 'hotplayer')) integrations.hotplayer = next.hotplayer;
}

class BusinessError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BusinessError';
  }
}

function isUserFacingError(err) {
  return !!err && ['BusinessError', 'EmbyError', 'XuiError', 'MaxPlayerError', 'HotPlayerError'].includes(err.name);
}

// --- Fechas (se guardan como ISO UTC 'YYYY-MM-DD HH:MM:SS', igual que datetime('now')) ---

function toSqlDate(date) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

function parseSqlDate(text) {
  return new Date(text.replace(' ', 'T') + 'Z');
}

function daysLeft(expiresAt) {
  if (!expiresAt) return null;
  const ms = parseSqlDate(expiresAt).getTime() - Date.now();
  return Math.ceil(ms / (24 * 3600 * 1000));
}

// Servicios cuya fecha cae en los próximos 7 días. Una fecha Emby vacía
// (cuenta solo XUI, has_emby=0) no cuenta como caducada.
function dueServices(account) {
  const horizon = toSqlDate(new Date(Date.now() + 7 * 24 * 3600 * 1000));
  const services = [];
  if (account.emby_user_id && account.emby_expires_at && account.emby_expires_at <= horizon) {
    services.push('Emby');
  }
  if (account.xui_line_id && account.xui_expires_at && account.xui_expires_at <= horizon) {
    services.push('XUI');
  }
  return services;
}

function unixSeconds(sqlDate) {
  return Math.floor(parseSqlDate(sqlDate).getTime() / 1000);
}

// Duración legible: los planes guardan días (pueden ser fracciones para demos por horas).
function formatDuration(days) {
  if (days < 1) {
    const h = Math.round(days * 24);
    return `${h} hora${h === 1 ? '' : 's'}`;
  }
  if (days % 30 === 0 && days >= 60) return `${days / 30} meses`;
  const d = Math.round(days * 10) / 10;
  return `${d} día${d === 1 ? '' : 's'}`;
}

// --- Créditos ---

// Descuenta créditos de un reseller y registra el movimiento. SIEMPRE dentro de una transacción.
function deductCredits(resellerId, amount, reason, accountId, performedBy) {
  const result = db
    .prepare('UPDATE panel_users SET credits = credits - ? WHERE id = ? AND credits >= ?')
    .run(amount, resellerId, amount);
  if (result.changes === 0) {
    throw new BusinessError('Créditos insuficientes');
  }
  const { credits } = db.prepare('SELECT credits FROM panel_users WHERE id = ?').get(resellerId);
  db.prepare(
    `INSERT INTO credit_transactions (reseller_id, amount, balance_after, reason, account_id, performed_by)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(resellerId, -amount, credits, reason, accountId, performedBy);
}

// Recarga (o ajuste negativo) de créditos por parte del admin.
const addCredits = db.transaction((resellerId, amount, adminId) => {
  const reseller = db
    .prepare("SELECT * FROM panel_users WHERE id = ? AND role = 'reseller'")
    .get(resellerId);
  if (!reseller) throw new BusinessError('Reseller no encontrado');
  if (amount < 0 && reseller.credits + amount < 0) {
    throw new BusinessError('El ajuste dejaría el saldo en negativo');
  }
  db.prepare('UPDATE panel_users SET credits = credits + ? WHERE id = ?').run(amount, resellerId);
  db.prepare(
    `INSERT INTO credit_transactions (reseller_id, amount, balance_after, reason, account_id, performed_by)
     VALUES (?, ?, ?, ?, NULL, ?)`
  ).run(resellerId, amount, reseller.credits + amount, amount >= 0 ? 'recharge' : 'adjustment', adminId);
});

// --- Caducidad: qué se aplica en la Policy de Emby según el modo ---
// disable  -> la cuenta no puede iniciar sesión
// vitrina  -> puede entrar, pero solo ve la biblioteca-cartel (config.expiryLibrary)

const showcaseLibraryIds = new Map();

async function showcaseLibraryId(accountOrKey) {
  const key = serverKeyOf(accountOrKey);
  if (showcaseLibraryIds.has(key)) return showcaseLibraryIds.get(key);
  const raw = await E(key).getVirtualFolders();
  const libs = Array.isArray(raw) ? raw : raw.Items || [];
  const lib = libs.find((l) => l.Name === config.expiryLibrary);
  if (!lib) {
    const server = embyServers.publicByKey(key);
    throw new BusinessError(
      `No existe en ${server.name} ninguna biblioteca llamada "${config.expiryLibrary}" (revisa EXPIRY_LIBRARY en el .env)`
    );
  }
  // Emby filtra las vistas por el Guid de la biblioteca, no por el ItemId numérico.
  const id = lib.Guid || lib.ItemId || lib.Id;
  showcaseLibraryIds.set(key, id);
  return id;
}

async function expiredPolicyPatch(accountOrKey) {
  if (config.expiryMode !== 'vitrina') return { IsDisabled: true };
  return { EnableAllFolders: false, EnabledFolders: [await showcaseLibraryId(accountOrKey)] };
}

// En modo vitrina, los clientes activos ven todas las bibliotecas EXCEPTO el
// cartel de caducados (si no, les saldría "CUENTA CADUCADA" estando al día).
async function activeLibrariesPatch(accountOrKey) {
  if (config.expiryMode !== 'vitrina') return {};
  const raw = await E(accountOrKey).getVirtualFolders();
  const libs = Array.isArray(raw) ? raw : raw.Items || [];
  const ids = libs.filter((l) => l.Name !== config.expiryLibrary).map((l) => l.Guid || l.ItemId || l.Id);
  return { EnableAllFolders: false, EnabledFolders: ids };
}

async function restoredPolicyPatch(accountOrKey) {
  if (config.expiryMode !== 'vitrina') return { IsDisabled: false };
  return { IsDisabled: false, ...(await activeLibrariesPatch(accountOrKey)) };
}

// --- Dispositivos de una cuenta (solo Emby, en el servidor de esa cuenta) ---

async function listDevices(accountOrUserId) {
  const account = accountOrUserId && typeof accountOrUserId === 'object' ? accountOrUserId : null;
  const embyUserId = account ? account.emby_user_id : accountOrUserId;
  const [rawDevices, rawSessions] = await Promise.all([
    E(account || '1').getDevices(),
    E(account || '1').getSessions().catch(() => []),
  ]);
  const devices = (Array.isArray(rawDevices) ? rawDevices : rawDevices.Items || []).filter(
    (d) => d.LastUserId === embyUserId
  );
  const sessions = Array.isArray(rawSessions) ? rawSessions : rawSessions.Items || [];

  return devices
    .map((d) => {
      const session = sessions.find((s) => s.DeviceId === d.Id && s.UserId === embyUserId);
      return {
        id: d.Id,
        name: d.Name || 'Dispositivo',
        app: [d.AppName, d.AppVersion].filter(Boolean).join(' '),
        ip: (session && session.RemoteEndPoint) || d.IpAddress || '',
        lastActivity: d.DateLastActivity ? d.DateLastActivity.slice(0, 16).replace('T', ' ') : '',
        online: !!session,
        playing: session && session.NowPlayingItem ? session.NowPlayingItem.Name : null,
      };
    })
    .sort((a, b) => (b.lastActivity || '').localeCompare(a.lastActivity || ''));
}

async function removeDevice({ account, deviceId }) {
  const devices = await listDevices(account);
  const device = devices.find((d) => d.id === deviceId);
  if (!device) throw new BusinessError('Ese dispositivo no pertenece a esta cuenta');
  await E(account).deleteDevice(deviceId);
  return device;
}

// --- Servicios, paquetes y precio ---

function flagOn(value) {
  return value === '1' || value === 'on' || value === true || value === 'true';
}

// Emby y XUI son independientes: uno, el otro o los dos. Sin ninguno, el alta se rechaza.
// Max Player y HotPlayer son destinos de la línea XUI y pueden ir los dos a la vez.
// Sin ninguno, la línea queda en TotalFlix.
function parseServices(body) {
  const source = body || {};
  const emby = flagOn(source.service_emby);
  const xui = flagOn(source.service_xui);
  const maxplayer = flagOn(source.dest_maxplayer) || source.player_kind === 'maxplayer';
  const hotplayer = flagOn(source.dest_hotplayer) || source.player_kind === 'hotplayer';
  let playerKind = null;
  if (xui) {
    if (maxplayer) playerKind = 'maxplayer';
    else if (hotplayer) playerKind = 'hotplayer';
    else playerKind = 'totalflix';
  }
  return {
    emby,
    xui,
    playerKind,
    hotplayer: !!(xui && hotplayer),
    mac: String(source.hotplayer_mac || '').trim(),
    packageId: String(source.xui_package_id || '').trim(),
    embyServer: String(source.emby_server || source.embyServer || '').trim(),
  };
}

function wantFromServices(services) {
  if (!services) {
    return { emby: true, xui: false, playerKind: null, hotplayer: false, mac: '', packageId: '' };
  }
  const xui = !!services.xui;
  const hotplayer = !!(xui && (services.hotplayer || services.playerKind === 'hotplayer'));
  const maxplayer = !!(xui && services.playerKind === 'maxplayer');
  let playerKind = null;
  if (xui) {
    if (maxplayer) playerKind = 'maxplayer';
    else if (hotplayer) playerKind = 'hotplayer';
    else playerKind = 'totalflix';
  }
  return {
    emby: !!services.emby,
    xui,
    playerKind,
    hotplayer,
    mac: String(services.mac || '').trim(),
    packageId: services.packageId || '',
    embyServer: String(services.embyServer || '').trim(),
  };
}

function embyServerKey(raw) {
  try {
    return embyServers.resolveKey(raw);
  } catch (err) {
    throw new BusinessError(err.message);
  }
}

function listEmbyServers() {
  return embyServers.publicList();
}

function embyServerFor(account) {
  if (!account || (!account.emby_user_id && !account.has_emby)) return null;
  return embyServers.publicByKey(account.emby_server_key || '1');
}

function requireHotMac(mac) {
  const normalized = H().normalizeMac(mac);
  if (!normalized) {
    throw new BusinessError('La MAC de HotPlayer es obligatoria. Usa el formato XX:XX:XX:XX:XX:XX.');
  }
  return normalized;
}

function assertHotReady(mac) {
  if (!H().isConfigured()) {
    throw new BusinessError('HotPlayer no está configurado. Revisa HOTPLAYER_API_KEY.');
  }
  return requireHotMac(mac);
}

function xuiCredit(plan, packageRow) {
  if (packageRow && packageRow.credit_cost != null) return packageRow.credit_cost;
  return plan.xui_credit_cost || 0;
}

// get_packages trae el número Y la unidad (Hours, Days, Months, Years).
// Leer el 1 de «1 MES» como horas dejaba la línea a una hora de crearse.
// Sin unidad, un 720 o un 6 siguen siendo horas. Si el nombre dice «1 MES»
// y el número en horas no llega a la mitad de eso, manda el nombre.
function durationUnit(raw) {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return '';
  if (/^h(our|ours|ora|oras)?$/.test(text)) return 'hours';
  if (/^d(ay|ays|ia|ias|ía|ías)?$/.test(text)) return 'days';
  if (/^(month|months|mes|meses)$/.test(text)) return 'months';
  if (/^(year|years|ano|anos|año|años)$/.test(text)) return 'years';
  return '';
}

function daysFromAmount(amount, unit) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (unit === 'hours') return n / 24;
  if (unit === 'days') return n;
  if (unit === 'months') return n * 30;
  if (unit === 'years') return n * 365;
  return null;
}

function daysFromPackageName(name) {
  const text = String(name || '');
  const hour = /(\d+(?:[.,]\d+)?)\s*horas?/i.exec(text);
  if (hour) return Number(hour[1].replace(',', '.')) / 24;
  const day = /(\d+(?:[.,]\d+)?)\s*d[ií]as?/i.exec(text);
  if (day) return Number(day[1].replace(',', '.'));
  const month = /(\d+)\s*mes(?:es)?/i.exec(text);
  if (month) return Number(month[1]) * 30;
  const year = /(\d+)\s*a[nñ]os?/i.exec(text);
  if (year) return Number(year[1]) * 365;
  return null;
}

function chosenPackageDuration(pack) {
  const official = Number(pack.official_duration);
  const trial = Number(pack.trial_duration);
  const officialOk = Number.isFinite(official) && official > 0;
  const trialOk = Number.isFinite(trial) && trial > 0;
  if (pack.is_trial && trialOk) return { amount: trial, unit: pack.trial_duration_in };
  if (officialOk) return { amount: official, unit: pack.official_duration_in };
  if (trialOk) return { amount: trial, unit: pack.trial_duration_in };
  return { amount: 0, unit: '' };
}

function packageDurationDays(pack) {
  if (!pack) return null;
  const picked = chosenPackageDuration(pack);
  const unit = durationUnit(picked.unit);
  const fromUnit = unit ? daysFromAmount(picked.amount, unit) : null;
  if (fromUnit != null) return fromUnit;
  const named = daysFromPackageName(pack.package_name);
  const asHours = picked.amount > 0 ? picked.amount / 24 : null;
  if (named != null && (asHours == null || asHours * 2 < named)) return named;
  return asHours;
}

function planMatchingDays(days, connections) {
  if (days == null || !Number.isFinite(Number(days))) return null;
  const plans = db.prepare('SELECT * FROM plans WHERE is_active = 1').all();
  let best = null;
  let bestScore = Infinity;
  for (const item of plans) {
    const diff = Math.abs(Number(item.duration_days) - Number(days));
    const screenPenalty = connections && Number(item.screens) !== Number(connections) ? 0.001 : 0;
    const score = diff + screenPenalty;
    if (score < bestScore) {
      best = item;
      bestScore = score;
    }
  }
  return best;
}

// Sin horas en el paquete: la duración de Emby si se está creando a la vez,
// y si no el plan de 30 días (o 30 días si no hay planes).
function resolveXuiDays(packageRow, embyPlan) {
  const fromPackage = packageDurationDays(packageRow);
  if (fromPackage != null) return fromPackage;
  if (embyPlan && Number(embyPlan.duration_days) > 0) return Number(embyPlan.duration_days);
  const monthly = planMatchingDays(30);
  if (monthly) return Number(monthly.duration_days);
  return 30;
}

function expiryFromDays(days) {
  return toSqlDate(new Date(Date.now() + Number(days) * 24 * 3600 * 1000));
}

function extendByDays(sql, days) {
  const base = Math.max(Date.now(), sql ? parseSqlDate(sql).getTime() : Date.now());
  return toSqlDate(new Date(base + Number(days) * 24 * 3600 * 1000));
}

function xuiOptionMeta(pack) {
  const days = packageDurationDays(pack);
  const match = planMatchingDays(days != null ? days : 30, pack && pack.max_connections);
  return {
    days,
    fallbackDays: days == null ? (match ? Number(match.duration_days) : 30) : null,
    fallbackCost: match ? match.xui_credit_cost || 0 : 0,
    maxCost: match ? match.maxplayer_credit_cost || 0 : 0,
  };
}

// Emby usa credit_cost (como hasta ahora). XUI suma el precio del paquete si
// el admin lo fijó, y si no el del plan. Max Player es un extra del plan.
function quoteCost({ plan, xuiPlan, packageRow, emby, xui, maxplayer }) {
  const parts = [];
  let cost = 0;
  const xPlan = xuiPlan || plan;
  if (emby) {
    cost += plan.credit_cost;
    parts.push({ key: 'emby', label: 'Emby', amount: plan.credit_cost });
  }
  if (xui) {
    const amount = xuiCredit(xPlan, packageRow);
    cost += amount;
    parts.push({ key: 'xui', label: 'XUI', amount });
  }
  if (maxplayer) {
    const amount = xPlan.maxplayer_credit_cost || 0;
    cost += amount;
    parts.push({ key: 'maxplayer', label: 'Max Player', amount });
  }
  return { cost, parts };
}

function costForAccount(plan, account) {
  const packageRow = account.xui_package_id
    ? db.prepare('SELECT credit_cost FROM xui_packages WHERE id = ?').get(String(account.xui_package_id))
    : null;
  return quoteCost({
    plan,
    packageRow,
    emby: !!account.emby_user_id,
    xui: !!account.xui_line_id,
    maxplayer: !!account.maxplayer_user_id,
  });
}

function cachedXuiPackages() {
  return db.prepare('SELECT * FROM xui_packages WHERE is_listed = 1 ORDER BY package_name COLLATE NOCASE').all();
}

async function refreshXuiPackages() {
  const remote = await X().getPackages();
  const hide = db.prepare('UPDATE xui_packages SET is_listed = 0');
  const upsert = db.prepare(
    `INSERT INTO xui_packages (
       id, package_name, is_trial, is_official, trial_duration, official_duration,
       trial_duration_in, official_duration_in,
       max_connections, bouquets, is_listed, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       package_name = excluded.package_name,
       is_trial = excluded.is_trial,
       is_official = excluded.is_official,
       trial_duration = excluded.trial_duration,
       official_duration = excluded.official_duration,
       trial_duration_in = excluded.trial_duration_in,
       official_duration_in = excluded.official_duration_in,
       max_connections = excluded.max_connections,
       bouquets = excluded.bouquets,
       is_listed = 1,
       updated_at = datetime('now')`
  );
  db.transaction(() => {
    hide.run();
    for (const pack of remote) {
      upsert.run(
        pack.id,
        pack.package_name,
        pack.is_trial ? 1 : 0,
        pack.is_official ? 1 : 0,
        pack.trial_duration,
        pack.official_duration,
        pack.trial_duration_in || '',
        pack.official_duration_in || '',
        pack.max_connections,
        JSON.stringify(pack.bouquets || [])
      );
    }
  })();
  return cachedXuiPackages();
}

async function packagesForForm() {
  const xuiConfigured = X().isConfigured();
  const maxplayerConfigured = M().isConfigured();
  const hotplayerConfigured = H().isConfigured();
  if (!xuiConfigured) {
    return { packages: cachedXuiPackages(), notice: null, xuiConfigured, maxplayerConfigured, hotplayerConfigured };
  }
  try {
    const packages = await refreshXuiPackages();
    return { packages, notice: null, xuiConfigured, maxplayerConfigured, hotplayerConfigured };
  } catch (err) {
    const packages = cachedXuiPackages();
    const notice = packages.length
      ? 'No se pudo actualizar la lista de paquetes XUI. Se muestra la última copia guardada.'
      : `No se pudieron cargar los paquetes XUI: ${err.message}`;
    return { packages, notice, xuiConfigured, maxplayerConfigured, hotplayerConfigured };
  }
}

function setPackageCost(packageId, creditCost) {
  const row = db.prepare('SELECT id FROM xui_packages WHERE id = ?').get(String(packageId));
  if (!row) throw new BusinessError('Paquete no encontrado. Actualiza la lista desde XUI.');
  db.prepare('UPDATE xui_packages SET credit_cost = ? WHERE id = ?').run(creditCost, String(packageId));
}

function parseBouquets(text) {
  if (!text) return [];
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
}

async function loadPackage(packageId) {
  const id = String(packageId || '').trim();
  if (!id) throw new BusinessError('Elige un paquete de XUI');
  let row = db.prepare('SELECT * FROM xui_packages WHERE id = ?').get(id);
  if (!row && X().isConfigured()) {
    await refreshXuiPackages().catch(() => {});
    row = db.prepare('SELECT * FROM xui_packages WHERE id = ?').get(id);
  }
  if (!row) throw new BusinessError('Paquete XUI no válido');
  return row;
}

function lineConnections(plan, packageRow) {
  if (packageRow && packageRow.max_connections) return packageRow.max_connections;
  return plan.screens || 1;
}

function panelBouquets(value) {
  if (value == null) return '';
  const text = Array.isArray(value) ? JSON.stringify(value) : String(value).trim();
  if (!text || text === '[]' || text === 'null') return '';
  return text;
}

// Lo usan la contraseña, renovar, ampliar, reactivar y cambiar de plan.
// Los bouquets de la edición salen de get_line. Si aquí están vacíos no se
// mandan: edit_line los interpretaría como «sin canales».
function xuiEditFields(account, extra) {
  const fields = Object.assign({}, extra);
  const bouquets = panelBouquets(account && account.xui_bouquets);
  if (bouquets) fields.bouquets_selected = bouquets;
  return fields;
}

function loadOwned(accountId, actor) {
  const account = db.prepare("SELECT * FROM emby_accounts WHERE id = ? AND status != 'deleted'").get(accountId);
  if (!account) throw new BusinessError('Cuenta no encontrada');
  if (actor && actor.role === 'reseller' && account.owner_id !== actor.id) {
    throw new BusinessError('Esa cuenta no es tuya');
  }
  return account;
}

function hasHotPlayer(account) {
  return !!(account && (account.hotplayer_mac || account.player_kind === 'hotplayer'));
}

// Solo lo que de verdad falta. Un aviso viejo no cuenta: reintentar no debe
// volver a escribir una línea o una contraseña que ya están bien.
function pendingParts(account) {
  const parts = [];
  if (account.has_emby && !account.emby_user_id) parts.push('Emby');
  if (account.player_kind && !account.xui_line_id) parts.push('XUI');
  if (account.player_kind === 'maxplayer' && !account.maxplayer_user_id) parts.push('Max Player');
  else if (account.maxplayer_user_id && !account.maxplayer_list_ok) parts.push('lista de Max Player');
  if (hasHotPlayer(account) && !account.hotplayer_ok) parts.push('HotPlayer');
  return parts;
}

function needsWork(account) {
  return pendingParts(account).length > 0;
}

function xuiPlaylistUrl(username, password) {
  if (!config.xuiPublicUrl || !username || !password) return null;
  const base = config.xuiPublicUrl.replace(/\/+$/, '');
  const user = encodeURIComponent(username);
  const pass = encodeURIComponent(password);
  return `${base}/get.php?username=${user}&password=${pass}&type=m3u_plus&output=ts`;
}

function formatClientDate(sql, withTime) {
  if (!sql) return '';
  if (!withTime) return String(sql).slice(0, 10);
  const date = parseSqlDate(sql);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const pick = (type) => {
    const part = parts.find((item) => item.type === type);
    return part ? part.value : '';
  };
  const hour = pick('hour') === '24' ? '00' : pick('hour');
  return `${pick('year')}-${pick('month')}-${pick('day')} ${hour}:${pick('minute')}`;
}

function buildWelcomeMessage(card) {
  const password = card.password || 'la que ya tienes';
  const lines = ['🎬 ¡Bienvenido a Totalflix!', ''];
  const both = card.hasEmby && card.hasXui;
  if (card.hasEmby) {
    lines.push('📺 Emby');
    lines.push(`Servidor: ${card.embyPublicUrl || config.embyPublicUrl}`);
    lines.push('Puerto: dejar vacío');
    lines.push(`Usuario: ${card.username}`);
    lines.push(`Contraseña: ${password}`);
    if (card.screens) lines.push(`Pantallas: ${card.screens}`);
    if (both) lines.push(`📅 Vence: ${formatClientDate(card.embyExpiresAt || card.expiresAt)}`);
    lines.push('');
  }
  const isMax = !!(card.hasMaxPlayer || card.playerKind === 'maxplayer');
  const isHot = !!(card.hasHotPlayer || card.playerKind === 'hotplayer');
  if (card.hasXui || card.playerKind) {
    if (isHot && !isMax) {
      lines.push('📺 HotPlayer');
      lines.push('La lista ya está cargada en tu tele.');
      lines.push('Abre la app HotPlayer y reproduce. No hace falta usuario ni contraseña.');
      lines.push(`📅 Vence: ${formatClientDate(card.xuiExpiresAt || card.expiresAt, true)}`);
      lines.push('');
    } else {
      lines.push('📡 TOTALFLIX');
      lines.push(`Usuario: ${card.username}`);
      lines.push(`Contraseña: ${password}`);
      lines.push(`📅 Vence: ${formatClientDate(card.xuiExpiresAt || card.expiresAt, true)}`);
      lines.push('');
      if (isHot) {
        lines.push('📺 HotPlayer');
        lines.push('La lista también está cargada en tu tele. Abre la app HotPlayer.');
        lines.push('');
      }
    }
  }
  if (card.plan) lines.push(`📦 Plan: ${card.plan}`);
  if (card.hasEmby && !card.hasXui) lines.push(`📅 Vence: ${formatClientDate(card.embyExpiresAt || card.expiresAt)}`);
  return lines.join('\n').trim();
}

function connectionCard(accountId, actor) {
  const account = db
    .prepare(
      `SELECT a.*, p.name AS plan_name, p.screens AS plan_screens
       FROM emby_accounts a LEFT JOIN plans p ON p.id = a.plan_id
       WHERE a.id = ? AND a.status != 'deleted'`
    )
    .get(accountId);
  if (!account) throw new BusinessError('Cuenta no encontrada');
  if (actor && actor.role === 'reseller' && account.owner_id !== actor.id) {
    throw new BusinessError('Esa cuenta no es tuya');
  }
  const password = account.password_enc ? secret.decrypt(account.password_enc) : null;
  const embyServer = embyServerFor(account);
  const card = {
    mode: 'resend',
    username: account.username,
    password,
    plan: account.plan_name,
    screens: account.screens != null ? account.screens : account.plan_screens,
    expiresAt: account.expires_at,
    embyExpiresAt: account.emby_expires_at,
    xuiExpiresAt: account.xui_expires_at,
    hasEmby: !!account.emby_user_id,
    embyServerName: embyServer ? embyServer.name : '',
    embyPublicUrl: embyServer && embyServer.publicUrl ? embyServer.publicUrl : config.embyPublicUrl,
    hasXui: !!account.xui_line_id,
    hasMaxPlayer: !!account.maxplayer_user_id,
    hasHotPlayer: hasHotPlayer(account),
    hotplayerMac: account.hotplayer_mac || '',
    playerKind: account.player_kind,
    packageName: account.xui_package_name,
    xuiPublicUrl: config.xuiPublicUrl || '',
    m3u: xuiPlaylistUrl(account.username, password),
    provisionError: account.provision_error,
  };
  card.message = buildWelcomeMessage(card);
  return card;
}

function connectionData(accountId, actor) {
  return connectionCard(accountId, actor);
}

async function compensate(made) {
  if (made.mpId) await M().deleteUser(made.mpId).catch(() => {});
  if (made.xuiId) await X().deleteLine(made.xuiId).catch(() => {});
  if (made.embyId) await E(made.embyServer || '1').deleteUser(made.embyId).catch(() => {});
  // La lista de HotPlayer no se deshace: no usamos /delete-playlists.
}

function partialMessage(made, want, err) {
  const done = [];
  const pending = [];
  if (made.embyId) done.push('Emby');
  else if (want.emby) pending.push('Emby');
  if (made.xuiId) done.push('XUI');
  else if (want.xui) pending.push('XUI');
  if (made.mpId) done.push('Max Player');
  else if (want.playerKind === 'maxplayer') pending.push('Max Player');
  if (made.hotOk) done.push('HotPlayer');
  else if (want.hotplayer) pending.push('HotPlayer');
  const failed = pending.join(' y ') || 'un servicio';
  const ready = done.length ? `Ya está hecho: ${done.join(', ')}. ` : '';
  return (
    `No se completó ${failed}: ${err.message}. ${ready}` +
    'Pulsa Reintentar lo que falta: no se crea otra línea y no se vuelve a cobrar.'
  );
}

async function existingXuiLine(username) {
  if (typeof X().findLineByUsername !== 'function') return null;
  const found = await X().findLineByUsername(username);
  if (!found || !found.id) return null;
  return String(found.id);
}

// La línea ya existe en XUI (el alta anterior llegó, pero la respuesta se perdió).
// Se reutiliza ese id y se deja la contraseña y la fecha que acaba de pedir el
// revendedor. No se llama a create_line.
async function claimExistingXuiLine(id, { username, password, expDate, maxConnections, bouquets }) {
  const fields = {
    username,
    password,
    exp_date: expDate,
    max_connections: maxConnections,
    enabled: 1,
    admin_enabled: 1,
  };
  const packed = panelBouquets(bouquets);
  if (packed) fields.bouquets_selected = packed;
  await X().editLine(id, fields);
  return String(id);
}

// Alta. services omitido = solo Emby, el comportamiento de siempre.
async function createAccount({ username, password, planId, owner, notes, services }) {
  username = String(username || '').trim();
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) {
    throw new BusinessError('Usuario inválido: 3-32 caracteres, solo letras, números, punto, guion y guion bajo');
  }
  if (!password || password.length < 4) {
    throw new BusinessError('La contraseña debe tener al menos 4 caracteres');
  }
  const want = wantFromServices(services);
  if (!want.emby && !want.xui) throw new BusinessError('Activa Emby, XUI o los dos');
  if (want.playerKind === 'maxplayer' && !M().isConfigured()) {
    throw new BusinessError('Max Player no está configurado. Revisa MAXPLAYER_API_KEY y MAXPLAYER_DOMAIN_ID.');
  }
  if (want.hotplayer) want.mac = assertHotReady(want.mac);
  if (want.xui && !X().isConfigured()) {
    throw new BusinessError('XUI no está configurado. Revisa XUI_API_URL y XUI_API_KEY.');
  }

  let embyPlan = null;
  if (want.emby) {
    want.embyServer = embyServerKey(want.embyServer);
    embyPlan = db.prepare('SELECT * FROM plans WHERE id = ? AND is_active = 1').get(planId);
    if (!embyPlan) throw new BusinessError('Plan no válido');
  }
  const taken = db.prepare('SELECT 1 FROM emby_accounts WHERE username = ?').get(username);
  if (taken) throw new BusinessError('Ese nombre de usuario ya existe en el panel');

  const packageRow = want.xui ? await loadPackage(want.packageId) : null;
  const xuiDays = want.xui ? resolveXuiDays(packageRow, embyPlan) : null;
  const xuiPlan = want.xui ? (planMatchingDays(xuiDays, packageRow && packageRow.max_connections) || embyPlan) : null;
  // El plan explícito solo pone el precio de reserva y el extra de Max Player.
  // La caducidad de la línea la marca el paquete.
  const explicitPlan = embyPlan
    || (planId ? db.prepare('SELECT * FROM plans WHERE id = ? AND is_active = 1').get(planId) : null);
  const plan = explicitPlan
    || xuiPlan
    || db.prepare('SELECT * FROM plans WHERE is_active = 1 ORDER BY duration_days, id LIMIT 1').get();
  if (!plan) throw new BusinessError('Plan no válido');
  const pricingPlan = explicitPlan || xuiPlan || plan;
  const quoted = quoteCost({
    plan: embyPlan || pricingPlan,
    xuiPlan: pricingPlan,
    packageRow,
    emby: want.emby,
    xui: want.xui,
    maxplayer: want.playerKind === 'maxplayer',
  });
  if (owner.role === 'reseller' && owner.credits < quoted.cost) {
    throw new BusinessError(`Créditos insuficientes: esta alta cuesta ${quoted.cost} y tienes ${owner.credits}`);
  }

  const embyExpiresAt = want.emby ? expiryFromDays(embyPlan.duration_days) : null;
  const xuiExpiresAt = want.xui ? expiryFromDays(xuiDays) : null;
  const clock = [embyExpiresAt, xuiExpiresAt].filter(Boolean).sort()[0];
  const expiresAt = clock;
  const made = { embyId: null, xuiId: null, mpId: null, listOk: 0, domainId: null, hotMac: null, hotOk: 0 };

  try {
    if (want.emby) {
      made.embyServer = want.embyServer;
      const embyUser = await E(want.embyServer).createUser(username, password);
      made.embyId = embyUser.Id;
      try {
        const patch = { SimultaneousStreamLimit: plan.screens || 1, ...(await activeLibrariesPatch(want.embyServer)) };
        await E(want.embyServer).updatePolicy(embyUser.Id, patch);
      } catch (err) {
        await E(want.embyServer).deleteUser(embyUser.Id).catch(() => {});
        made.embyId = null;
        throw err;
      }
    }
    if (want.xui) {
      const already = await existingXuiLine(username);
      if (already) {
        made.xuiId = await claimExistingXuiLine(already, {
          username,
          password,
          expDate: xuiExpiresAt,
          maxConnections: lineConnections(plan, packageRow),
          bouquets: parseBouquets(packageRow.bouquets),
        });
      } else {
        const line = await X().createLine({
          username,
          password,
          expDate: xuiExpiresAt,
          maxConnections: lineConnections(plan, packageRow),
          packageId: packageRow.id,
          isTrial: !!packageRow.is_trial,
          bouquets: parseBouquets(packageRow.bouquets),
        });
        made.xuiId = line.id;
      }
    }
    if (want.playerKind === 'maxplayer') {
      const created = await M().provisionUser({
        username,
        password,
        iptvUser: username,
        iptvPass: password,
        domainId: config.maxplayerDomainId,
      });
      made.mpId = created.userId;
      made.listOk = 1;
      made.domainId = String(config.maxplayerDomainId || '');
    }
    if (want.hotplayer) {
      made.hotMac = want.mac;
      await H().addPlaylist(want.mac, { username, password });
      made.hotOk = 1;
    }
  } catch (err) {
    if (!made.embyId && !made.xuiId && !made.mpId) throw err;
    const message = partialMessage(made, want, err);
    console.error(`[provision] ${username}: ${message}`);
    try {
      const id = persistNewAccount({
        username,
        password,
        owner,
        plan,
        notes,
        expiresAt: clock,
        embyExpiresAt,
        xuiExpiresAt,
        want,
        packageRow,
        made,
        cost: quoted.cost,
        provisionError: message,
      });
      return { id, expiresAt, plan, provisionError: message, cost: quoted.cost };
    } catch (saveErr) {
      await compensate(made);
      throw saveErr;
    }
  }

  try {
    const id = persistNewAccount({
      username,
      password,
      owner,
      plan,
      notes,
      expiresAt: clock,
      embyExpiresAt,
      xuiExpiresAt,
      want,
      packageRow,
      made,
      cost: quoted.cost,
      provisionError: null,
    });
    return { id, expiresAt, plan, provisionError: null, cost: quoted.cost };
  } catch (err) {
    await compensate(made);
    throw err;
  }
}

function persistNewAccount({
  username,
  password,
  owner,
  plan,
  notes,
  expiresAt,
  embyExpiresAt,
  xuiExpiresAt,
  want,
  packageRow,
  made,
  cost,
  provisionError,
}) {
  const passwordHash = bcrypt.hashSync(password, 10);
  const bouquets = packageRow ? JSON.stringify(parseBouquets(packageRow.bouquets)) : null;
  const insertTx = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO emby_accounts (
           emby_user_id, username, password_hash, password_enc, owner_id, plan_id, expires_at, status, notes,
           has_emby, emby_server_key, xui_line_id, xui_package_id, xui_package_name, xui_bouquets, player_kind,
           maxplayer_user_id, maxplayer_list_ok, maxplayer_domain_id, hotplayer_mac, hotplayer_ok,
           provision_error, emby_expires_at, xui_expires_at, is_trial
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        made.embyId,
        username,
        passwordHash,
        secret.encrypt(password),
        owner.id,
        plan.id,
        expiresAt,
        notes || null,
        want.emby ? 1 : 0,
        want.emby ? want.embyServer || '1' : null,
        made.xuiId,
        packageRow ? packageRow.id : null,
        packageRow ? packageRow.package_name : null,
        bouquets && bouquets !== '[]' ? bouquets : null,
        want.playerKind,
        made.mpId,
        made.listOk ? 1 : 0,
        made.domainId || null,
        made.hotMac || null,
        made.hotOk ? 1 : 0,
        provisionError,
        embyExpiresAt,
        xuiExpiresAt,
        packageRow && packageRow.is_trial ? 1 : 0
      );
    if (owner.role === 'reseller') {
      deductCredits(owner.id, cost, 'create_account', info.lastInsertRowid, owner.id);
    }
    return info.lastInsertRowid;
  });
  return insertTx();
}

async function pushPassword(account, password) {
  const errors = [];
  if (account.emby_user_id) {
    try {
      await E(account).setPassword(account.emby_user_id, password);
    } catch (err) {
      errors.push(`Emby: ${err.message}`);
    }
  }
  if (account.xui_line_id) {
    try {
      await X().editLine(account.xui_line_id, xuiEditFields(account, { password }));
    } catch (err) {
      errors.push(`XUI: ${err.message}`);
    }
  }
  if (account.maxplayer_user_id) {
    try {
      await M().changePassword(account.maxplayer_user_id, password);
      await M().attachPlaylist(account.maxplayer_user_id, {
        domainId: account.maxplayer_domain_id || config.maxplayerDomainId,
        iptvUsername: account.username,
        iptvPassword: password,
      });
    } catch (err) {
      errors.push(`Max Player: ${err.message}`);
    }
  }
  if (account.hotplayer_mac) {
    try {
      await H().addPlaylist(account.hotplayer_mac, {
        username: account.username,
        password,
      });
    } catch (err) {
      errors.push(`HotPlayer: ${err.message}`);
    }
  }
  return errors;
}

function hotplayerOkAfter(account, errors) {
  if (!account.hotplayer_mac) return null;
  return errors.some((item) => String(item).startsWith('HotPlayer')) ? 0 : 1;
}

function saveProgress(accountId, fields) {
  const sets = [];
  const params = [];
  for (const [key, value] of Object.entries(fields)) {
    sets.push(`${key} = ?`);
    params.push(value);
  }
  params.push(accountId);
  db.prepare(`UPDATE emby_accounts SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

// Reintenta solo el servicio que no llegó a crearse. No reescribe lo que ya
// funciona y no descuenta créditos.
async function retryProvision({ accountId, actor }) {
  let account = loadOwned(accountId, actor);
  if (!needsWork(account)) throw new BusinessError('Esta cuenta no tiene nada pendiente');
  const password = account.password_enc ? secret.decrypt(account.password_enc) : null;
  const missing =
    (account.has_emby && !account.emby_user_id) ||
    (account.player_kind && !account.xui_line_id) ||
    (account.player_kind === 'maxplayer' && !account.maxplayer_user_id);
  if (missing && !password) {
    throw new BusinessError('No hay contraseña guardada para reintentar. Pon una nueva: a partir de ahí se puede sincronizar.');
  }

  const plan = account.plan_id ? db.prepare('SELECT * FROM plans WHERE id = ?').get(account.plan_id) : null;
  const errors = [];

  if (account.has_emby && !account.emby_user_id) {
    try {
      const user = await E(account).createUser(account.username, password);
      const patch = { SimultaneousStreamLimit: (plan && plan.screens) || 1, ...(await activeLibrariesPatch(account)) };
      if (account.status === 'expired') Object.assign(patch, await expiredPolicyPatch(account));
      await E(account).updatePolicy(user.Id, patch);
      saveProgress(account.id, {
        emby_user_id: user.Id,
        has_emby: 1,
        emby_server_key: account.emby_server_key || '1',
      });
      account = loadOwned(account.id, actor);
    } catch (err) {
      errors.push(`Emby: ${err.message}`);
    }
  }

  if (account.player_kind && !account.xui_line_id) {
    try {
      const packageRow = await loadPackage(account.xui_package_id);
      const already = await existingXuiLine(account.username);
      const lineId = already
        ? await claimExistingXuiLine(already, {
            username: account.username,
            password,
            expDate: account.xui_expires_at || account.expires_at,
            maxConnections: lineConnections(plan || { screens: 1 }, packageRow),
            bouquets: parseBouquets(packageRow.bouquets),
          })
        : (await X().createLine({
            username: account.username,
            password,
            expDate: account.xui_expires_at || account.expires_at,
            maxConnections: lineConnections(plan || { screens: 1 }, packageRow),
            packageId: packageRow.id,
            isTrial: !!packageRow.is_trial,
            bouquets: parseBouquets(packageRow.bouquets),
          })).id;
      saveProgress(account.id, {
        xui_line_id: lineId,
        xui_package_id: packageRow.id,
        xui_package_name: packageRow.package_name,
        xui_bouquets: packageRow.bouquets || null,
      });
      if (account.status === 'expired') await X().disableLine(lineId);
      account = loadOwned(account.id, actor);
    } catch (err) {
      errors.push(`XUI: ${err.message}`);
    }
  }

  if (account.player_kind === 'maxplayer' && account.xui_line_id && !account.maxplayer_user_id) {
    try {
      let userId = null;
      if (typeof M().findUserId === 'function') {
        userId = await M().findUserId(account.username);
      }
      if (userId) {
        await M().attachPlaylist(userId, {
          domainId: config.maxplayerDomainId,
          iptvUsername: account.username,
          iptvPassword: password,
        });
      } else {
        const created = await M().provisionUser({
          username: account.username,
          password,
          iptvUser: account.username,
          iptvPass: password,
          domainId: config.maxplayerDomainId,
        });
        userId = created.userId;
      }
      saveProgress(account.id, {
        maxplayer_user_id: userId,
        maxplayer_list_ok: 1,
        maxplayer_domain_id: config.maxplayerDomainId || null,
      });
      account = loadOwned(account.id, actor);
    } catch (err) {
      errors.push(`Max Player: ${err.message}`);
    }
  } else if (account.maxplayer_user_id && !account.maxplayer_list_ok && password) {
    try {
      await M().attachPlaylist(account.maxplayer_user_id, {
        domainId: account.maxplayer_domain_id || config.maxplayerDomainId,
        iptvUsername: account.username,
        iptvPassword: password,
      });
      saveProgress(account.id, { maxplayer_list_ok: 1 });
      account = loadOwned(account.id, actor);
    } catch (err) {
      errors.push(`Lista Max Player: ${err.message}`);
    }
  }

  if (hasHotPlayer(account) && !account.hotplayer_ok && account.hotplayer_mac) {
    if (!password) {
      errors.push('HotPlayer: no hay contraseña guardada para recargar la lista');
    } else {
      try {
        await H().addPlaylist(account.hotplayer_mac, {
          username: account.username,
          password,
        });
        saveProgress(account.id, { hotplayer_ok: 1 });
        account = loadOwned(account.id, actor);
      } catch (err) {
        errors.push(`HotPlayer: ${err.message}`);
      }
    }
  } else if (hasHotPlayer(account) && !account.hotplayer_ok && !account.hotplayer_mac) {
    errors.push('HotPlayer: falta la MAC');
  }

  const pending = errors.length
    ? `Sigue pendiente: ${errors.join(' · ')}. Pulsa Reintentar; no se vuelve a cobrar.`
    : null;
  saveProgress(account.id, { provision_error: pending });
  if (pending) console.error(`[provision] ${account.username}: ${pending}`);
  return { provisionError: pending };
}

// Renovación: extiende la caducidad desde max(ahora, caducidad actual)
// y aplica la fecha en cada sistema donde la cuenta ya existe.
async function renewAccount({ accountId, planId, actor }) {
  const account = loadOwned(accountId, actor);
  const plan = db.prepare('SELECT * FROM plans WHERE id = ? AND is_active = 1').get(planId);
  if (!plan) throw new BusinessError('Plan no válido');
  const quoted = costForAccount(plan, account);
  if (actor.role === 'reseller' && actor.credits < quoted.cost) {
    throw new BusinessError(`Créditos insuficientes: el plan cuesta ${quoted.cost} y tienes ${actor.credits}`);
  }

  const embyExpiry = account.emby_user_id ? extendDate(account.emby_expires_at || account.expires_at, plan) : null;
  const xuiExpiry = account.xui_line_id ? extendDate(account.xui_expires_at || account.expires_at, plan) : null;
  const newExpiry = [embyExpiry, xuiExpiry].filter(Boolean).sort()[0] || extendDate(account.expires_at, plan);
  await renewRemotes(account, plan, { embyExpiry, xuiExpiry });

  const renewTx = db.transaction(() => {
    db.prepare(
      `UPDATE emby_accounts
       SET expires_at = ?, status = 'active', plan_id = ?,
           emby_expires_at = COALESCE(?, emby_expires_at),
           xui_expires_at = COALESCE(?, xui_expires_at),
           emby_cut = CASE WHEN ? IS NULL THEN emby_cut ELSE 0 END,
           xui_cut = CASE WHEN ? IS NULL THEN xui_cut ELSE 0 END
       WHERE id = ?`
    ).run(newExpiry, plan.id, embyExpiry, xuiExpiry, embyExpiry, xuiExpiry, account.id);
    if (actor.role === 'reseller') {
      deductCredits(actor.id, quoted.cost, 'renew', account.id, actor.id);
    }
  });
  renewTx();
  return newExpiry;
}

function extendDate(sql, plan) {
  const base = Math.max(Date.now(), sql ? parseSqlDate(sql).getTime() : Date.now());
  return toSqlDate(new Date(base + plan.duration_days * 24 * 3600 * 1000));
}

function clockFrom(account) {
  const dates = [];
  if (account.emby_user_id || account.has_emby) dates.push(account.emby_expires_at || account.expires_at);
  if (account.xui_line_id || account.player_kind) dates.push(account.xui_expires_at || account.expires_at);
  const present = dates.filter(Boolean);
  if (!present.length) return account.expires_at;
  const future = present.filter((value) => parseSqlDate(value).getTime() > Date.now());
  const pool = future.length ? future : present;
  return pool.slice().sort()[future.length ? 0 : pool.length - 1];
}

async function renewRemotes(account, plan, dates) {
  const errors = [];
  if (account.emby_user_id) {
    try {
      const policyPatch = { SimultaneousStreamLimit: plan.screens || 1 };
      if (account.status === 'expired') Object.assign(policyPatch, await restoredPolicyPatch(account));
      await E(account).updatePolicy(account.emby_user_id, policyPatch);
    } catch (err) {
      errors.push(`Emby: ${err.message}`);
    }
  }
  if (account.xui_line_id) {
    try {
      const packageRow = account.xui_package_id
        ? db.prepare('SELECT max_connections FROM xui_packages WHERE id = ?').get(String(account.xui_package_id))
        : null;
      const fields = { exp_date: formatExpDate(dates.xuiExpiry || account.xui_expires_at || account.expires_at) };
      if (!packageRow || !packageRow.max_connections) fields.max_connections = plan.screens || 1;
      await X().editLine(account.xui_line_id, xuiEditFields(account, fields));
      await X().enableLine(account.xui_line_id);
    } catch (err) {
      errors.push(`XUI: ${err.message}`);
    }
  }
  if (account.maxplayer_user_id) {
    const password = account.password_enc ? secret.decrypt(account.password_enc) : null;
    if (password && config.maxplayerDomainId) {
      try {
        await M().attachPlaylist(account.maxplayer_user_id, {
          domainId: account.maxplayer_domain_id || config.maxplayerDomainId,
          iptvUsername: account.username,
          iptvPassword: password,
        });
      } catch (err) {
        errors.push(`Max Player: ${err.message}`);
      }
    }
  }
  if (errors.length) {
    throw new BusinessError(
      `No se pudo renovar en todos los servicios: ${errors.join(' · ')}. No se han cobrado créditos ni se ha cambiado la fecha.`
    );
  }
}

async function changePassword({ accountId, newPassword, actor }) {
  const account = loadOwned(accountId, actor);
  if (!newPassword || newPassword.length < 4) {
    throw new BusinessError('La contraseña debe tener al menos 4 caracteres');
  }
  const targets = [account.emby_user_id, account.xui_line_id, account.maxplayer_user_id, account.hotplayer_mac].filter(Boolean).length;
  const errors = await pushPassword(account, newPassword);
  const hotOk = hotplayerOkAfter(account, errors);
  if (errors.length === 0) {
    db.prepare(
      `UPDATE emby_accounts
       SET password_hash = ?, password_enc = ?, provision_error = ?,
           hotplayer_ok = COALESCE(?, hotplayer_ok)
       WHERE id = ?`
    ).run(
      bcrypt.hashSync(newPassword, 10),
      secret.encrypt(newPassword),
      needsWork(Object.assign({}, account, { provision_error: null, hotplayer_ok: hotOk == null ? account.hotplayer_ok : hotOk }))
        ? account.provision_error
        : null,
      hotOk,
      account.id
    );
    return;
  }
  if (targets === 0 || errors.length < targets) {
    const message = `La contraseña no llegó a todos los servicios: ${errors.join(' · ')}. Pulsa Reintentar.`;
    db.prepare(
      `UPDATE emby_accounts
       SET password_hash = ?, password_enc = ?, provision_error = ?,
           hotplayer_ok = COALESCE(?, hotplayer_ok)
       WHERE id = ?`
    ).run(bcrypt.hashSync(newPassword, 10), secret.encrypt(newPassword), message, hotOk, account.id);
    throw new BusinessError(message);
  }
  throw new BusinessError(`No se pudo cambiar la contraseña: ${errors.join(' · ')}`);
}

function accountScreenCount(account, planRow) {
  if (account.screens != null && account.screens !== '') return Number(account.screens);
  if (planRow && planRow.screens != null) return Number(planRow.screens);
  if (account.plan_screens != null) return Number(account.plan_screens);
  return 1;
}

function remainingDays(sql) {
  if (!sql) return null;
  const ms = parseSqlDate(sql).getTime() - Date.now();
  if (!Number.isFinite(ms)) return null;
  return Math.max(ms / (24 * 3600 * 1000), 0);
}

function suggestEmbyPlanId(account) {
  const days = remainingDays(account.xui_expires_at);
  if (days == null) return account.plan_id || null;
  const match = planMatchingDays(days, accountScreenCount(account));
  return (match && match.id) || account.plan_id || null;
}

function suggestXuiPackageId(account, packages) {
  const list = packages || [];
  if (!list.length) return '';
  const screens = accountScreenCount(account);
  const days = remainingDays(account.emby_expires_at);
  if (days == null) {
    const current = list.find((pack) => String(pack.id) === String(account.xui_package_id || ''));
    return String((current || list[0]).id);
  }
  let best = list[0];
  let bestScore = Infinity;
  for (const pack of list) {
    const packDays = packageDurationDays(pack);
    const diff = packDays == null ? Math.abs(Number(days) - 30) : Math.abs(Number(packDays) - Number(days));
    const screenPenalty = screens && pack.max_connections && Number(pack.max_connections) !== Number(screens) ? 0.001 : 0;
    const score = diff + screenPenalty;
    if (score < bestScore) {
      best = pack;
      bestScore = score;
    }
  }
  return String(best.id);
}

function panelUsernameTaken(username, accountId) {
  return db
    .prepare(
      `SELECT id FROM emby_accounts
       WHERE username = ? COLLATE NOCASE AND id != ? AND status != 'deleted'`
    )
    .get(username, accountId);
}

// Cambia usuario, contraseña, conexiones y notas. Los servicios se actualizan
// antes que la fila. Si uno falla, se deshace lo ya aplicado y la BD no cambia.
async function editAccount({ accountId, username, password, screens, notes, actor }) {
  const account = loadOwned(accountId, actor);
  const planRow = account.plan_id
    ? db.prepare('SELECT screens FROM plans WHERE id = ?').get(account.plan_id)
    : null;
  const currentScreens = accountScreenCount(account, planRow);
  const nextUser = username == null ? account.username : String(username).trim();
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(nextUser)) {
    throw new BusinessError('Usuario inválido: 3-32 caracteres, solo letras, números, punto, guion y guion bajo');
  }
  const passwordText = password == null ? '' : String(password);
  const changingPassword = passwordText.length > 0;
  if (changingPassword && passwordText.length < 4) {
    throw new BusinessError('La contraseña debe tener al menos 4 caracteres');
  }
  let nextScreens = currentScreens;
  const screensText = screens == null ? '' : String(screens).trim();
  if (screensText !== '') {
    if (!/^\d+$/.test(screensText)) {
      throw new BusinessError('Las conexiones deben ser un número entre 1 y 20');
    }
    nextScreens = parseInt(screensText, 10);
    if (nextScreens < 1 || nextScreens > 20) {
      throw new BusinessError('Las conexiones deben ser un número entre 1 y 20');
    }
  }
  const nextNotes = notes === undefined ? account.notes : String(notes).trim() || null;
  const nameChanged = nextUser !== account.username;
  const screensChanged = nextScreens !== currentScreens;
  const notesChanged = (nextNotes || null) !== (account.notes || null);
  const currentPassword = account.password_enc ? secret.decrypt(account.password_enc) : null;
  const nextPassword = changingPassword ? passwordText : currentPassword;

  if (nameChanged && panelUsernameTaken(nextUser, account.id)) {
    throw new BusinessError('Ese usuario ya existe en el panel. No se ha cambiado la cuenta.');
  }
  if (nameChanged && X().isConfigured()) {
    let line = null;
    try {
      line = await X().findLineByUsername(nextUser);
    } catch (err) {
      throw new BusinessError(`No se pudo comprobar el usuario en XUI (${err.message}). No se ha cambiado la cuenta.`);
    }
    if (line && String(line.id) !== String(account.xui_line_id || '')) {
      throw new BusinessError('Ese usuario ya existe en XUI. No se ha cambiado la cuenta.');
    }
  }

  const targets = [account.emby_user_id, account.xui_line_id, account.maxplayer_user_id].filter(Boolean);
  if (changingPassword && !currentPassword && targets.length > 1) {
    throw new BusinessError('No hay contraseña anterior guardada. No se cambia nada para no dejar los servicios distintos.');
  }
  const touchPlaylist = !!(account.maxplayer_user_id && (nameChanged || changingPassword));
  if (touchPlaylist) {
    if (!nextPassword) {
      throw new BusinessError('No hay contraseña guardada. Escríbela para poder actualizar Max Player. No se ha cambiado la cuenta.');
    }
    if (!(account.maxplayer_domain_id || config.maxplayerDomainId)) {
      throw new BusinessError('Falta el dominio de Max Player para actualizar la lista. No se ha cambiado la cuenta.');
    }
  }
  const touchHot = !!(account.hotplayer_mac && (nameChanged || changingPassword));
  if (touchHot) {
    if (!nextPassword) {
      throw new BusinessError('No hay contraseña guardada. Escríbela para poder actualizar HotPlayer. No se ha cambiado la cuenta.');
    }
    if (!H().isConfigured()) {
      throw new BusinessError('HotPlayer no está configurado. No se ha cambiado la cuenta.');
    }
  }

  const applied = {
    xui: false,
    embyName: false,
    embyPassword: false,
    embyScreens: false,
    mpPassword: false,
    mpPlaylist: false,
    mpScreens: false,
    hotPlaylist: false,
  };

  async function rollback() {
    const stuck = [];
    async function undo(label, fn) {
      try {
        await fn();
      } catch (err) {
        stuck.push(`${label}: ${err.message}`);
      }
    }
    if (applied.mpScreens) {
      await undo('Max Player', () => M().setDeviceLimit(account.maxplayer_user_id, currentScreens));
    }
    if (applied.mpPassword && currentPassword) {
      await undo('Max Player', () => M().changePassword(account.maxplayer_user_id, currentPassword));
    }
    if (applied.mpPlaylist && currentPassword) {
      await undo('Max Player', () =>
        M().attachPlaylist(account.maxplayer_user_id, {
          domainId: account.maxplayer_domain_id || config.maxplayerDomainId,
          iptvUsername: account.username,
          iptvPassword: currentPassword,
        })
      );
    }
    if (applied.hotPlaylist && currentPassword) {
      await undo('HotPlayer', () =>
        H().addPlaylist(account.hotplayer_mac, {
          username: account.username,
          password: currentPassword,
        })
      );
    }
    if (applied.embyScreens) {
      await undo('Emby', () => E(account).setStreamLimit(account.emby_user_id, currentScreens));
    }
    if (applied.embyPassword && currentPassword) {
      await undo('Emby', () => E(account).setPassword(account.emby_user_id, currentPassword));
    }
    if (applied.embyName) {
      await undo('Emby', () => E(account).renameUser(account.emby_user_id, account.username));
    }
    if (applied.xui) {
      const back = {};
      if (nameChanged) back.username = account.username;
      if (changingPassword && currentPassword) back.password = currentPassword;
      if (screensChanged) back.max_connections = currentScreens;
      await undo('XUI', () => X().editLine(account.xui_line_id, xuiEditFields(account, back)));
    }
    return stuck;
  }

  function failure(label, err, stuck) {
    const why = err && err.message ? err.message : 'error';
    if (stuck.length) {
      return new BusinessError(
        `Falló ${label} (${why}). No se pudo deshacer: ${stuck.join(' · ')}. El panel sigue con el usuario ${account.username} y la contraseña anterior.`
      );
    }
    return new BusinessError(`Falló ${label} (${why}). No se ha cambiado la cuenta en el panel.`);
  }

  async function runStep(label, fn) {
    try {
      await fn();
    } catch (err) {
      throw failure(label, err, await rollback());
    }
  }

  const remote = nameChanged || changingPassword || screensChanged;
  if (remote && account.xui_line_id) {
    await runStep('XUI', async () => {
      const fields = {};
      if (nameChanged) fields.username = nextUser;
      if (changingPassword) fields.password = nextPassword;
      if (screensChanged) fields.max_connections = nextScreens;
      await X().editLine(account.xui_line_id, xuiEditFields(account, fields));
      applied.xui = true;
    });
  }
  if (remote && account.emby_user_id) {
    await runStep('Emby', async () => {
      if (nameChanged) {
        await E(account).renameUser(account.emby_user_id, nextUser);
        applied.embyName = true;
      }
      if (changingPassword) {
        await E(account).setPassword(account.emby_user_id, nextPassword);
        applied.embyPassword = true;
      }
      if (screensChanged) {
        await E(account).setStreamLimit(account.emby_user_id, nextScreens);
        applied.embyScreens = true;
      }
    });
  }
  if (remote && account.maxplayer_user_id) {
    await runStep('Max Player', async () => {
      if (changingPassword) {
        await M().changePassword(account.maxplayer_user_id, nextPassword);
        applied.mpPassword = true;
      }
      if (nameChanged || changingPassword) {
        await M().attachPlaylist(account.maxplayer_user_id, {
          domainId: account.maxplayer_domain_id || config.maxplayerDomainId,
          iptvUsername: nextUser,
          iptvPassword: nextPassword,
        });
        applied.mpPlaylist = true;
      }
      if (screensChanged) {
        await M().setDeviceLimit(account.maxplayer_user_id, nextScreens);
        applied.mpScreens = true;
      }
    });
  }
  if ((nameChanged || changingPassword) && account.hotplayer_mac) {
    await runStep('HotPlayer', async () => {
      await H().addPlaylist(account.hotplayer_mac, {
        username: nextUser,
        password: nextPassword,
      });
      applied.hotPlaylist = true;
    });
  }

  const sets = [];
  const params = [];
  if (nameChanged) {
    sets.push('username = ?');
    params.push(nextUser);
  }
  if (changingPassword) {
    sets.push('password_hash = ?', 'password_enc = ?');
    params.push(bcrypt.hashSync(nextPassword, 10), secret.encrypt(nextPassword));
  }
  if (screensChanged) {
    sets.push('screens = ?');
    params.push(nextScreens);
  }
  if (notesChanged) {
    sets.push('notes = ?');
    params.push(nextNotes);
  }
  if (applied.hotPlaylist) {
    sets.push('hotplayer_ok = ?');
    params.push(1);
  }
  if (sets.length) {
    params.push(account.id);
    try {
      db.prepare(`UPDATE emby_accounts SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    } catch (err) {
      const stuck = await rollback();
      const why = err && err.message ? err.message : 'error';
      if (stuck.length) {
        throw new BusinessError(
          `La cuenta no se guardó en el panel (${why}). No se pudo deshacer: ${stuck.join(' · ')}. El panel sigue con el usuario ${account.username} y la contraseña anterior.`
        );
      }
      throw new BusinessError(`La cuenta no se guardó en el panel (${why}). Los servicios se dejaron como estaban.`);
    }
  }

  return { username: nextUser, credentialsChanged: nameChanged || changingPassword };
}

// Cambia el plan SIN tocar la fecha. El reseller solo entre planes de la misma
// duración, cobrando o abonando la diferencia de los servicios que ya existen.
async function changePlan({ accountId, planId, actor }) {
  const account = loadOwned(accountId, actor);
  const newPlan = db.prepare('SELECT * FROM plans WHERE id = ? AND is_active = 1').get(planId);
  if (!newPlan) throw new BusinessError('Plan no válido');
  if (newPlan.id === account.plan_id) throw new BusinessError('La cuenta ya tiene ese plan');

  let diff = 0;
  if (actor.role === 'reseller') {
    const oldPlan = account.plan_id ? db.prepare('SELECT * FROM plans WHERE id = ?').get(account.plan_id) : null;
    if (!oldPlan || oldPlan.duration_days !== newPlan.duration_days) {
      throw new BusinessError('Solo puedes cambiar entre planes de la misma duración; para ampliar tiempo usa Renovar');
    }
    diff = costForAccount(newPlan, account).cost - costForAccount(oldPlan, account).cost;
    if (diff > 0 && actor.credits < diff) {
      throw new BusinessError(`Créditos insuficientes: el cambio cuesta ${diff} y tienes ${actor.credits}`);
    }
  }

  if (account.xui_line_id) {
    const packageRow = account.xui_package_id
      ? db.prepare('SELECT max_connections FROM xui_packages WHERE id = ?').get(String(account.xui_package_id))
      : null;
    if (!packageRow || !packageRow.max_connections) {
      await X().editLine(
        account.xui_line_id,
        xuiEditFields(account, { max_connections: newPlan.screens || 1 })
      );
    }
  }
  if (account.emby_user_id) {
    await E(account).setStreamLimit(account.emby_user_id, newPlan.screens || 1);
  }

  const tx = db.transaction(() => {
    db.prepare('UPDATE emby_accounts SET plan_id = ? WHERE id = ?').run(newPlan.id, account.id);
    if (actor.role === 'reseller' && diff !== 0) {
      const r = db
        .prepare('UPDATE panel_users SET credits = credits - ? WHERE id = ? AND (? <= 0 OR credits >= ?)')
        .run(diff, actor.id, diff, diff);
      if (r.changes === 0) throw new BusinessError('Créditos insuficientes');
      const { credits } = db.prepare('SELECT credits FROM panel_users WHERE id = ?').get(actor.id);
      db.prepare(
        `INSERT INTO credit_transactions (reseller_id, amount, balance_after, reason, account_id, performed_by)
         VALUES (?, ?, ?, 'adjustment', ?, ?)`
      ).run(actor.id, -diff, credits, account.id, actor.id);
    }
  });
  tx();
  return { newPlan, diff };
}

function markDeleted(accountId) {
  db.prepare(
    "UPDATE emby_accounts SET status = 'deleted', username = username || '#del' || id WHERE id = ?"
  ).run(accountId);
}

async function clearRemote(account, { id, label, run, clearSql }) {
  if (!id) return null;
  try {
    await run();
    db.prepare(clearSql).run(account.id);
    return null;
  } catch (err) {
    if (err.status === 404) {
      db.prepare(clearSql).run(account.id);
      return null;
    }
    return `${label}: ${err.message}`;
  }
}

// Borra en cada sistema donde haya id. Lo que ya se borró se olvida en la fila
// para que un segundo intento no dependa de un 404.
async function deleteEverywhere(account) {
  const errors = [];
  // HotPlayer no se toca: no hay un borrado de listas confirmado y
  // /delete-playlists no se usa. La lista sigue en la tele del cliente.
  const steps = [
    {
      id: account.maxplayer_user_id,
      label: 'Max Player',
      run: () => M().deleteUser(account.maxplayer_user_id),
      clearSql: 'UPDATE emby_accounts SET maxplayer_user_id = NULL, maxplayer_list_ok = 0 WHERE id = ?',
    },
    {
      id: account.xui_line_id,
      label: 'XUI',
      run: () => X().deleteLine(account.xui_line_id),
      clearSql: 'UPDATE emby_accounts SET xui_line_id = NULL WHERE id = ?',
    },
    {
      id: account.emby_user_id,
      label: 'Emby',
      run: () => E(account).deleteUser(account.emby_user_id),
      clearSql: 'UPDATE emby_accounts SET emby_user_id = NULL, has_emby = 0 WHERE id = ?',
    },
  ];
  for (const step of steps) {
    const failure = await clearRemote(account, step);
    if (failure) errors.push(failure);
  }
  if (errors.length) {
    const message = `Borrado incompleto: ${errors.join(' · ')}. Lo que sí se borró ya quedó registrado. Pulsa Borrar otra vez para reintentar.`;
    db.prepare('UPDATE emby_accounts SET provision_error = ? WHERE id = ?').run(message, account.id);
    throw new BusinessError(message);
  }
  markDeleted(account.id);
}

async function deleteAccount({ accountId, actor }) {
  const account = loadOwned(accountId, actor);
  const hotplayerLeft = !!account.hotplayer_mac;
  await deleteEverywhere(account);
  return { hotplayerLeft, username: account.username };
}

// La caducidad del panel puede ir por detrás de XUI. Si get_line trae una
// exp_date futura (renovada allí) o vacía (ilimitada), se guarda esa fecha
// y no se desactiva la línea. Una fecha pasada sí se corta.
function expiryAfterXuiSync(account, xuiSql) {
  const dates = [];
  if ((account.emby_user_id || account.has_emby) && account.emby_expires_at) dates.push(account.emby_expires_at);
  if (xuiSql) dates.push(xuiSql);
  if (!dates.length) return null;
  const nowSql = toSqlDate(new Date());
  const future = dates.filter((value) => value > nowSql);
  const pool = future.length ? future : dates;
  return pool.slice().sort()[future.length ? 0 : pool.length - 1];
}

function xuiFlagOff(value) {
  return value === false || value === 0 || value === '0' || String(value).toLowerCase() === 'false' || String(value).toLowerCase() === 'no';
}

function xuiLineEnabled(row) {
  if (!row || typeof row !== 'object') return true;
  if (xuiFlagOff(row.enabled) || xuiFlagOff(row.admin_enabled)) return false;
  return true;
}

// Lee get_line. Si la fecha es futura (o no hay fecha) y la línea está activa,
// el panel adopta esa fecha y deja de tenerla cortada. Si XUI la tiene parada
// con fecha futura, se reactiva con edit_line completo (enabled y admin_enabled)
// y después se adopta. Una fecha pasada no se toca: el llamador puede cortarla.
// apply=false solo informa, no escribe ni en XUI ni en el panel.
async function reconcileAccountXui(account, { apply = true } = {}) {
  if (!account || !account.xui_line_id) return { action: 'skip' };
  let raw;
  try {
    raw = await X().getLine(account.xui_line_id);
  } catch (err) {
    throw new Error(`XUI: no se pudo leer la línea ${account.xui_line_id} (${err.message})`);
  }
  const row = Array.isArray(raw) ? raw[0] : raw;
  if (!row || typeof row !== 'object') {
    throw new Error(`XUI: get_line no devolvió la línea ${account.xui_line_id}`);
  }
  const hasExp = Object.prototype.hasOwnProperty.call(row, 'exp_date')
    || Object.prototype.hasOwnProperty.call(row, 'expdate');
  if (!hasExp) {
    throw new Error(`XUI: la línea ${account.xui_line_id} no trae exp_date`);
  }
  const exp = row.exp_date != null ? row.exp_date : row.expdate;
  const date = parseExpToDate(exp);
  const unlimited = !date;
  const future = !!(date && date.getTime() > Date.now());
  const enabled = xuiLineEnabled(row);
  const base = {
    username: account.username,
    lineId: String(account.xui_line_id),
    enabled,
    xuiExpiresAt: future ? toSqlDate(date) : null,
  };
  if (date && !future) return Object.assign(base, { action: 'past' });
  const action = enabled ? 'adopt' : 'enable';
  if (!apply) return Object.assign(base, { action, applied: false });
  if (!enabled) {
    await X().editLine(account.xui_line_id, { enabled: 1, admin_enabled: 1 });
  }
  const xuiSql = unlimited ? null : toSqlDate(date);
  db.prepare(
    `UPDATE emby_accounts
     SET xui_expires_at = ?, xui_cut = 0, expires_at = ?, status = 'active'
     WHERE id = ?`
  ).run(xuiSql, expiryAfterXuiSync(account, xuiSql), account.id);
  return Object.assign(base, { action, applied: true, xuiExpiresAt: xuiSql });
}

async function adoptRemoteXuiExpiry(account) {
  const result = await reconcileAccountXui(account, { apply: true });
  return result.action === 'adopt' || result.action === 'enable';
}

function driftedXuiAccounts() {
  return db
    .prepare(
      `SELECT * FROM emby_accounts
       WHERE status != 'deleted' AND xui_line_id IS NOT NULL
         AND (xui_cut = 1 OR status = 'expired')`
    )
    .all();
}

function xuiNeedsRemoteCheck(account) {
  if (!account || !account.xui_line_id) return false;
  if (account.xui_cut || account.status === 'expired') return true;
  return !!(account.xui_expires_at && account.xui_expires_at <= toSqlDate(new Date()));
}

// Caducidad. Max Player no tiene un "desactivar": se corta la línea XUI
// (la playlist deja de reproducir) y, si se puede, se cierran sus dispositivos.
async function expireRemotes(account) {
  const errors = [];
  if (account.emby_user_id) {
    try {
      await E(account).updatePolicy(account.emby_user_id, await expiredPolicyPatch(account));
    } catch (err) {
      errors.push(`Emby: ${err.message}`);
    }
  }
  if (account.xui_line_id) {
    try {
      await X().disableLine(account.xui_line_id);
    } catch (err) {
      errors.push(`XUI: ${err.message}`);
    }
  }
  if (account.maxplayer_user_id) {
    if (!account.xui_line_id) {
      errors.push('Max Player: no hay línea XUI que desactivar');
    } else {
      await M().deleteDevices(account.maxplayer_user_id).catch((err) => {
        console.error(`[expiry] No se pudieron cerrar los dispositivos Max Player de ${account.username}: ${err.message}`);
      });
    }
  }
  if (errors.length) throw new Error(errors.join(' · '));
}

async function restoreRemotes(account) {
  const errors = [];
  if (account.emby_user_id && !account.emby_cut) {
    try {
      await E(account).updatePolicy(account.emby_user_id, await restoredPolicyPatch(account));
    } catch (err) {
      errors.push(`Emby: ${err.message}`);
    }
  }
  if (account.xui_line_id && !account.xui_cut) {
    try {
      await X().editLine(
        account.xui_line_id,
        xuiEditFields(account, { exp_date: formatExpDate(account.xui_expires_at || account.expires_at) })
      );
      await X().enableLine(account.xui_line_id);
    } catch (err) {
      errors.push(`XUI: ${err.message}`);
    }
  }
  if (errors.length) throw new Error(errors.join(' · '));
}

function domainLabel(id) {
  const value = id == null ? '' : String(id);
  if (value && value === String(config.maxplayerDomainPatoId)) return 'PATO';
  if (value && value === String(config.maxplayerDomainCisneId)) return 'CISNE';
  return value ? 'otro servidor' : 'el servidor actual';
}

function nextDomainLabel(id) {
  return String(id || '') === String(config.maxplayerDomainPatoId) ? 'CISNE' : 'PATO';
}

function accountListFilters(query) {
  const servicio = ['emby', 'xui', 'maxplayer', 'hotplayer', 'totalflix'].includes(query.servicio) ? query.servicio : '';
  const dominio = ['pato', 'cisne'].includes(query.dominio) ? query.dominio : '';
  const clauses = [];
  const params = [];
  if (servicio === 'emby') clauses.push('(a.has_emby = 1 OR a.emby_user_id IS NOT NULL)');
  if (servicio === 'xui') clauses.push('a.xui_line_id IS NOT NULL');
  if (servicio === 'maxplayer') clauses.push("(a.player_kind = 'maxplayer' OR a.maxplayer_user_id IS NOT NULL)");
  if (servicio === 'hotplayer') clauses.push("(a.player_kind = 'hotplayer' OR a.hotplayer_mac IS NOT NULL)");
  if (servicio === 'totalflix') clauses.push("a.player_kind = 'totalflix' AND a.hotplayer_mac IS NULL");
  if (dominio === 'pato') {
    clauses.push('a.maxplayer_domain_id = ?');
    params.push(String(config.maxplayerDomainPatoId));
  }
  if (dominio === 'cisne') {
    clauses.push('a.maxplayer_domain_id = ?');
    params.push(String(config.maxplayerDomainCisneId));
  }
  const tipo = ['prueba', 'normal'].includes(query.tipo) ? query.tipo : '';
  if (tipo === 'prueba') clauses.push('a.is_trial = 1');
  if (tipo === 'normal') clauses.push('a.is_trial = 0');
  // «Vencen esta semana»: activas que caducan en los próximos 7 días.
  const vence = query.vence === 'semana' ? 'semana' : '';
  if (vence) clauses.push("a.status = 'active' AND a.expires_at IS NOT NULL AND a.expires_at <= datetime('now', '+7 days')");
  return { servicio, dominio, tipo, vence, clauses, params };
}

const PAGE_SIZES = [25, 50, 100];
const SORTS = {
  vence: 'a.expires_at',
  cuenta: 'a.username',
  creada: 'a.created_at',
  estado: 'a.status',
  reseller: 'p.username COLLATE NOCASE',
  plan: 'pl.name COLLATE NOCASE',
};

function pageWindow(page, pages) {
  if (pages <= 1) return [];
  const start = Math.max(1, page - 2);
  const end = Math.min(pages, page + 2);
  const items = [];
  if (start > 1) items.push(1);
  if (start > 2) items.push(0);
  for (let i = start; i <= end; i += 1) items.push(i);
  if (end < pages - 1) items.push(0);
  if (end < pages) items.push(pages);
  return items;
}

function accountPageHref(base, state, page) {
  const params = new URLSearchParams();
  if (state.q) params.set('q', state.q);
  if (state.estado) params.set('estado', state.estado);
  if (state.servicio) params.set('servicio', state.servicio);
  if (state.dominio) params.set('dominio', state.dominio);
  if (state.tipo) params.set('tipo', state.tipo);
  if (state.vence) params.set('vence', state.vence);
  if (state.reseller) params.set('reseller', String(state.reseller));
  if (state.sort && state.sort !== 'creada') params.set('orden', state.sort);
  if (state.pageSize !== 50) params.set('tam', String(state.pageSize));
  const defaultDir = state.sort === 'creada' ? 'desc' : 'asc';
  if (state.dir !== defaultDir) params.set('dir', state.dir);
  if (page > 1) params.set('pagina', String(page));
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

// Lista paginada. Filtros, búsqueda y orden se aplican en SQL sobre todas
// las cuentas, no sobre la página ya cortada. ownerId limita al reseller.
function listAccounts(query, { ownerId = null, base = '/admin/cuentas' } = {}) {
  const src = query || {};
  const q = String(src.q || '').trim();
  const estado = ['active', 'expired'].includes(src.estado) ? src.estado : '';
  const filters = accountListFilters(src);
  const pageSize = PAGE_SIZES.includes(parseInt(src.tam, 10)) ? parseInt(src.tam, 10) : 50;
  let sort = src.orden === 'activas' || Object.prototype.hasOwnProperty.call(SORTS, src.orden)
    ? src.orden
    : 'creada';
  if (ownerId && sort === 'reseller') sort = 'vence';
  let dir = src.dir === 'asc' || src.dir === 'desc' ? src.dir : (sort === 'creada' ? 'desc' : 'asc');
  if (sort === 'activas') dir = 'asc';
  let reseller = '';
  if (!ownerId) {
    const raw = parseInt(src.reseller, 10);
    if (Number.isInteger(raw) && raw > 0) reseller = String(raw);
  }

  const clauses = ["a.status != 'deleted'"];
  const params = [];
  if (ownerId) {
    clauses.push('a.owner_id = ?');
    params.push(ownerId);
  } else if (reseller) {
    clauses.push('a.owner_id = ?');
    params.push(parseInt(reseller, 10));
  }
  if (q) {
    if (ownerId) {
      clauses.push('a.username LIKE ?');
      params.push(`%${q}%`);
    } else {
      clauses.push('(a.username LIKE ? OR p.username LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    }
  }
  if (estado) {
    clauses.push('a.status = ?');
    params.push(estado);
  }
  if (filters.clauses.length) {
    clauses.push(...filters.clauses);
    params.push(...filters.params);
  }

  const from = `FROM emby_accounts a
    JOIN panel_users p ON p.id = a.owner_id
    LEFT JOIN plans pl ON pl.id = a.plan_id
    WHERE ${clauses.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...params).n;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  let page = parseInt(src.pagina, 10);
  if (!Number.isInteger(page) || page < 1) page = 1;
  if (page > pages) page = pages;
  const offset = (page - 1) * pageSize;
  const sqlDir = dir === 'desc' ? 'DESC' : 'ASC';
  // Sin orden explícito: la cuenta creada más reciente va primero.
  const nullsLast = 'CASE WHEN a.expires_at IS NULL THEN 1 ELSE 0 END';
  const orderBy = sort === 'activas'
    ? `CASE WHEN a.status = 'active' THEN 0 ELSE 1 END, ${nullsLast}, a.expires_at ASC, a.id ASC`
    : sort === 'vence'
      ? `${nullsLast}, a.expires_at ${sqlDir}, a.id ${sqlDir}`
      : `${SORTS[sort]} ${sqlDir}, a.id ${sqlDir}`;
  const list = db.prepare(
    `SELECT a.*, p.username AS owner, pl.name AS plan, pl.duration_days, pl.screens AS plan_screens
     ${from}
     ORDER BY ${orderBy}
     LIMIT ? OFFSET ?`
  ).all(...params, pageSize, offset);

  const state = {
    q,
    estado,
    servicio: filters.servicio,
    dominio: filters.dominio,
    tipo: filters.tipo,
    vence: filters.vence,
    reseller,
    pageSize,
    sort,
    dir,
    total,
    page,
    pages,
    pageWindow: pageWindow(page, pages),
    from: total === 0 ? 0 : offset + 1,
    to: offset + list.length,
    list,
    href(n) {
      return accountPageHref(base, state, n);
    },
  };
  return state;
}

function chargeReseller(actor, cost, reason, accountId) {
  if (actor.role !== 'reseller' || !cost) return;
  deductCredits(actor.id, cost, reason, accountId, actor.id);
}

async function extendService({ accountId, actor, service, planId, packageId }) {
  const account = loadOwned(accountId, actor);
  if (service !== 'emby' && service !== 'xui') throw new BusinessError('Servicio no válido');
  const passedPlan = planId
    ? db.prepare('SELECT * FROM plans WHERE id = ? AND is_active = 1').get(planId)
    : null;
  if (service === 'emby' && !passedPlan) throw new BusinessError('Plan no válido');

  const chosenPackage = service === 'xui' && packageId ? await loadPackage(packageId) : null;
  const packageRow = chosenPackage
    || (account.xui_package_id
      ? db.prepare('SELECT * FROM xui_packages WHERE id = ?').get(String(account.xui_package_id))
      : null);
  const accountPlan = account.plan_id
    ? db.prepare('SELECT * FROM plans WHERE id = ?').get(account.plan_id)
    : null;
  const xuiDays = service === 'xui'
    ? (packageRow ? resolveXuiDays(packageRow, passedPlan || accountPlan) : (passedPlan ? passedPlan.duration_days : null))
    : null;
  if (service === 'xui' && !xuiDays) throw new BusinessError('Elige la duración de XUI');
  const xuiPlan = service === 'xui' ? (planMatchingDays(xuiDays) || passedPlan || accountPlan) : null;
  const plan = service === 'emby' ? passedPlan : (xuiPlan || passedPlan || accountPlan);
  if (!plan) throw new BusinessError('Plan no válido');
  const quoted = quoteCost({
    plan,
    xuiPlan: xuiPlan || plan,
    packageRow,
    emby: service === 'emby',
    xui: service === 'xui',
    maxplayer: service === 'xui' && !!account.maxplayer_user_id,
  });
  if (actor.role === 'reseller' && actor.credits < quoted.cost) {
    throw new BusinessError(`Créditos insuficientes: ampliar cuesta ${quoted.cost} y tienes ${actor.credits}`);
  }

  if (service === 'emby') {
    if (!account.emby_user_id) throw new BusinessError('Esta cuenta no tiene Emby. Créalo antes de ampliarlo.');
    const embyExpiry = extendDate(account.emby_expires_at || account.expires_at, plan);
    const patch = { SimultaneousStreamLimit: plan.screens || 1 };
    if (account.emby_cut || account.status === 'expired') Object.assign(patch, await restoredPolicyPatch(account));
    await E(account).updatePolicy(account.emby_user_id, patch);
    const next = Object.assign({}, account, { emby_expires_at: embyExpiry, emby_cut: 0 });
    const expiresAt = clockFrom(next);
    const tx = db.transaction(() => {
      db.prepare(
        `UPDATE emby_accounts
         SET emby_expires_at = ?, emby_cut = 0, expires_at = ?, status = 'active', plan_id = ?
         WHERE id = ?`
      ).run(embyExpiry, expiresAt, plan.id, account.id);
      chargeReseller(actor, quoted.cost, 'renew', account.id);
    });
    tx();
    return { expiresAt: embyExpiry, cost: quoted.cost, service: 'emby' };
  }

  if (!account.xui_line_id) throw new BusinessError('Esta cuenta no tiene línea XUI. Créala antes de ampliarla.');
  const xuiExpiry = extendByDays(account.xui_expires_at || account.expires_at, xuiDays);
  const fields = { exp_date: formatExpDate(xuiExpiry) };
  if (packageRow && packageRow.max_connections) fields.max_connections = packageRow.max_connections;
  else fields.max_connections = plan.screens || 1;
  const lineAccount = chosenPackage
    ? Object.assign({}, account, { xui_bouquets: JSON.stringify(parseBouquets(chosenPackage.bouquets)) })
    : account;
  await X().editLine(account.xui_line_id, xuiEditFields(lineAccount, fields));
  await X().enableLine(account.xui_line_id);
  const next = Object.assign({}, account, { xui_expires_at: xuiExpiry, xui_cut: 0 });
  const expiresAt = clockFrom(next);
  const tx = db.transaction(() => {
    if (chosenPackage) {
      db.prepare(
        `UPDATE emby_accounts
         SET xui_expires_at = ?, xui_cut = 0, expires_at = ?, status = 'active',
             xui_package_id = ?, xui_package_name = ?, xui_bouquets = ?
         WHERE id = ?`
      ).run(
        xuiExpiry,
        expiresAt,
        chosenPackage.id,
        chosenPackage.package_name,
        JSON.stringify(parseBouquets(chosenPackage.bouquets)),
        account.id
      );
    } else {
      db.prepare(
        `UPDATE emby_accounts
         SET xui_expires_at = ?, xui_cut = 0, expires_at = ?, status = 'active'
         WHERE id = ?`
      ).run(xuiExpiry, expiresAt, account.id);
    }
    chargeReseller(actor, quoted.cost, 'renew', account.id);
  });
  tx();
  return { expiresAt: xuiExpiry, cost: quoted.cost, service: 'xui' };
}

async function addService({ accountId, actor, service, planId, packageId, playerKind, hotplayer, mac, embyServer }) {
  let account = loadOwned(accountId, actor);
  const password = account.password_enc ? secret.decrypt(account.password_enc) : null;
  if (!password) {
    throw new BusinessError('No hay contraseña guardada. Pon una nueva y después añade el servicio.');
  }
  const plan = planId
    ? db.prepare('SELECT * FROM plans WHERE id = ? AND is_active = 1').get(planId)
    : (account.plan_id ? db.prepare('SELECT * FROM plans WHERE id = ?').get(account.plan_id) : null);
  if (service === 'emby' && !plan) throw new BusinessError('Plan no válido');

  if (service === 'emby') {
    if (account.emby_user_id) throw new BusinessError('Esta cuenta ya tiene Emby');
    const serverKey = embyServerKey(embyServer);
    const quoted = quoteCost({ plan, emby: true, xui: false, maxplayer: false });
    if (actor.role === 'reseller' && actor.credits < quoted.cost) {
      throw new BusinessError(`Créditos insuficientes: Emby cuesta ${quoted.cost} y tienes ${actor.credits}`);
    }
    const user = await E(serverKey).createUser(account.username, password);
    const screens = account.screens || plan.screens || 1;
    try {
      await E(serverKey).updatePolicy(user.Id, { SimultaneousStreamLimit: screens, ...(await activeLibrariesPatch(serverKey)) });
    } catch (err) {
      await E(serverKey).deleteUser(user.Id).catch(() => {});
      throw err;
    }
    // Si ya hay línea XUI, Emby copia su caducidad (también si es ilimitada).
    const embyExpiry = account.xui_line_id ? account.xui_expires_at || null : extendDate(null, plan);
    const next = Object.assign({}, account, {
      emby_expires_at: embyExpiry,
      has_emby: 1,
      emby_user_id: user.Id,
      emby_server_key: serverKey,
    });
    const tx = db.transaction(() => {
      db.prepare(
        `UPDATE emby_accounts
         SET emby_user_id = ?, has_emby = 1, emby_server_key = ?, emby_expires_at = ?, emby_cut = 0, expires_at = ?, plan_id = ?, status = 'active'
         WHERE id = ?`
      ).run(user.Id, serverKey, embyExpiry, clockFrom(next), plan.id, account.id);
      chargeReseller(actor, quoted.cost, 'create_account', account.id);
    });
    tx();
    return { cost: quoted.cost };
  }

  if (service !== 'xui') throw new BusinessError('Servicio no válido');
  if (account.xui_line_id) throw new BusinessError('Esta cuenta ya tiene línea XUI');
  const wantsMax = playerKind === 'maxplayer';
  const wantsHot = flagOn(hotplayer) || playerKind === 'hotplayer';
  const hotMac = wantsHot ? assertHotReady(mac) : null;
  const kind = wantsMax ? 'maxplayer' : wantsHot ? 'hotplayer' : 'totalflix';
  const packageRow = await loadPackage(packageId);
  const xuiDays = resolveXuiDays(packageRow, plan);
  const matched = planMatchingDays(xuiDays, packageRow && packageRow.max_connections);
  // Igual que al crear: el plan de la cuenta pone el precio de XUI y de Max Player.
  // Si el paquete tiene precio propio, ese sustituye al del plan. La caducidad sale del paquete.
  const pricingPlan = plan || matched;
  if (!pricingPlan) throw new BusinessError('Elige la duración de XUI');
  const quoted = quoteCost({
    plan: pricingPlan,
    xuiPlan: pricingPlan,
    packageRow,
    emby: false,
    xui: true,
    maxplayer: kind === 'maxplayer',
  });
  if (actor.role === 'reseller' && actor.credits < quoted.cost) {
    throw new BusinessError(`Créditos insuficientes: XUI cuesta ${quoted.cost} y tienes ${actor.credits}`);
  }
  const xuiExpiry = expiryFromDays(xuiDays);
  const already = await existingXuiLine(account.username);
  const line = already
    ? { id: await claimExistingXuiLine(already, {
        username: account.username,
        password,
        expDate: xuiExpiry,
        maxConnections: lineConnections(pricingPlan, packageRow),
        bouquets: parseBouquets(packageRow.bouquets),
      }) }
    : await X().createLine({
    username: account.username,
    password,
    expDate: xuiExpiry,
    maxConnections: lineConnections(pricingPlan, packageRow),
    packageId: packageRow.id,
    isTrial: !!packageRow.is_trial,
    bouquets: parseBouquets(packageRow.bouquets),
  });
  let mpId = null;
  let domainId = null;
  let provisionError = null;
  if (kind === 'maxplayer') {
    try {
      const created = await M().provisionUser({
        username: account.username,
        password,
        iptvUser: account.username,
        iptvPass: password,
        domainId: config.maxplayerDomainId,
      });
      mpId = created.userId;
      domainId = config.maxplayerDomainId || null;
    } catch (err) {
      provisionError = `Línea XUI creada, pero Max Player falló (${err.message}). Pulsa Reintentar: no se vuelve a cobrar.`;
    }
  }
  let hotOk = 0;
  if (hotMac) {
    try {
      await H().addPlaylist(hotMac, { username: account.username, password });
      hotOk = 1;
    } catch (err) {
      const msg = `Línea XUI creada, pero HotPlayer falló (${err.message}). Pulsa Reintentar: no se vuelve a cobrar.`;
      provisionError = provisionError ? `${provisionError} ${msg}` : msg;
    }
  }
  const next = Object.assign({}, account, { xui_expires_at: xuiExpiry, xui_line_id: line.id, player_kind: kind });
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE emby_accounts
       SET xui_line_id = ?, xui_package_id = ?, xui_package_name = ?, xui_bouquets = ?, player_kind = ?,
           xui_expires_at = ?, xui_cut = 0, expires_at = ?, status = 'active',
           maxplayer_user_id = COALESCE(?, maxplayer_user_id),
           maxplayer_domain_id = COALESCE(?, maxplayer_domain_id),
           maxplayer_list_ok = ?, hotplayer_mac = COALESCE(?, hotplayer_mac),
           hotplayer_ok = ?, provision_error = ?
       WHERE id = ?`
    ).run(
      line.id,
      packageRow.id,
      packageRow.package_name,
      JSON.stringify(parseBouquets(packageRow.bouquets)),
      kind,
      xuiExpiry,
      clockFrom(next),
      mpId,
      domainId,
      mpId ? 1 : 0,
      hotMac,
      hotOk,
      provisionError,
      account.id
    );
    chargeReseller(actor, quoted.cost, 'create_account', account.id);
  });
  tx();
  return { cost: quoted.cost, provisionError };
}

// Carga o actualiza la lista de una cuenta que ya tiene línea XUI.
// No cobra créditos. add-playlists se llama con el mismo name de siempre.
async function setHotPlayer({ accountId, mac, actor }) {
  const account = loadOwned(accountId, actor);
  if (!account.xui_line_id) {
    throw new BusinessError('Primero tiene que existir la línea XUI.');
  }
  const normalized = assertHotReady(mac);
  const password = account.password_enc ? secret.decrypt(account.password_enc) : null;
  if (!password) {
    throw new BusinessError('No hay contraseña guardada. Cámbiala y después carga HotPlayer.');
  }
  await H().addPlaylist(normalized, { username: account.username, password });
  const kind = account.player_kind === 'maxplayer' || account.maxplayer_user_id ? 'maxplayer' : 'hotplayer';
  saveProgress(account.id, {
    hotplayer_mac: normalized,
    hotplayer_ok: 1,
    player_kind: kind,
  });
  return { mac: normalized, username: account.username };
}

async function repairMaxPlayer({ accountId, actor }) {
  const account = loadOwned(accountId, actor);
  if (!account.maxplayer_user_id) throw new BusinessError('Esta cuenta no tiene usuario de Max Player');
  const pato = String(config.maxplayerDomainPatoId || '');
  const cisne = String(config.maxplayerDomainCisneId || '');
  if (!pato || !cisne) throw new BusinessError('Faltan MAXPLAYER_DOMAIN_PATO_ID y MAXPLAYER_DOMAIN_CISNE_ID');
  const password = account.password_enc ? secret.decrypt(account.password_enc) : null;
  if (!password) {
    throw new BusinessError('Falta la contraseña guardada para cambiar de servidor. Pon una nueva y pulsa Reparar otra vez.');
  }
  const current = String(account.maxplayer_domain_id || '');
  const target = current === pato ? cisne : pato;
  await M().deleteAllDevices(account.maxplayer_user_id);
  await M().replacePlaylist(account.maxplayer_user_id, {
    domainId: target,
    iptvUsername: account.username,
    iptvPassword: password,
  });
  saveProgress(account.id, { maxplayer_domain_id: target, maxplayer_list_ok: 1 });
  return {
    username: account.username,
    fromLabel: domainLabel(current),
    toLabel: domainLabel(target),
  };
}

async function listMaxPlayerDevices(userId) {
  const raw = await M().listCustomerDevices(userId);
  return raw.map((device) => ({
    id: String(device.id || device.device_id || ''),
    name: device.name || device.device_name || 'Dispositivo',
    app: device.device_type || device.model || '',
    lastActivity: device.last_seen || device.updated_at || '',
  }));
}

async function detailPayload(accountId, actor) {
  let account = loadDetail(accountId, actor);
  let xuiSyncNote = null;
  if (xuiNeedsRemoteCheck(account) && X().isConfigured()) {
    try {
      const result = await reconcileAccountXui(account, { apply: true });
      if (result.action === 'adopt' || result.action === 'enable') {
        account = loadDetail(accountId, actor);
        xuiSyncNote = result.action === 'enable'
          ? 'XUI tenía la línea parada con fecha futura. Se ha reactivado y el panel ha tomado esa fecha.'
          : 'XUI tiene una fecha posterior. El panel la ha adoptado y la cuenta queda activa.';
      }
    } catch (err) {
      xuiSyncNote = `No se pudo leer la línea en XUI: ${err.message}`;
    }
  }
  let access = null;
  try {
    access = connectionCard(accountId, actor);
  } catch (err) {
    access = null;
  }
  let embyDevices = [];
  let embyDevicesError = null;
  let mpDevices = [];
  let mpDevicesError = null;
  if (account.emby_user_id) {
    try {
      embyDevices = await listDevices(account);
    } catch (err) {
      embyDevicesError = err.message;
    }
  }
  if (account.maxplayer_user_id) {
    try {
      mpDevices = await listMaxPlayerDevices(account.maxplayer_user_id);
    } catch (err) {
      mpDevicesError = err.message;
    }
  }
  return {
    account,
    embyDevices,
    embyDevicesError,
    mpDevices,
    mpDevicesError,
    xuiSyncNote,
    pending: pendingParts(account),
    access,
    embyServer: embyServerFor(account),
    embyServers: listEmbyServers(),
  };
}

// Mueve el usuario de Emby a otro servidor sin cobrar créditos.
// Emby no deja leer la contraseña: se usa la guardada en el panel
// (password_enc). Si no está, no se llama a ningún servidor.
// Orden: crear y comprobar en el destino, borrar en el origen, guardar.
// Si algo falla antes de guardar, se borra el usuario nuevo y la cuenta
// sigue en el origen. Si el guardado falla después de borrar el origen,
// se recrea allí. El revendedor solo puede mover las cuentas que ya son suyas.
async function transferPolicy(sourceUser, account, targetKey) {
  const policy = Object.assign({}, (sourceUser && sourceUser.Policy) || {});
  const screens = account.screens || policy.SimultaneousStreamLimit || 1;
  policy.SimultaneousStreamLimit = Number(screens) || 1;
  policy.IsAdministrator = false;
  const cut = !!(account.emby_cut || account.status === 'expired');
  const overlay = cut ? await expiredPolicyPatch(targetKey) : await restoredPolicyPatch(targetKey);
  return Object.assign(policy, overlay);
}

async function deleteIfCreated(client, userId) {
  if (!userId) return true;
  try {
    await client.deleteUser(userId);
    return true;
  } catch (err) {
    return !!(err && err.status === 404);
  }
}

async function transferEmbyServer({ accountId, targetKey, actor }) {
  const account = loadOwned(accountId, actor);
  if (!account.emby_user_id) throw new BusinessError('Esta cuenta no tiene usuario en Emby');
  const fromKey = account.emby_server_key || '1';
  const toKey = embyServerKey(targetKey);
  if (fromKey === toKey) throw new BusinessError('La cuenta ya está en ese servidor');
  const from = embyServers.publicByKey(fromKey);
  const to = embyServers.publicByKey(toKey);
  const password = account.password_enc ? secret.decrypt(account.password_enc) : null;
  if (!password) {
    throw new BusinessError(
      `No hay contraseña guardada en el panel. Emby no la devuelve. Pon una nueva en Editar y vuelve a transferir. La cuenta sigue en ${from.name}.`
    );
  }

  const origin = E(fromKey);
  const dest = E(toKey);
  let sourceUser;
  try {
    sourceUser = await origin.getUser(account.emby_user_id);
  } catch (err) {
    throw new BusinessError(`No se pudo leer el usuario en ${from.name}. La cuenta sigue ahí. ${err.message}`);
  }
  if (!sourceUser || !sourceUser.Id) {
    throw new BusinessError(`No se encontró el usuario en ${from.name}. La cuenta sigue en el panel como estaba.`);
  }

  const policy = await transferPolicy(sourceUser, account, toKey);
  let created = null;
  try {
    created = await dest.createUser(account.username, password);
    await dest.setPassword(created.Id, password);
    await dest.updatePolicy(created.Id, policy);
    const check = await dest.getUser(created.Id);
    if (!check || String(check.Id) !== String(created.Id) || check.Name !== account.username) {
      throw new Error('Emby no confirmó el usuario en el destino');
    }
  } catch (err) {
    const undone = await deleteIfCreated(dest, created && created.Id);
    if (undone) {
      throw new BusinessError(`No se pudo crear la cuenta en ${to.name}. Sigue en ${from.name}. ${err.message}`);
    }
    throw new BusinessError(
      `No se pudo crear la cuenta en ${to.name} y tampoco borrar el intento (id ${created.Id}). El panel sigue apuntando a ${from.name}. ${err.message}`
    );
  }

  try {
    await origin.deleteUser(account.emby_user_id);
  } catch (err) {
    if (!err || err.status !== 404) {
      const undone = await deleteIfCreated(dest, created.Id);
      if (undone) {
        throw new BusinessError(
          `No se pudo borrar en ${from.name}. Se deshizo el usuario en ${to.name}. La cuenta sigue en ${from.name}. ${err.message}`
        );
      }
      throw new BusinessError(
        `No se pudo borrar en ${from.name} y tampoco deshacer ${to.name} (usuario ${created.Id}). El panel sigue apuntando a ${from.name}. ${err.message}`
      );
    }
  }

  const saveServer = db.prepare('UPDATE emby_accounts SET emby_user_id = ?, emby_server_key = ? WHERE id = ?');
  try {
    saveServer.run(String(created.Id), toKey, account.id);
  } catch (err) {
    try {
      const again = await origin.createUser(account.username, password);
      await origin.setPassword(again.Id, password);
      await origin.updatePolicy(again.Id, policy);
      saveServer.run(String(again.Id), fromKey, account.id);
      await deleteIfCreated(dest, created.Id);
      throw new BusinessError(`No se pudo guardar el traslado. La cuenta sigue en ${from.name}. ${err.message}`);
    } catch (restoreErr) {
      if (restoreErr instanceof BusinessError) throw restoreErr;
      try {
        saveServer.run(String(created.Id), toKey, account.id);
        throw new BusinessError(
          `La cuenta quedó en ${to.name}. El primer guardado falló y se ha guardado al reintentar. URL para la app: ${to.publicUrl}`
        );
      } catch (lastErr) {
        if (lastErr instanceof BusinessError) throw lastErr;
        throw new BusinessError(
          `La cuenta está en ${to.name} con id ${created.Id}, pero el panel no pudo guardarlo y el origen ya no tiene el usuario anterior. Anota ese id. ${err.message}`
        );
      }
    }
  }

  return {
    username: account.username,
    fromName: from.name,
    toName: to.name,
    publicUrl: to.publicUrl,
    fromKey,
    toKey,
  };
}

function loadDetail(accountId, actor) {
  const account = db
    .prepare(
      `SELECT a.*, p.username AS owner_name, pl.name AS plan, pl.duration_days, pl.screens AS plan_screens
       FROM emby_accounts a
       JOIN panel_users p ON p.id = a.owner_id
       LEFT JOIN plans pl ON pl.id = a.plan_id
       WHERE a.id = ? AND a.status != 'deleted'`
    )
    .get(accountId);
  if (!account) throw new BusinessError('Cuenta no encontrada');
  if (actor && actor.role === 'reseller' && account.owner_id !== actor.id) {
    throw new BusinessError('Esa cuenta no es tuya');
  }
  return account;
}


function shortPlan(account) {
  const days = Number(account && account.duration_days);
  const screens = Number(account && (account.plan_screens != null ? account.plan_screens : account.screens));
  let left = '';
  if (Number.isFinite(days) && days > 0) {
    if (days % 30 === 0 && days >= 30) {
      const m = days / 30;
      left = m === 1 ? '1 mes' : m + ' meses';
    } else if (days < 1) {
      left = Math.round(days * 24) + ' h';
    } else {
      left = days + ' d';
    }
  }
  let right = '';
  if (Number.isFinite(screens) && screens > 0) {
    right = screens + ' pant.';
  }
  if (left && right) return left + ' · ' + right;
  return left || right || (account && account.plan) || '—';
}

function expiryLabel(account) {
  if (!account || !account.expires_at) return { text: 'Sin caducidad', tone: 'muted' };
  const days = daysLeft(account.expires_at);
  if (!Number.isFinite(days)) return { text: 'Sin caducidad', tone: 'muted' };
  if (days < 0) {
    const n = Math.abs(days);
    return { text: n === 0 ? 'Caducada' : ('Hace ' + n + ' d'), tone: 'danger' };
  }
  if (days === 0) return { text: 'Hoy', tone: 'danger' };
  if (days === 1) return { text: '1 día', tone: 'warn' };
  if (days <= 7) return { text: days + ' días', tone: 'warn' };
  return { text: days + ' días', tone: 'neutral' };
}

module.exports = {
  BusinessError,
  isUserFacingError,
  toSqlDate,
  parseSqlDate,
  daysLeft,
  dueServices,
  formatDuration,
  packageDurationDays,
  xuiOptionMeta,
  addCredits,
  parseServices,
  quoteCost,
  costForAccount,
  cachedXuiPackages,
  refreshXuiPackages,
  packagesForForm,
  setPackageCost,
  createAccount,
  retryProvision,
  renewAccount,
  changePassword,
  editAccount,
  suggestEmbyPlanId,
  suggestXuiPackageId,
  changePlan,
  connectionData,
  connectionCard,
  buildWelcomeMessage,
  xuiPlaylistUrl,
  markDeleted,
  deleteAccount,
  deleteEverywhere,
  activeLibrariesPatch,
  listDevices,
  removeDevice,
  expiredPolicyPatch,
  restoredPolicyPatch,
  expireRemotes,
  adoptRemoteXuiExpiry,
  reconcileAccountXui,
  driftedXuiAccounts,
  pendingParts,
  restoreRemotes,
  extendService,
  addService,
  setHotPlayer,
  repairMaxPlayer,
  transferEmbyServer,
  listEmbyServers,
  embyServerFor,
  listMaxPlayerDevices,
  loadDetail,
  detailPayload,
  domainLabel,
  nextDomainLabel,
  accountListFilters,
  listAccounts,
  shortPlan,
  expiryLabel,
  formatClientDate,
  clockFrom,
  setIntegrations,
};
