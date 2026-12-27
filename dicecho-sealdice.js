// ==UserScript==
// @name         骰子猫模组查询
// @author       Annabel
// @version      1.5.0
// @description  用指令查询 dicecho.com 的 TRPG 模组：按名字搜模组、看简介与评分、按标签看高分模组
// @timestamp    2026-12-18
// @license      MIT
// ==/UserScript==
//
// 只提供这些查询：
//   .dc search <模组名> [--rule=coc]    按名字搜索 → 名称 / 标签 / 作者 / 评分（评分人数达标才显示）
//   .dc info <模组名或id>               简介 + 评分（评分人数达标才显示）
//   .dc tag <标签名> [--rule=coc]       该标签下评分最高的模组，最多 10 个
//   .dc new [关键词] [--rule=coc] [--all]  最新发布的模组（默认仅站内发布，--all 含外站导入词条），从新到旧，带标签和发布时间
//   .dc rule [规则名或id]               规则列表 / 某规则的筛选项（时代、地域、形式…）
//   .dc push ...                        按群/私聊每周定时推送某规则或标签的新模组（默认关闭，见 .dc push 帮助）
//
// 数据来源：dicecho.com 网站自用的公开 tRPC 接口 https://www.dicecho.com/api/v2/trpc/*
// 只读查询匿名可用，无需 API Key。不要用 api.dicecho.com（DNS 配置异常，Cloudflare Error 1000）。

(function () {
  'use strict';

  var EXT_NAME = '骰子猫模组查询';
  var AUTHOR = 'Annabel';
  var VERSION = '1.5.0';
  var API_BASE = 'https://www.dicecho.com/api/v2/trpc/';
  var REQ_TIMEOUT_MS = 15000;
  var TAG_MAX = 10;

  // ---------------- 扩展与配置 ----------------
  //
  // 注意：不要用 `seal.ext.find(EXT_NAME)` 的结果来注册/读配置。
  // 海豹重启后会从已保存的扩展表里恢复出一个 wrapper，此时 find 返回的是它，其 dice 引用为 nil，
  // 在它上面调 registerXxxConfig 会失败、调 getIntConfig/getStringConfig 会直接 panic（且这种 panic
  // 无法被 JS try/catch 接住，表现为「JS执行异常：配置不存在或类型不匹配」）。
  // 正确做法是每次加载都 new + register：核心在重载时会自动复用已有的 wrapper。
  var ext = seal.ext.new(EXT_NAME, AUTHOR, VERSION);
  seal.ext.register(ext);

  /** 老版本海豹的 registerXxxConfig 没有 group 参数，多传会抛错，这里降级重试一次 */
  function regConfig(kind, args, argsNoGroup) {
    try {
      seal.ext[kind].apply(seal.ext, args);
    } catch (e) {
      try { seal.ext[kind].apply(seal.ext, argsNoGroup); } catch (e2) { /* 注册不了就用默认值，不阻塞加载 */ }
    }
  }
  regConfig('registerIntConfig',
    [ext, '评分人数阈值', 5, '评分人数达到该值才显示评分', '基础设置'],
    [ext, '评分人数阈值', 5, '评分人数达到该值才显示评分']);
  regConfig('registerIntConfig',
    [ext, '搜索条数', 5, '按名字搜索时最多显示几条（1-10）', '基础设置'],
    [ext, '搜索条数', 5, '按名字搜索时最多显示几条（1-10）']);
  regConfig('registerOptionConfig',
    [ext, '语言', 'zh-CN', ['zh-CN', 'en', 'ja', 'ko'], '接口返回的标题语言', '基础设置'],
    [ext, '语言', 'zh-CN', ['zh-CN', 'en', 'ja', 'ko'], '接口返回的标题语言']);

  /**
   * 读取配置项的值：只用 seal.ext.getConfig（配置不存在返回 null，不 panic），
   * 不用 getIntConfig/getStringConfig（配置缺失时会 Go panic，JS 接不住）。
   */
  function cfgRaw(key) {
    try {
      if (typeof seal.ext.getConfig !== 'function') return undefined;
      var item = seal.ext.getConfig(ext, key);
      if (!item) return undefined;
      var v = item.value !== undefined ? item.value : item.Value;
      return v === null ? undefined : v;
    } catch (e) {
      return undefined;
    }
  }
  function cfgInt(key, def) {
    var v = cfgRaw(key);
    if (v === undefined) return def;
    var n = Number(v);
    return isNaN(n) ? def : n;
  }
  function cfgStr(key, def) {
    var v = cfgRaw(key);
    if (typeof v === 'string' && v) return v;
    return def;
  }
  function scoreThreshold() {
    var n = cfgInt('评分人数阈值', 5);
    return n < 1 ? 1 : n;
  }
  function searchLimit(cmdArgs) {
    var n = cfgInt('搜索条数', 5);
    var kw = kwarg(cmdArgs, 'limit');
    if (kw) n = parseInt(kw, 10) || n;
    if (n < 1) n = 1;
    if (n > 10) n = 10;
    return n;
  }

  // ---------------- 网络请求 ----------------

  function normalizeErrorMessage(raw) {
    if (typeof raw !== 'string') return String(raw);
    try {
      var arr = JSON.parse(raw);
      if (Object.prototype.toString.call(arr) === '[object Array]') {
        return arr.map(function (e) {
          var p = e.path && e.path.length ? e.path.join('.') : '(root)';
          return p + ': ' + e.message;
        }).join('; ');
      }
    } catch (e) { /* 不是 JSON */ }
    return raw;
  }

  /** 调用 dicecho tRPC 只读接口；input 为 undefined 时不带 input 参数 */
  function apiCall(procedure, input) {
    var url = API_BASE + procedure;
    if (input !== undefined && input !== null) {
      url += '?input=' + encodeURIComponent(JSON.stringify({ json: input }));
    }

    var timeout = new Promise(function (_, reject) {
      setTimeout(function () { reject(new Error('请求超时')); }, REQ_TIMEOUT_MS);
    });

    var request = fetch(url, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'Accept-Language': cfgStr('语言', 'zh-CN')
      }
    }).then(function (res) {
      return res.text().then(function (text) {
        var payload = null;
        try {
          payload = text ? JSON.parse(text) : null;
        } catch (e) {
          throw new Error('返回不是 JSON（HTTP ' + res.status + '），站点接口可能变了');
        }
        if (payload && payload.error) {
          var err = payload.error.json || payload.error;
          throw new Error(normalizeErrorMessage(err.message || '接口错误'));
        }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        if (payload && payload.result && payload.result.data) {
          return payload.result.data.json;
        }
        return null;
      });
    });

    return Promise.race([request, timeout]);
  }

  // ---------------- 格式化 ----------------

  function cut(s, n) {
    s = String(s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  /** 评分人数达到阈值且分数有效才显示，否则明确说明原因 */
  function fmtScore(m) {
    var count = m.rateCount || 0;
    var need = scoreThreshold();
    if (count < need) return '评分人数不足（' + count + '人，需' + need + '人）';
    if (!(m.rateAvg > 0)) return '暂无有效评分（' + count + '人评分）';
    return m.rateAvg + '分（' + count + '人评分）';
  }

  function fmtAuthor(m) {
    if (m.authors && m.authors.length) {
      return m.authors.map(function (a) { return a.nickName; }).join('、');
    }
    if (m.author && m.author.nickName) return m.author.nickName;
    return '佚名';
  }

  function fmtTags(m) {
    if (!m.tags || !m.tags.length) return '无';
    return m.tags.join(' / ');
  }

  function formatSearchList(res, limit, rule) {
    var items = ((res && res.data) || []).slice(0, limit);
    var ruleNote = rule ? '（规则：' + ruleName(rule) + '）' : '';
    if (!items.length) return '没找到相关模组，换个名字试试。' + ruleNote;
    var lines = [];
    for (var i = 0; i < items.length; i++) {
      var m = items[i];
      var title = String(m.title || '').trim();
      if (m.originTitle && m.originTitle !== m.title) title += '（' + m.originTitle + '）';
      lines.push((i + 1) + '. ' + title);
      lines.push('   标签：' + fmtTags(m));
      lines.push('   作者：' + fmtAuthor(m));
      lines.push('   评分：' + fmtScore(m));
    }
    lines.push('');
    lines.push('共 ' + (res.totalCount || 0) + ' 条匹配' + ruleNote + '，看简介用：.dc info <模组名>');
    return lines.join('\n');
  }

  function formatInfo(m) {
    var lines = [];
    var title = String(m.title || '').trim();
    var head = '【' + title + '】';
    if (m.originTitle && String(m.originTitle).trim() !== title) head += ' ' + String(m.originTitle).trim();
    lines.push(head);
    lines.push('评分：' + fmtScore(m));
    lines.push('简介：' + (m.description ? cut(m.description, 300) : '（暂无简介）'));
    lines.push('链接：https://www.dicecho.com/scenario/' + m._id);
    return lines.join('\n');
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  /**
   * 发布时间：模组 _id 是 MongoDB ObjectId，前 4 字节就是创建时间戳（秒）。
   * 列表接口不返回时间字段，详情接口的 releaseDate 作者可改，所以用 ObjectId 推算最稳。
   */
  function publishTimeMs(id) {
    var hex = String(id || '').slice(0, 8);
    if (!/^[0-9a-fA-F]{8}$/.test(hex)) return 0;
    return parseInt(hex, 16) * 1000;
  }

  /** 按 UTC+8 输出 YYYY-MM-DD HH:mm */
  function fmtPublishTime(id) {
    var ms = publishTimeMs(id);
    if (!ms) return '未知';
    var d = new Date(ms + 8 * 3600 * 1000);
    if (isNaN(d.getTime())) return '未知';
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) +
      ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
  }

  function formatNewList(res, limit, rule, includeAll) {
    var items = ((res && res.data) || []).slice(0, limit);
    var ruleNote = rule ? '（规则：' + ruleName(rule) + '）' : '';
    if (!items.length) return '没找到相关模组。' + ruleNote;
    var lines = [];
    for (var i = 0; i < items.length; i++) {
      var m = items[i];
      lines.push((i + 1) + '. ' + String(m.title || '').trim());
      lines.push('   标签：' + fmtTags(m));
      lines.push('   发布：' + fmtPublishTime(m._id));
    }
    lines.push('');
    lines.push('共 ' + (res.totalCount || 0) + ' 条，按发布时间从新到旧' + ruleNote +
      (includeAll ? '（含外站导入词条）' : '（仅站内用户发布的模组；加 --all 含外站导入词条）'));
    return lines.join('\n');
  }

  // ---------------- 规则（gameSystem） ----------------

  var gsCache = { at: 0, list: null };
  var GS_TTL_MS = 10 * 60 * 1000;

  function ruleName(r) {
    if (r && r.names) {
      if (r.names.zh) return r.names.zh;
      if (r.names.en) return r.names.en;
    }
    return r ? String(r.id) : '';
  }

  /** 规则列表（29 条），内存缓存 10 分钟；接口是 void 入参，不能带 input */
  function loadGameSystems() {
    var now = new Date().getTime();
    if (gsCache.list && now - gsCache.at < GS_TTL_MS) {
      return Promise.resolve(gsCache.list);
    }
    return apiCall('v2.gameSystem.list').then(function (list) {
      gsCache.list = list || [];
      gsCache.at = now;
      return gsCache.list;
    });
  }

  /** 规则匹配：id 精确 > 任一语言名精确 > id 包含 > 名称包含；列表本身按模组数从多到少 */
  function resolveRule(text) {
    var q = String(text || '').trim().toLowerCase();
    if (!q) return Promise.resolve(null);
    return loadGameSystems().then(function (list) {
      var i, k, names, v;
      for (i = 0; i < list.length; i++) {
        if (String(list[i].id).toLowerCase() === q) return list[i];
      }
      for (i = 0; i < list.length; i++) {
        names = list[i].names || {};
        for (k in names) {
          v = names[k];
          if (typeof v === 'string' && v.toLowerCase() === q) return list[i];
        }
      }
      for (i = 0; i < list.length; i++) {
        if (String(list[i].id).toLowerCase().indexOf(q) !== -1) return list[i];
      }
      for (i = 0; i < list.length; i++) {
        names = list[i].names || {};
        for (k in names) {
          v = names[k];
          if (typeof v === 'string' && v.toLowerCase().indexOf(q) !== -1) return list[i];
        }
      }
      return null;
    });
  }

  /** 从 --rule=xxx 解析规则；没传返回 null，传了但找不到则报错 */
  function ruleFromArgs(cmdArgs) {
    var raw = kwarg(cmdArgs, 'rule');
    if (!raw) return Promise.resolve(null);
    return resolveRule(raw).then(function (rule) {
      if (!rule) throw new Error('没有找到规则「' + raw + '」，用 .dc rule 查看可用规则');
      return rule;
    });
  }

  /** 规则详情：简介 + 按维度分组的筛选标签 + 用法 */
  function formatRule(rule, tagData) {
    var lines = [];
    lines.push(ruleName(rule) + '（' + rule.id + '）· ' + (rule.modCount || 0) + ' 个模组');
    var desc = (rule.descriptions && (rule.descriptions.zh || rule.descriptions.en)) || '';
    if (desc) lines.push(cut(desc, 120));

    var tags = (tagData && tagData.tags) || [];
    var groups = {};
    var i;
    for (i = 0; i < tags.length; i++) {
      var dim = tags[i].dimension || '其他';
      if (!groups[dim]) groups[dim] = [];
      groups[dim].push(tags[i]);
    }

    // 维度顺序以接口返回的 dimensions 为准，剩下的（含"其他"）放后面
    var order = [];
    var dims = (tagData && tagData.dimensions) || [];
    for (i = 0; i < dims.length; i++) {
      var dn = (dims[i].names && dims[i].names.zh) || dims[i].name;
      if (groups[dn] && order.indexOf(dn) === -1) order.push(dn);
    }
    for (var g in groups) {
      if (order.indexOf(g) === -1) order.push(g);
    }

    if (order.length) {
      lines.push('');
      lines.push('筛选标签（每类最多显示前 5 个，括号内为模组数）：');
      for (i = 0; i < order.length; i++) {
        var arr = groups[order[i]].slice().sort(function (a, b) {
          return (b.modCount || 0) - (a.modCount || 0);
        });
        var shown = arr.slice(0, 5).map(function (t) {
          return t.name + '(' + (t.modCount || 0) + ')';
        }).join(' / ');
        if (arr.length > 5) shown += ' 等' + arr.length + '个';
        lines.push(order[i] + '：' + shown);
      }
    }

    if (rule.featuredTags && rule.featuredTags.length) {
      lines.push('');
      lines.push('特色标签：' + rule.featuredTags.join(' / '));
    }

    lines.push('');
    lines.push('用法：.dc search <关键词> --rule=' + rule.id + ' ｜ .dc tag <标签> --rule=' + rule.id + ' ｜ .dc new [关键词] --rule=' + rule.id);
    return lines.join('\n');
  }

  // ---------------- 指令实现 ----------------

  function extractId(s) {
    var m = String(s || '').match(/[0-9a-f]{24}/i);
    return m ? m[0] : '';
  }

  function kwarg(cmdArgs, name) {
    var k = cmdArgs.getKwarg(name);
    return k ? k.value : '';
  }

  /** 布尔型关键字参数：--all 这种不带值的写法也算存在 */
  function hasKwarg(cmdArgs, name) {
    return !!cmdArgs.getKwarg(name);
  }

  function run(ctx, msg, task) {
    Promise.resolve().then(task).catch(function (err) {
      var m = err && err.message ? err.message : String(err);
      seal.replyToSender(ctx, msg, '[dicecho] 查询失败：' + m);
    });
  }

  /** 按名字搜模组 → 名称 / 标签 / 作者 / 评分；rule 不为空时限定规则 */
  function doSearch(ctx, msg, keyword, cmdArgs, rule) {
    var limit = searchLimit(cmdArgs);
    var input = { cursor: 1, pageSize: limit, keyword: keyword };
    if (rule) input.filter = { gameSystem: rule.id };
    return apiCall('v2.module.list', input).then(function (res) {
      seal.replyToSender(ctx, msg, formatSearchList(res, limit, rule));
    });
  }

  /** 简介 + 评分：给 id/链接直接查详情，给名字先搜再取第一条的详情 */
  function doInfo(ctx, msg, raw) {
    var id = extractId(raw);
    if (id) {
      return apiCall('v2.module.detail', { id: id }).then(function (m) {
        seal.replyToSender(ctx, msg, m ? formatInfo(m) : '没找到这个模组。');
      });
    }

    var keyword = String(raw || '').trim();
    if (!keyword) {
      seal.replyToSender(ctx, msg, '用法：.dc info <模组名或id>');
      return;
    }
    return apiCall('v2.module.list', { cursor: 1, pageSize: 1, keyword: keyword }).then(function (res) {
      var first = res && res.data && res.data[0];
      if (!first) {
        seal.replyToSender(ctx, msg, '没找到名为「' + keyword + '」的模组，先用 .dc search 确认名字。');
        return;
      }
      return apiCall('v2.module.detail', { id: first._id }).then(function (m) {
        seal.replyToSender(ctx, msg, m ? formatInfo(m) : '没找到这个模组。');
      });
    });
  }

  /**
   * 标签下高分模组，最多 10 个。
   * 相关性：模组必须带该标签（精确标签过滤）；标签名先精确匹配，找不到再按关键词模糊匹配。
   * 排序：评分人数达到阈值的模组，按 rateAvg 从高到低，同分按评分人数从多到少。
   */
  function doTag(ctx, msg, keyword, rule) {
    keyword = String(keyword || '').trim();
    if (!keyword) {
      seal.replyToSender(ctx, msg, '用法：.dc tag <标签名> [--rule=coc]');
      return;
    }

    return apiCall('v2.tag.list', { cursor: 1, pageSize: 10, keyword: keyword }).then(function (tagRes) {
      var tags = (tagRes && tagRes.data) || [];
      if (!tags.length) {
        seal.replyToSender(ctx, msg, '没找到标签「' + keyword + '」。');
        return;
      }

      // 相关性：精确同名 > 名字包含关键词 > 接口首条
      var picked = null;
      var i;
      for (i = 0; i < tags.length; i++) {
        if (tags[i].name === keyword) { picked = tags[i]; break; }
      }
      if (!picked) {
        for (i = 0; i < tags.length; i++) {
          if (tags[i].name.indexOf(keyword) !== -1 || keyword.indexOf(tags[i].name) !== -1) {
            picked = tags[i];
            break;
          }
        }
      }
      if (!picked) {
        var names = tags.slice(0, 5).map(function (t) { return t.name; }).join(' / ');
        seal.replyToSender(ctx, msg, '没有叫「' + keyword + '」的标签，相近的有：' + names);
        return;
      }

      // 按标签精确过滤 + 评分排序（后端在 rateAvg 排序时会强制 rateCount >= 5）
      var input = {
        cursor: 1,
        pageSize: TAG_MAX,
        tags: [picked.name],
        tagsMode: 'all',
        sort: { rateAvg: -1 }
      };
      if (rule) input.filter = { gameSystem: rule.id };

      return apiCall('v2.module.list', input).then(function (res) {
        var need = scoreThreshold();
        var ruleNote = rule ? '规则：' + ruleName(rule) + '｜' : '';
        var items = ((res && res.data) || []).filter(function (m) {
          return (m.rateCount || 0) >= need;
        });
        items.sort(function (a, b) {
          if (b.rateAvg !== a.rateAvg) return b.rateAvg - a.rateAvg;
          return (b.rateCount || 0) - (a.rateCount || 0);
        });
        items = items.slice(0, TAG_MAX);

        if (!items.length) {
          seal.replyToSender(ctx, msg, '标签「' + picked.name + '」' + (rule ? '在规则「' + ruleName(rule) + '」下' : '') +
            '没有评分人数达到 ' + need + ' 人的模组。');
          return;
        }
        var lines = ['标签「' + picked.name + '」高分模组（' + ruleNote + '评分人数≥' + need + '｜共 ' +
          (res.totalCount || items.length) + ' 个达标）：'];
        for (var k = 0; k < items.length; k++) {
          var m = items[k];
          lines.push((k + 1) + '. ' + String(m.title || '').trim() + ' · ' + m.rateAvg + '分（' + m.rateCount + '人）');
        }
        seal.replyToSender(ctx, msg, lines.join('\n'));
      });
    });
  }

  /**
   * 最新发布的模组，从新到旧。
   * 不传关键词就是全站最新（默认 5 个）；传关键词则只在该关键词命中的模组里取最新。
   * 排序用 createdAt:-1（站点"最近发布"用的就是这个排序）。
   */
  function doNew(ctx, msg, keyword, cmdArgs, rule) {
    var limit = 5;
    var kw = kwarg(cmdArgs, 'limit');
    if (kw) limit = parseInt(kw, 10) || limit;
    if (limit < 1) limit = 1;
    if (limit > 10) limit = 10;
    var includeAll = hasKwarg(cmdArgs, 'all');

    var input = { cursor: 1, pageSize: limit, sort: { createdAt: -1 } };
    if (keyword) input.keyword = keyword;
    // 默认只看站内用户发布的模组：dicecho 库里大量 isForeign=true 的是外站/旧词条批量导入的记录，
    // 它们的创建时间是导入时间、releaseDate 却是多年前，混进来就像"旧模组被编辑后冒出来"。
    // 这与官网首页"Recently Published"一致（官网链接同样带 isForeign=false）。
    var filter = {};
    if (!includeAll) filter.isForeign = false;
    if (rule) filter.gameSystem = rule.id;
    if (Object.keys(filter).length) input.filter = filter;

    return apiCall('v2.module.list', input).then(function (res) {
      seal.replyToSender(ctx, msg, formatNewList(res, limit, rule, includeAll));
    });
  }

  /** 规则列表 / 某规则的筛选项 */
  function doRule(ctx, msg, raw) {
    var q = String(raw || '').trim();

    if (!q) {
      return loadGameSystems().then(function (list) {
        var lines = ['可用规则（共 ' + list.length + ' 个）：'];
        for (var i = 0; i < list.length; i++) {
          lines.push((i + 1) + '. ' + list[i].id + ' · ' + ruleName(list[i]) + '（' + (list[i].modCount || 0) + ' 个模组）');
        }
        lines.push('');
        lines.push('看某规则的筛选项：.dc rule <规则名或id>，例如 .dc rule coc');
        seal.replyToSender(ctx, msg, lines.join('\n'));
      });
    }

    return resolveRule(q).then(function (rule) {
      if (!rule) {
        seal.replyToSender(ctx, msg, '没有找到规则「' + q + '」，用 .dc rule 查看可用规则。');
        return;
      }
      return apiCall('v2.gameSystem.tags', { id: rule.id }).then(function (tagData) {
        seal.replyToSender(ctx, msg, formatRule(rule, tagData));
      });
    });
  }

  // ---------------- 定时推送（按群 / 私聊单独订阅，默认关闭） ----------------

  var SUBS_KEY = 'push_subs';
  var PUSH_MAX_SHOW = 30;          // 单条推送最多列出的模组名数量
  var PUSH_RETRY_WINDOW = 1800;    // 到点没发出去（骰子离线/接口失败）时，30 分钟内每分钟重试
  var PUSH_PRUNE_AGE = 90 * 86400; // 关闭超过 90 天的订阅记录在 tick 时清掉
  var DAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  function loadSubs() {
    try {
      var raw = ext.storageGet(SUBS_KEY);
      if (raw) {
        var obj = JSON.parse(raw);
        if (obj && typeof obj === 'object') return obj;
      }
    } catch (e) { /* 没存过或读失败，当空表 */ }
    return {};
  }

  function saveSubs(subs) {
    try {
      ext.storageSet(SUBS_KEY, JSON.stringify(subs));
      return true;
    } catch (e) {
      console.log('[dicecho] 保存推送订阅失败: ' + (e && e.message ? e.message : e));
      return false;
    }
  }

  /** 是否私聊：优先 ctx.isPrivate，旧版本没有该字段时退回 msg.messageType */
  function isPrivateCtx(ctx, msg) {
    if (ctx && ctx.isPrivate === true) return true;
    if (ctx && ctx.isPrivate === false) return false;
    return !!(msg && msg.messageType === 'private');
  }

  /** 当前会话的键：群聊按群号，私聊按对方账号 */
  function chatKey(ctx, msg) {
    if (isPrivateCtx(ctx, msg)) {
      return 'private:' + (msg && msg.sender ? msg.sender.userId : '');
    }
    var gid = (ctx && ctx.group && ctx.group.groupId) || (msg && msg.groupId) || '';
    return 'group:' + gid;
  }

  /** 群聊需要管理员及以上（50 管理 / 60 群主 / 70 信任 / 100 骰主）；私聊本人即可 */
  function canManage(ctx, msg) {
    if (isPrivateCtx(ctx, msg)) return true;
    var lvl = ctx && typeof ctx.privilegeLevel === 'number' ? ctx.privilegeLevel : 0;
    return lvl >= 50;
  }

  function newSub(ctx, msg) {
    return {
      enabled: false,          // 开关，默认关闭
      day: -1,                 // 0=周日 … 6=周六，-1 未设置
      hour: -1,
      minute: -1,
      type: '',                // 'rule' | 'tag'
      ruleId: '',
      ruleName: '',
      tag: '',
      isPrivate: isPrivateCtx(ctx, msg),
      endpointId: (ctx && ctx.endPoint && ctx.endPoint.id) || '',
      platform: (ctx && ctx.endPoint && ctx.endPoint.platform) || (msg && msg.platform) || '',
      groupId: (ctx && ctx.group && ctx.group.groupId) || (msg && msg.groupId) || '',
      userId: (msg && msg.sender && msg.sender.userId) || '',
      lastRunAt: 0,            // 上次触发时间（秒），也是"新模组"的起点
      prevRunAt: 0,            // 上一次成功发送前的时间（秒），用于失败重试
      pending: false,
      retryUntil: 0,
      lastTryAt: 0,
      updatedAt: nowSec()      // 最后一次人工修改时间，用于清理长期关闭的旧订阅
    };
  }

  function nowSec() {
    return Math.floor(new Date().getTime() / 1000);
  }

  function parseDay(s) {
    var v = String(s || '').trim().toLowerCase();
    var map = {
      '0': 0, '7': 0, '日': 0, '天': 0, '周日': 0, '周天': 0, 'sun': 0, 'sunday': 0,
      '1': 1, '一': 1, '周一': 1, 'mon': 1, 'monday': 1,
      '2': 2, '二': 2, '周二': 2, 'tue': 2, 'tues': 2, 'tuesday': 2,
      '3': 3, '三': 3, '周三': 3, 'wed': 3, 'wednesday': 3,
      '4': 4, '四': 4, '周四': 4, 'thu': 4, 'thur': 4, 'thurs': 4, 'thursday': 4,
      '5': 5, '五': 5, '周五': 5, 'fri': 5, 'friday': 5,
      '6': 6, '六': 6, '周六': 6, 'sat': 6, 'saturday': 6
    };
    return Object.prototype.hasOwnProperty.call(map, v) ? map[v] : -1;
  }

  function parseClock(s) {
    var m = String(s || '').trim().match(/^(\d{1,2})[:：](\d{2})$/);
    if (!m) return null;
    var h = parseInt(m[1], 10);
    var mi = parseInt(m[2], 10);
    if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
    return { hour: h, minute: mi };
  }

  function subTargetText(sub) {
    if (sub.type === 'rule') return '规则「' + sub.ruleName + '」的新模组';
    if (sub.type === 'tag') {
      return (sub.ruleId ? '规则「' + sub.ruleName + '」下' : '') + '标签「' + sub.tag + '」的新模组';
    }
    return '未设置';
  }

  function subTimeText(sub) {
    if (sub.day < 0 || sub.hour < 0) return '未设置';
    return '每' + DAY_NAMES[sub.day] + ' ' + pad2(sub.hour) + ':' + pad2(sub.minute);
  }

  function subStatusText(sub, key) {
    var lines = [];
    lines.push('本会话定时推送：' + (sub && sub.enabled ? '已开启' : '未开启'));
    if (sub) {
      lines.push('推送内容：' + subTargetText(sub));
      lines.push('推送时间：' + subTimeText(sub));
      if (sub.lastRunAt) {
        var d = new Date(sub.lastRunAt * 1000);
        lines.push('上次触发：' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
          ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()));
      }
      if (sub.enabled) {
        var missing = [];
        if (sub.day < 0 || sub.hour < 0) missing.push('时间');
        if (!sub.type) missing.push('推送内容');
        if (missing.length) lines.push('⚠ 还缺：' + missing.join('、') + '，补齐后才会推送');
      }
    }
    lines.push('');
    lines.push('用法：');
    lines.push('.dc push on / off                 开启 / 关闭本会话推送');
    lines.push('.dc push time <周几> <HH:MM>      设定每周时间，如 .dc push time 五 20:00');
    lines.push('.dc push rule <规则名或id>        推送该规则的新模组，如 .dc push rule coc');
    lines.push('.dc push tag <标签名> [--rule=coc] 推送该标签的新模组');
    lines.push('没有新模组时不发消息。');
    return lines.join('\n');
  }

  /** 到点发送时找可用端点：优先用当初订阅时的端点，其次同平台任意在线端点 */
  function findEndpoint(sub) {
    if (typeof seal.getEndPoints !== 'function') return null;
    var eps = seal.getEndPoints() || [];
    var i;
    for (i = 0; i < eps.length; i++) {
      if (sub.endpointId && eps[i].id === sub.endpointId && eps[i].state === 1) return eps[i];
    }
    for (i = 0; i < eps.length; i++) {
      if (eps[i].state === 1 && (!sub.platform || eps[i].platform === sub.platform)) return eps[i];
    }
    return null;
  }

  /** 主动往群/私聊发一条消息；没有可用端点或 API 不支持时抛错（由调用方保留重试） */
  function sendProactive(sub, text) {
    if (typeof seal.createTempCtx !== 'function' || typeof seal.newMessage !== 'function') {
      throw new Error('当前海豹版本不支持主动发消息（需要 v1.6.0+）');
    }
    var ep = findEndpoint(sub);
    if (!ep) throw new Error('没有在线的骰子端点');
    var msg = seal.newMessage();
    msg.messageType = sub.isPrivate ? 'private' : 'group';
    msg.platform = ep.platform;
    msg.sender.userId = sub.userId || '';
    if (!sub.isPrivate) msg.groupId = sub.groupId || '';
    var tempCtx = seal.createTempCtx(ep, msg);
    seal.replyToSender(tempCtx, msg, text);
  }

  function clearPending(key) {
    var subs = loadSubs();
    if (subs[key]) {
      subs[key].pending = false;
      subs[key].retryUntil = 0;
      saveSubs(subs);
    }
  }

  /** 拉取某订阅的新模组并推送；没有新模组算处理成功，发送失败保留 pending 等重试 */
  function attemptPush(key, sinceSec) {
    var subs = loadSubs();
    var sub = subs[key];
    if (!sub || !sub.enabled) return;

    var input = { cursor: 1, pageSize: 50, sort: { createdAt: -1 } };
    // 推送同样只算站内用户发布的模组，外站导入的旧词条不算"新出的模组"
    var filter = { isForeign: false };
    if (sub.type === 'rule') {
      filter.gameSystem = sub.ruleId;
      input.filter = filter;
    } else if (sub.type === 'tag') {
      input.tags = [sub.tag];
      input.tagsMode = 'all';
      if (sub.ruleId) filter.gameSystem = sub.ruleId;
      input.filter = filter;
    } else {
      clearPending(key);
      return;
    }

    apiCall('v2.module.list', input).then(function (res) {
      var sinceMs = (sinceSec || 0) * 1000;
      var items = ((res && res.data) || []).filter(function (m) {
        return publishTimeMs(m._id) > sinceMs;
      });
      if (!items.length) {
        // 本周没有新模组：不发消息
        clearPending(key);
        return;
      }
      var names = [];
      var n = Math.min(items.length, PUSH_MAX_SHOW);
      for (var i = 0; i < n; i++) {
        names.push((i + 1) + '. ' + String(items[i].title || '').trim());
      }
      if (items.length > PUSH_MAX_SHOW) {
        names.push('…以及另外 ' + (items.length - PUSH_MAX_SHOW) + ' 个');
      }
      var text = '【骰子猫推送】' + subTargetText(sub) + '（' + items.length + ' 个）：\n' + names.join('\n');
      sendProactive(sub, text);
      clearPending(key);
    }).catch(function (err) {
      // 接口失败或端点不在线：保留 pending，由每分钟的 tick 在 30 分钟窗口内重试
      console.log('[dicecho] 定时推送暂未发出，稍后重试: ' + (err && err.message ? err.message : err));
    });
  }

  /** 每分钟执行：检查哪些订阅正好到点，或处在失败重试窗口内 */
  function runPushTick(nowInput) {
    var now = nowInput || Math.floor(new Date().getTime() / 1000);
    var d = new Date(now * 1000);
    var day = d.getDay();
    var hour = d.getHours();
    var minute = d.getMinutes();

    var subs = loadSubs();
    var keys = Object.keys(subs);
    var changed = false;
    var jobs = [];

    // 清理：关闭超过 90 天且没再动过的订阅，避免老群记录一直堆在库里
    for (var p = 0; p < keys.length; p++) {
      var old = subs[keys[p]];
      if (old && !old.enabled && old.updatedAt && now - old.updatedAt > PUSH_PRUNE_AGE) {
        delete subs[keys[p]];
        changed = true;
      }
    }

    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var sub = subs[key];
      if (!sub || !sub.enabled) continue;

      var due = (sub.day === day && sub.hour === hour && sub.minute === minute);
      if (due && !(sub.lastRunAt && now - sub.lastRunAt < 50)) {
        sub.prevRunAt = sub.lastRunAt || 0;
        sub.lastRunAt = now;
        sub.pending = true;
        sub.retryUntil = now + PUSH_RETRY_WINDOW;
        sub.lastTryAt = 0;
        changed = true;
      }

      if (sub.pending) {
        if (now > sub.retryUntil) {
          sub.pending = false;
          changed = true;
          continue;
        }
        if (sub.lastTryAt && now - sub.lastTryAt < 50) continue;
        sub.lastTryAt = now;
        changed = true;
        // 第一次触发（从没成功发过）默认看最近 7 天；之后看上次触发至今
        jobs.push({ key: key, sinceSec: sub.prevRunAt || (now - 7 * 86400) });
      }
    }

    if (changed) saveSubs(subs);
    for (var j = 0; j < jobs.length; j++) {
      attemptPush(jobs[j].key, jobs[j].sinceSec);
    }
  }

  /** .dc push 指令入口 */
  function doPush(ctx, msg, cmdArgs) {
    if (!canManage(ctx, msg)) {
      seal.replyToSender(ctx, msg, '只有群主/管理员或骰主可以设置本群推送。');
      return;
    }

    var action = String(cmdArgs.getArgN(2) || '').trim().toLowerCase();
    var key = chatKey(ctx, msg);
    var subs = loadSubs();
    var sub = subs[key];

    if (!action || action === 'status' || action === '状态') {
      seal.replyToSender(ctx, msg, subStatusText(sub, key));
      return;
    }

    if (action === 'on' || action === 'off' || action === '开' || action === '关' || action === '开启' || action === '关闭') {
      if (!sub) sub = newSub(ctx, msg);
      sub.enabled = (action === 'on' || action === '开' || action === '开启');
      sub.updatedAt = nowSec();
      // 每次操作刷新发送目标信息（换端点/换群号后仍能发出去）
      sub.isPrivate = isPrivateCtx(ctx, msg);
      sub.endpointId = (ctx && ctx.endPoint && ctx.endPoint.id) || sub.endpointId || '';
      sub.platform = (ctx && ctx.endPoint && ctx.endPoint.platform) || (msg && msg.platform) || sub.platform || '';
      sub.groupId = (ctx && ctx.group && ctx.group.groupId) || (msg && msg.groupId) || sub.groupId || '';
      sub.userId = (msg && msg.sender && msg.sender.userId) || sub.userId || '';
      subs[key] = sub;
      saveSubs(subs);
      seal.replyToSender(ctx, msg, subStatusText(sub, key));
      return;
    }

    if (action === 'time' || action === '时间') {
      var dayRaw = cmdArgs.getArgN(3);
      var clockRaw = cmdArgs.getArgN(4);
      var day = parseDay(dayRaw);
      var clock = parseClock(clockRaw);
      if (day < 0 || !clock) {
        seal.replyToSender(ctx, msg, '用法：.dc push time <周几> <HH:MM>，例如 .dc push time 五 20:00 或 .dc push time fri 20:00');
        return;
      }
      if (!sub) sub = newSub(ctx, msg);
      sub.day = day;
      sub.hour = clock.hour;
      sub.minute = clock.minute;
      sub.updatedAt = nowSec();
      subs[key] = sub;
      saveSubs(subs);
      seal.replyToSender(ctx, msg, '已设定推送时间：' + subTimeText(sub) + '\n' + subStatusText(sub, key));
      return;
    }

    if (action === 'rule' || action === '规则') {
      var ruleRaw = String(cmdArgs.getRestArgsFrom(3) || '').trim();
      if (!ruleRaw) {
        seal.replyToSender(ctx, msg, '用法：.dc push rule <规则名或id>，例如 .dc push rule coc');
        return;
      }
      run(ctx, msg, function () {
        return resolveRule(ruleRaw).then(function (rule) {
          if (!rule) {
            seal.replyToSender(ctx, msg, '没有找到规则「' + ruleRaw + '」，用 .dc rule 查看可用规则。');
            return;
          }
          var cur = loadSubs();
          var s = cur[key] || newSub(ctx, msg);
          s.type = 'rule';
          s.ruleId = rule.id;
          s.ruleName = ruleName(rule);
          s.tag = '';
          s.updatedAt = nowSec();
          cur[key] = s;
          saveSubs(cur);
          seal.replyToSender(ctx, msg, '已设定推送内容：' + subTargetText(s) + '\n' + subStatusText(s, key));
        });
      });
      return;
    }

    if (action === 'tag' || action === '标签') {
      var tagRaw = String(cmdArgs.getRestArgsFrom(3) || '').trim();
      if (!tagRaw) {
        seal.replyToSender(ctx, msg, '用法：.dc push tag <标签名> [--rule=coc]');
        return;
      }
      run(ctx, msg, function () {
        return ruleFromArgs(cmdArgs).then(function (rule) {
          return apiCall('v2.tag.list', { cursor: 1, pageSize: 10, keyword: tagRaw }).then(function (tagRes) {
            var tags = (tagRes && tagRes.data) || [];
            var picked = null;
            var i;
            for (i = 0; i < tags.length; i++) {
              if (tags[i].name === tagRaw) { picked = tags[i]; break; }
            }
            if (!picked) {
              for (i = 0; i < tags.length; i++) {
                if (tags[i].name.indexOf(tagRaw) !== -1 || tagRaw.indexOf(tags[i].name) !== -1) { picked = tags[i]; break; }
              }
            }
            if (!picked) {
              var names = tags.slice(0, 5).map(function (t) { return t.name; }).join(' / ');
              seal.replyToSender(ctx, msg, '没有叫「' + tagRaw + '」的标签' + (names ? '，相近的有：' + names : '') + '。');
              return;
            }
            var cur = loadSubs();
            var s = cur[key] || newSub(ctx, msg);
            s.type = 'tag';
            s.tag = picked.name;
            s.ruleId = rule ? rule.id : '';
            s.ruleName = rule ? ruleName(rule) : '';
            s.updatedAt = nowSec();
            cur[key] = s;
            saveSubs(cur);
            seal.replyToSender(ctx, msg, '已设定推送内容：' + subTargetText(s) + '\n' + subStatusText(s, key));
          });
        });
      });
      return;
    }

    seal.replyToSender(ctx, msg, '未知操作：' + action + '\n\n' + subStatusText(sub, key));
  }

  // 每分钟跑一次检查；真正的发送时间由各群/私聊自己设置的「周几 + HH:MM」决定
  if (typeof seal.ext.registerTask === 'function') {
    var pushTick = function (taskCtx) {
      try {
        runPushTick(taskCtx && taskCtx.now ? taskCtx.now : Math.floor(new Date().getTime() / 1000));
      } catch (e) {
        console.log('[dicecho] 定时推送异常: ' + (e && e.message ? e.message : e));
      }
    };
    try {
      // 7 个参数是带分组的新签名（v1.6.0+）；老版本只认 6 个参数，抛错就降级重试
      seal.ext.registerTask(ext, 'cron', '* * * * *', pushTick, 'push_tick', '定时推送检查（每分钟执行，勿修改）', '定时推送');
    } catch (e) {
      try {
        seal.ext.registerTask(ext, 'cron', '* * * * *', pushTick, 'push_tick', '定时推送检查（每分钟执行，勿修改）');
      } catch (e2) {
        console.log('[dicecho] 注册定时任务失败（需要海豹 v1.4.6+）: ' + (e2 && e2.message ? e2.message : e2));
      }
    }
  } else {
    console.log('[dicecho] 当前海豹版本没有 registerTask，定时推送不可用（需要 v1.4.6+）');
  }

  var HELP_TEXT = [
    '骰子猫模组查询（dicecho.com）',
    '.dc search <模组名> [--rule=coc] [--limit=5]   按名字搜索：标签 / 作者 / 评分',
    '.dc info <模组名或id>                        简介 + 评分',
    '.dc tag <标签名> [--rule=coc]                 该标签下高分模组（最多 10 个）',
    '.dc new [关键词] [--rule=coc] [--all] [--limit=5]  最新发布的模组（默认仅站内发布，从新到旧，带标签与发布时间）',
    '.dc rule [规则名或id]                         规则列表 / 某规则的筛选项（时代、地域、形式…）',
    '.dc push [on|off|time|rule|tag]               本群/私聊每周定时推送新模组（默认关闭）',
    '--rule 可填 id 或名字，如 coc / dnd / 克苏鲁的呼唤'
  ].join('\n');

  var cmd = seal.ext.newCmdItemInfo();
  cmd.name = 'dc';
  cmd.help = HELP_TEXT;
  cmd.solve = function (ctx, msg, cmdArgs) {
    var sub = String(cmdArgs.getArgN(1) || '').toLowerCase();

    if (!sub || sub === 'help' || sub === '帮助') {
      seal.replyToSender(ctx, msg, HELP_TEXT);
      return seal.ext.newCmdExecuteResult(true);
    }

    if (sub === 'search' || sub === 's' || sub === '搜索') {
      var keyword = String(cmdArgs.getRestArgsFrom(2) || '').trim();
      if (!keyword) {
        seal.replyToSender(ctx, msg, '用法：.dc search <模组名> [--rule=coc]');
        return seal.ext.newCmdExecuteResult(true);
      }
      run(ctx, msg, function () {
        return ruleFromArgs(cmdArgs).then(function (rule) {
          return doSearch(ctx, msg, keyword, cmdArgs, rule);
        });
      });
      return seal.ext.newCmdExecuteResult(true);
    }

    if (sub === 'info' || sub === 'i' || sub === '详情') {
      var target = String(cmdArgs.getRestArgsFrom(2) || '').trim();
      run(ctx, msg, function () { return doInfo(ctx, msg, target); });
      return seal.ext.newCmdExecuteResult(true);
    }

    if (sub === 'tag' || sub === 't' || sub === '标签') {
      var tagName = String(cmdArgs.getRestArgsFrom(2) || '').trim();
      run(ctx, msg, function () {
        return ruleFromArgs(cmdArgs).then(function (rule) {
          return doTag(ctx, msg, tagName, rule);
        });
      });
      return seal.ext.newCmdExecuteResult(true);
    }

    if (sub === 'new' || sub === 'n' || sub === '最新') {
      var newKeyword = String(cmdArgs.getRestArgsFrom(2) || '').trim();
      run(ctx, msg, function () {
        return ruleFromArgs(cmdArgs).then(function (rule) {
          return doNew(ctx, msg, newKeyword, cmdArgs, rule);
        });
      });
      return seal.ext.newCmdExecuteResult(true);
    }

    if (sub === 'rule' || sub === 'r' || sub === '规则') {
      var ruleQuery = String(cmdArgs.getRestArgsFrom(2) || '').trim();
      run(ctx, msg, function () { return doRule(ctx, msg, ruleQuery); });
      return seal.ext.newCmdExecuteResult(true);
    }

    if (sub === 'push' || sub === 'p' || sub === '推送' || sub === '订阅') {
      run(ctx, msg, function () { doPush(ctx, msg, cmdArgs); });
      return seal.ext.newCmdExecuteResult(true);
    }

    seal.replyToSender(ctx, msg, '未知子指令：' + sub + '\n\n' + HELP_TEXT);
    return seal.ext.newCmdExecuteResult(true);
  };

  ext.cmdMap['dc'] = cmd;
  ext.cmdMap['dicecho'] = cmd;
  console.log('[骰子猫模组查询] 已加载 v' + VERSION);
})();
