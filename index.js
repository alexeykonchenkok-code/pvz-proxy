// ====== КЛЮЧИ СДЭК (вставлены из личного кабинета) ======
const CDEK_ACCOUNT = 'WJctC2AuOvWYzk3BkslpRoubwsWCCshK';
const CDEK_SECURE = '6qsWYhMxWsYeNQNMLjL8CgUJZDFRbnDS';

const http = require('http');

let cachedToken = { value: null, expires: 0 };

/* ---- Простой кеш в памяти: Map с TTL ---- */
const memCache = new Map();
function cacheGet(key) {
  const item = memCache.get(key);
  if (!item) return null;
  if (Date.now() > item.expires) { memCache.delete(key); return null; }
  return item.data;
}
function cachePut(key, data, ttlSeconds) {
  memCache.set(key, { data: data, expires: Date.now() + ttlSeconds * 1000 });
}

/* ---- Токен СДЭК (живёт в памяти около часа) ---- */
async function getToken() {
  if (cachedToken.value && Date.now() < cachedToken.expires) {
    return cachedToken.value;
  }
  const body = 'grant_type=client_credentials' +
    '&client_id=' + encodeURIComponent(CDEK_ACCOUNT) +
    '&client_secret=' + encodeURIComponent(CDEK_SECURE);

  const r = await fetch('https://api.cdek.ru/v2/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body
  });
  if (!r.ok) {
    throw new Error('CDEK auth failed: ' + r.status);
  }
  const d = await r.json();
  cachedToken = {
    value: d.access_token,
    expires: Date.now() + ((d.expires_in || 3600) - 60) * 1000
  };
  return cachedToken.value;
}

/* ---- Код города по названию (кеш на 7 дней) ---- */
async function getCityCode(city, token) {
  const key = 'city:' + city.toLowerCase();
  const hit = cacheGet(key);
  if (hit) return hit;

  const r = await fetch('https://api.cdek.ru/v2/location/cities?city=' + encodeURIComponent(city) + '&country_code=RU', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  if (!r.ok) {
    throw new Error('CDEK cities failed: ' + r.status);
  }
  const list = await r.json();
  if (!list || list.length === 0) return null;

  let best = list[0];
  for (let i = 1; i < list.length; i++) {
    if ((list[i].population || 0) > (best.population || 0)) best = list[i];
  }
  cachePut(key, best.code, 604800);
  return best.code;
}

/* ---- СДЭК присылает либо массив, либо объект с массивом внутри ---- */
function pickArray(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.data)) return parsed.data;
  if (parsed && Array.isArray(parsed.points)) return parsed.points;
  return [];
}

function toPoint(p) {
  const loc = p.location || {};
  return {
    a: loc.full_address || loc.address || p.name || '',
    h: p.work_time || '',
    lat: Number(loc.latitude),
    lng: Number(loc.longitude)
  };
}

/* ---- ПВЗ по городу (кеш на 6 часов, не больше 300 точек) ---- */
async function handlePvz(city) {
  const key = 'pvz:' + city.toLowerCase();
  const hit = cacheGet(key);
  if (hit) return hit;

  const token = await getToken();
  const code = await getCityCode(city, token);
  if (!code) {
    return { ok: true, points: [], count: 0, total: 0, city: city, code: null };
  }

  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, 15000);

  let points = [];
  let total = 0;
  try {
    const r = await fetch('https://api.cdek.ru/v2/deliverypoints?city_code=' + code + '&type=PVZ', {
      headers: { 'Authorization': 'Bearer ' + token },
      signal: controller.signal
    });
    if (r.status === 404) {
      total = 0;
    } else if (!r.ok) {
      throw new Error('CDEK deliverypoints failed: ' + r.status);
    } else {
      const parsed = await r.json();
      const arr = pickArray(parsed);
      total = arr.length;
      points = arr.filter(function (p) {
        const loc = p.location || {};
        return loc.latitude && loc.longitude;
      }).slice(0, 300).map(toPoint);
    }
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new Error('CDEK request timed out (15s)');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }

  const payload = { ok: true, points: points, count: points.length, total: total, city: city, code: code };
  if (points.length > 0) {
    cachePut(key, payload, 21600);
  }
  return payload;
}

/* ---- Поиск городов для подсказок на сайте (кеш на сутки) ---- */
async function handleCities(q) {
  if (!q || q.length < 2) return { ok: true, cities: [] };

  const key = 'cities:' + q.toLowerCase();
  const hit = cacheGet(key);
  if (hit) return hit;

  const token = await getToken();
  const r = await fetch('https://api.cdek.ru/v2/location/cities?city=' + encodeURIComponent(q) + '&country_code=RU', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  if (!r.ok) {
    throw new Error('CDEK cities failed: ' + r.status);
  }
  const list = await r.json();
  const cities = (list || []).slice(0, 20).map(function (c) {
    return { code: c.code, city: c.city, region: c.region || '' };
  });
  const payload = { ok: true, cities: cities };
  cachePut(key, payload, 86400);
  return payload;
}

/* ---- HTTP-сервер: Timeweb App Platform запускает это как приложение ---- */
const server = http.createServer(async function (req, res) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers);
    return res.end();
  }

  const u = new URL(req.url, 'http://localhost');
  const path = u.pathname;

  try {
    let payload;
    if (path === '/cities') {
      payload = await handleCities(u.searchParams.get('q') || '');
    } else if (path === '/pvz') {
      payload = await handlePvz(u.searchParams.get('city') || 'Пятигорск');
    } else {
      payload = { ok: false, error: 'unknown path' };
    }
    res.writeHead(200, headers);
    res.end(JSON.stringify(payload));
  } catch (e) {
    const msg = (e && e.message) ? e.message : String(e);
    res.writeHead(200, headers);
    res.end(JSON.stringify({ ok: false, error: msg }));
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, function () {
  console.log('PVZ proxy listening on port ' + PORT);
});
