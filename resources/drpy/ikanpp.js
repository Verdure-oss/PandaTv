// Panda drpy rule: 爱看官方。只保留 official:*，不回退到普通采集线路。
var rule = {
  title: '爱看（官方）',
  host: 'https://www.ikanpp.com',
  class_name: '电影&剧集&动漫&综艺',
  class_url: 'movie&tv&anime&variety',
  homeUrl: '/',
  url: '/fyclass?page=fypage',
  searchUrl: '/search?q=**&page=fypage',
  headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36' },
  推荐: ikanList,
  一级: ikanList,
  搜索: ikanList,
  二级: async function(input, ctx) {
    var match = input.match(/\/title\/(ik\d+)/);
    if (!match) throw Error('爱看详情地址无效');
    var canonical = ctx.host + '/title/' + match[1];
    ctx.url = canonical;
    var linesUrl = '/api/lines?title=' + match[1];
    var options = { headers: ikanHeaders(ctx, canonical) };
    await Promise.resolve();
    var results = await Promise.all([ctx.fetch(canonical), ctx.json(linesUrl, options)]);
    var html = results[0].content;
    var metadata = ikanMetadata(html);
    var state = results[1];
    for (var attempt = 1; state.pending && attempt < 3; attempt++) {
      state = await ctx.json(linesUrl + '&wait=1', options);
    }
    if (state.pending) throw Error('爱看正在加载选集，请稍后重试');
    var season = state.defaultSeason || (state.lines && state.lines[0] && state.lines[0].season);
    var lines = (state.lines || []).filter(function(line) {
      return ikanOfficialId(line.sourceId) && !line.adIntro && (!season || !line.season || String(line.season) === String(season));
    });
    var names = [], playlists = [];
    lines.slice(0, 64).forEach(function(line) {
      var episodes = (line.episodes || []).filter(function(episode) {
        return episode.name && ikanOfficialPath(episode.url, line.sourceId, ctx.host);
      });
      if (!episodes.length) return;
      names.push(ikanLabel(line.sourceName || line.sourceId));
      playlists.push(episodes.map(function(episode) {
        return ikanLabel(episode.name) + '$' + encodeURIComponent(JSON.stringify({ path: episode.url, referer: canonical, line: line.sourceId }));
      }).join('#'));
    });
    var title = metadata.name || pdfh(html, 'h1&&Text');
    var year = String(metadata.datePublished || '').match(/\d{4}/) || pdfh(html, 'title&&Text').match(/\((\d{4})\)/);
    var countries = metadata.countryOfOrigin;
    var image = metadata.image;
    var genres = Array.isArray(metadata.genre) ? metadata.genre.join(' ') : String(metadata.genre || '');
    return { vod_id: input, vod_name: title, vod_year: year ? year[1] || year[0] : '',
      type_name: /动漫|动画/.test(genres) ? '动漫' : metadata['@type'] === 'Movie' ? '电影' : '电视剧',
      vod_area: countries ? (Array.isArray(countries) ? countries.map(function(row) { return row.name || row; }).join(' ') : countries.name || countries) : '',
      vod_pic: typeof image === 'string' ? image : Array.isArray(image) ? image[0] : image && image.url || '',
      vod_content: metadata.description || '', vod_play_from: names.join('$$$'), vod_play_url: playlists.join('$$$') };
  },
  lazy: async function(input, ctx) {
    var entry = JSON.parse(decodeURIComponent(input));
    if (!ikanOfficialPath(entry.path, entry.line, ctx.host) || !/^\/title\/ik\d+$/.test(String(entry.referer || '').slice(ctx.host.length))
      || !String(entry.referer || '').startsWith(ctx.host + '/')) throw Error('爱看官方播放入口无效');
    var response = await ikanPlay(ctx, entry);
    if (ikanPlayUnavailable(response)) response = await ikanPlay(ctx, entry);
    if (response.code < 200 || response.code >= 300) throw Error('爱看官方线路暂时不可用（HTTP ' + response.code + '）');
    var media;
    try { media = JSON.parse(response.content); } catch (_) { throw Error('爱看返回了无效的播放数据'); }
    if (media.error === 'unavailable') throw Error('爱看官方线路暂时不可用');
    if (media.line !== entry.line || !ikanOfficialId(media.line) || !/^https:\/\//i.test(media.url || '')) {
      throw Error('爱看没有返回所选官方线路的媒体地址');
    }
    var type = media.kind === 'mp4' ? 'mp4' : /^(hls|m3u8)$/.test(media.kind) ? 'hls' : undefined;
    return { parse: 0, url: media.url, ...(type ? { type: type } : {}), header: media.headers || media.header || {} };
  },
};

function ikanLabel(value) { return String(value || '').trim().replace(/[$#]/g, ' '); }

function ikanOfficialId(value) { return /^official:[a-z0-9_-]{1,24}$/.test(String(value || '')); }

function ikanOfficialPath(value, line, host) {
  if (!ikanOfficialId(line) || typeof value !== 'string') return false;
  var path = value.startsWith(host + '/') ? value.slice(host.length) : value;
  if (!/^\/api\/play\?/.test(path) || !/[?&]exact=1(?:&|$)/.test(path)) return false;
  try { return decodeURIComponent((path.match(/[?&]line=([^&]*)/) || [])[1] || '') === line; } catch (_) { return false; }
}

function ikanHeaders(ctx, referer) {
  return { ...ctx.headers, Referer: referer, Accept: 'application/json', 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors' };
}

function ikanPlayUnavailable(response) {
  if (response.code === 401 || response.code === 403 || response.code === 424) return true;
  try {
    var media = JSON.parse(response.content);
    return media && media.error === 'unavailable';
  } catch (_) { return false; }
}

async function ikanPlay(ctx, entry) {
  // 切集和重试都使用独立会话，上一轮的 Cookie 会导致播放接口返回 424。
  var headers = ikanHeaders(ctx, entry.referer);
  var response = await req(ctx.host + '/__fortress/play-session', { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ wd: false, ts: Date.now() }) });
  if (response.code < 200 || response.code >= 300) throw Error('爱看播放访问会话获取失败（HTTP ' + response.code + '）');
  var data = JSON.parse(response.content);
  var name = Object.keys(response.headers || {}).find(function(key) { return key.toLowerCase() === 'set-cookie'; });
  var cookies = [];
  String(name ? response.headers[name] : '').replace(/(?:^|[\n,;]\s*)([!#$%&'*+.^_`|~\w-]+)=([^;,\r\n]*)/g, function(_, key, value) {
    if (!/^(expires|max-age|domain|path|samesite|priority|version)$/i.test(key)) cookies.push(key + '=' + value);
    return _;
  });
  if (data.ok !== true || !cookies.length) throw Error('爱看网站没有授予播放访问会话');
  return req(joinUrl(ctx.host, entry.path), { headers: { ...headers, Cookie: cookies.join('; ') } });
}

// 同名作品共用一张搜索卡片，只有当前选中的年份有链接。完整列表在页面分段发送的 initialResults 里。
function ikanSearchResults(html) {
  var chunks = [], results = [];
  var pushes = /<script\b[^>]*>\s*self\.__next_f\.push\(([\s\S]*?)\)\s*;?\s*<\/script>/gi;
  var match;
  while ((match = pushes.exec(html))) {
    try {
      var chunk = JSON.parse(match[1]);
      if (chunk[0] === 1 && typeof chunk[1] === 'string') chunks.push(chunk[1]);
    } catch (_) { /* 忽略非 JSON 脚本，仍可读取卡片。 */ }
  }
  chunks.join('').split('\n').forEach(function(record) {
    if (!record.includes('"initialResults"')) return;
    try {
      JSON.parse(record.replace(/^[\da-f]+:/i, ''), function(key, value) {
        if (key === 'initialResults' && Array.isArray(value)) {
          for (var row of value) results.push(row);
        }
        return value;
      });
    } catch (_) { /* 忽略不完整的记录。 */ }
  });
  return results;
}

function ikanPoster(base, path) {
  try { return path ? joinUrl(base, path) : ''; } catch (_) { return ''; }
}

async function ikanList(input, ctx) {
  var response = await ctx.fetch(input);
  var cards = new Map();
  var base = response.url || input;
  pdfa(response.content, 'a[href*="/title/ik"]').forEach(function(card) {
    var path = pdfh(card, 'a&&href');
    var match = path.match(/\/title\/(ik\d+)/);
    if (!match || cards.has(match[1])) return;
    var name = pdfh(card, 'img&&alt') || pdfh(card, 'a&&title');
    if (!name) return;
    if (/^立即播放《.*》$/.test(name)) name = name.slice(5, -1);
    cards.set(match[1], { vod_id: joinUrl(base, path), vod_name: name, vod_pic: ikanPoster(base, pdfh(card, 'img&&src')) });
  });
  if (ctx.keyword) {
    for (var row of ikanSearchResults(response.content)) {
      if (!row || !/^ik\d+$/.test(row.vod_id) || typeof row.vod_name !== 'string' || !row.vod_name.trim()) continue;
      var card = cards.get(row.vod_id) || { vod_id: ctx.host + '/title/' + row.vod_id, vod_name: row.vod_name.trim() };
      card.vod_pic = card.vod_pic || ikanPoster(base, row.vod_pic);
      card.vod_year = row.vod_year;
      card.type_name = row.type_name;
      cards.set(row.vod_id, card);
    }
  }
  return { page: ctx.page, pagecount: ctx.page, list: Array.from(cards.values()) };
}

function ikanMetadata(html) {
  var result = {};
  pdfa(html, 'script[type="application/ld+json"]').some(function(script) {
    try {
      var data = JSON.parse(pdfh(script, 'script&&Text'));
      var rows = Array.isArray(data) ? data : data['@graph'] || [data];
      result = rows.find(function(row) { return row && /^(Movie|TVSeries)$/.test(row['@type']); }) || {};
      return Boolean(result.name);
    } catch (_) { return false; }
  });
  return result;
}
