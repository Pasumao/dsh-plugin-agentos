window.__ModuleLoader__.load({
  id: 'dsh-plugin-agentos',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    // ------------------------------------------------------------------
    // dsh-plugin-agentos 任务管理器面板（设计书 §10，免构建客户端半边）。
    // wire 契约：src/taskmgr/types.ts（TaskRow/RedEntry/快照+差量帧/动作）。
    // 挂点：sidebar.right.pane.tab（keyed slot）。
    // ⚠️ keyed slot 血泪教训：同 key 同 priority 重复注册 → 官方 entry FAILED
    //    → 整个 slot 白屏。key 用 'agentos-taskmgr'、priority 用唯一值 424242，
    //    绝不与其他条目相撞。
    // ------------------------------------------------------------------
    var React = require('react');

    var TASKS_PATH = '/agentos/tasks';
    var TASKS_STREAM_PATH = '/agentos/tasks/stream';
    var TASKS_ACTION_PATH = '/agentos/tasks/action';
    var SLOT_KEY = 'sidebar.right.pane.tab';
    var ENTRY_KEY = 'agentos-taskmgr';
    var ENTRY_PRIORITY = 424242; // 唯一值：keyed slot 撞 key/priority = 整槽白屏

    /** 运行时配置（apply(ctx, opts) 注入；token 为空 = 网关未启用鉴权）。 */
    var config = { token: '' };

    // ------------------------------------------------------------------
    // 样式：一次注入 style[data-plugin-css]，类名 agtm-*，全部走主题 CSS 变量。
    // ------------------------------------------------------------------
    var CSS = [
      '.agtm-panel{padding:8px 10px;font-size:12px;color:var(--dsw-alias-label-primary)}',
      '.agtm-totals{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:6px;color:var(--dsw-alias-label-secondary)}',
      '.agtm-table{border-collapse:collapse;width:100%;table-layout:auto}',
      '.agtm-table th{text-align:start;padding:3px 6px;border-bottom:1px solid var(--dsw-alias-border-l3);font-weight:500;white-space:nowrap}',
      '.agtm-table td{padding:3px 6px;border-bottom:1px solid var(--dsw-alias-border-l2);vertical-align:middle}',
      '.agtm-status-running{color:var(--dsw-alias-label-primary)}',
      '.agtm-status-idle,.agtm-status-ghost{color:var(--dsw-alias-label-tertiary)}',
      '.agtm-bar{position:relative;min-width:56px;height:8px;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}',
      '.agtm-bar>i{position:absolute;inset:0 auto 0 0;border-radius:4px;background:var(--dsw-alias-interactive-bg-active)}',
      '.agtm-red{display:inline-block;padding:0 6px;border-radius:999px;font-size:11px;line-height:16px;color:#ffd7d7;background:rgba(200,40,40,.55);cursor:default}',
      '.agtm-btn{appearance:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:0 0;color:var(--dsw-alias-label-secondary);border-radius:999px;font-size:11px;line-height:16px;padding:1px 8px;margin-right:4px;font-family:inherit}',
      '.agtm-btn:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-interactive-bg-active)}',
      '.agtm-name{cursor:default;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.agtm-empty{color:var(--dsw-alias-label-tertiary);padding:12px 0;text-align:center}'
    ].join('');
    function injectCss() {
      if (typeof document === 'undefined') return;
      var tagId = 'dsh-plugin-agentos/taskmgr.module.css';
      if (document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') !== null) return;
      var tag = document.createElement('style');
      tag.dataset.plugin = 'dsh-plugin-agentos';
      tag.dataset.pluginCss = tagId;
      tag.textContent = CSS;
      document.head.appendChild(tag);
    }

    // ------------------------------------------------------------------
    // wire 帧合并（纯函数——组件与测试共用；契约见 types.ts）。
    // ------------------------------------------------------------------
    /** 全量帧 → 整体替换。 */
    function applyFull(data, frame) {
      return {
        rows: (frame.rows || []).slice(),
        reds: (frame.reds || []).slice(),
        totals: frame.totals || null
      };
    }
    /** 差量帧 → 行 upsert/remove + 红灯增撤（redsClear 行键粒度）。 */
    function applyDelta(data, frame) {
      var byKey = {};
      data.rows.forEach(function (r) { byKey[r.key] = r; });
      (frame.remove || []).forEach(function (k) { delete byKey[k]; });
      (frame.upsert || []).forEach(function (r) { byKey[r.key] = r; });
      var rows = [];
      var seen = {};
      data.rows.forEach(function (r) {
        var k = r.key;
        if (byKey[k] !== undefined && !seen[k]) { seen[k] = true; rows.push(byKey[k]); }
      });
      Object.keys(byKey).forEach(function (k) {
        if (!seen[k]) rows.push(byKey[k]); // 新增行追加（后续全量帧会重排）
      });
      var redsMap = {};
      data.reds.forEach(function (e) { redsMap[e.key + '|' + e.reason] = e; });
      (frame.redsClear || []).forEach(function (k) {
        Object.keys(redsMap).forEach(function (id) {
          if (id.slice(0, id.indexOf('|')) === k) delete redsMap[id];
        });
      });
      (frame.reds || []).forEach(function (e) { redsMap[e.key + '|' + e.reason] = e; });
      return {
        rows: rows,
        reds: Object.keys(redsMap).map(function (id) { return redsMap[id]; }),
        totals: frame.totals || data.totals
      };
    }
    /** wire 帧入口：full → 替换；否则差量合并。 */
    function mergeFrame(data, frame) {
      if (!frame || typeof frame !== 'object') return data;
      return frame.full === true ? applyFull(data, frame) : applyDelta(data, frame);
    }

    /**
     * F5 分级渲染的按钮规则（wire 不吞按钮——渲染规则客户端定）：
     * 仅 session 档渲染 中断/暂停准入；children>0 加「结束子代理」（不依赖
     * 网关身份，始终可用）；prefix/route 档返回空 = 隐藏而非点了报错。
     */
    function rowActions(row) {
      if (!row || row.identityClass !== 'session') return [];
      var acts = [
        { action: 'interrupt', label: '中断' },
        { action: 'pause-admission', label: '暂停准入' }
      ];
      if (row.children > 0) acts.push({ action: 'kill-subagent', label: '结束子代理' });
      return acts;
    }

    /** 动作 POST（token 从注入 config；失败交调用方静默降级）。 */
    function postAction(action, key, childSessionId) {
      var headers = { 'Content-Type': 'application/json' };
      if (config.token) headers.Authorization = 'Bearer ' + config.token;
      var body = { action: action, key: key };
      if (childSessionId) body.childSessionId = childSessionId;
      return fetch(TASKS_ACTION_PATH, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(body)
      });
    }

    /**
     * SSE 流控制器：EventSource 消费 wire 帧（全量→replace、差量→merge 由
     * mergeFrame 负责；`:ping` 注释帧不触发 message，天然忽略）。断线原生
     * 自动重连，重连成功服务端先发全量——无需 since 补偿。close() 供面板
     * 关闭零开销（§10.2）。
     */
    function createStream(handlers) {
      var ES = handlers.EventSourceImpl ||
        (typeof EventSource !== 'undefined' ? EventSource : null);
      if (typeof fetch === 'undefined') {
        if (handlers.onStatus) handlers.onStatus(false, 'no-fetch');
        return { close: function () {} };
      }
      if (!ES) {
        if (handlers.onStatus) handlers.onStatus(false, 'no-eventsource');
        return { close: function () {} };
      }
      var url = TASKS_STREAM_PATH;
      if (config.token) url += '?token=' + encodeURIComponent(config.token);
      var es = new ES(url);
      es.onopen = function () {
        if (handlers.onStatus) handlers.onStatus(true);
      };
      es.onmessage = function (ev) {
        var frame;
        try {
          frame = JSON.parse(ev.data);
        } catch (e) {
          return; // 坏帧静默丢弃（1s 心跳兜底会补）
        }
        if (handlers.onFrame) handlers.onFrame(frame);
      };
      es.onerror = function () {
        // EventSource 原生自动重连；仅通知状态，不关闭不重建
        if (handlers.onStatus) handlers.onStatus(false, 'reconnecting');
      };
      return {
        close: function () {
          try { es.close(); } catch (e) { /* 已关则忽略 */ }
        }
      };
    }

    // ------------------------------------------------------------------
    // 渲染辅助
    // ------------------------------------------------------------------
    function h(tag, props) {
      var children = Array.prototype.slice.call(arguments, 2);
      return React.createElement.apply(React, [tag, props].concat(children));
    }
    var STATUS_TEXT = { running: '运行中', idle: '空闲', ghost: '幽灵' };
    function fmtBytes(n) {
      if (typeof n !== 'number' || !isFinite(n) || n <= 0) return '0';
      var units = ['B', 'KB', 'MB', 'GB', 'TB'];
      var i = 0;
      var v = n;
      while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
      return (i === 0 ? String(v) : v.toFixed(1)) + units[i];
    }
    function bar(pct) {
      var clamped = Math.max(0, Math.min(100, pct || 0));
      return h('span', { className: 'agtm-bar', title: Math.round(clamped) + '%' },
        h('i', { style: { width: clamped + '%' } }));
    }
    function renderRow(row, onAct) {
      var ident = row.identityClass || 'session';
      var red = row.redDetail || null;
      var childBtns = rowActions(row).map(function (a) {
        return h('button', {
          className: 'agtm-btn',
          onClick: function () { onAct(a.action, row.key); }
        }, a.label);
      });
      return h('tr', { key: row.key, title: row.sessionId || row.key },
        h('td', { className: 'agtm-name' }, String(row.name || row.key)),
        h('td', { className: 'agtm-status-' + ident }, STATUS_TEXT[row.status] || String(row.status || '')),
        h('td', null, (row.children || 0) > 0 ? '+N' : ''),
        h('td', null, String(row.inFlight || 0)),
        h('td', null, String(row.queued || 0)),
        h('td', null, bar(row.slot && row.slot.cap > 0 ? (row.slot.used / row.slot.cap) * 100 : 0)),
        h('td', null, bar(row.mem && row.mem.limitBytes > 0 ? (row.mem.bytes / row.mem.limitBytes) * 100 : 0)),
        h('td', null, row.lastTokens === null || row.lastTokens === undefined ? '—' : String(row.lastTokens)),
        h('td', null, red ? h('span', { className: 'agtm-red', title: red.detail || red.reason }, red.reason) : null),
        h('td', null, childBtns));
    }
    /** 红灯按行键 join 进行（wire 红灯独立数组——客户端 join）。 */
    function joinReds(rows, reds) {
      var byKey = {};
      (reds || []).forEach(function (e) {
        if (!byKey[e.key] || e.t > byKey[e.key].t) byKey[e.key] = e;
      });
      return rows.map(function (r) {
        var e = byKey[r.key];
        return e ? Object.assign({}, r, { redDetail: e }) : r;
      });
    }

    // ------------------------------------------------------------------
    // 面板组件（props 由 slot 投影；本组件不依赖宿主 ctx——数据全走 wire 流）
    // ------------------------------------------------------------------
    function TaskManagerPanel() {
      var st = React.useState({ rows: [], reds: [], totals: null, connected: false, degraded: false });
      var state = st[0];
      var setState = st[1];
      React.useEffect(function () {
        var dead = false;
        var stream = createStream({
          onFrame: function (frame) {
            if (dead) return;
            setState(function (prev) {
              var next = mergeFrame(prev, frame);
              return Object.assign({}, next, { connected: true, degraded: false });
            });
          },
          onStatus: function (ok, reason) {
            if (dead) return;
            setState(function (prev) {
              if (ok) return Object.assign({}, prev, { connected: true, degraded: false });
              var next = Object.assign({}, prev, { connected: false });
              // 无 EventSource/fetch = 面板侧无法消费：静默降级占位（§10.2 零开销）
              if (reason === 'no-eventsource' || reason === 'no-fetch') next.degraded = true;
              return next;
            });
          }
        });
        return function () {
          dead = true;
          stream.close(); // 面板关闭：关流 + 退订阅（route 侧 res close 联动清理）
        };
      }, []);
      var act = function (action, key) {
        try { postAction(action, key); } catch (e) { /* 静默：网关未启用时不弹错 */ }
      };
      var rows = joinReds(state.rows, state.reds);
      var totals = state.totals;
      var children = [];
      if (state.degraded) {
        children.push(h('div', { className: 'agtm-empty' }, '网关未启用'));
      } else {
        children.push(h('div', { className: 'agtm-totals' },
          h('span', null, '在途 ' + (totals ? totals.inFlight : 0)),
          h('span', null, '排队 ' + (totals ? totals.queued : 0)),
          h('span', null, 'slot ' + (totals ? totals.slotUsed : 0) + '/' + (totals ? totals.slotCap : 0)),
          h('span', null, state.connected ? '' : '连接中…')));
        var body = rows.map(function (r) { return renderRow(r, act); });
        children.push(h('table', { className: 'agtm-table' },
          h('thead', null, h('tr', null,
            h('th', null, '会话'), h('th', null, '状态'), h('th', null, '子'),
            h('th', null, '在途'), h('th', null, '排队'), h('th', null, 'slot'),
            h('th', null, '内存'), h('th', null, '最近token'), h('th', null, ''), h('th', null, ''))),
          h('tbody', null, body.length > 0 ? body : h('tr', null, h('td', { colSpan: 10, className: 'agtm-empty' }, '暂无活动会话')))));
      }
      return h('div', { className: 'agtm-panel', 'data-plugin': 'dsh-plugin-agentos' }, children);
    }

    // ------------------------------------------------------------------
    // 插件入口（防御式：真机 API 形状 E13 才核验——缺服务则静默不挂）
    // ------------------------------------------------------------------
    function apply(ctx, opts) {
      if (opts && typeof opts === 'object' && typeof opts.token === 'string') {
        config.token = opts.token;
      }
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function' ||
        typeof ctx.slots.register !== 'function') {
        return; // slot 服务不可用：不挂、不炸（宿主形状变更时零干扰 §12）
      }
      injectCss();
      var mount = function () {
        return ctx.slots.register(
          { name: ENTRY_KEY, key: ENTRY_KEY, priority: ENTRY_PRIORITY },
          TaskManagerPanel
        );
      };
      if (typeof ctx.effect === 'function') {
        ctx.effect(function () {
          return ctx.slots.inject(SLOT_KEY, mount);
        }, 'dsh-plugin-agentos: task manager panel');
      } else {
        ctx.slots.inject(SLOT_KEY, mount);
      }
    }

    exports.apply = apply;
    exports.inject = ['slots'];
    // 供自检/单测复用：纯逻辑与常量（组件本身不导出依赖）。
    exports.__internals = {
      constants: {
        TASKS_PATH: TASKS_PATH,
        TASKS_STREAM_PATH: TASKS_STREAM_PATH,
        TASKS_ACTION_PATH: TASKS_ACTION_PATH,
        SLOT_KEY: SLOT_KEY,
        ENTRY_KEY: ENTRY_KEY,
        ENTRY_PRIORITY: ENTRY_PRIORITY
      },
      config: config,
      mergeFrame: mergeFrame,
      rowActions: rowActions,
      postAction: postAction,
      createStream: createStream,
      joinReds: joinReds,
      TaskManagerPanel: TaskManagerPanel
    };
    return module.exports;
  }
});
