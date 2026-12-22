// Panda DRPY 单站示例。站点路径和选择器参考 https://github.com/zsandian77/tvbox/blob/master/js/厂长资源.js
var rule = {
  title: '厂长资源',
  host: 'https://www.4kcz.com',
  headers: {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  },
  class_name: '最新电影&豆瓣Top250&高分影视&华语电影&欧美电影&韩国电影&日本电影&美剧&韩剧&日剧&国产剧&番剧&海外剧&剧场版&全部影片',
  class_url: 'zuixindianying&dbtop250&gaofenyingshi&huayudianying&oumeidianying&hanguodianying&ribendianying&meijutt&hanjutv&riju&gcj&fanju&haiwaijuqita&dongmanjuchangban&movie_bt',
  homeUrl: '/zuixindianying',
  url: '/fyclass/page/fypage[/fyclass]',
  searchUrl: '/nimasile?q=**',
  推荐: czList,
  一级: czList,
  搜索: czList,

  二级: async function(input, ctx) {
    var html = await ctx.request(input, { headers: { Referer: ctx.host + '/' } });
    var name = pdfh(html, '.moviedteail_tt h1&&Text').trim();
    if (!name) name = (pdfh(html, 'title&&Text').match(/《([^》]+)》/) || [])[1];
    var info = {};
    pdfa(html, '.moviedteail_list li').forEach(function(item) {
      var field = pdfh(item, 'li&&Text').trim().match(/^([^：:]+)[：:]([\s\S]*)$/);
      if (field) info[field[1].trim()] = field[2].replace(/\s+/g, ' ').trim();
    });

    var seen = new Set(), episodes = [];
    pdfa(html, '.paly_list_btn a[href]').forEach(function(link) {
      var href = pdfh(link, 'a&&href').trim();
      if (!href || /^(?:#|javascript:)/i.test(href)) return;
      var url = ctx.absolute(href);
      if (seen.has(url)) return;
      seen.add(url);
      var label = pdfh(link, 'a&&Text').replace(/[$#]/g, ' ').trim() || '第' + (episodes.length + 1) + '集';
      // $ 后面直接写播放页 URL，选中这一集时它就是 lazy 的 input。
      episodes.push(label + '$' + url);
    });
    return {
      vod_id: ctx.id, vod_name: name, vod_year: info['年份'], vod_area: info['地区'], type_name: info['类型'],
      vod_actor: info['主演'], vod_director: info['导演'], vod_content: pdfh(html, '.yp_context&&Text').trim(),
      vod_pic: ctx.pd(html, '.dyimg img&&data-original') || ctx.pd(html, '.dyimg img&&src'),
      vod_play_from: '厂长资源', vod_play_url: episodes.join('#'),
    };
  },

  lazy: async function(input, ctx) {
    if (czMedia(input)) return czDirect(input, ctx.host + '/');
    var html = await ctx.request(input, { headers: { Referer: ctx.host + '/' } });
    var src = pdfh(html, '.videoplay iframe&&src') || pdfh(html, 'iframe.viframe&&src') || pdfh(html, 'iframe&&src');
    var referer = input;
    if (src) {
      var frame = ctx.absolute(src);
      if (czMedia(frame)) return czDirect(frame, input);
      referer = joinUrl(frame, '/');
      var param = frame.match(/[?&]url=([^&]+)/i);
      if (param) {
        var target = param[1];
        if (!czMedia(target)) {
          try { target = decodeURIComponent(target); } catch (_) { /* 继续读取播放器页面。 */ }
        }
        if (czMedia(target)) return czDirect(target, referer);
      }
      html = await ctx.request(frame, { headers: { Referer: input } });
    }
    // 站点会把无后缀地址写到 mysvg，再分别给 art.url 和 art.type 赋值。
    html = html.replace(/\\\//g, '/');
    var file = html.match(/\b(?:const|var|let)\s+mysvg\s*=\s*['"](https?:\/\/[^'"\s<>]+)['"]/i);
    var kind = html.match(/\bart\.type\s*=\s*['"](mp4|hls|m3u8)['"]/i);
    if (file && kind && /\bart\.url\s*=\s*mysvg\b/.test(html)) {
      return czDirect(file[1], referer, kind[1].toLowerCase() === 'mp4' ? 'mp4' : 'hls');
    }
    var media = html.match(/https?:\/\/[^"'\s<>?#]+\.(?:m3u8|mp4)(?:\?[^"'\s<>]*)?(?=["'\s<>]|$)/i);
    if (media) return czDirect(media[0], referer);
    // 其余动态页面交给支持网页解析的客户端。
    return { parse: 1, url: input, header: { Referer: ctx.host + '/' } };
  },
};

async function czList(input, ctx) {
  var html = await ctx.request(input, { headers: { Referer: ctx.host + '/' } });
  var seen = new Set(), list = [];
  pdfa(html, 'li').forEach(function(card) {
    var path = pdfh(card, 'a[href*="/movie/"]&&href').match(/\/movie\/\d+\.html/);
    if (!path || seen.has(path[0])) return;
    var name = (pdfh(card, '.dytit a&&Text') || pdfh(card, 'img&&alt')).trim();
    if (!name) return;
    seen.add(path[0]);
    var pic = pdfh(card, 'img&&data-original') || pdfh(card, 'img&&src');
    list.push({ vod_id: ctx.host + path[0], vod_name: name,
      vod_pic: pic && !pic.includes('blank.gif') ? ctx.absolute(pic) : '',
      vod_remarks: (pdfh(card, '.jidi span&&Text') || pdfh(card, '.hdinfo span&&Text')).trim() });
  });
  var pagecount = ctx.page;
  if (ctx.category) {
    for (var match of html.matchAll(/\/page\/(\d+)/g)) pagecount = Math.max(pagecount, Number(match[1]));
  }
  return { page: ctx.page, pagecount: pagecount, list: list };
}

function czMedia(url) { return /^https?:\/\/[^?#\s]+\.(?:m3u8|mp4)(?:[?#]|$)/i.test(url); }

function czDirect(url, referer, type) {
  return { parse: 0, url: url.replace(/&(?:amp|#0*38);/g, '&'),
    type: type || (/\.m3u8$/i.test(url.split(/[?#]/)[0]) ? 'hls' : 'mp4'), header: { Referer: referer } };
}
