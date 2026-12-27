// ==UserScript==
// @name         无期迷途资料查询
// @author       Annabel
// @version      1.5.1
// @description  .wqmt draw/up/class/mark/ascend/info/skin/event/faction —— 从 BWIKI 查询禁闭者、卡池、烙印、升阶、档案、装束、活动与阵营
// @timestamp    2026-11-27
// @license      MIT
// @homepageURL  https://wiki.biligame.com/wqmt/%E9%A6%96%E9%A1%B5
// ==/UserScript==

var API = 'https://wiki.biligame.com/wqmt/api.php';
var CACHE_TTL = 6 * 60 * 60 * 1000;
var POOL_TTL = 30 * 60 * 1000;
var RARITY = { '狂': '狂厄级', '危': '高危级', '普': '普管级' };
var JOBS = ['坚韧', '狂暴', '诡秘', '精准', '异能', '启迪'];
var ANNIVERSARIES = ['一周年', '二周年', '三周年', '四周年', '五周年'];

// BWIKI 的 EdgeOne 会拦截无 Referer 的请求，必须带上。
var HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept': 'application/json, text/plain, */*',
  'accept-language': 'zh-CN,zh;q=0.9',
  'referer': 'https://wiki.biligame.com/wqmt/'
};

var titleCache = { time: 0, titles: [] };
var markCache = { time: 0, index: { byName: {}, byRole: {}, list: [] }, pending: null };
var skinCache = { time: 0, index: { byRole: {}, bySkin: {}, list: [] }, pending: null };
var poolCache = { time: 0, pools: [] };
var eventCache = { time: 0, data: null, pending: null };
var factionCache = { time: 0, data: null, pending: null };
var generalMarkCache = { time: 0, index: { byName: {}, list: [] }, pending: null };

function apiGet(params) {
  var parts = [];
  for (var k in params) {
    if (Object.prototype.hasOwnProperty.call(params, k)) {
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(params[k]));
    }
  }
  var url = API + '?' + parts.join('&');
  return fetch(url, { headers: HEADERS }).then(function (resp) {
    if (!resp.ok) throw new Error('Wiki HTTP ' + resp.status);
    return resp.json();
  });
}

function askWiki(query) {
  return apiGet({ action: 'ask', query: query, format: 'json' });
}

function first(value) {
  return value && value.length ? value[0] : '';
}

function clean(value) {
  if (!value) return '';
  return String(value)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?\s*>/gi, ' / ')
    .replace(/<[^>]+>/g, '')
    .trim();
}

function getField(wikitext, key) {
  var lines = String(wikitext).split('\n');
  var re = new RegExp('^\\|[ \\t]*' + key + '[ \\t]*=[ \\t]*(.*)$');
  for (var i = 0; i < lines.length; i++) {
    var m = lines[i].replace(/\r$/, '').match(re);
    if (m) return clean(m[1]);
  }
  return '';
}

function parseCharacter(wikitext) {
  return {
    name: getField(wikitext, '姓名'),
    number: getField(wikitext, '编号'),
    job: getField(wikitext, '职业'),
    rarity: getField(wikitext, '稀有度'),
    title: getField(wikitext, '头衔'),
    date: getField(wikitext, '实装日期'),
    tags: getField(wikitext, '角色TAG'),
    englishName: getField(wikitext, '英文名'),
    gender: getField(wikitext, '性别'),
    height: getField(wikitext, '身高'),
    birthplace: getField(wikitext, '出生地'),
    birthday: getField(wikitext, '生日'),
    faction: getField(wikitext, '阵营'),
    ability: getField(wikitext, '能力'),
    event: getField(wikitext, '重案')
  };
}

function getSinnerTitles(force) {
  var now = Date.now();
  if (!force && titleCache.titles.length > 0 && now - titleCache.time < CACHE_TTL) {
    return Promise.resolve(titleCache.titles);
  }
  return apiGet({
    action: 'query',
    list: 'categorymembers',
    cmtitle: 'Category:禁闭者',
    cmnamespace: 0,
    cmlimit: 500,
    format: 'json',
    formatversion: 2
  }).then(function (data) {
    var members = (data.query && data.query.categorymembers) || [];
    var titles = [];
    for (var i = 0; i < members.length; i++) {
      var t = members[i].title || '';
      if (t.indexOf('禁闭者:') === 0 && t !== '禁闭者:000') titles.push(t);
    }
    if (!titles.length) throw new Error('禁闭者分类为空');
    titleCache = { time: now, titles: titles };
    return titles;
  });
}

function findCharacterTitle(input) {
  return getSinnerTitles(false).then(function (titles) {
    var key = String(input || '').trim().replace(/^禁闭者:/, '');
    if (!key) throw new Error('请提供角色名');
    var i, name;

    for (i = 0; i < titles.length; i++) {
      if (titles[i] === '禁闭者:' + key) return titles[i];
    }
    for (i = 0; i < titles.length; i++) {
      name = titles[i].slice(4);
      if (name === key || name.toLowerCase() === key.toLowerCase()) return titles[i];
    }
    for (i = 0; i < titles.length; i++) {
      if (titles[i].indexOf(key) >= 0) return titles[i];
    }
    for (i = 0; i < titles.length; i++) {
      if (key.indexOf(titles[i].slice(4)) >= 0) return titles[i];
    }
    throw new Error('未找到角色：' + key);
  });
}

function getCharacter(title) {
  return apiGet({
    action: 'query',
    prop: 'revisions|images',
    rvprop: 'content',
    rvslots: 'main',
    titles: title,
    imlimit: 500,
    format: 'json',
    formatversion: 2
  }).then(function (data) {
    var page = data.query && data.query.pages && data.query.pages[0];
    if (!page || page.missing) throw new Error('页面不存在：' + title);
    var revisions = page.revisions || [];
    var wikitext = '';
    if (revisions.length && revisions[0].slots && revisions[0].slots.main) {
      wikitext = revisions[0].slots.main.content || '';
    }
    var images = [];
    var rawImages = page.images || [];
    for (var i = 0; i < rawImages.length; i++) {
      var name = rawImages[i].title || '';
      images.push(name.replace(/^(文件|File):/i, ''));
    }
    var fields = parseCharacter(wikitext);
    if (!fields.name) fields.name = title.replace(/^禁闭者:/, '');
    return { title: title, fields: fields, images: images };
  });
}

function pickArtFile(fields, images) {
  var name = fields.name;
  var exact = name + '立绘.png';
  if (images.indexOf(exact) >= 0) return exact;

  var arts = [];
  for (var i = 0; i < images.length; i++) {
    if (images[i].indexOf('立绘') >= 0 && /\.(png|jpe?g|webp)$/i.test(images[i])) arts.push(images[i]);
  }
  if (arts.length) return arts[0];

  var portrait = name + '.png';
  if (images.indexOf(portrait) >= 0) return portrait;
  return '';
}

function pickAscendFile(fields, images) {
  var name = fields.name;
  var exact = name + '升阶装束.png';
  if (images.indexOf(exact) >= 0) return exact;
  var alt = name + '升阶.png';
  if (images.indexOf(alt) >= 0) return alt;

  var candidates = [];
  for (var i = 0; i < images.length; i++) {
    if (images[i].indexOf('升阶') >= 0 &&
        images[i].indexOf('升阶装束bg') < 0 &&
        /\.(png|jpe?g|webp)$/i.test(images[i])) {
      candidates.push(images[i]);
    }
  }
  return candidates.length ? candidates[0] : '';
}

function getArtUrl(file) {
  if (!file) return Promise.resolve('');
  var params = {
    action: 'query',
    prop: 'imageinfo',
    titles: 'File:' + file,
    iiprop: 'url',
    iiurlwidth: 800,
    format: 'json',
    formatversion: 2
  };

  function request(attempt) {
    return apiGet(params).then(function (data) {
      var page = data.query && data.query.pages && data.query.pages[0];
      var info = page && page.imageinfo && page.imageinfo[0];
      return (info && (info.thumburl || info.url)) || '';
    }).catch(function () {
      if (attempt < 1) {
        return new Promise(function (resolve) {
          setTimeout(function () { resolve(request(attempt + 1)); }, 600);
        });
      }
      return 'https://wiki.biligame.com/wqmt/index.php?title=Special:Redirect/file/' +
        encodeURIComponent(file) + '&width=800';
    });
  }
  return request(0);
}

function parseMark(wikitext) {
  return {
    name: getField(wikitext, '名称'),
    role: getField(wikitext, '专属角色'),
    worldview: getField(wikitext, '世界观')
  };
}

function getBatchedPages(titles, build) {
  var batches = [];
  for (var i = 0; i < titles.length; i += 40) batches.push(titles.slice(i, i + 40));

  function step(n) {
    if (n >= batches.length) return Promise.resolve(build.index);
    return apiGet({
      action: 'query',
      prop: 'revisions|images',
      rvprop: 'content',
      rvslots: 'main',
      titles: batches[n].join('|'),
      imlimit: 500,
      format: 'json',
      formatversion: 2
    }).then(function (res) {
      var items = (res.query && res.query.pages) || [];
      for (var k = 0; k < items.length; k++) {
        var p = items[k];
        if (p.missing) continue;
        var wt = '';
        if (p.revisions && p.revisions[0] && p.revisions[0].slots && p.revisions[0].slots.main) {
          wt = p.revisions[0].slots.main.content || '';
        }
        var images = [];
        var raw = p.images || [];
        for (var m = 0; m < raw.length; m++) {
          images.push((raw[m].title || '').replace(/^(文件|File):/i, ''));
        }
        build.add(p.title, wt, images);
      }
      return step(n + 1);
    });
  }
  return step(0);
}

function getMarkIndex(force) {
  var now = Date.now();
  if (!force && markCache.pending) return markCache.pending;
  if (!force && markCache.time && now - markCache.time < CACHE_TTL) {
    return Promise.resolve(markCache.index);
  }
  var chain = apiGet({
    action: 'query',
    list: 'allpages',
    apprefix: '专属烙印:',
    aplimit: 500,
    format: 'json',
    formatversion: 2
  }).then(function (data) {
    var pages = (data.query && data.query.allpages) || [];
    var titles = [];
    for (var i = 0; i < pages.length; i++) {
      var t = pages[i].title || '';
      if (t.indexOf('专属烙印:') === 0 && t !== '专属烙印:专属烙印图鉴') titles.push(t);
    }
    if (!titles.length) throw new Error('专属烙印列表为空');

    var index = { byName: {}, byRole: {}, list: [] };
    var build = {
      index: index,
      add: function (title, wikitext, images) {
        var f = parseMark(wikitext);
        var markName = f.name || title.replace(/^专属烙印:/, '');
        f.name = markName;
        f.title = title;
        f.images = images;
        index.byName[markName] = f;
        index.byName[title] = f;
        if (f.role) index.byRole[f.role] = f;
        index.list.push(f);
      }
    };
    return getBatchedPages(titles, build);
  }).then(function (index) {
    markCache = { time: now, index: index, pending: null };
    return index;
  }, function (err) {
    markCache.pending = null;
    throw err;
  });
  markCache.pending = chain;
  return chain;
}

function findMark(index, input) {
  var key = String(input || '').trim().replace(/^专属烙印:/, '');
  if (!key) throw new Error('请提供角色名或烙印名');
  if (index.byName[key]) return index.byName[key];
  if (index.byRole[key]) return index.byRole[key];

  var lower = key.toLowerCase();
  var i, m;
  for (i = 0; i < index.list.length; i++) {
    m = index.list[i];
    if (m.name.toLowerCase() === lower || (m.role && m.role.toLowerCase() === lower)) return m;
  }
  for (i = 0; i < index.list.length; i++) {
    m = index.list[i];
    if (m.name.indexOf(key) >= 0 || (m.role && m.role.indexOf(key) >= 0)) return m;
  }
  for (i = 0; i < index.list.length; i++) {
    if (index.list[i].name.indexOf(key) >= 0 || key.indexOf(index.list[i].name) >= 0) return index.list[i];
  }
  throw new Error('未找到烙印：' + key);
}

function pickMarkFile(mark) {
  var exact = '烙印' + mark.name + '.png';
  if (mark.images.indexOf(exact) >= 0) return exact;
  for (var i = 0; i < mark.images.length; i++) {
    if (mark.images[i].indexOf('烙印') === 0 && /\.(png|jpe?g|webp)$/i.test(mark.images[i])) {
      return mark.images[i];
    }
  }
  // 图片列表缺失时也按 wiki 命名规则兜底，避免直接丢图。
  if (mark.name) return exact;
  return '';
}

function stripTemplates(text) {
  var result = String(text || '');
  for (var i = 0; i < 5; i++) {
    var next = result.replace(/\{\{[^{}]*\}\}/g, function (m) {
      var parts = m.slice(2, -2).split('|');
      return parts.length > 1 ? parts[parts.length - 1] : '';
    });
    if (next === result) break;
    result = next;
  }
  return result;
}

function parseGeneralMark(wikitext) {
  var positions = [];
  if (getField(wikitext, 'Ⅰ属性')) positions.push('Ⅰ');
  if (getField(wikitext, 'Ⅱ属性')) positions.push('Ⅱ');
  if (getField(wikitext, 'Ⅲ属性')) positions.push('Ⅲ');
  return {
    name: getField(wikitext, '套装名称'),
    rarity: getField(wikitext, '稀有度'),
    acquisition: getField(wikitext, '获取途径'),
    positions: positions.join('、'),
    effect: clean(stripTemplates(getField(wikitext, '套装效果'))),
    worldview: clean(stripTemplates(getField(wikitext, '世界观')))
  };
}

function getGeneralMarkIndex(force) {
  if (generalMarkCache.pending) return generalMarkCache.pending;
  if (!force && generalMarkCache.time && Date.now() - generalMarkCache.time < CACHE_TTL) {
    return Promise.resolve(generalMarkCache.index);
  }
  var chain = getAllPages('烙印:').then(function (all) {
    var titles = [];
    for (var i = 0; i < all.length; i++) {
      var t = all[i] || '';
      if (t.indexOf('烙印:') === 0 && t !== '烙印:烙印图鉴') titles.push(t);
    }
    if (!titles.length) throw new Error('通用烙印列表为空');

    var index = { byName: {}, list: [] };
    var build = {
      index: index,
      add: function (title, wikitext, images) {
        var f = parseGeneralMark(wikitext);
        var name = f.name || title.replace(/^烙印:/, '');
        f.name = name;
        f.title = title;
        f.images = images;
        index.byName[name] = f;
        index.byName[title] = f;
        index.list.push(f);
      }
    };
    return getBatchedPages(titles, build);
  }).then(function (index) {
    generalMarkCache = { time: Date.now(), index: index, pending: null };
    return index;
  }, function (err) {
    generalMarkCache.pending = null;
    throw err;
  });
  generalMarkCache.pending = chain;
  return chain;
}

function findGeneralMark(index, input) {
  var key = String(input || '').trim().replace(/^烙印:/, '');
  if (!key) return null;
  if (index.byName[key]) return index.byName[key];
  var lower = key.toLowerCase();
  var i;
  for (i = 0; i < index.list.length; i++) {
    if (index.list[i].name.toLowerCase() === lower) return index.list[i];
  }
  for (i = 0; i < index.list.length; i++) {
    if (index.list[i].name.indexOf(key) >= 0 || key.indexOf(index.list[i].name) >= 0) return index.list[i];
  }
  return null;
}

function pickGeneralMarkFile(mark) {
  var exact = '烙印' + mark.name + '.png';
  if (mark.images.indexOf(exact) >= 0) return exact;
  for (var i = 0; i < mark.images.length; i++) {
    if (mark.images[i].indexOf('烙印') === 0 && /\.(png|jpe?g|webp)$/i.test(mark.images[i])) return mark.images[i];
  }
  return exact;
}

function formatGeneralMark(mark, url) {
  var lines = [
    '【通用烙印】' + mark.name,
    '稀有度：' + (mark.rarity || '未知'),
    '获取：' + (mark.acquisition || '未知'),
    '位置：' + (mark.positions || '未知'),
    '套装效果：' + (mark.effect || '未知')
  ];
  if (mark.worldview) lines.push('世界观：' + mark.worldview);
  lines.push(imageLine(url));
  return lines.join('\n');
}

function drawGeneralMark() {
  return getGeneralMarkIndex(false).then(function (index) {
    var mark = index.list[Math.floor(Math.random() * index.list.length)];
    return getArtUrl(pickGeneralMarkFile(mark)).then(function (url) {
      return formatGeneralMark(mark, url);
    });
  });
}

function parseSkin(wikitext) {
  return {
    role: getField(wikitext, '禁闭者姓名'),
    name: getField(wikitext, '装束名称'),
    level: getField(wikitext, '装束等级'),
    series: getField(wikitext, '装束系列'),
    method: getField(wikitext, '装束获取方式') || getField(wikitext, '装束获取详情')
  };
}

function getAllPages(prefix) {
  var titles = [];
  var cont = {};

  function step() {
    var params = {
      action: 'query',
      list: 'allpages',
      apprefix: prefix,
      aplimit: 500,
      format: 'json',
      formatversion: 2
    };
    for (var k in cont) {
      if (Object.prototype.hasOwnProperty.call(cont, k)) params[k] = cont[k];
    }
    return apiGet(params).then(function (data) {
      var pages = (data.query && data.query.allpages) || [];
      for (var i = 0; i < pages.length; i++) titles.push(pages[i].title || '');
      var next = data.continue;
      if (next && next.apcontinue) {
        cont = { apcontinue: next.apcontinue };
        return step();
      }
      return titles;
    });
  }
  return step();
}

function getSkinIndex(force) {
  var now = Date.now();
  if (!force && skinCache.pending) return skinCache.pending;
  if (!force && skinCache.time && now - skinCache.time < CACHE_TTL) {
    return Promise.resolve(skinCache.index);
  }
  var chain = getAllPages('装束:').then(function (all) {
    var titles = [];
    for (var i = 0; i < all.length; i++) {
      if (all[i].indexOf('装束:') === 0 && all[i] !== '装束:装束图鉴') titles.push(all[i]);
    }
    if (!titles.length) throw new Error('装束列表为空');

    var index = { byRole: {}, bySkin: {}, list: [] };
    var build = {
      index: index,
      add: function (title, wikitext, images) {
        var f = parseSkin(wikitext);
        var short = title.replace(/^装束:/, '');
        f.name = f.name || short;
        f.role = f.role || short.split(' ')[0];
        f.title = title;
        f.images = images;
        index.bySkin[f.name] = f;
        index.bySkin[short] = f;
        index.bySkin[title] = f;
        if (f.role) {
          if (!index.byRole[f.role]) index.byRole[f.role] = [];
          index.byRole[f.role].push(f);
        }
        index.list.push(f);
      }
    };
    return getBatchedPages(titles, build);
  }).then(function (index) {
    skinCache = { time: now, index: index, pending: null };
    return index;
  }, function (err) {
    skinCache.pending = null;
    throw err;
  });
  skinCache.pending = chain;
  return chain;
}

function findSkins(index, input) {
  var key = String(input || '').trim().replace(/^装束:/, '');
  if (!key) throw new Error('请提供角色名或装束名');
  if (index.bySkin[key]) return [index.bySkin[key]];
  if (index.byRole[key]) return index.byRole[key];

  var lower = key.toLowerCase();
  var i;
  for (i = 0; i < index.list.length; i++) {
    if (index.list[i].name.toLowerCase() === lower) return [index.list[i]];
  }
  for (i = 0; i < index.list.length; i++) {
    if (index.list[i].role && index.list[i].role.toLowerCase() === lower) {
      var exactRole = [];
      for (var j = 0; j < index.list.length; j++) {
        if (index.list[j].role === index.list[i].role) exactRole.push(index.list[j]);
      }
      return exactRole;
    }
  }
  for (i = 0; i < index.list.length; i++) {
    if (index.list[i].name.indexOf(key) >= 0) return [index.list[i]];
  }
  for (i = 0; i < index.list.length; i++) {
    if (index.list[i].role && index.list[i].role.indexOf(key) >= 0) {
      var fuzzyRole = [];
      for (var k = 0; k < index.list.length; k++) {
        if (index.list[k].role === index.list[i].role) fuzzyRole.push(index.list[k]);
      }
      return fuzzyRole;
    }
  }
  throw new Error('未找到装束：' + key);
}

function pickSkinFile(skin) {
  var exact = skin.role + skin.name + '.png';
  if (skin.images.indexOf(exact) >= 0) return exact;
  var candidates = [];
  for (var i = 0; i < skin.images.length; i++) {
    if (skin.images[i].indexOf(skin.name) >= 0 && /\.(png|jpe?g|webp)$/i.test(skin.images[i])) {
      candidates.push(skin.images[i]);
    }
  }
  if (candidates.length) return candidates[0];
  for (var j = 0; j < skin.images.length; j++) {
    if (/^(男|女)/.test(skin.images[j]) && /\.(png|jpe?g|webp)$/i.test(skin.images[j])) return skin.images[j];
  }
  if (skin.role && skin.name) return exact;
  return '';
}

function chinaToday() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function getCurrentPools() {
  var now = Date.now();
  if (poolCache.pools.length && now - poolCache.time < POOL_TTL) {
    return Promise.resolve(poolCache.pools);
  }
  return askWiki('[[-Has subobject::追踪一览]]|?名称|?UP角色|?开始时间|?结束时间|?卡池类型|sort=期数|order=desc|limit=50|format=json')
    .then(function (data) {
      var results = (data.query && data.query.results) || {};
      var today = chinaToday();
      var pools = [];
      for (var key in results) {
        if (!Object.prototype.hasOwnProperty.call(results, key)) continue;
        var p = results[key].printouts || {};
        var start = first(p['开始时间']);
        var end = first(p['结束时间']);
        if (!start || !end) continue;
        if (start <= today && today <= end) {
          var term = key.replace(/^.*#追踪/, '').replace(/期$/, '');
          pools.push({
            term: term,
            name: first(p['名称']),
            type: first(p['卡池类型']),
            start: start,
            end: end,
            ups: (p['UP角色'] || []).join('、')
          });
        }
      }
      pools.sort(function (a, b) { return a.start < b.start ? 1 : (a.start > b.start ? -1 : 0); });
      poolCache = { time: now, pools: pools };
      return pools;
    });
}

function cleanEventName(cell) {
  var big = cell.match(/<big>([\s\S]*?)<\/big>/i);
  var text = big ? clean(big[1]) : '';
  var isRerun = text.indexOf('复刻') >= 0;
  var m = cell.match(/link=活动:([^|\]\}]+)/);
  var name = '';

  if (m && clean(m[1])) {
    name = clean(m[1]);
  } else if (text) {
    var quoted = text.match(/「([^」]+)」/);
    name = clean(quoted ? quoted[1] : text);
  }
  if (!name) return '';
  if (isRerun && name.indexOf('复刻') < 0) name += '复刻';
  return name;
}

function cleanEventTime(cell) {
  var text = cell
    .replace(/<center>/gi, '')
    .replace(/<\/center>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '');
  return clean(text).replace(/\s+/g, ' ').trim();
}

function parseEvents(wikitext) {
  var data = { byAnniversary: {}, list: [] };
  var tables = String(wikitext).split(/\{\|/);
  var i, j;

  for (i = 1; i < tables.length; i++) {
    var chunk = tables[i].split('|}')[0];
    var header = chunk.match(/(一周年|二周年|三周年|四周年|五周年)\s*!!/);
    if (!header) continue;
    var ann = header[1];
    if (!data.byAnniversary[ann]) data.byAnniversary[ann] = [];

    var rows = chunk.split(/\|-+/);
    for (j = 1; j < rows.length; j++) {
      var cells = rows[j].split('||');
      if (cells.length < 2) continue;
      var name = cleanEventName(cells[0]);
      var time = cleanEventTime(cells[1]);
      var start = time.match(/(20\d{2}-\d{2}-\d{2})/);
      if (!name || !start) continue;
      var ev = { name: name, time: time, start: start[1], anniversary: ann };
      data.byAnniversary[ann].push(ev);
      data.list.push(ev);
    }
  }

  for (var key in data.byAnniversary) {
    if (!Object.prototype.hasOwnProperty.call(data.byAnniversary, key)) continue;
    data.byAnniversary[key].sort(function (a, b) {
      return a.start < b.start ? -1 : (a.start > b.start ? 1 : 0);
    });
  }
  return data;
}

function getEventData() {
  if (eventCache.pending) return eventCache.pending;
  if (eventCache.data && Date.now() - eventCache.time < CACHE_TTL) {
    return Promise.resolve(eventCache.data);
  }
  var chain = apiGet({
    action: 'query',
    prop: 'revisions',
    rvprop: 'content',
    rvslots: 'main',
    titles: '关卡一览/活动关卡',
    format: 'json',
    formatversion: 2
  }).then(function (res) {
    var page = res.query && res.query.pages && res.query.pages[0];
    var wikitext = '';
    if (page && page.revisions && page.revisions[0] && page.revisions[0].slots && page.revisions[0].slots.main) {
      wikitext = page.revisions[0].slots.main.content || '';
    }
    if (!wikitext) throw new Error('活动一览页面为空');
    var data = parseEvents(wikitext);
    eventCache = { time: Date.now(), data: data, pending: null };
    return data;
  }, function (err) {
    eventCache.pending = null;
    throw err;
  });
  eventCache.pending = chain;
  return chain;
}

function findEvents(events, input) {
  var key = String(input || '').trim();
  var found = [];
  for (var i = 0; i < events.length; i++) {
    var ev = events[i];
    if (ev.name === key || ev.name.indexOf(key) >= 0 || key.indexOf(ev.name) >= 0) found.push(ev);
  }
  return found;
}

function formatEventChain(anniversary, events) {
  var names = [];
  for (var i = 0; i < events.length; i++) names.push(events[i].name);
  return '【' + anniversary + '】\n' + names.join('-');
}

function formatEventTime(events) {
  var lines = [];
  for (var i = 0; i < events.length; i++) {
    lines.push('【活动】' + events[i].name);
    lines.push('活动时间：' + events[i].time);
  }
  return lines.join('\n');
}

function getArrayDefine(wikitext, name, delimiter) {
  var re = new RegExp('\\{\\{#arraydefine:\\s*' + name + '\\s*\\|([\\s\\S]*?)\\}\\}', 'i');
  var m = wikitext.match(re);
  if (!m) return [];
  var raw = m[1]
    .replace(/\|[ \t]*\/[ \t]*$/, '')
    .replace(/\|[ \t]*,[ \t]*$/, '')
    .trim();
  if (!raw) return [];
  return raw.split(delimiter || ',');
}

function parseFactions(wikitext) {
  var names = getArrayDefine(wikitext, '阵营', ',');
  var intros = getArrayDefine(wikitext, '介绍', '/');
  var briefs = getArrayDefine(wikitext, '简介', '/');
  var list = [];
  for (var i = 0; i < names.length; i++) {
    var name = clean(names[i]);
    if (!name) continue;
    var quote = [clean(intros[i] || ''), clean(briefs[i] || '')].filter(Boolean).join('\n');
    list.push({ name: name, quote: quote });
  }
  return list;
}

function getFactionData() {
  if (factionCache.pending) return factionCache.pending;
  if (factionCache.data && Date.now() - factionCache.time < CACHE_TTL) {
    return Promise.resolve(factionCache.data);
  }
  var chain = apiGet({
    action: 'query',
    prop: 'revisions',
    rvprop: 'content',
    rvslots: 'main',
    titles: '诫典',
    format: 'json',
    formatversion: 2
  }).then(function (res) {
    var page = res.query && res.query.pages && res.query.pages[0];
    var wikitext = '';
    if (page && page.revisions && page.revisions[0] && page.revisions[0].slots && page.revisions[0].slots.main) {
      wikitext = page.revisions[0].slots.main.content || '';
    }
    if (!wikitext) throw new Error('诫典页面为空');
    var data = parseFactions(wikitext);
    factionCache = { time: Date.now(), data: data, pending: null };
    return data;
  }, function (err) {
    factionCache.pending = null;
    throw err;
  });
  factionCache.pending = chain;
  return chain;
}

function findFaction(factions, input) {
  var key = String(input || '').trim();
  var i;
  for (i = 0; i < factions.length; i++) {
    if (factions[i].name === key) return factions[i];
  }
  for (i = 0; i < factions.length; i++) {
    if (factions[i].name.indexOf(key) >= 0 || key.indexOf(factions[i].name) >= 0) return factions[i];
  }
  return null;
}

function getFactionRoles(name) {
  return askWiki('[[分类:禁闭者]][[阵营::' + name + ']]|?姓名|limit=500|format=json')
    .then(function (data) {
      var results = (data.query && data.query.results) || {};
      var roles = [];
      for (var key in results) {
        if (!Object.prototype.hasOwnProperty.call(results, key)) continue;
        if (key === '禁闭者:000') continue;
        var printouts = results[key].printouts || {};
        roles.push(first(printouts['姓名']) || key.replace(/^禁闭者:/, ''));
      }
      return roles;
    });
}

function formatFaction(faction, roles) {
  var lines = ['【阵营】' + faction.name];
  if (faction.quote) lines.push(faction.quote);
  lines.push('角色：' + (roles.length ? roles.join('、') : '无'));
  return lines.join('\n');
}

function escapeCq(value) {
  return String(value)
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;')
    .replace(/,/g, '&#44;');
}

function imageLine(url) {
  return url ? '[CQ:image,file=' + escapeCq(url) + ',cache=0]' : '图片：未找到';
}

function formatCard(ch, artUrl) {
  var f = ch.fields;
  return [
    '【禁闭者】' + f.name,
    '姓名：' + f.name,
    '编号：' + (f.number || '未知'),
    '职业：' + (f.job || '未知'),
    '危险评级：' + (RARITY[f.rarity] || f.rarity || '未知'),
    '头衔：' + (f.title || '未知'),
    '上线日期：' + (f.date || '未知'),
    '角色tag：' + (f.tags || '未知'),
    '立绘：' + imageLine(artUrl)
  ].join('\n');
}

function formatPools(pools) {
  if (!pools.length) return '【当前UP】\n当前没有进行中的卡池。';
  var lines = ['【当前UP】'];
  for (var i = 0; i < pools.length; i++) {
    var p = pools[i];
    lines.push(p.term + ' ' + p.name + '（' + (p.type || '未知类型') + '）｜' +
      p.start + ' ~ ' + p.end + '｜UP：' + (p.ups || '无'));
  }
  return lines.join('\n');
}

function formatMark(mark, url) {
  return [
    '【专属烙印】' + mark.name,
    imageLine(url),
    '世界观：' + (mark.worldview || '未记载')
  ].join('\n');
}

function formatAscend(ch, url) {
  return ['【升阶】' + ch.fields.name, imageLine(url)].join('\n');
}

function formatInfo(ch, ascendUrl) {
  var f = ch.fields;
  return [
    '【档案】' + f.name,
    '英文名：' + (f.englishName || '未知'),
    '性别：' + (f.gender || '未知'),
    '身高：' + (f.height || '未知'),
    '出生地：' + (f.birthplace || '未知'),
    '生日：' + (f.birthday || '未知'),
    '阵营：' + (f.faction || '未知'),
    '能力：' + (f.ability || '未知'),
    '事件：' + (f.event || '未知'),
    '升阶立绘：' + imageLine(ascendUrl)
  ].join('\n');
}

function formatSkin(skin, url) {
  return [
    '【装束】' + skin.name,
    '角色：' + (skin.role || '未知'),
    '装束等级：' + (skin.level || '未知'),
    '装束系列：' + (skin.series || '未知'),
    '获取方式：' + (skin.method || '未知'),
    imageLine(url)
  ].join('\n');
}

function drawSinner(attempt) {
  var times = attempt || 0;
  return getSinnerTitles(false).then(function (titles) {
    var title = titles[Math.floor(Math.random() * titles.length)];
    return getCharacter(title);
  }).then(function (ch) {
    return getArtUrl(pickArtFile(ch.fields, ch.images)).then(function (url) {
      return formatCard(ch, url);
    });
  }).catch(function (err) {
    if (times < 2) return drawSinner(times + 1);
    throw err;
  });
}

function drawByJob(job) {
  return askWiki('[[分类:禁闭者]][[职业::' + job + ']]|?姓名|limit=500|format=json')
    .then(function (data) {
      var results = (data.query && data.query.results) || {};
      var titles = [];
      for (var key in results) {
        if (!Object.prototype.hasOwnProperty.call(results, key)) continue;
        if (key === '禁闭者:000') continue;
        titles.push(key);
      }
      if (!titles.length) throw new Error('没有找到职业为' + job + '的禁闭者');
      return getCharacter(titles[Math.floor(Math.random() * titles.length)]);
    }).then(function (ch) {
      return getArtUrl(pickArtFile(ch.fields, ch.images)).then(function (url) {
        return formatCard(ch, url);
      });
    });
}

function markByInput(input) {
  var key = String(input || '').trim();
  return getMarkIndex(false).then(function (index) {
    var mark = null;
    try {
      mark = findMark(index, key);
    } catch (err) {
      mark = null;
    }
    if (mark) {
      return getArtUrl(pickMarkFile(mark)).then(function (url) {
        return formatMark(mark, url);
      });
    }
    return getGeneralMarkIndex(false).then(function (generalIndex) {
      var general = findGeneralMark(generalIndex, key);
      if (!general) throw new Error('未找到烙印：' + key);
      return getArtUrl(pickGeneralMarkFile(general)).then(function (url) {
        return formatGeneralMark(general, url);
      });
    });
  });
}

function ascendByInput(input) {
  return findCharacterTitle(input).then(function (title) {
    return getCharacter(title);
  }).then(function (ch) {
    return getArtUrl(pickAscendFile(ch.fields, ch.images)).then(function (url) {
      return formatAscend(ch, url);
    });
  });
}

function infoByInput(input) {
  return findCharacterTitle(input).then(function (title) {
    return getCharacter(title);
  }).then(function (ch) {
    return getArtUrl(pickAscendFile(ch.fields, ch.images)).then(function (url) {
      return formatInfo(ch, url);
    });
  });
}

function skinByInput(input) {
  return getSkinIndex(false).then(function (index) {
    var skins = findSkins(index, input);
    var out = [];
    function step(i) {
      if (i >= skins.length) return Promise.resolve(out);
      return getArtUrl(pickSkinFile(skins[i])).then(function (url) {
        out.push(formatSkin(skins[i], url));
        return step(i + 1);
      });
    }
    return step(0);
  });
}

function sendResult(ctx, msg, text) {
  if (!Array.isArray(text)) {
    seal.replyToSender(ctx, msg, text);
    return;
  }
  // 多张图连续发容易被平台限流，逐条间隔发送。
  var i = 0;
  function sendNext() {
    if (i >= text.length) return;
    seal.replyToSender(ctx, msg, text[i]);
    i++;
    setTimeout(sendNext, 1200);
  }
  sendNext();
}

var ext = seal.ext.find('wqmt');
if (!ext) {
  ext = seal.ext.new('wqmt', 'Annabel', '1.5.1');
  var cmd = seal.ext.newCmdItemInfo();
  cmd.name = 'wqmt';
  cmd.help = [
    '.wqmt draw 禁闭者 —— 随机抽取一名禁闭者',
    '.wqmt up —— 当前UP卡池信息（纯文字）',
    '.wqmt class 职业名 —— 按职业抽角色（坚韧/狂暴/诡秘/精准/异能/启迪）',
    '.wqmt mark 通用烙印 —— 随机通用烙印：稀有度/获取/位置/套装效果/图片',
    '.wqmt mark 角色名/烙印名 —— 专属烙印或指定烙印：资料 + 图片 + 世界观',
    '.wqmt ascend 角色名 —— 角色升阶图片',
    '.wqmt info 角色名 —— 档案资料 + 升阶立绘',
    '.wqmt skin 角色名/装束名 —— 装束名 + 角色 + 等级 + 系列 + 获取方式 + 图片',
    '.wqmt event 一周年/二周年/三周年/四周年/五周年 —— 该周年活动按时间升序排列',
    '.wqmt event 活动名 —— 查询活动时间',
    '.wqmt faction 阵营名 —— 阵营判词 + 该阵营全部角色'
  ].join('\n');

  cmd.solve = function (ctx, msg, cmdArgs) {
    var action = (cmdArgs.getArgN(1) || '').toLowerCase();
    var target = cmdArgs.getArgN(2) || '';

    if (action === 'help' || !action) {
      var ret = seal.ext.newCmdExecuteResult(true);
      ret.showHelp = true;
      return ret;
    }

    var task;
    if (action === 'draw') {
      if (target !== '禁闭者') {
        seal.replyToSender(ctx, msg, '用法：.wqmt draw 禁闭者');
        return seal.ext.newCmdExecuteResult(true);
      }
      task = drawSinner(0);
    } else if (action === 'up') {
      task = getCurrentPools().then(formatPools);
    } else if (action === 'class') {
      if (!target) {
        seal.replyToSender(ctx, msg, '用法：.wqmt class 职业名\n可选：' + JOBS.join('、'));
        return seal.ext.newCmdExecuteResult(true);
      }
      if (JOBS.indexOf(target) < 0) {
        seal.replyToSender(ctx, msg, '职业只能是：' + JOBS.join('、'));
        return seal.ext.newCmdExecuteResult(true);
      }
      task = drawByJob(target);
    } else if (action === 'mark') {
      if (!target) {
        seal.replyToSender(ctx, msg, '用法：.wqmt mark 通用烙印/角色名/烙印名');
        return seal.ext.newCmdExecuteResult(true);
      }
      task = target === '通用烙印' ? drawGeneralMark() : markByInput(target);
    } else if (action === 'ascend') {
      if (!target) {
        seal.replyToSender(ctx, msg, '用法：.wqmt ascend 角色名');
        return seal.ext.newCmdExecuteResult(true);
      }
      task = ascendByInput(target);
    } else if (action === 'info') {
      if (!target) {
        seal.replyToSender(ctx, msg, '用法：.wqmt info 角色名');
        return seal.ext.newCmdExecuteResult(true);
      }
      task = infoByInput(target);
    } else if (action === 'skin') {
      if (!target) {
        seal.replyToSender(ctx, msg, '用法：.wqmt skin 角色名/装束名');
        return seal.ext.newCmdExecuteResult(true);
      }
      task = skinByInput(target);
    } else if (action === 'event') {
      if (!target) {
        seal.replyToSender(ctx, msg, '用法：.wqmt event 周年名/活动名\n可选：' + ANNIVERSARIES.join('、'));
        return seal.ext.newCmdExecuteResult(true);
      }
      task = getEventData().then(function (data) {
        if (ANNIVERSARIES.indexOf(target) >= 0) {
          var evs = data.byAnniversary[target] || [];
          if (!evs.length) throw new Error('没有找到' + target + '的活动');
          return formatEventChain(target, evs);
        }
        var found = findEvents(data.list, target);
        if (!found.length) throw new Error('未找到活动：' + target);
        return formatEventTime(found);
      });
    } else if (action === 'faction') {
      if (!target) {
        seal.replyToSender(ctx, msg, '用法：.wqmt faction 阵营名');
        return seal.ext.newCmdExecuteResult(true);
      }
      task = getFactionData().then(function (data) {
        var faction = findFaction(data, target);
        if (!faction) throw new Error('未找到阵营：' + target);
        return getFactionRoles(faction.name).then(function (roles) {
          return formatFaction(faction, roles);
        });
      });
    } else {
      seal.replyToSender(ctx, msg, '未知子命令：' + action + '\n' + cmd.help);
      return seal.ext.newCmdExecuteResult(true);
    }

    task.then(function (text) {
      sendResult(ctx, msg, text);
    }).catch(function (err) {
      var reason = err && err.message ? err.message : String(err);
      console.log('[wqmt] 查询失败：' + reason);
      seal.replyToSender(ctx, msg, '查询失败：' + reason);
    });
    return seal.ext.newCmdExecuteResult(true);
  };

  ext.cmdMap['wqmt'] = cmd;
  seal.ext.register(ext);
}
