window.__ModuleLoader__.load({
  id: 'dsh-plugin-agentos',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    // ------------------------------------------------------------------
    // dsh-plugin-agentos 任务管理器面板 —— v0.14.0 设置页大扩充（可输入化）。
    // wire 契约：src/taskmgr/types.ts（TaskRow/RedEntry/快照+差量帧/动作）。
    //
    // 挂点（v0.12.0 定版，未变）：
    //   ① ctx.sidebarRightTabs.register({ id, kind, title, guide }) —— 类型定义；
    //      guide 入场框让面板出现在侧栏「+」引导页，点卡片即开 tab；
    //   ② ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
    //        { name: 'sidebar.right.pane.tab', key: <①的 id> }, 正文组件))；
    //   ③ 会话输入区 chip（conversation.input.left）→ ctx.sidebarRight.openTab(kind)。
    //
    // v0.13.0 面板结构（Windows 任务管理器隐喻）：
    //   概览 —— KPI 行（tok/s 大字 + 利用率 + 在途/排队/活跃会话）+ 处理器卡
    //           （核心矩阵：每核 = 网关并发信号量的一个 slot，忙/闲 + 绑定会话 +
    //           该会话 tok/s 填充位；AIMD 降容/扩容徽章）+ 利用率滚动图（canvas）
    //           + 三队列卡（high/normal/batch，DRR）+ 身份档折叠区；
    //   会话 —— 活跃会话卡片（四态过滤；**已归档（ghost）会话一律不显示**——
    //           v0.13.0 用户拍板去掉「已结束」开关，历史会话不再出现在任何视图）；
    //   设置 —— 采样/外观（tok/s 窗口、图表历史、动画、核心列数；localStorage
    //           持久化）+ 运行时开关（网关 + 七子模块，走 tasks action）+
    //           处理器信息（配置并发/AIMD 区间/上游数/mode——只读，改并发需改
    //           profile 配置重启，无热切键）。
    //
    // tok/s 数据链：宿主 v0.13.0 起在 wire 行发 tokensTotal（身份台账 input+output
    // 累计，normalize.ts 归一化）；客户端按 1s 采样差分（createRateEngine，累计值
    // 回退=计数器重置防负贡献），速率/历史全在客户端，宿主不做速率统计。
    // v0.16.0 Bug B 口径修正（2026-10-31 十并发实证 1657 vs 真实生成 167）：input+
    // output 合计差分把 prompt 摄入（≈9×）算进速率。现 wire additive 拆出
    // tokensOutputTotal（行级生成累计）+ totals.outputTokensTotal/inputTokensTotal
    // （池级 usage 台账）+ totals.estOutputTokPerSecPerSlot（per-upstream 生成速率
    // EMA——output÷serviceMs，×当前在途=瞬时估计）；headline=EMA×在途（新鲜样本
    // 优先）→ 池级窗口均值兜底；摄入单列副线；空闲两路都归零。
    // v0.16.0 Bug A：队列卡峰值（totals.queuesPeak/pressurePeak——宿主秒桶区间
    // 最大值，消 1Hz 点采样混叠）+ 卡头「在途 X ＋ 等待 Y（峰值 Z）」+ 点击复位。
    // ------------------------------------------------------------------
    var React = require('react');

    var STATUS_PATH = '/agentos/status';
    var TASKS_PATH = '/agentos/tasks';
    var TASKS_STREAM_PATH = '/agentos/tasks/stream';
    var TASKS_ACTION_PATH = '/agentos/tasks/action';
    var SLOT_KEY = 'sidebar.right.pane.tab';
    var TAB_DEF_ID = 'dsh-plugin-agentos'; // tab 正文按「类型定义 id」分发（文档契约）
    var TAB_KIND = 'agentos';              // openTab 点名的 kind
    var CHIP_SLOT_KEY = 'conversation.input.left';
    var CHIP_ID = 'agentos-toggle';
    var CHIP_ORDER = 42;
    var SETTINGS_KEY = 'dsh-plugin-agentos.settings.v1';

    /** 运行时配置（apply(ctx, opts) 注入；token 为空 = 路由未启用鉴权）。 */
    var config = { token: '' };

    /**
     * tab 类型定义（静态：无运行时 hook）。
     * ⚠️ guide 是**数组**（dsh 0.2.1-rc.3 实测契约：SidebarRightTabRegistry.register
     * 取 `definition.guide ?? []` 并逐项查 entry.id 重复——传单对象会 TypeError
     * "entries.map is not a function"，把客户端 entry 炸成 FAILED → web boot 门禁
     * 拒绝启动，2026-10-25 实弹事故）。KB sidebar-right.md 的单对象写法是旧版
     * 契约，勿回退。每项 = { id, order, title(), description?(), icon? }。
     */
    var TAB_DEFINITION = {
      id: TAB_DEF_ID,
      kind: TAB_KIND,
      title: function () { return 'AgentOS'; },
      guide: [
        {
          id: TAB_DEF_ID + ':guide',
          order: 80,
          title: function () { return 'AgentOS 任务管理器'; },
          description: function () { return '处理器核心、tok/s 与调度队列一览；网关与子模块开关'; },
        },
      ],
    };

    /** 子模块清单（设置页「运行时开关」组；gateway 有专属开关行不在此列）。 */
    var MODULE_CHIPS = [
      { name: 'taskmgr', label: '任务面板' },
      { name: 'console', label: '控制台' },
      { name: 'mem', label: '内存池' },
      { name: 'sentinel', label: '哨兵' },
      { name: 'discipline', label: '纪律段' },
      { name: 'budget', label: '预算' },
    ];

    // ------------------------------------------------------------------
    // 样式：一次注入 style[data-plugin-css]，类名 agtm-*，全部走主题 CSS 变量
    // （语义色沿 agtm-dot 先例硬编码，深色主题下校准）。
    // ------------------------------------------------------------------
    var CSS = [
      '.agtm-panel{padding:10px 12px;font-size:12px;color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:8px}',
      // ---- 头部 + tabs ----
      '.agtm-header{display:flex;align-items:center;gap:8px}',
      '.agtm-brand{display:inline-flex;align-items:center;gap:7px;font-weight:700;font-size:13px;letter-spacing:.2px}',
      '.agtm-logo{width:18px;height:18px;border-radius:5px;background:linear-gradient(135deg,#4cc07c,#1f7a4d);display:inline-flex;align-items:center;justify-content:center;color:#fff;font-size:10px;font-weight:800;flex:none}',
      '.agtm-ver{color:var(--dsw-alias-label-tertiary);font-weight:400;font-size:10px}',
      '.agtm-spacer{flex:1 1 auto;min-width:0}',
      '.agtm-gwbtn{appearance:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:0 0;color:var(--dsw-alias-label-primary);border-radius:999px;font-size:11px;line-height:20px;padding:1px 10px;font-family:inherit;display:inline-flex;align-items:center;gap:6px;transition:border-color .15s ease}',
      '.agtm-gwbtn:hover{border-color:var(--dsw-alias-interactive-bg-active)}',
      '.agtm-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-tertiary);flex:none}',
      '.agtm-dot-on{background:var(--agtm-accent,#3fb96f);box-shadow:0 0 6px var(--agtm-accent-soft,rgba(63,185,111,.7))}',
      '.agtm-dot-off{background:#c85050}',
      '.agtm-conn{font-size:10px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.agtm-tabs{display:flex;gap:2px;border-bottom:1px solid var(--dsw-alias-border-l2);margin-bottom:2px}',
      '.agtm-tab{appearance:none;border:0;background:0 0;color:var(--dsw-alias-label-secondary);padding:5px 12px;font-size:12px;line-height:18px;cursor:pointer;border-bottom:2px solid transparent;font-family:inherit;margin-bottom:-1px}',
      '.agtm-tab:hover{color:var(--dsw-alias-label-primary)}',
      '.agtm-tab-active{color:var(--dsw-alias-label-primary);border-bottom-color:var(--agtm-accent,#3fb96f);font-weight:600}',
      // ---- KPI 行 ----
      '.agtm-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(84px,1fr));gap:6px}',
      '.agtm-kpi{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:7px 10px 6px;min-width:0;background:var(--dsw-alias-interactive-bg-hover)}',
      '.agtm-kpi-v{font-size:18px;font-weight:700;line-height:1.15;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.agtm-kpi-v small{font-size:10px;font-weight:600;margin-left:2px;color:var(--dsw-alias-label-tertiary)}',
      '.agtm-kpi-l{color:var(--dsw-alias-label-tertiary);font-size:10px;margin-top:1px;white-space:nowrap}',
      // ---- 通用卡片 ----
      '.agtm-card2{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:8px 10px;min-width:0}',
      '.agtm-cardhead{display:flex;align-items:baseline;gap:8px;margin-bottom:6px}',
      '.agtm-cardtitle{font-weight:600;font-size:12px;white-space:nowrap}',
      '.agtm-cardsub{color:var(--dsw-alias-label-tertiary);font-size:10px;margin-left:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      // ---- 处理器卡：核心矩阵 ----
      '.agtm-cores{display:grid;gap:5px;grid-template-columns:repeat(var(--agtm-cols,4),1fr)}',
      '.agtm-core{position:relative;height:42px;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover);border:1px solid var(--dsw-alias-border-l2);overflow:hidden}',
      '.agtm-core-busy{border-color:var(--agtm-accent-soft,rgba(63,185,111,.55))}',
      '.agtm-core-turbo{border-style:dashed}',
      '.agtm-core-off{opacity:.35}',
      '.agtm-corefill{position:absolute;left:0;right:0;bottom:0;background:linear-gradient(180deg,var(--agtm-accent-hi,rgba(126,226,164,.95)),var(--agtm-accent-soft2,rgba(63,185,111,.72)));transition:height .7s ease}',
      '.agtm-coreidx{position:absolute;top:3px;left:6px;font-size:9px;line-height:11px;color:var(--dsw-alias-label-tertiary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;z-index:1}',
      '.agtm-coretok{position:absolute;bottom:3px;right:6px;font-size:9px;line-height:11px;color:#dff7e8;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;z-index:1;text-shadow:0 1px 2px rgba(0,0,0,.5)}',
      '.agtm-legend{display:flex;gap:10px;color:var(--dsw-alias-label-tertiary);font-size:10px;margin-top:7px;flex-wrap:wrap;align-items:center}',
      '.agtm-swatch{display:inline-block;width:9px;height:9px;border-radius:2px;vertical-align:-1px;margin-right:4px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg-hover)}',
      '.agtm-swatch-busy{background:linear-gradient(180deg,var(--agtm-accent-hi,#7ee2a4),var(--agtm-accent,#3fb96f));border-color:var(--agtm-accent-soft,rgba(63,185,111,.55))}',
      '.agtm-badge{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:0 8px;font-size:10px;line-height:16px;flex:none}',
      '.agtm-badge-aimd{color:#d9a53f;background:rgba(217,165,63,.13)}',
      '.agtm-badge-ok{color:var(--agtm-accent,#4cc07c);background:var(--agtm-accent-faint,rgba(63,185,111,.13))}',
      '.agtm-badge-off{color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-interactive-bg-hover)}',
      // ---- 图表 ----
      '.agtm-chart{width:100%;height:110px;display:block}',
      // ---- 队列卡 ----
      '.agtm-qrow{display:flex;align-items:center;gap:8px;margin-top:5px}',
      '.agtm-qname{width:52px;flex:none;color:var(--dsw-alias-label-secondary);font-size:11px}',
      '.agtm-qbar{flex:1 1 auto;height:8px;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden;min-width:0}',
      '.agtm-qbar>i{display:block;height:100%;border-radius:4px;transition:width .5s ease}',
      '.agtm-qpeak{flex:1 1 auto;font-size:10px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}',
      '.agtm-qn{width:34px;flex:none;text-align:right;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);font-size:11px}',
      // ---- 会话卡片 ----
      '.agtm-cards{display:flex;flex-direction:column;gap:6px}',
      '.agtm-card{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:6px 9px;min-width:0;transition:border-color .15s ease}',
      '.agtm-card:hover{border-color:var(--dsw-alias-interactive-bg-active)}',
      '.agtm-card-blocked{border-color:rgba(200,70,70,.55)}',
      '.agtm-line1{display:flex;align-items:center;gap:6px;min-width:0}',
      '.agtm-st{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:0 7px;font-size:10px;line-height:16px;white-space:nowrap;flex:none}',
      '.agtm-st-running{color:var(--agtm-accent,#4cc07c);background:var(--agtm-accent-faint,rgba(63,185,111,.13))}',
      '.agtm-st-ready{color:#d9a53f;background:rgba(217,165,63,.13)}',
      '.agtm-st-suspended{color:#8ba3c7;background:rgba(139,163,199,.16)}',
      '.agtm-st-blocked{color:#ff8177;background:rgba(200,60,60,.2)}',
      '.agtm-title{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 auto;min-width:0}',
      '.agtm-submark{flex:none;color:var(--dsw-alias-label-tertiary)}',
      '.agtm-red{display:inline-block;padding:0 6px;border-radius:999px;font-size:10px;line-height:15px;color:#ffd7d7;background:rgba(200,40,40,.55);cursor:default;flex:none}',
      '.agtm-line2{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-tertiary);font-size:11px;margin-top:2px;min-width:0;flex-wrap:wrap}',
      '.agtm-ws{display:inline-flex;align-items:center;gap:3px;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:default}',
      '.agtm-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;cursor:default;flex:none}',
      '.agtm-kids{flex:none;cursor:default}',
      '.agtm-line3{display:flex;align-items:center;gap:8px;margin-top:4px;color:var(--dsw-alias-label-secondary);font-size:11px;flex-wrap:wrap}',
      '.agtm-metric{white-space:nowrap;cursor:default}',
      '.agtm-rate{color:var(--agtm-accent,#4cc07c);font-variant-numeric:tabular-nums}',
      '.agtm-bar{position:relative;min-width:48px;height:7px;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden;flex:0 1 72px}',
      '.agtm-bar>i{position:absolute;inset:0 auto 0 0;border-radius:4px;background:var(--dsw-alias-interactive-bg-active)}',
      '.agtm-line4{margin-top:4px;display:flex;gap:4px;flex-wrap:wrap}',
      '.agtm-btn{appearance:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:0 0;color:var(--dsw-alias-label-secondary);border-radius:999px;font-size:11px;line-height:16px;padding:1px 8px;font-family:inherit}',
      '.agtm-btn:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-interactive-bg-active)}',
      // ---- 过滤 chips ----
      '.agtm-filter{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:2px;align-items:center}',
      '.agtm-fchip{appearance:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:0 0;color:var(--dsw-alias-label-secondary);border-radius:999px;font-size:11px;line-height:17px;padding:1px 8px;font-family:inherit;display:inline-flex;align-items:center;gap:4px}',
      '.agtm-fchip:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-interactive-bg-active)}',
      '.agtm-fchip-active{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-interactive-bg-active);background:var(--dsw-alias-interactive-bg-hover)}',
      '.agtm-fcount{opacity:.7;font-size:10px}',
      // ---- 折叠区 / 表格 / 空态 ----
      '.agtm-sechead{appearance:none;cursor:pointer;border:0;background:0 0;color:var(--dsw-alias-label-tertiary);font-size:11px;padding:6px 0 2px;font-family:inherit;display:flex;align-items:center;gap:5px}',
      '.agtm-sechead:hover{color:var(--dsw-alias-label-secondary)}',
      '.agtm-itable{border-collapse:collapse;width:100%;table-layout:auto;margin-top:2px}',
      '.agtm-itable th{text-align:start;padding:2px 6px;border-bottom:1px solid var(--dsw-alias-border-l3);font-weight:500;white-space:nowrap;color:var(--dsw-alias-label-tertiary)}',
      '.agtm-itable td{padding:2px 6px;border-bottom:1px solid var(--dsw-alias-border-l2);vertical-align:middle}',
      '.agtm-empty{color:var(--dsw-alias-label-tertiary);padding:14px 0;text-align:center}',
      // ---- 设置页 ----
      '.agtm-setgroup{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:8px 10px}',
      '.agtm-setgtitle{font-weight:600;font-size:11px;color:var(--dsw-alias-label-secondary);margin-bottom:6px;letter-spacing:.3px}',
      '.agtm-setrow{display:flex;align-items:center;gap:8px;padding:4px 0;min-height:26px;flex-wrap:wrap}',
      '.agtm-setlabel{color:var(--dsw-alias-label-secondary);flex:none}',
      '.agtm-setval{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.agtm-setnote{color:var(--dsw-alias-label-tertiary);font-size:10px;padding:2px 0 0}',
      '.agtm-seg{display:inline-flex;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;overflow:hidden}',
      '.agtm-segbtn{appearance:none;border:0;background:0 0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:20px;padding:0 10px;cursor:pointer;font-family:inherit;border-right:1px solid var(--dsw-alias-border-l2)}',
      '.agtm-segbtn:last-child{border-right:0}',
      '.agtm-segbtn:hover{color:var(--dsw-alias-label-primary)}',
      '.agtm-segbtn-active{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover);font-weight:600}',
      '.agtm-switch{appearance:none;cursor:pointer;width:34px;height:18px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg-hover);position:relative;flex:none;padding:0;font-family:inherit;transition:background .15s ease,border-color .15s ease}',
      '.agtm-switch::after{content:"";position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:left .15s ease,background .15s ease}',
      '.agtm-switch-on{background:var(--agtm-accent-soft3,rgba(63,185,111,.35));border-color:var(--agtm-accent-soft,rgba(63,185,111,.55))}',
      '.agtm-switch-on::after{left:18px;background:var(--agtm-accent,#4cc07c)}',
      // ---- v0.14.0 设置页输入控件 ----
      '.agtm-numin{appearance:textfield;-moz-appearance:textfield;width:64px;background:var(--dsw-alias-interactive-bg-hover);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:11px;padding:2px 6px;text-align:right}',
      '.agtm-numin::-webkit-outer-spin-button,.agtm-numin::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}',
      '.agtm-numin:focus{outline:none;border-color:var(--agtm-accent,#3fb96f)}',
      '.agtm-colorin{appearance:none;width:26px;height:18px;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:5px;background:0 0;cursor:pointer;vertical-align:-4px}',
      '.agtm-colorin::-webkit-color-swatch-wrapper{padding:1px}',
      '.agtm-colorin::-webkit-color-swatch{border:none;border-radius:3px}',
      '.agtm-applybtn{appearance:none;cursor:pointer;border:1px solid var(--agtm-accent,#3fb96f);color:var(--agtm-accent,#3fb96f);background:0 0;border-radius:6px;font-size:10px;line-height:16px;padding:1px 8px;font-family:inherit}',
      '.agtm-applybtn:disabled{opacity:.35;cursor:default}',
      '.agtm-unit{color:var(--dsw-alias-label-tertiary);font-size:10px;margin-left:2px}',
      '.agtm-curval{color:var(--dsw-alias-label-tertiary);font-size:10px;margin-left:6px;white-space:nowrap}',
      '.agtm-setnote2{color:var(--dsw-alias-label-tertiary);font-size:10px;margin-top:3px;line-height:1.5}',
      '.agtm-kv{display:flex;gap:6px;padding:2px 0;font-size:11px}',
      '.agtm-kv-k{color:var(--dsw-alias-label-tertiary);flex:none;width:88px}',
      '.agtm-kv-v{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;min-width:0;word-break:break-all}',
      '.agtm-chipbtn{appearance:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:0 0;color:var(--dsw-alias-label-secondary);border-radius:999px;font-size:11px;line-height:18px;padding:1px 9px;font-family:inherit;display:inline-flex;align-items:center;gap:5px}',
      '.agtm-chipbtn:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-interactive-bg-active)}',
      // ---- 子模块开关 chips（设置页「运行时开关」组） ----
      '.agtm-modbtn{appearance:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:0 0;color:var(--dsw-alias-label-secondary);border-radius:999px;font-size:11px;line-height:16px;padding:1px 8px;font-family:inherit}',
      '.agtm-modbtn-on{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-interactive-bg-active)}',
      '.agtm-modbtn-off{opacity:.55;text-decoration:line-through}'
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
    // ⚠️ 2026-10-26 空白面板事故修复：帧合并**必须保留 data 上的非 wire 字段**
    // （组件把整个 UI state 传进来——tab/settings/connected…；v0.12.0 起两函数
    // 都返回裸三字段新对象，全量帧一到 tab 变 undefined → 落进设置分支 →
    // settings.rateWindow TypeError → slot entry crashed → 面板空白）。
    // ------------------------------------------------------------------
    /** 全量帧 → wire 三字段整体替换，其余字段原样保留。 */
    function applyFull(data, frame) {
      return Object.assign({}, data, {
        rows: (frame.rows || []).slice(),
        reds: (frame.reds || []).slice(),
        totals: frame.totals || null
      });
    }
    /** 差量帧 → 行 upsert/remove + 红灯增撤（redsClear 行键粒度）；其余字段保留。 */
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
      return Object.assign({}, data, {
        rows: rows,
        reds: Object.keys(redsMap).map(function (id) { return redsMap[id]; }),
        totals: frame.totals || data.totals
      });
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

    /** 动作 POST（token 从注入 config；失败交调用方静默降级）。
     *  v0.14.0：admin-set 携 value（热切键新值）。 */
    function postAction(action, key, childSessionId, value) {
      var headers = { 'Content-Type': 'application/json' };
      if (config.token) headers.Authorization = 'Bearer ' + config.token;
      var body = { action: action, key: key };
      if (childSessionId) body.childSessionId = childSessionId;
      if (value !== undefined) body.value = value;
      return fetch(TASKS_ACTION_PATH, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(body)
      });
    }

    /**
     * GET /agentos/status（面板控制面数据源：gatewayEnabled/gatewayConfig/modules）。
     * 失败归一 null（调用方按「未知态」渲染，不弹错）。
     */
    function fetchSys() {
      var headers = {};
      if (config.token) headers.Authorization = 'Bearer ' + config.token;
      return fetch(STATUS_PATH, { headers: headers })
        .then(function (r) { return r.ok ? r.json() : null; })
        .catch(function () { return null; });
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
    // 设置（localStorage 持久化；纯函数 + 防御式读写——沙箱/隐私模式抛错吞掉）。
    // v0.14.0：选项全面「可输入化」——原三档枚举（rateWindow/chartWindow/
    // coreColumns）改为自由数字（clamp 收敛），并新增采样/外观/图表/KPI 显隐/
    // 运行时调参展示等自定义面（详见 defaultSettings 键注释）。
    // ------------------------------------------------------------------
    /** 设置缺省值（v0.14.0 扩充面）。 */
    function defaultSettings() {
      return {
        tab: 'overview',
        rateWindow: 60,     // tok/s 统计窗口（秒，1–600；v0.14.2 10→60——usage 只在
                            // 请求收尾一次性落账，短窗在「尖峰→归零」间振荡；长窗 =
                            // 一段时间的真平均速率，显示平滑）
        chartWindow: 120,   // 利用率图历史窗（秒，30–3600）
        sampleMs: 1000,     // 采样间隔（毫秒，250–5000）
        pollSec: 10,        // 控制面（/agentos/status）轮询间隔（秒，5–120）
        animations: true,   // 过渡动画
        coreColumns: 0,     // 核心矩阵列数（0=自动，2–16）
        accent: '',         // 强调色（''=主题默认绿；hex 如 #4cc07c）
        zoom: 100,          // 面板整体缩放（%，80–150）
        decimals: 1,        // tok/s 小数位（0–2）
        chartHeight: 110,   // 利用率图高度（px，60–300）
        chartUtil: true,    // 图表：利用率面积/线
        chartTok: true,     // 图表：tok/s 折线
        chartGrid: true,    // 图表：25% 网格
        kpi: { rate: true, util: true, inflight: true, queued: true, sessions: true }, // KPI 卡显隐
        showQueues: true,   // 调度队列卡
        coreFill: 'rate',   // 核心填充：'rate'=按 tok/s 相对峰值 | 'busy'=忙即满格
        identOpen: false,   // 身份档折叠区默认展开（持久化）
      };
    }
    /** 整数 clamp（非数回缺省；四舍五入到整数）。 */
    function clampInt(v, def, min, max) {
      var n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : def;
      return Math.max(min, Math.min(max, n));
    }
    /** 未知键丢弃 + 非法值 clamp 回缺省（partial 合并；返回新对象不改缺省）。 */
    function normalizeSettings(partial) {
      var d = defaultSettings();
      if (!partial || typeof partial !== 'object') return d;
      var out = {};
      out.tab = ['overview', 'sessions', 'settings'].indexOf(partial.tab) >= 0 ? partial.tab : d.tab;
      out.rateWindow = clampInt(partial.rateWindow, d.rateWindow, 1, 600);
      out.chartWindow = clampInt(partial.chartWindow, d.chartWindow, 30, 3600);
      out.sampleMs = clampInt(partial.sampleMs, d.sampleMs, 250, 5000);
      out.pollSec = clampInt(partial.pollSec, d.pollSec, 5, 120);
      out.animations = typeof partial.animations === 'boolean' ? partial.animations : d.animations;
      out.coreColumns = clampInt(partial.coreColumns, d.coreColumns, 0, 16);
      out.accent = typeof partial.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(partial.accent) ? partial.accent : d.accent;
      out.zoom = clampInt(partial.zoom, d.zoom, 80, 150);
      out.decimals = clampInt(partial.decimals, d.decimals, 0, 2);
      out.chartHeight = clampInt(partial.chartHeight, d.chartHeight, 60, 300);
      out.chartUtil = typeof partial.chartUtil === 'boolean' ? partial.chartUtil : d.chartUtil;
      out.chartTok = typeof partial.chartTok === 'boolean' ? partial.chartTok : d.chartTok;
      out.chartGrid = typeof partial.chartGrid === 'boolean' ? partial.chartGrid : d.chartGrid;
      var kpiIn = partial.kpi && typeof partial.kpi === 'object' ? partial.kpi : {};
      out.kpi = {
        rate: typeof kpiIn.rate === 'boolean' ? kpiIn.rate : d.kpi.rate,
        util: typeof kpiIn.util === 'boolean' ? kpiIn.util : d.kpi.util,
        inflight: typeof kpiIn.inflight === 'boolean' ? kpiIn.inflight : d.kpi.inflight,
        queued: typeof kpiIn.queued === 'boolean' ? kpiIn.queued : d.kpi.queued,
        sessions: typeof kpiIn.sessions === 'boolean' ? kpiIn.sessions : d.kpi.sessions,
      };
      out.showQueues = typeof partial.showQueues === 'boolean' ? partial.showQueues : d.showQueues;
      out.coreFill = partial.coreFill === 'busy' ? 'busy' : 'rate';
      out.identOpen = typeof partial.identOpen === 'boolean' ? partial.identOpen : d.identOpen;
      return out;
    }
    /** 读设置（损坏/缺失 → 缺省；异常静默——隐私模式无 localStorage）。
     *  v0.14.2 迁移：历史缺省 rateWindow=10 → 60（平均速率语义变更；用户显式
     *  设回 10 后新值会再次持久化，不再被迁移）。 */
    function loadSettings(storage) {
      try {
        var store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
        if (!store) return defaultSettings();
        var raw = store.getItem(SETTINGS_KEY);
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.rateWindow === 10) parsed.rateWindow = 60;
        return normalizeSettings(parsed);
      } catch (e) { return defaultSettings(); }
    }
    /** 写设置（异常静默；写之前先归一化）。 */
    function saveSettings(settings, storage) {
      try {
        var store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
        if (!store) return false;
        store.setItem(SETTINGS_KEY, JSON.stringify(normalizeSettings(settings)));
        return true;
      } catch (e) { return false; }
    }

    // ------------------------------------------------------------------
    // tok/s 速率引擎（纯逻辑：消费 wire 的 tokensTotal 累计值，按滑动窗口差分；
    // 累计值回退 = 计数器重置（网关重启/身份重建），回退段不产生负贡献）。
    // ------------------------------------------------------------------
    /**
     * createRateEngine(windowSec)：observe(samples, now) → { total, perKey }。
     * samples = [{ key, cum }]（cum = tokensTotal 累计；同 key 反复喂）。
     * v0.14.2 语义 = **一段时间（窗口）的平均速率**：rate = Δcum ÷ (now − 基线 t)
     * ——分母锚定观察时刻（时间加权，空闲段计入），不是两样本间隔。usage 只在请求
     * 收尾一次性落账（GLM 流式 usage 在末 chunk），两样本差分会让显示在「尖峰→
     * 归零」间振荡；按窗口时长摊平后 = 近窗口真平均速率（建议窗口 ≥ 请求周期的
     * 2–3 倍，缺省 60s）。
     * 每 key 持 (t, cum) 环形（窗口外逐出但保留最旧一张作基线；平峰样本照常
     * 入环——时间前进才能让基线滑过停流时刻，速率才能归零）。
     * 累计值回退 = 计数器重置（网关重启/身份重建）：清环重立基线，不产生负
     * 差分。5×窗口未见者回收。
     */
    function createRateEngine(windowSec) {
      var win = windowSec > 0 ? windowSec : 60;
      var series = {}; // key -> [{t, cum}]（时间升序）
      var lastSeen = {}; // key -> now（回收依据）
      function setWindow(sec) { if (sec > 0) win = sec; }
      function rateOf(key, now) {
        var arr = series[key];
        if (!arr || arr.length < 2) return 0;
        var first = arr[0];
        var last = arr[arr.length - 1];
        var dt = (now - first.t) / 1000; // 时间加权：分母锚定观察时刻（含空闲段）
        var dc = last.cum - first.cum;
        if (dt <= 0 || dc <= 0) return 0;
        return dc / dt;
      }
      function observe(samples, now) {
        var perKey = {};
        var total = 0;
        var seen = {};
        (samples || []).forEach(function (s) {
          if (!s || typeof s.key !== 'string' || s.key === '') return;
          var cum = typeof s.cum === 'number' && Number.isFinite(s.cum) && s.cum >= 0 ? s.cum : null;
          if (cum === null) return;
          seen[s.key] = true;
          lastSeen[s.key] = now;
          var arr = series[s.key];
          if (!arr) { arr = []; series[s.key] = arr; }
          var lastPt = arr.length > 0 ? arr[arr.length - 1] : null;
          if (lastPt !== null && cum < lastPt.cum) {
            // 计数器回退（网关重启/身份重建）：清历史重立基线，不产生负差分
            series[s.key] = [{ t: now, cum: cum }];
            return;
          }
          arr.push({ t: now, cum: cum });
          var cutoff = now - win * 1000;
          while (arr.length > 2 && arr[1].t <= cutoff) arr.shift();
        });
        Object.keys(series).forEach(function (key) {
          if (!seen[key] && now - (lastSeen[key] || 0) > win * 5000) {
            delete series[key]; delete lastSeen[key]; // 5×窗口未见：回收
            return;
          }
          var r = rateOf(key, now);
          if (r > 0) { perKey[key] = r; total += r; }
        });
        return { total: total, perKey: perKey };
      }
      return { observe: observe, setWindow: setWindow };
    }

    /** 历史环形（利用率图数据源；cap 秒上限，series(win) 取近窗切片）。 */
    function createHistory(capSec) {
      var cap = capSec > 0 ? capSec : 300;
      var points = [];
      function push(point) {
        if (!point || typeof point.t !== 'number') return;
        points.push(point);
        var cutoff = point.t - cap * 1000;
        while (points.length > 0 && points[0].t < cutoff) points.shift();
      }
      function series(winSec) {
        if (winSec >= cap) return points.slice();
        var cutoff = (points.length > 0 ? points[points.length - 1].t : 0) - winSec * 1000;
        var i = 0;
        while (i < points.length && points[i].t < cutoff) i++;
        return points.slice(i);
      }
      function clear() { points = []; }
      return { push: push, series: series, clear: clear };
    }

    /**
     * 核心规划（纯函数）：把「占 slot 的会话」按稳定序铺到核心位上。
     * cores = 核心数（totals.slotCap，AIMD 现值）；busy = 真实占 slot 数
     * （totals.slotUsed——console job 计入行 inFlight 但不占 LLM slot，故用
     * slotUsed 而非行 inFlight 合计）。候选行 = session 档 inFlight>0，态权重
     * 降序 + key 决胜（与卡片排序同词汇）；每行最多铺 inFlight 个核心，铺满
     * busy 为止。返回 [{ i, holder }]（holder = 行或 null）。
     */
    function planCores(rows, cores, busy) {
      var total = Math.max(0, Math.floor(cores) || 0);
      var out = [];
      for (var i = 0; i < total; i++) out.push({ i: i, holder: null });
      var busyN = Math.min(Math.max(0, Math.floor(busy) || 0), total);
      if (busyN === 0 || total === 0) return out;
      var cands = (rows || []).filter(function (r) {
        return r && r.identityClass === 'session' && (r.inFlight || 0) > 0;
      }).sort(function (a, b) {
        var wa = (STATE_META[sessionState(a)] || {}).weight || 0;
        var wb = (STATE_META[sessionState(b)] || {}).weight || 0;
        if (wa !== wb) return wb - wa;
        return String(a.key || '') < String(b.key || '') ? -1 : 1;
      });
      var cursor = 0;
      for (var c = 0; c < cands.length && cursor < busyN; c++) {
        var row = cands[c];
        var take = Math.min(row.inFlight || 0, busyN - cursor);
        for (var k = 0; k < take; k++) { out[cursor].holder = row; cursor++; }
      }
      return out;
    }

    // ------------------------------------------------------------------
    // 渲染辅助（纯函数——组件与测试共用）
    // ------------------------------------------------------------------
    function h(tag, props) {
      var children = Array.prototype.slice.call(arguments, 2);
      return React.createElement.apply(React, [tag, props].concat(children));
    }

    /**
     * 会话态细分（OS 进程态词汇，§10.2）：
     *   blocked 阻塞   红灯在场（backpressure/queue-timeout，10min TTL）
     *   ready 就绪     排队>0 且在途=0（请求在队列等 slot）
     *   running 运行中 在途>0 或 agent status=running
     *   suspended 挂起 live agent 空闲（会话开着、没在出活）
     *   ghost 已结束   会话存在但无活 agent（历史归档——v0.13.0 起不进任何视图）
     * 优先级 blocked > ready > running > suspended > ghost。
     */
    function sessionState(row) {
      if (!row || typeof row !== 'object') return 'ghost';
      if (row.redDetail) return 'blocked';
      if ((row.queued || 0) > 0 && (row.inFlight || 0) === 0) return 'ready';
      if ((row.inFlight || 0) > 0 || row.status === 'running') return 'running';
      if (row.status === 'idle') return 'suspended';
      return 'ghost';
    }

    /** 态元数据：人读标签 / chip 类名 / 排序权重（大者在上）。 */
    var STATE_META = {
      blocked: { label: '阻塞', cls: 'agtm-st-blocked', weight: 5 },
      running: { label: '运行中', cls: 'agtm-st-running', weight: 4 },
      ready: { label: '就绪', cls: 'agtm-st-ready', weight: 3 },
      suspended: { label: '挂起', cls: 'agtm-st-suspended', weight: 2 },
      ghost: { label: '已结束', cls: 'agtm-st-ghost', weight: 1 },
    };
    /** 过滤 chips 的展示序（活跃四态；已结束不可选——归档会话不显示）。 */
    var STATE_ORDER = ['running', 'ready', 'suspended', 'blocked'];

    /** 态计数（过滤 chips 角标）。 */
    function countStates(rows) {
      var counts = {};
      (rows || []).forEach(function (r) {
        var s = sessionState(r);
        counts[s] = (counts[s] || 0) + 1;
      });
      return counts;
    }

    /**
     * 状态过滤（v0.13.0：ghost 一律挡掉——归档会话不进任何视图）：
     * filter=null → 全部活跃；filter=状态键 → 只看该态。prefix/route 档无会话
     * 语义恒不出（splitRows 单独走折叠区）。
     */
    function filterRows(rows, filter) {
      return (rows || []).filter(function (r) {
        if (!r || r.identityClass !== 'session') return false;
        var s = sessionState(r);
        if (s === 'ghost') return false;
        if (filter !== null && filter !== undefined) return s === filter;
        return true;
      });
    }

    /** 排序：态权重降序（阻塞>运行中>就绪>挂起），同态按 name、key 决胜。 */
    function sortRows(rows) {
      var sorted = (rows || []).slice();
      sorted.sort(function (a, b) {
        var wa = (STATE_META[sessionState(a)] || {}).weight || 0;
        var wb = (STATE_META[sessionState(b)] || {}).weight || 0;
        if (wa !== wb) return wb - wa;
        var na = String(a.name || a.key || '');
        var nb = String(b.name || b.key || '');
        if (na !== nb) return na < nb ? -1 : 1;
        return String(a.key || '') < String(b.key || '') ? -1 : 1;
      });
      return sorted;
    }

    /** 拆身份档：会话卡片区 vs prefix/route 折叠区（后者不参与状态过滤）。 */
    function splitRows(rows) {
      var sessions = [];
      var identities = [];
      (rows || []).forEach(function (r) {
        if (r && r.identityClass === 'session') sessions.push(r);
        else identities.push(r);
      });
      return { sessions: sessions, identities: identities };
    }

    /** 人读主标题：折叠标题优先，回退 name（含 #id8 兜底）。 */
    function displayTitle(row) {
      if (row && typeof row.title === 'string' && row.title !== '') return row.title;
      var name = row && typeof row.name === 'string' && row.name !== '' ? row.name : null;
      return name || '未命名会话';
    }

    /** 路径 basename（Windows \ 与 POSIX / 通吃；非路径原样返回）。 */
    function basename(p) {
      if (typeof p !== 'string' || p === '') return null;
      var parts = p.split(/[\\/]+/).filter(Boolean);
      return parts.length > 0 ? String(parts[parts.length - 1]) : p;
    }

    /** 短会话 id：剥 `session-` 前缀（0.2.1-rc.3 实测 id 形如 `session-<uuid>`）再截
     *  8 位，`#` 起头；wire sessionId 全量在卡片 tooltip。 */
    function shortId(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return null;
      return '#' + sessionId.replace(/^session-/, '').slice(0, 8);
    }

    /** token 计数人读（1.2k / 3.4M；非数—）。 */
    function fmtTokens(n) {
      if (typeof n !== 'number' || !isFinite(n) || n < 0) return '—';
      if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
      if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
      return String(n);
    }
    /** 速率人读（tok/s；decimals = 小数位 0–2，缺省 1——≥1000 恒取整；非数/负—）。 */
    function fmtRate(n, decimals) {
      if (typeof n !== 'number' || !isFinite(n) || n < 0) return '—';
      var d = typeof decimals === 'number' && decimals >= 0 && decimals <= 2 ? decimals : 1;
      if (n >= 1000) return Math.round(n) + '';
      if (n >= 100) return n.toFixed(0);
      return n.toFixed(d);
    }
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
    /** hex(#rrggbb) → rgba 字符串（强调色衍生透明变体；坏入 null）。 */
    function hexToRgba(hex, alpha) {
      var m = /^#([0-9a-fA-F]{6})$/.exec(hex || '');
      if (!m) return null;
      var n = parseInt(m[1], 16);
      return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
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

    /** totals 防御视图（旧 wire / 网关未起：新字段回缺省，不炸渲染）。
     *  v0.16.0：queuesPeak/pressurePeak（区间峰值）、outputTokensTotal/
     *  inputTokensTotal（生成/摄入累计拆分）、estOutputTokPerSecPerSlot+
     *  estOutputTokSampledAt（瞬时生成速率估计）——全部缺席收敛为 0/null。 */
    function totalsView(totals) {
      var t = totals && typeof totals === 'object' ? totals : {};
      return {
        inFlight: typeof t.inFlight === 'number' ? t.inFlight : 0,
        queued: typeof t.queued === 'number' ? t.queued : 0,
        slotUsed: typeof t.slotUsed === 'number' ? t.slotUsed : 0,
        slotCap: typeof t.slotCap === 'number' ? t.slotCap : 0,
        queues: t.queues && typeof t.queues === 'object'
          ? {
            high: typeof t.queues.high === 'number' ? t.queues.high : 0,
            normal: typeof t.queues.normal === 'number' ? t.queues.normal : 0,
            batch: typeof t.queues.batch === 'number' ? t.queues.batch : 0,
          }
          : { high: 0, normal: 0, batch: 0 },
        upstreams: Array.isArray(t.upstreams) ? t.upstreams : [],
        queuesPeak: typeof t.queuesPeak === 'number' && t.queuesPeak >= 0 ? t.queuesPeak : 0,
        pressurePeak: typeof t.pressurePeak === 'number' && t.pressurePeak >= 0 ? t.pressurePeak : 0,
        outputTokensTotal: typeof t.outputTokensTotal === 'number' && t.outputTokensTotal >= 0 ? t.outputTokensTotal : null,
        inputTokensTotal: typeof t.inputTokensTotal === 'number' && t.inputTokensTotal >= 0 ? t.inputTokensTotal : null,
        estOutputTokPerSecPerSlot: typeof t.estOutputTokPerSecPerSlot === 'number' && t.estOutputTokPerSecPerSlot > 0
          ? t.estOutputTokPerSecPerSlot
          : null,
        estOutputTokSampledAt: typeof t.estOutputTokSampledAt === 'number' && t.estOutputTokSampledAt > 0
          ? t.estOutputTokSampledAt
          : null,
      };
    }

    // ------------------------------------------------------------------
    // 处理器卡：核心矩阵（Windows 任务管理器隐喻——忙/闲 + 绑定会话 + tok/s 填充）
    // ------------------------------------------------------------------
    /**
     * 核心填充高度：该核绑定会话的 tok/s ÷ 全局面内峰值（有速率数据时），无
     * 速率数据（如 usage 未回）但有在途 → 满格忙（busy 本身就是信号）。
     */
    function coreFillPct(holder, rate, peakRate) {
      if (!holder) return 0;
      if (rate > 0 && peakRate > 0) return Math.max(8, Math.min(100, (rate / peakRate) * 100));
      return 100;
    }

    /**
     * v0.16.0：per-key 速率取值——生成口径（output 累计差分）优先，回退
     * input+output 合计（旧 wire / 归因估读行无 output 拆分时）。input+output
     * 合计把 prompt 摄入算进速率（≈9× 于生成，2026-10-31 实测 1657 vs 167），
     * 有生成拆分时一律用生成口径。
     */
    function pickRate(key, ratesOut, rates) {
      var o = ratesOut ? ratesOut[key] : null;
      if (typeof o === 'number' && o > 0) return o;
      var c = rates ? rates[key] : null;
      return typeof c === 'number' && c > 0 ? c : 0;
    }
    /** 生效速率表（生成口径优先合并；核心矩阵峰值归一分母同源）。 */
    function effectiveRates(ratesOut, rates) {
      var out = {};
      Object.keys(rates || {}).forEach(function (k) { out[k] = pickRate(k, ratesOut, rates); });
      Object.keys(ratesOut || {}).forEach(function (k) {
        if (!(k in out)) out[k] = ratesOut[k];
      });
      return out;
    }

    /** 单核方块（v0.14.0：fillMode 'rate'=按 tok/s 相对峰值填充 | 'busy'=忙即满格）。 */
    function renderCore(core, rates, peakRate, off, turboFrom, animations, fillMode, decimals) {
      var holder = core.holder;
      var busy = holder !== null;
      var rate = busy && rates && rates[holder.key] ? rates[holder.key] : 0;
      var fill = fillMode === 'busy' ? (busy ? 100 : 0) : coreFillPct(holder, rate, peakRate);
      var cls = 'agtm-core' + (busy ? ' agtm-core-busy' : '') + (off ? ' agtm-core-off' : '') +
        (turboFrom !== null && core.i >= turboFrom ? ' agtm-core-turbo' : '');
      var est = busy && holder !== null && holder.tokensEst === true;
      var tip = 'CPU' + core.i + (busy
        ? ' · ' + displayTitle(holder) + (rate > 0 ? ' · ' + (est ? '≈' : '') + fmtRate(rate, decimals) + ' tok/s' + (holder.tokensShared === true ? '（共享均摊）' : '') : '')
        : ' · 空闲');
      var fillStyle = { height: (off ? 0 : fill) + '%' };
      if (!animations) fillStyle.transition = 'none';
      var children = [
        h('span', { className: 'agtm-coreidx' }, String(core.i)),
        h('i', { className: 'agtm-corefill', style: fillStyle }),
      ];
      if (busy && rate > 0) children.push(h('span', { className: 'agtm-coretok' }, (est ? '≈' : '') + fmtRate(rate, decimals)));
      return h('div', { key: core.i, className: cls, title: tip }, children);
    }

    /** 处理器卡：核心矩阵 + AIMD 徽章 + 图例（v0.16.0：速率取生成口径优先）。 */
    function renderProcessor(state, totals, sys, rates, settings, ratesOut) {
      var gwEnabled = sys ? (typeof sys.gatewayEnabled === 'boolean' ? sys.gatewayEnabled : null) : null;
      var gcfg = sys && sys.gatewayConfig && typeof sys.gatewayConfig === 'object' ? sys.gatewayConfig : null;
      var configured = gcfg && typeof gcfg.concurrency === 'number' ? gcfg.concurrency : null;
      var cap = totals.slotCap;
      var used = totals.slotUsed;
      var off = cap === 0 || gwEnabled === false;
      // 核心数 = AIMD 现值；网关未跑（cap=0）→ 摆配置并发个「断电核」示意
      var coreCount = cap > 0 ? cap : (configured || 0);
      var turboFrom = cap > 0 && configured !== null && cap > configured ? configured : null;
      var joined = joinReds(state.rows, state.reds);
      var cores = planCores(joined, coreCount, used);
      var effRates = effectiveRates(ratesOut, rates); // 生成口径优先（峰值归一分母同源）
      var peakRate = 0;
      Object.keys(effRates).forEach(function (k) { if (effRates[k] > peakRate) peakRate = effRates[k]; });
      var utilPct = cap > 0 ? Math.min(100, (used / cap) * 100) : 0;
      // AIMD 徽章：cap 对配置并发的偏移 = AIMD 降容/扩容信号
      var aimd = null;
      if (cap > 0 && configured !== null && cap !== configured) {
        aimd = cap < configured
          ? { cls: 'agtm-badge-aimd', text: 'AIMD 降容 ' + cap + '/' + configured, tip: '上游 429/超时触发 AIMD 降容：当前并发上限 ' + cap + '（配置 ' + configured + '），恢复后自动回升' }
          : { cls: 'agtm-badge-aimd', text: 'AIMD 扩容 ' + cap + '/' + configured, tip: '上游通畅触发 AIMD 扩容：当前并发上限 ' + cap + '（配置 ' + configured + '），越界回缩' };
      }
      var badge = off
        ? h('span', { className: 'agtm-badge agtm-badge-off' }, gwEnabled === false ? '网关已关闭' : '网关未运行')
        : aimd !== null
          ? h('span', { className: 'agtm-badge ' + aimd.cls, title: aimd.tip }, aimd.text)
          : h('span', { className: 'agtm-badge agtm-badge-ok', title: '当前并发上限 = 配置并发（AIMD 未偏移）' }, '满配 ' + cap + ' 核');
      var cols = settings.coreColumns > 0 ? settings.coreColumns : Math.min(8, Math.max(4, Math.ceil(Math.sqrt(Math.max(coreCount, 4)) * 1.4)));
      var fillStyle = { '--agtm-cols': String(cols) };
      return h('div', { className: 'agtm-card2' },
        h('div', { className: 'agtm-cardhead' },
          h('span', { className: 'agtm-cardtitle' }, '处理器'),
          h('span', { className: 'agtm-cardsub', title: '核心 = 网关并发信号量 slot（per-upstream AIMD 现值合计）' },
            cap > 0 ? used + '/' + cap + ' 核占用 · ' + Math.round(utilPct) + '%' : '—')),
        coreCount > 0
          ? h('div', { className: 'agtm-cores', style: fillStyle },
            cores.map(function (c) {
              return renderCore(c, effRates, peakRate, off, turboFrom, settings.animations, settings.coreFill, settings.decimals);
            }))
          : h('div', { className: 'agtm-empty' }, '网关未运行——无核心可显示'),
        h('div', { className: 'agtm-legend' },
          h('span', null, h('span', { className: 'agtm-swatch' }), '空闲'),
          h('span', null, h('span', { className: 'agtm-swatch agtm-swatch-busy' }), '忙（填充 = 该会话 tok/s 相对峰值）'),
          badge));
    }

    // ------------------------------------------------------------------
    // 利用率滚动图（canvas：util% 面积 + tok/s 折线，双轴归一）
    // ------------------------------------------------------------------
    /**
     * 利用率滚动图（v0.14.0 可选项：opts = { grid, util, tok, accent }——
     * 网格线 / 利用率面积+线 / tok/s 折线三组显隐；accent 为强调色 hex，
     * 缺省走原绿。双轴归一照旧。）
     */
    function drawChart(canvas, series, winSec, opts) {
      if (!canvas || typeof canvas.getContext !== 'function') return;
      var o = opts && typeof opts === 'object' ? opts : {};
      var accent = typeof o.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(o.accent) ? o.accent : null;
      var dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
      var cssW = canvas.clientWidth || canvas.parentElement && canvas.parentElement.clientWidth || 300;
      var cssH = canvas.clientHeight || 110;
      var w = Math.max(60, Math.floor(cssW));
      var hpx = Math.max(40, Math.floor(cssH));
      if (canvas.width !== w * dpr || canvas.height !== hpx * dpr) {
        canvas.width = w * dpr;
        canvas.height = hpx * dpr;
      }
      var ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, hpx);
      // 网格（25% 步进；可关）
      if (o.grid !== false) {
        ctx.strokeStyle = 'rgba(128,128,128,.18)';
        ctx.lineWidth = 1;
        for (var g = 0; g <= 4; g++) {
          var gy = Math.round(hpx - (hpx - 14) * (g / 4)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(0, gy);
          ctx.lineTo(w, gy);
          ctx.stroke();
        }
      }
      if (!series || series.length === 0) {
        ctx.fillStyle = 'rgba(128,128,128,.5)';
        ctx.font = '10px sans-serif';
        ctx.fillText('等待采样…', 6, hpx / 2);
        return;
      }
      var t0 = series[0].t;
      var t1 = series[series.length - 1].t;
      var span = Math.max(1000, t1 - t0);
      var peakTok = 0;
      for (var i = 0; i < series.length; i++) if (series[i].tok > peakTok) peakTok = series[i].tok;
      peakTok = peakTok > 0 ? peakTok : 1;
      var xOf = function (t) { return ((t - t0) / span) * (w - 2) + 1; };
      var yUtil = function (u) { return hpx - 2 - (hpx - 14) * (Math.max(0, Math.min(100, u)) / 100); };
      var yTok = function (v) { return hpx - 2 - (hpx - 14) * (Math.max(0, v) / peakTok); };
      // util 面积 + 线（可关）
      if (o.util !== false) {
        ctx.beginPath();
        ctx.moveTo(xOf(series[0].t), hpx - 2);
        for (var j = 0; j < series.length; j++) ctx.lineTo(xOf(series[j].t), yUtil(series[j].util));
        ctx.lineTo(xOf(series[series.length - 1].t), hpx - 2);
        ctx.closePath();
        ctx.fillStyle = accent !== null ? hexToRgba(accent, 0.22) : 'rgba(63,185,111,.22)';
        ctx.fill();
        ctx.beginPath();
        for (var a = 0; a < series.length; a++) {
          var ax = xOf(series[a].t);
          var ay = yUtil(series[a].util);
          if (a === 0) ctx.moveTo(ax, ay); else ctx.lineTo(ax, ay);
        }
        ctx.strokeStyle = accent !== null ? hexToRgba(accent, 0.85) : '#4cc07c';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      // tok/s 折线（次轴；可关）
      if (o.tok !== false) {
        ctx.beginPath();
        for (var b = 0; b < series.length; b++) {
          var bx = xOf(series[b].t);
          var by = yTok(series[b].tok);
          if (b === 0) ctx.moveTo(bx, by); else ctx.lineTo(bx, by);
        }
        ctx.strokeStyle = 'rgba(217,165,63,.9)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      // 窗口注记
      ctx.fillStyle = 'rgba(128,128,128,.7)';
      ctx.font = '9px sans-serif';
      ctx.fillText('近 ' + winSec + 's', 4, 9);
      if (peakTok > 0) ctx.fillText('tok/s 峰值 ' + fmtRate(peakTok), w - 78, 9);
    }

    /** 图表组件（tick/设置变化重绘；resize 由每次重绘自然覆盖）。 */
    function UtilChart(props) {
      var ref = React.useRef(null);
      React.useEffect(function () {
        try { drawChart(ref.current, props.series, props.winSec, props.opts); } catch (e) { /* canvas 缺席不炸面板 */ }
      });
      return h('canvas', { className: 'agtm-chart', ref: ref });
    }

    // ------------------------------------------------------------------
    // 队列卡（三队列 DRR：high/normal/batch）
    // v0.16.0 Bug A（1Hz 点采样混叠修复，2026-10-31 十并发实证：真峰 9 面板只见 2-3）：
    //   卡头合计改「在途 X ＋ 等待 Y（峰值 Z）」——用户真正想看的「网关里共压了
    //   几个请求」= 在途 + 等待；峰值 Z = 在途+等待区间峰值（宿主秒桶环形近 ≤3s
    //   max，wire totals.pressurePeak）本次开启以来的 max，点击卡头复位。
    //   尾行「峰值」= 三队列等待深度区间峰值（wire totals.queuesPeak，同样本次
    //   开启以来 max）——宿主区间最大值重建，1-3s 短促尖峰不再落在两次采样之间。
    // ------------------------------------------------------------------
    var QUEUE_META = [
      { key: 'high', label: '高优', color: '#ff8177', tip: 'high 优先级队列（DRR 三队列之一）' },
      { key: 'normal', label: '普通', color: '#8ba3c7', tip: 'normal 优先级队列（DRR 三队列之一）' },
      { key: 'batch', label: '批量', color: '#9aa5b1', tip: 'batch 优先级队列（DRR 三队列之一）' },
    ];
    function renderQueues(queues, extra) {
      var x = extra && typeof extra === 'object' ? extra : {};
      var inFlight = typeof x.inFlight === 'number' && x.inFlight >= 0 ? x.inFlight : 0;
      var waitPeak = typeof x.waitPeak === 'number' && x.waitPeak >= 0 ? x.waitPeak : 0;
      var pressurePeak = typeof x.pressurePeak === 'number' && x.pressurePeak >= 0 ? x.pressurePeak : 0;
      var waiting = queues.high + queues.normal + queues.batch;
      var headTip = 'per-upstream 三级优先队列深度合计（§5.4 DRR）。在途 = 网关信号量占用量；等待 = 三队列深度；' +
        '峰值 = 自面板打开以来「在途+等待」的最大值（宿主按区间最大值重建，1s 采样不混叠）。点击本卡头复位峰值统计';
      var peakTip = '等待峰值 = 本次开启以来三队列深度最大值（宿主秒桶区间最大值，短促尖峰不混叠；' +
        '2026-10-31 十并发真峰 9 复现批）；含在途 = 同期「在途+等待」峰值。点击卡头复位';
      return h('div', { className: 'agtm-card2' },
        h('div', {
          className: 'agtm-cardhead', title: headTip,
          style: { cursor: 'pointer' },
          onClick: typeof x.onReset === 'function' ? x.onReset : undefined,
        },
          h('span', { className: 'agtm-cardtitle' }, '调度队列'),
          h('span', { className: 'agtm-cardsub' },
            '在途 ' + inFlight + ' ＋ 等待 ' + waiting + '（峰值 ' + pressurePeak + '）')),
        QUEUE_META.map(function (q) {
          var n = queues[q.key] || 0;
          var style = { width: Math.max(n > 0 ? 6 : 0, (n / maxQOf(queues)) * 100) + '%', background: q.color };
          return h('div', { className: 'agtm-qrow', key: q.key, title: q.tip },
            h('span', { className: 'agtm-qname' }, q.label),
            h('span', { className: 'agtm-qbar' }, h('i', { style: style })),
            h('span', { className: 'agtm-qn' }, String(n)));
        }),
        h('div', { className: 'agtm-qrow', title: peakTip, style: { opacity: waitPeak + pressurePeak > 0 ? 1 : 0.55 } },
          h('span', { className: 'agtm-qname' }, '峰值'),
          h('span', { className: 'agtm-qpeak' },
            '等待 ' + waitPeak + ' · 含在途 ' + pressurePeak + '（本次开启以来）'),
          h('span', { className: 'agtm-qn' }, String(waitPeak))));
    }
    function maxQOf(queues) {
      return Math.max(1, queues.high, queues.normal, queues.batch);
    }

    // ------------------------------------------------------------------
    // 会话卡片（重设计样式；v0.13.0 增 per-row tok/s 实时速率）
    // ------------------------------------------------------------------
    function renderCard(row, onAct, rates, settings, ratesOut) {
      var dec = settings && typeof settings.decimals === 'number' ? settings.decimals : 1;
      var state = sessionState(row);
      var meta = STATE_META[state] || STATE_META.ghost;
      var red = row.redDetail || null;
      var isSub = typeof row.parentSessionId === 'string' && row.parentSessionId !== '';
      var wsBase = basename(row.workspace);
      var sid = shortId(row.sessionId);
      var title = displayTitle(row);
      // 标题已是 #短id 兜底（ghost 行无折叠标题）时，第二行不再重复显示同一短 id
      var showId = sid !== null && title !== sid;
      // v0.16.0：生成口径优先（output 差分）；回退合计口径（旧 wire/归因行）
      var rateOut = ratesOut && typeof ratesOut[row.key] === 'number' && ratesOut[row.key] > 0 ? ratesOut[row.key] : 0;
      var rate = rateOut > 0 ? rateOut : (rates && rates[row.key] ? rates[row.key] : 0);
      var tipParts = [];
      if (row.sessionId) tipParts.push('会话 ' + row.sessionId);
      if (row.workspace) tipParts.push('工作区 ' + row.workspace);
      if (red && red.detail) tipParts.push(red.detail);
      var line1 = h('div', { className: 'agtm-line1' },
        h('span', { className: 'agtm-st ' + meta.cls }, meta.label),
        isSub ? h('span', { className: 'agtm-submark', title: '子代理（父 ' + row.parentSessionId + '）' }, '↳') : null,
        h('span', { className: 'agtm-title' }, title),
        red ? h('span', { className: 'agtm-red', title: (red.detail || red.reason) + '（10min 内限流红灯）' },
          red.reason === 'backpressure' ? '限流' : '排队超时') : null);
      var line2Parts = [];
      if (wsBase !== null) {
        line2Parts.push(h('span', { className: 'agtm-ws', title: row.workspace }, '📁', wsBase));
      }
      if (showId) line2Parts.push(h('span', { className: 'agtm-id' }, sid));
      if ((row.children || 0) > 0) {
        line2Parts.push(h('span', { className: 'agtm-kids', title: '直接子代理 ' + row.children + ' 个' }, ' subprocess ×' + row.children));
      }
      var line2 = line2Parts.length > 0 ? h('div', { className: 'agtm-line2' }, line2Parts) : null;
      var line3 = h('div', { className: 'agtm-line3' },
        h('span', {
          className: 'agtm-metric',
          title: row.inFlightEst ? '在途请求数（按运行会话归因估读——网关身份无会话元数据）' : '在途请求数'
        }, (row.inFlightEst && (row.inFlight || 0) > 0 ? '≈' : '') + '在途 ' + String(row.inFlight || 0)),
        h('span', { className: 'agtm-metric', title: '排队数' }, '排队 ' + String(row.queued || 0)),
        bar(row.slot && row.slot.cap > 0 ? (row.slot.used / row.slot.cap) * 100 : 0),
        bar(row.mem && row.mem.limitBytes > 0 ? (row.mem.bytes / row.mem.limitBytes) * 100 : 0),
        h('span', {
          className: 'agtm-metric agtm-rate',
          title: (rateOut > 0
            ? '该会话生成 tok/s（output 口径' + (row.tokensEst ? '，归因估读' : '') + '）'
            : '该会话 tok/s（input+output 合计口径——生成拆分不可得时回退，prompt 摄入计入故偏高）' +
              (row.tokensEst ? '，按运行会话归因估读' : '') + (row.tokensShared ? '，多会话共享均摊' : ''))
        }, (row.tokensEst && rate > 0 ? '≈' : '') + fmtRate(rate, dec) + ' tok/s' + (row.tokensShared && rate > 0 ? ' 共享' : '')),
        h('span', {
          className: 'agtm-metric',
          title: '累计 token（input+output' + (row.tokensEst ? '，归因估读' : '') + '）'
        },
          row.tokensTotal === null || row.tokensTotal === undefined ? '' : (row.tokensEst ? '≈' : '') + fmtTokens(row.tokensTotal) + ' tok'));
      // ghost（已结束）行不渲染动作：agent 已不活，中断/暂停准入只会 agent-not-live
      var acts = state === 'ghost' ? [] : rowActions(row).map(function (a) {
        return h('button', {
          className: 'agtm-btn',
          onClick: function () { onAct(a.action, row.key); }
        }, a.label);
      });
      var line4 = acts.length > 0 ? h('div', { className: 'agtm-line4' }, acts) : null;
      return h('div', {
        key: row.key,
        className: 'agtm-card' + (state === 'blocked' ? ' agtm-card-blocked' : ''),
        title: tipParts.length > 0 ? tipParts.join(' · ') : undefined
      }, line1, line2, line3, line4);
    }

    /** prefix/route 折叠区（非会话档：无工作区/标题语义，简化表；v0.16.0 生成口径优先）。 */
    function renderIdentityTable(rows, rates, settings, ratesOut) {
      var dec = settings && typeof settings.decimals === 'number' ? settings.decimals : 1;
      return h('table', { className: 'agtm-itable' },
        h('thead', null, h('tr', null,
          h('th', null, '身份档'), h('th', null, '在途'), h('th', null, '排队'),
          h('th', { title: '生成 tok/s（output 口径；生成拆分不可得时回退 input+output 合计口径）' }, 'tok/s'),
          h('th', null, '累计token'))),
        h('tbody', null, rows.map(function (r) {
          var rate = pickRate(r.key, ratesOut, rates);
          return h('tr', { key: r.key, title: r.key },
            h('td', null, String(r.name || r.key)),
            h('td', null, String(r.inFlight || 0)),
            h('td', null, String(r.queued || 0)),
            h('td', null, rate > 0 ? fmtRate(rate, dec) : '—'),
            h('td', null, r.tokensTotal === null || r.tokensTotal === undefined ? '—' : fmtTokens(r.tokensTotal)));
        })));
    }

    // ------------------------------------------------------------------
    // 设置页片段
    // ------------------------------------------------------------------
    /** 分段选择器。 */
    function seg(options, value, onChange) {
      return h('span', { className: 'agtm-seg' },
        options.map(function (o) {
          return h('button', {
            key: String(o.value),
            className: 'agtm-segbtn' + (o.value === value ? ' agtm-segbtn-active' : ''),
            onClick: function () { onChange(o.value); }
          }, o.label);
        }));
    }
    /** 开关。 */
    function toggle(checked, onChange, title) {
      return h('button', {
        className: 'agtm-switch' + (checked ? ' agtm-switch-on' : ''),
        role: 'switch', 'aria-checked': checked ? 'true' : 'false',
        title: title,
        onClick: function () { onChange(!checked); }
      });
    }
    /**
     * 自由数字输入（v0.14.0：本地显示设置用——失焦/回车提交，clamp 收敛后 onSet；
     * key=props.value 由调用方携带，外部值变化自然重挂回填）。
     */
    function NumInput(props) {
      var commit = function (el) {
        var n = Number(el.value);
        if (el.value === '' || !Number.isFinite(n)) { el.value = String(props.value); return; }
        var c = Math.max(props.min, Math.min(props.max, Math.round(n)));
        if (c !== props.value) props.onSet(c);
        else el.value = String(props.value);
      };
      return h('input', {
        key: String(props.value),
        type: 'number', className: 'agtm-numin', defaultValue: String(props.value),
        min: props.min, max: props.max, step: props.step || 1, title: props.title,
        onBlur: function (e) { commit(e.target); },
        onKeyDown: function (e) { if (e.key === 'Enter') { commit(e.target); e.target.blur(); } },
      });
    }
    /**
     * 带应用键的数字字段（v0.14.0：运行时调参用——显式「应用」POST admin-set，
     * 避免打字过程误发热切请求；Enter 等价应用）。
     */
    function NumApplyField(props) {
      var st = React.useState(props.value === null || props.value === undefined ? '' : String(props.value));
      var draft = st[0], setDraft = st[1];
      var num = Number(draft);
      var valid = draft !== '' && draft !== '-' && Number.isFinite(num);
      var dirty = valid && num !== props.value;
      var apply = function () { if (dirty) props.onApply(num); };
      return h('span', { className: 'agtm-numapply' },
        h('input', {
          type: 'number', className: 'agtm-numin', value: draft,
          min: props.min, max: props.max, step: props.step || 1,
          placeholder: props.placeholder || '',
          onChange: function (e) { setDraft(e.target.value); },
          onKeyDown: function (e) { if (e.key === 'Enter') apply(); },
        }),
        props.unit ? h('span', { className: 'agtm-unit' }, props.unit) : null,
        h('button', { className: 'agtm-applybtn', disabled: !dirty, title: props.title || '应用（热切，运行时生效不回写配置）', onClick: apply }, '应用'));
    }
    /** 调参行现值徽注（值缺失显示 —；budget token 走人读格式）。 */
    function curNote(prefix, v, fmt) {
      var body = v === null || v === undefined ? '—' : (fmt === 'tokens' ? fmtTokens(v) + ' tok' : String(v));
      return h('span', { className: 'agtm-curval' }, prefix + ' ' + body);
    }

    /**
     * 设置页（v0.14.0 全面扩充：外观与采样 / 图表 / KPI 显隐 / 运行时开关 /
     * 运行时调参（热切键自由输入）/ 处理器信息）。
     * 本地项走 onSet（localStorage）；调参项走 onAct('admin-set', key, value)
     * （宿主热切，运行时生效不回写配置文件）。
     */
    function renderSettings(state, sys, onSet, onAct) {
      var s = state.settings && typeof state.settings === 'object' ? state.settings : defaultSettings();
      var gwEnabled = sys ? (typeof sys.gatewayEnabled === 'boolean' ? sys.gatewayEnabled : null) : null;
      var modules = sys && sys.modules && typeof sys.modules === 'object' ? sys.modules : null;
      var gcfg = sys && sys.gatewayConfig && typeof sys.gatewayConfig === 'object' ? sys.gatewayConfig : null;
      var rt = sys && sys.runtime && typeof sys.runtime === 'object' ? sys.runtime : {};
      var rows = [];
      // ---- 外观与采样（全部自由输入，clamp 见 normalizeSettings）----
      rows.push(h('div', { className: 'agtm-setgroup', key: 'look' },
        h('div', { className: 'agtm-setgtitle' }, '外观与采样'),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, 'tok/s 统计窗口'),
          NumInput({ value: s.rateWindow, min: 1, max: 600, step: 1, title: '1–600 秒', onSet: function (v) { onSet({ rateWindow: v }); } }),
          h('span', { className: 'agtm-unit' }, '秒'),
          h('span', { className: 'agtm-setnote' }, '窗口越大数字越稳，越小响应越快')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '采样间隔'),
          NumInput({ value: s.sampleMs, min: 250, max: 5000, step: 100, title: '250–5000 毫秒', onSet: function (v) { onSet({ sampleMs: v }); } }),
          h('span', { className: 'agtm-unit' }, '毫秒'),
          h('span', { className: 'agtm-setnote' }, '速率差分与图表的采样拍；越小越实时')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '控制面轮询'),
          NumInput({ value: s.pollSec, min: 5, max: 120, step: 1, title: '5–120 秒', onSet: function (v) { onSet({ pollSec: v }); } }),
          h('span', { className: 'agtm-unit' }, '秒'),
          h('span', { className: 'agtm-setnote' }, '/agentos/status（网关开关/调参现值）刷新间隔')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '核心列数'),
          NumInput({ value: s.coreColumns, min: 0, max: 16, step: 1, title: '0=自动，2–16 列', onSet: function (v) { onSet({ coreColumns: v }); } }),
          h('span', { className: 'agtm-unit' }, '（0=自动）')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '核心填充'),
          seg([{ value: 'rate', label: '按 tok/s' }, { value: 'busy', label: '忙即满格' }], s.coreFill,
            function (v) { onSet({ coreFill: v }); })),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, 'tok/s 小数位'),
          NumInput({ value: s.decimals, min: 0, max: 2, step: 1, title: '0–2 位小数', onSet: function (v) { onSet({ decimals: v }); } }),
          h('span', { className: 'agtm-unit' }, '位')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '界面缩放'),
          NumInput({ value: s.zoom, min: 80, max: 150, step: 5, title: '80–150%', onSet: function (v) { onSet({ zoom: v }); } }),
          h('span', { className: 'agtm-unit' }, '%')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '强调色'),
          h('input', {
            type: 'color', className: 'agtm-colorin', value: s.accent || '#3fb96f',
            title: '点选强调色（状态点/占用率/开关等绿色元素跟随）',
            onChange: function (e) { onSet({ accent: e.target.value }); },
          }),
          h('button', { className: 'agtm-applybtn', title: '清除自定义色，回主题默认', onClick: function () { onSet({ accent: '' }); } }, '跟随主题')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '动画效果'),
          toggle(s.animations, function (v) { onSet({ animations: v }); }, '关掉可省电（过渡动画停用，采样照常'))));
      // ---- 图表 ----
      rows.push(h('div', { className: 'agtm-setgroup', key: 'chart' },
        h('div', { className: 'agtm-setgtitle' }, '利用率图'),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '历史窗口'),
          NumInput({ value: s.chartWindow, min: 30, max: 3600, step: 30, title: '30–3600 秒', onSet: function (v) { onSet({ chartWindow: v }); } }),
          h('span', { className: 'agtm-unit' }, '秒')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '图表高度'),
          NumInput({ value: s.chartHeight, min: 60, max: 300, step: 10, title: '60–300 像素', onSet: function (v) { onSet({ chartHeight: v }); } }),
          h('span', { className: 'agtm-unit' }, 'px')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '利用率面积'),
          toggle(s.chartUtil !== false, function (v) { onSet({ chartUtil: v }); }, '绿色面积 + 强调色线')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, 'tok/s 折线'),
          toggle(s.chartTok !== false, function (v) { onSet({ chartTok: v }); }, '黄色次轴折线')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '25% 网格'),
          toggle(s.chartGrid !== false, function (v) { onSet({ chartGrid: v }); }))));
      // ---- KPI 显隐 ----
      var kpi = s.kpi || defaultSettings().kpi;
      var KPI_CHIPS = [
        { key: 'rate', label: '生成速率' },
        { key: 'util', label: '利用率' },
        { key: 'inflight', label: '在途' },
        { key: 'queued', label: '排队' },
        { key: 'sessions', label: '活跃会话' },
      ];
      rows.push(h('div', { className: 'agtm-setgroup', key: 'kpi' },
        h('div', { className: 'agtm-setgtitle' }, '概览 KPI 显隐'),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '显示卡片'),
          KPI_CHIPS.map(function (c) {
            var on = kpi[c.key] !== false;
            return h('button', {
              key: c.key,
              className: 'agtm-modbtn ' + (on ? 'agtm-modbtn-on' : 'agtm-modbtn-off'),
              title: (on ? '隐藏' : '显示') + '「' + c.label + '」KPI 卡',
              onClick: function () {
                var next = Object.assign({}, kpi); next[c.key] = !on; onSet({ kpi: next });
              }
            }, c.label);
          }))));
      // ---- 运行时开关 ----
      var modChips = MODULE_CHIPS.map(function (m) {
        var on = modules === null ? true : modules[m.name] !== false;
        return h('button', {
          key: m.name,
          className: 'agtm-modbtn ' + (on ? 'agtm-modbtn-on' : 'agtm-modbtn-off'),
          title: on ? '关闭 ' + m.label + ' 子模块' : '开启 ' + m.label + ' 子模块',
          onClick: function () { onAct(on ? 'module-off' : 'module-on', m.name); }
        }, m.label);
      });
      rows.push(h('div', { className: 'agtm-setgroup', key: 'runtime' },
        h('div', { className: 'agtm-setgtitle' }, '运行时开关'),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '调度网关'),
          toggle(gwEnabled === true, function (v) { onAct(v ? 'gateway-on' : 'gateway-off', 'gateway'); },
            gwEnabled === false ? '开启网关（在途请求不受影响）' : '关闭网关（拒绝新调度请求，在途跑完）'),
          h('span', { className: 'agtm-setnote' },
            gwEnabled === true ? '运行中——拒绝新调度请求由关闭开关控制' : gwEnabled === false ? '已关闭——新调度请求 503 GATEWAY_DISABLED' : '状态未知（网关未挂）')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '子模块'),
          modChips)));
      // ---- 运行时调参（v0.14.0 新增：宿主热切键自由输入；重启回配置文件值）----
      rows.push(h('div', { className: 'agtm-setgroup', key: 'tune' },
        h('div', { className: 'agtm-setgtitle' }, '运行时调参'),
        h('div', { className: 'agtm-setnote agtm-setnote2' }, '以下为网关热切键：改完即生效（不重启、不回写 profile 配置，重启后回配置文件值）。'),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '全局 RPM'),
          h(NumApplyField, { key: 'tune-rpm', value: typeof rt.rpm === 'number' ? rt.rpm : null, min: 1, max: 1000000, step: 50, title: '每分钟请求上限（正整数）', onApply: function (n) { onAct('admin-set', 'rpm', n); } }),
          curNote('现值', typeof rt.rpm === 'number' ? rt.rpm : null),
          h('span', { className: 'agtm-setnote' }, '令牌桶速率（显式 per-upstream 覆盖者不受影响）')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '队列截止模式'),
          seg([{ value: 'fixed', label: 'fixed' }, { value: 'adaptive', label: 'adaptive' }],
            rt.queueDeadlineMode === 'adaptive' ? 'adaptive' : 'fixed',
            function (v) { onAct('admin-set', 'queueDeadlineMode', v); })),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, 'high 优预留槽'),
          toggle(rt.reserveSlotForHigh === true, function (v) { onAct('admin-set', 'reserveSlotForHigh', v); },
            '只剩最后一档空位时为 high 优先级扣留该空位'),
          h('span', { className: 'agtm-setnote' }, '现值 ' + (rt.reserveSlotForHigh === true ? '开' : '关'))),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, 'park 水位门'),
          h(NumApplyField, { key: 'tune-qfull', value: typeof rt.queueFullRatio === 'number' ? rt.queueFullRatio : null, min: 0.05, max: 1, step: 0.05, title: '0.05–1（429 驻留裁决水位）', onApply: function (n) { onAct('admin-set', 'queueFullRatio', n); } }),
          curNote('现值', typeof rt.queueFullRatio === 'number' ? rt.queueFullRatio : null)),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '全局日限额'),
          h(NumApplyField, { key: 'tune-daylimit', value: typeof rt.budgetDayLimitTokens === 'number' ? rt.budgetDayLimitTokens : 0, min: 0, max: 100000000000, step: 100000, title: '当日加权 token 限额；0=不限', onApply: function (n) { onAct('admin-set', 'budget.dayLimitTokens', n); } }),
          curNote('现值', rt.budgetDayLimitTokens, 'tokens'),
          h('span', { className: 'agtm-setnote' }, '加权 token（input+output+cacheRead×0.1+cacheWrite×1.25）；0=不限')),
        h('div', { className: 'agtm-setrow' },
          h('span', { className: 'agtm-setlabel' }, '单身份日限额'),
          h(NumApplyField, { key: 'tune-tasklimit', value: typeof rt.budgetTaskLimitTokens === 'number' ? rt.budgetTaskLimitTokens : 0, min: 0, max: 100000000000, step: 100000, title: '单身份当日限额；0=不限', onApply: function (n) { onAct('admin-set', 'budget.taskLimitTokens', n); } }),
          curNote('现值', rt.budgetTaskLimitTokens, 'tokens')),
        state.note && typeof state.note === 'object'
          ? h('div', {
            className: 'agtm-setnote agtm-setnote2', key: 'note',
            style: { color: state.note.ok === false ? '#c85050' : undefined },
          }, '最近动作：' + state.note.text)
          : null));
      // ---- 处理器信息（只读）----
      var kv = function (k, v) { return h('div', { className: 'agtm-kv', key: k }, h('span', { className: 'agtm-kv-k' }, k), h('span', { className: 'agtm-kv-v' }, v)); };
      rows.push(h('div', { className: 'agtm-setgroup', key: 'info' },
        h('div', { className: 'agtm-setgtitle' }, '处理器信息'),
        gcfg === null
          ? h('div', { className: 'agtm-setnote' }, '网关未挂载——配置信息不可用')
          : [
            kv('配置并发', gcfg.concurrency + ' 核心（AIMD 区间 ' + gcfg.minConcurrency + '–' + gcfg.maxConcurrency + '）'),
            kv('上游', gcfg.upstreams + ' 个（每上游独立信号量 + 三级队列）'),
            kv('网关模式', String(gcfg.mode)),
            kv('网关端口', String(gcfg.port)),
            kv('插件版本', String(sys && sys.version ? sys.version : '—')),
          ],
        h('div', { className: 'agtm-setnote' }, '核心数 = 网关并发信号量 slot；AIMD 会按上游负载在区间内自动升降。修改配置并发需编辑 profile 挂载配置（cordis.patch.yml 的 gateway.concurrency）并重启 dsh。')));
      return rows;
    }

    // ------------------------------------------------------------------
    // 控制面（v0.13.0：网关开关移入设置页；头部保留状态 pill 点击切换）
    // ------------------------------------------------------------------
    /** 网关状态点：true 绿 / false 红 / null（未知）灰。 */
    function gwDot(enabled) {
      var cls = 'agtm-dot' + (enabled === true ? ' agtm-dot-on' : enabled === false ? ' agtm-dot-off' : '');
      return h('span', { className: cls });
    }

    /**
     * 面板组件（props 由 slot 投影；本组件不依赖宿主 ctx——数据全走 wire 流，
     * 控制面状态走 /agentos/status 轮询：挂载时、每次动作后、10s 兜底）。
     * v0.13.0：三 tab（概览/会话/设置）+ 1s 采样器（速率差分 + 历史环）。
     */
    function TaskManagerPanel() {
      var st = React.useState(function () {
        return {
          rows: [], reds: [], totals: null, connected: false, degraded: false,
          sys: null, // { gatewayEnabled, gatewayConfig, modules, runtime, version }
          filter: null, // null=全部活跃 | 状态键=只看该态
          identOpen: loadSettings().identOpen, // prefix/route 折叠区（默认值持久化，v0.14.0）
          tab: loadSettings().tab, // 概览/会话/设置（设置持久化）
          settings: loadSettings(), // 采样/外观/调参设置
          rates: {}, // key -> tok/s（input+output 合计口径差分；生成拆分不可得时的回退）
          ratesOut: {}, // key -> 生成 tok/s（output 口径差分，v0.16.0 主显示）
          rateTotal: 0, // 聚合 tok/s（合计口径合计，兼容保留）
          rateGen: 0, // 生成 tok/s headline（EMA×在途 优先，池级窗口均值为兜底；v0.16.0）
          rateGenSource: 'window', // 'ema'=EMA×在途 | 'window'=池级窗口均值（兜底）
          rateIn: 0, // 摄入 tok/s（prompt 摄入池级窗口均值，副线；v0.16.0）
          tick: 0, // 采样时钟（重渲染信号）
          note: null // 最近动作回执 { ok, text, at }（设置页「运行时调参」反馈行）
        };
      });
      var state = st[0];
      var setState = st[1];
      // 纵深防御（2026-10-26 空白面板事故）：tab/settings 缺失一律回缺省——正常路径
      // mergeFrame 已保留本地字段，这里保「万一」（外部重塑 state / 未来重构不再炸面板）。
      var tab = state.tab === 'sessions' || state.tab === 'settings' ? state.tab : 'overview';
      var settings = state.settings && typeof state.settings === 'object' ? state.settings : defaultSettings();
      // refs：采样器读最新态（不触发重渲染）；速率引擎/历史环跨渲染持有。
      // v0.16.0：三引擎并行——行级合计（回退口径）、行级生成（output 口径）、
      // 池级生成/摄入（outputTokensTotal/inputTokensTotal 差分 = headline 兜底 +
      // 摄入副线；池级累计来自 upstream usage 台账，不受行归因/台账 top 截断影响）。
      var stateRef = React.useRef(state);
      stateRef.current = state;
      var engineRef = React.useRef(null);
      if (engineRef.current === null) engineRef.current = createRateEngine(settings.rateWindow);
      var engineOutRef = React.useRef(null);
      if (engineOutRef.current === null) engineOutRef.current = createRateEngine(settings.rateWindow);
      var enginePoolRef = React.useRef(null);
      if (enginePoolRef.current === null) enginePoolRef.current = createRateEngine(settings.rateWindow);
      var historyRef = React.useRef(null);
      if (historyRef.current === null) historyRef.current = createHistory(300);
      // v0.16.0 Bug A：队列/压力峰值累计（本次开启以来 max；点击队列卡头复位）
      var queuePeakRef = React.useRef(null);
      if (queuePeakRef.current === null) queuePeakRef.current = { wait: 0, pressure: 0 };

      /** EMA 估计新鲜度窗（ms）：超窗视为 EMA 失效（无近期完成样本），退回窗口均值。 */
      var EST_FRESH_MS = 120000;

      /** 采样：喂三引擎（合计/生成/池级）+ 峰值累计 + EMA×在途 headline + 推历史点 + bump tick。 */
      var sample = function () {
        var cur = stateRef.current;
        var now = Date.now();
        var totals = totalsView(cur.totals);
        var s = cur.settings && typeof cur.settings === 'object' ? cur.settings : defaultSettings();
        var win = s.rateWindow;
        var samples = [];
        var outSamples = [];
        (cur.rows || []).forEach(function (r) {
          if (!r || typeof r.key !== 'string') return;
          if (typeof r.tokensTotal === 'number') samples.push({ key: r.key, cum: r.tokensTotal });
          if (typeof r.tokensOutputTotal === 'number') outSamples.push({ key: r.key, cum: r.tokensOutputTotal });
        });
        var eng = engineRef.current;
        var engOut = engineOutRef.current;
        var engPool = enginePoolRef.current;
        eng.setWindow(win);
        engOut.setWindow(win);
        engPool.setWindow(win);
        var rateResult = eng.observe(samples, now);
        var outResult = engOut.observe(outSamples, now);
        // 池级差分：真实生成速率兜底副线 + 摄入副线（usage 台账累计，无归因缺口）
        var poolSamples = [];
        if (typeof totals.outputTokensTotal === 'number') poolSamples.push({ key: '__pool_out__', cum: totals.outputTokensTotal });
        if (typeof totals.inputTokensTotal === 'number') poolSamples.push({ key: '__pool_in__', cum: totals.inputTokensTotal });
        var poolResult = engPool.observe(poolSamples, now);
        var windowGen = poolResult.perKey['__pool_out__'] || 0;
        var windowIn = poolResult.perKey['__pool_in__'] || 0;
        // headline：EMA(近期完成请求 output÷serviceMs) × 当前在途 = 瞬时生成速率
        //（宿主有完成样本且新鲜时优先——逐秒真实速率原理上不可得，数学拟合为
        // 用户拍板口径；EMA 失效/无样本/超新鲜度 → 池级窗口均值兜底。空闲时
        // slotUsed=0 ⇒ EMA 估计归零、窗口均值自然衰减，两路都不挂残值。）
        var estSlot = totals.estOutputTokPerSecPerSlot;
        var estFresh = estSlot !== null &&
          typeof totals.estOutputTokSampledAt === 'number' &&
          now - totals.estOutputTokSampledAt < EST_FRESH_MS;
        var gen = estFresh ? estSlot * Math.max(0, totals.slotUsed) : windowGen;
        var genSource = estFresh ? 'ema' : 'window';
        // 队列/压力峰值累计（本次开启以来 max；wire 侧是宿主秒桶区间峰值，不混叠）
        var qpk = queuePeakRef.current;
        if (totals.queuesPeak > qpk.wait) qpk.wait = totals.queuesPeak;
        if (totals.pressurePeak > qpk.pressure) qpk.pressure = totals.pressurePeak;
        var busy = Math.min(totals.slotUsed, totals.slotCap);
        historyRef.current.push({
          t: now,
          util: totals.slotCap > 0 ? (busy / totals.slotCap) * 100 : 0,
          tok: gen,
          busy: busy,
          cores: totals.slotCap,
          inFlight: totals.inFlight,
          queued: totals.queued,
        });
        setState(function (prev) {
          return Object.assign({}, prev, {
            rates: rateResult.perKey,
            ratesOut: outResult.perKey,
            rateTotal: rateResult.total,
            rateGen: gen,
            rateGenSource: genSource,
            rateIn: windowIn,
            tick: prev.tick + 1
          });
        });
      };

      /** 队列卡峰值复位（本次开启以来的 wait/pressure 清零，重渲染生效）。 */
      var resetQueuePeaks = function () {
        queuePeakRef.current = { wait: 0, pressure: 0 };
        setState(function (prev) {
          return Object.assign({}, prev, { tick: prev.tick + 1 });
        });
      };

      React.useEffect(function () {
        var dead = false;
        // v0.14.0：流 + 可见性补偿留在本 effect（挂载一次）；控制面轮询与采样器
        // 各自独立 effect（跟随 pollSec / sampleMs 设置变化重建定时器）。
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
        var onVis = function () {
          if (typeof document === 'undefined' || document.hidden !== true) sample();
        };
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('visibilitychange', onVis);
        }
        return function () {
          dead = true;
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('visibilitychange', onVis);
          }
          stream.close(); // 面板关闭：关流 + 退订阅（route 侧 res close 联动清理）
        };
      }, []);
      // 控制面轮询（间隔可设 pollSec，5–120s）
      React.useEffect(function () {
        var dead = false;
        var refreshSys = function () {
          fetchSys().then(function (j) {
            if (dead) return;
            setState(function (prev) {
              return Object.assign({}, prev, { sys: j && typeof j === 'object' ? j : null });
            });
          });
        };
        refreshSys();
        var timer = setInterval(refreshSys, Math.max(5, settings.pollSec || 10) * 1000);
        return function () { dead = true; clearInterval(timer); };
      }, [settings.pollSec]);
      // 1s 采样器（间隔可设 sampleMs，250–5000ms；页面隐藏时暂停省电，可见即补一拍）
      React.useEffect(function () {
        var sampler = setInterval(function () {
          if (typeof document !== 'undefined' && document.hidden === true) return;
          sample();
        }, Math.max(250, settings.sampleMs || 1000));
        return function () { clearInterval(sampler); };
      }, [settings.sampleMs]);
      var act = function (action, key, value) {
        try {
          postAction(action, key, undefined, value).then(function (r) {
            var parse = r && typeof r.json === 'function' ? r.json().catch(function () { return null; }) : Promise.resolve(null);
            return parse.then(function (j) {
              var ok = j && typeof j.ok === 'boolean' ? j.ok : null;
              var reason = j && typeof j.reason === 'string' ? j.reason : null;
              var text = action + (key ? ' · ' + key : '') + ' → ' +
                (ok === false ? '失败' + (reason ? '：' + reason : '') : '已应用');
              setState(function (prev) {
                return Object.assign({}, prev, { note: { ok: ok !== false, text: text, at: Date.now() } });
              });
              setTimeout(function () {
                fetchSys().then(function (s) {
                  setState(function (prev) {
                    return Object.assign({}, prev, { sys: s && typeof s === 'object' ? s : prev.sys });
                  });
                });
              }, 250);
            });
          });
        } catch (e) { /* 静默：网关未启用时不弹错 */ }
      };
      var setSetting = function (patch) {
        setState(function (prev) {
          var next = normalizeSettings(Object.assign({}, prev.settings, patch));
          saveSettings(next);
          return Object.assign({}, prev, { settings: next, tab: patch && patch.tab ? next.tab : prev.tab });
        });
      };
      var switchTab = function (tab) { setSetting({ tab: tab }); };

      var sys = state.sys;
      var gwEnabled = sys ? (typeof sys.gatewayEnabled === 'boolean' ? sys.gatewayEnabled : null) : null;
      var totals = totalsView(state.totals);
      var joined = joinReds(state.rows, state.reds);
      var split = splitRows(joined);
      var counts = countStates(split.sessions);
      var activeCount = (counts.running || 0) + (counts.ready || 0) + (counts.suspended || 0) + (counts.blocked || 0);
      var busyCores = Math.min(totals.slotUsed, totals.slotCap);
      var utilPct = totals.slotCap > 0 ? Math.round((busyCores / totals.slotCap) * 100) : 0;

      var children = [];
      // ---- 头部：品牌 + 网关 pill（点击切开关）+ 连接态 ----
      children.push(h('div', { className: 'agtm-header' },
        h('span', { className: 'agtm-brand' },
          h('span', { className: 'agtm-logo' }, 'A'),
          'AgentOS',
          h('span', { className: 'agtm-ver' }, sys && sys.version ? 'v' + sys.version : '')),
        h('span', { className: 'agtm-spacer' }),
        h('button', {
          className: 'agtm-gwbtn',
          title: gwEnabled === false ? '网关已关闭：拒绝新调度请求（在途跑完），点击开启' : '关闭网关：拒绝新调度请求（在途跑完），可随时再开',
          onClick: function () { act(gwEnabled === false ? 'gateway-on' : 'gateway-off', 'gateway'); }
        }, gwDot(gwEnabled), gwEnabled === true ? '运行中' : gwEnabled === false ? '已关闭' : '…'),
        h('span', { className: 'agtm-conn' }, state.connected ? '' : '连接中…')));
      // ---- tabs ----
      var TABS = [
        { id: 'overview', label: '概览' },
        { id: 'sessions', label: '会话' },
        { id: 'settings', label: '设置' },
      ];
      children.push(h('div', { className: 'agtm-tabs' },
        TABS.map(function (t) {
          return h('button', {
            key: t.id,
            className: 'agtm-tab' + (tab === t.id ? ' agtm-tab-active' : ''),
            onClick: function () { switchTab(t.id); }
          }, t.label);
        })));
      if (state.degraded) {
        children.push(h('div', { className: 'agtm-empty' }, '网关未启用'));
      } else if (tab === 'overview') {
        // ---- KPI 行（v0.14.0：五卡显隐可设；tok/s 小数位可设） ----
        // v0.16.0 Bug B：主卡改「生成速率」双线——生成（EMA×在途 优先/池级窗口
        // 均值兜底）+ 摄入（prompt 摄入窗口均值副线）。旧「聚合速率」把 prompt
        // 摄入算进差分恒虚高一个量级（实测 1657 vs 真实生成 167）。
        var kpi = settings.kpi || defaultSettings().kpi;
        var kpiCards = [];
        if (kpi.rate !== false) kpiCards.push(
          h('div', {
            className: 'agtm-kpi', key: 'rate',
            title: state.rateGenSource === 'ema'
              ? '生成 tok/s ≈ EMA(近期完成请求 output÷服务时长) × 当前在途（usage 只在请求收尾落账，逐秒真值原理上不可得——数学拟合口径）'
              : '生成 tok/s = 近 ' + settings.rateWindow + 's 生成（output）累计差分均值（EMA 无近期完成样本时的兜底）',
          },
            h('div', { className: 'agtm-kpi-v' }, fmtRate(state.rateGen || 0, settings.decimals), h('small', null, 'tok/s')),
            h('div', { className: 'agtm-kpi-l' }, state.rateGenSource === 'ema' ? '生成速率（EMA×在途）' : '生成速率（近 ' + settings.rateWindow + 's）'),
            h('div', { className: 'agtm-kpi-l', title: 'prompt 摄入速率（input 口径窗口均值）——原「聚合速率」口径，单独展示不再混入生成' },
              '摄入 ' + fmtRate(state.rateIn || 0, settings.decimals) + ' tok/s')));
        if (kpi.util !== false) kpiCards.push(
          h('div', { className: 'agtm-kpi', key: 'util' },
            h('div', { className: 'agtm-kpi-v' }, String(utilPct), h('small', null, '%')),
            h('div', { className: 'agtm-kpi-l' }, '利用率（' + busyCores + '/' + totals.slotCap + ' 核）')));
        if (kpi.inflight !== false) kpiCards.push(
          h('div', { className: 'agtm-kpi', key: 'inflight' },
            h('div', { className: 'agtm-kpi-v' }, String(totals.inFlight)),
            h('div', { className: 'agtm-kpi-l' }, '在途请求')));
        if (kpi.queued !== false) kpiCards.push(
          h('div', { className: 'agtm-kpi', key: 'queued' },
            h('div', { className: 'agtm-kpi-v' }, String(totals.queued)),
            h('div', { className: 'agtm-kpi-l' }, '排队等待')));
        if (kpi.sessions !== false) kpiCards.push(
          h('div', { className: 'agtm-kpi', key: 'sessions' },
            h('div', { className: 'agtm-kpi-v' }, String(activeCount)),
            h('div', { className: 'agtm-kpi-l' }, '活跃会话')));
        children.push(h('div', { className: 'agtm-kpis', key: 'kpis' }, kpiCards));
        // ---- 处理器卡（v0.16.0：每核速率取生成口径优先） ----
        children.push(renderProcessor(state, totals, sys, state.rates, settings, state.ratesOut));
        // ---- 利用率图（v0.14.0：高度/网格/双线显隐/强调色可设） ----
        children.push(h('div', { className: 'agtm-card2', key: 'chart' },
          h('div', { className: 'agtm-cardhead' },
            h('span', { className: 'agtm-cardtitle' }, '利用率'),
            h('span', { className: 'agtm-cardsub' }, '绿 = 核心占用率 · 黄 = tok/s')),
          h('div', { style: { height: settings.chartHeight + 'px' } },
            h(UtilChart, {
              series: historyRef.current.series(settings.chartWindow),
              winSec: settings.chartWindow,
              opts: { grid: settings.chartGrid, util: settings.chartUtil, tok: settings.chartTok, accent: settings.accent || null },
            }))));
        // ---- 队列卡（v0.14.0：显隐可设；v0.16.0：区间峰值 + 在途+等待合计 + 点击复位） ----
        if (settings.showQueues !== false) {
          children.push(renderQueues(totals.queues, {
            inFlight: totals.inFlight,
            waitPeak: queuePeakRef.current.wait,
            pressurePeak: queuePeakRef.current.pressure,
            onReset: resetQueuePeaks,
          }));
        }
        // ---- prefix/route 折叠区（非会话档，不占状态过滤；展开态持久化） ----
        if (split.identities.length > 0) {
          children.push(h('button', {
            className: 'agtm-sechead',
            onClick: function () {
              var nv = !state.identOpen;
              setState(function (p) { return Object.assign({}, p, { identOpen: nv }); });
              setSetting({ identOpen: nv });
            }
          }, state.identOpen ? '▾' : '▸', '网关身份档（前缀/路由）', h('span', { className: 'agtm-fcount' }, String(split.identities.length))));
          if (state.identOpen) children.push(renderIdentityTable(split.identities, state.rates, settings, state.ratesOut));
        }
      } else if (tab === 'sessions') {
        // ---- 状态过滤 chips（活跃四态；已归档会话不显示） ----
        children.push(h('div', { className: 'agtm-filter' },
          h('button', {
            className: 'agtm-fchip' + (state.filter === null ? ' agtm-fchip-active' : ''),
            title: '只看活跃会话（运行中/就绪/挂起/阻塞）',
            onClick: function () { setState(function (p) { return Object.assign({}, p, { filter: null }); }); }
          }, '活跃 ', h('span', { className: 'agtm-fcount' }, String(activeCount))),
          STATE_ORDER.map(function (s) {
            var m = STATE_META[s];
            var n = counts[s] || 0;
            return h('button', {
              key: s,
              className: 'agtm-fchip' + (state.filter === s ? ' agtm-fchip-active' : ''),
              title: '只看「' + m.label + '」态会话（再点一次回到全部活跃）',
              onClick: function () { setState(function (p) { return Object.assign({}, p, { filter: p.filter === s ? null : s }); }); }
            }, m.label, ' ', h('span', { className: 'agtm-fcount' }, String(n)));
          })));
        var visible = sortRows(filterRows(split.sessions, state.filter));
        if (visible.length === 0) {
          children.push(h('div', { className: 'agtm-empty' },
            state.filter === null
              ? '当前没有活跃会话——运行中/就绪/挂起/阻塞的会话会出现在这里（已归档会话不显示）'
              : '没有「' + (STATE_META[state.filter] || {}).label + '」态的会话'));
        } else {
          children.push(h('div', { className: 'agtm-cards' },
            visible.map(function (r) { return renderCard(r, act, state.rates, settings, state.ratesOut); })));
        }
      } else {
        // ---- 设置页 ----
        children.push.apply(children, renderSettings(state, sys, setSetting, act));
      }
      // v0.14.0：面板根节点注入强调色 CSS 变量 + 整体缩放（设置页可调）。
      var rootStyle = {};
      if (settings.accent) {
        rootStyle['--agtm-accent'] = settings.accent;
        var soft = hexToRgba(settings.accent, 0.7);
        var faint = hexToRgba(settings.accent, 0.13);
        if (soft !== null) { rootStyle['--agtm-accent-soft'] = soft; rootStyle['--agtm-accent-soft2'] = hexToRgba(settings.accent, 0.72); rootStyle['--agtm-accent-soft3'] = hexToRgba(settings.accent, 0.35); }
        if (faint !== null) rootStyle['--agtm-accent-faint'] = faint;
        rootStyle['--agtm-accent-hi'] = settings.accent;
      }
      if (settings.zoom !== 100) rootStyle.zoom = String(settings.zoom / 100);
      return h('div', { className: 'agtm-panel', 'data-plugin': 'dsh-plugin-agentos', style: rootStyle }, children);
    }

    /**
     * 会话输入区 chip（v0.12.0）：一键打开侧栏 AgentOS tab。ctx.sidebarRight
     * 由 apply 闭包捕获；服务缺席时点击为无害空操作（guide 入场框是独立入口）。
     */
    function AgentosChip() {
      var openPanel = function () {
        try {
          if (chipOpen !== null) chipOpen();
        } catch (e) { /* 会话面未挂载等：空操作 */ }
      };
      return h('button', { className: 'agtm-chipbtn', title: '打开 AgentOS 任务管理器', onClick: openPanel },
        gwDot(null), 'AgentOS');
    }

    /** apply 时注入的 openTab 出口（chip 闭包经 chipOpen 调用）。 */
    var chipOpen = null;

    // ------------------------------------------------------------------
    // 插件入口（防御式：三个挂点各自独立可用——缺 sidebarRightTabs 只少引导页
    // 入口、缺 sidebarRight 只少 chip，正文 slot 永远先挂；宿主形状变更零干扰 §12）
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
      var hasEffect = typeof ctx.effect === 'function';
      var runOrEffect = function (fn, label) {
        if (hasEffect) ctx.effect(fn, label);
        else fn();
      };

      // ① tab 类型定义（guide 入场框 → 引导页卡片；缺 sidebarRightTabs 只少此入口）。
      // 注册器自身 throw（id/kind 撞名、guide 形状随版本漂移）同样会炸 fiber →
      // web boot 门禁拒绝启动（2026-10-25 事故）——future-session 同款防御：逐口
      // try/catch，降级为「无此入口」并 console.error，绝不反噬启动。
      if (ctx.sidebarRightTabs && typeof ctx.sidebarRightTabs.register === 'function') {
        runOrEffect(function () {
          try {
            return ctx.sidebarRightTabs.register(TAB_DEFINITION);
          } catch (e) {
            console.error('[agentos-client] sidebarRightTabs.register failed: ' + ((e && e.message) || e));
            return null;
          }
        }, 'dsh-plugin-agentos: tab type');
      }

      // ② tab 正文（keyed by 类型定义 id —— 文档契约的分发键）
      runOrEffect(function () {
        return ctx.slots.inject(SLOT_KEY, function () {
          try {
            return ctx.slots.register({ name: SLOT_KEY, key: TAB_DEF_ID }, TaskManagerPanel);
          } catch (e) {
            console.error('[agentos-client] task manager panel register failed: ' + ((e && e.message) || e));
            return null;
          }
        });
      }, 'dsh-plugin-agentos: task manager panel');

      // ③ 会话输入区 chip → openTab(kind)（缺 sidebarRight 服务则不挂 chip）
      if (ctx.sidebarRight && typeof ctx.sidebarRight.openTab === 'function') {
        chipOpen = function () { ctx.sidebarRight.openTab(TAB_KIND); };
        runOrEffect(function () {
          return ctx.slots.inject(CHIP_SLOT_KEY, function () {
            try {
              return ctx.slots.register({ name: CHIP_SLOT_KEY, id: CHIP_ID, order: CHIP_ORDER }, AgentosChip);
            } catch (e) {
              console.error('[agentos-client] composer chip register failed: ' + ((e && e.message) || e));
              return null;
            }
          });
        }, 'dsh-plugin-agentos: composer chip');
      }
    }

    exports.apply = apply;
    exports.inject = ['slots', 'sidebarRightTabs', 'sidebarRight'];
    // 供自检/单测复用：纯逻辑与常量（组件本身不导出依赖）。
    exports.__internals = {
      constants: {
        STATUS_PATH: STATUS_PATH,
        TASKS_PATH: TASKS_PATH,
        TASKS_STREAM_PATH: TASKS_STREAM_PATH,
        TASKS_ACTION_PATH: TASKS_ACTION_PATH,
        SLOT_KEY: SLOT_KEY,
        TAB_DEF_ID: TAB_DEF_ID,
        TAB_KIND: TAB_KIND,
        CHIP_SLOT_KEY: CHIP_SLOT_KEY,
        CHIP_ID: CHIP_ID,
        CHIP_ORDER: CHIP_ORDER,
        SETTINGS_KEY: SETTINGS_KEY
      },
      config: config,
      tabDefinition: TAB_DEFINITION,
      moduleChips: MODULE_CHIPS,
      mergeFrame: mergeFrame,
      rowActions: rowActions,
      postAction: postAction,
      fetchSys: fetchSys,
      createStream: createStream,
      joinReds: joinReds,
      sessionState: sessionState,
      stateMeta: STATE_META,
      stateOrder: STATE_ORDER,
      countStates: countStates,
      filterRows: filterRows,
      sortRows: sortRows,
      splitRows: splitRows,
      displayTitle: displayTitle,
      basename: basename,
      shortId: shortId,
      fmtTokens: fmtTokens,
      fmtRate: fmtRate,
      totalsView: totalsView,
      defaultSettings: defaultSettings,
      normalizeSettings: normalizeSettings,
      loadSettings: loadSettings,
      saveSettings: saveSettings,
      createRateEngine: createRateEngine,
      createHistory: createHistory,
      planCores: planCores,
      coreFillPct: coreFillPct,
      pickRate: pickRate,
      effectiveRates: effectiveRates,
      renderQueues: renderQueues,
      queueMeta: QUEUE_META,
      TaskManagerPanel: TaskManagerPanel,
      AgentosChip: AgentosChip
    };
    return module.exports;
  }
});
