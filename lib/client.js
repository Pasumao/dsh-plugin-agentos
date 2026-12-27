// dsh-plugin-agentos 客户端半边（免构建 lazy-CJS bundle）。
// P2-3（dsh 0.2.2-rc.2 client-module-metadata）双兼容结构：
//   - CSS 与 injectCss 提升到注册作用域（IIFE），meta.stylesheets.text 与 factory 共用；
//   - 注册带 meta.stylesheets（新 loader renderer 按声明安装样式）；旧 loader 忽略
//     meta，injectCss 照旧自注入——0.2.1 零行为变化；
//   - injectCss 检测到 renderer 已安装节点（style[data-plugin][data-path]）即让位，
//     避免新 loader 下重复样式。
// factory 形状（require('react') 白名单 / exports.apply/inject/__internals）不变。
(function () {
  // ------------------------------------------------------------------
  // 样式（P2-3 提升到注册作用域）：类名 agtm-*，全部走主题 CSS 变量
  // （语义色沿 agtm-dot 先例硬编码，深色主题下校准）。CSS 文本由
  // meta.stylesheets.text（0.2.2+ 新 loader）与 injectCss（旧 loader 自注入）共用。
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
    // ---- 通道卡：通道矩阵 ----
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
    '.agtm-setfold{appearance:none;cursor:pointer;border:0;background:0 0;color:var(--dsw-alias-label-secondary);font-weight:600;font-size:11px;letter-spacing:.3px;font-family:inherit;padding:0;margin-bottom:6px;display:flex;align-items:center;gap:5px;width:100%;text-align:left}',
    '.agtm-setfold:hover{color:var(--dsw-alias-label-primary)}',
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
    // ---- v0.19.0 上游页 ----
    '.agtm-txin{appearance:none;flex:1 1 auto;min-width:140px;background:var(--dsw-alias-interactive-bg-hover);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:11px;padding:2px 8px}',
    '.agtm-txin:focus{outline:none;border-color:var(--agtm-accent,#3fb96f)}',
    '.agtm-txin-sm{flex:0 0 110px;min-width:0}',
    '.agtm-upsel{appearance:auto;flex:1 1 auto;min-width:160px;background:var(--dsw-alias-interactive-bg-hover);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:11px;padding:2px 6px}',
    '.agtm-arrow{color:var(--dsw-alias-label-tertiary);flex:none}',
    // ---- v0.24.0 任务与记忆页（P4-B）----
    '.agtm-ex-bar{display:flex;align-items:center;gap:6px;padding:4px 2px;flex-wrap:wrap}',
    '.agtm-ex-row{display:flex;align-items:center;gap:6px;padding:3px 4px;border-radius:6px;font-size:11px;cursor:pointer;min-width:0}',
    '.agtm-ex-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
    '.agtm-ex-sel{background:var(--dsw-alias-interactive-bg-active)}',
    '.agtm-ex-badge{flex:none;font-size:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:4px;padding:0 4px;color:var(--dsw-alias-label-secondary)}',
    '.agtm-ex-status{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
    '.agtm-ex-purpose{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}',
    '.agtm-ex-btn{appearance:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:0 0;color:var(--dsw-alias-label-secondary);border-radius:6px;font-size:10px;line-height:16px;padding:0 6px;font-family:inherit;flex:none}',
    '.agtm-ex-btn:hover{color:var(--dsw-alias-label-primary);border-color:var(--agtm-accent,#3fb96f)}',
    '.agtm-ex-note{font-size:11px;color:var(--dsw-alias-label-secondary);padding:2px 4px}',
    '.agtm-ex-crumb{font-size:10px;color:var(--dsw-alias-label-tertiary);padding:2px 4px;word-break:break-all}',
    '.agtm-ex-pre{max-height:240px;overflow:auto;font-size:11px;line-height:1.5;background:var(--dsw-alias-interactive-bg-hover);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:6px 8px;white-space:pre-wrap;word-break:break-all;margin:4px 0}',
    '.agtm-ex-sep{height:1px;background:var(--dsw-alias-border-l2);margin:6px 0}',
    '.agtm-ex-sub{font-size:11px;color:var(--dsw-alias-label-secondary);padding:4px 2px 2px}'
  ].join('');
  function injectCss() {
    if (typeof document === 'undefined') return;
    // P2-3（0.2.2-rc.2 client-module-metadata）：新 loader 的 renderer 按
    // meta.stylesheets 安装样式（style[data-plugin][data-path]，不带 data-plugin-css）
    // ——renderer 节点已在场即不自注入（避免重复样式节点）。旧 loader 忽略 meta、
    // 无 data-path 节点 → 照旧自注入（0.2.1 零行为变化）。
    if (document.querySelector('style[data-plugin="dsh-plugin-agentos"][data-path]') !== null) return;
    var tagId = 'dsh-plugin-agentos/taskmgr.module.css';
    if (document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') !== null) return;
    var tag = document.createElement('style');
    tag.dataset.plugin = 'dsh-plugin-agentos';
    tag.dataset.pluginCss = tagId;
    tag.textContent = CSS;
    document.head.appendChild(tag);
  }
  window.__ModuleLoader__.load({
    id: 'dsh-plugin-agentos',
    // P2-3（dsh 0.2.2-rc.2 升级指南 client-module-metadata）：meta 与 id/factory 同级。
    // 旧 loader 忽略 meta（官方指南明示：新 preset bundle 可在旧版加载、只是不带
    // 样式——本 bundle 的 factory 仍自注入，旧版样式不缺）；新 loader 的 renderer 按
    // stylesheets 声明安装样式（data-plugin + data-path）。text 返回内联 CSS（无
    // url() 引用，不需 context.asset()）；键 = 样式表在包内的逻辑路径（内联 CSS 无
    // 实体文件，沿 taskmgr.module.css 命名）。注册时不求值 metadata（text 为惰性
    // 闭包）；meta 不进 factory 返回的业务 exports（官方迁移条款 1）。
    meta: {
      stylesheets: {
        'lib/taskmgr.module.css': {
          text: function () { return CSS; }
        }
      }
    },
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
      //   概览 —— KPI 行（tok/s 大字 + 利用率 + 在途/排队/活跃会话）+ 通道卡
      //           （通道矩阵：每通道 = 网关并发信号量的一个 slot，忙/闲 + 绑定会话 +
      //           该会话 tok/s 填充位；AIMD 收缩/扩容徽章）+ 利用率滚动图（canvas）
      //           + 三队列卡（high/normal/batch，DRR）+ 身份档折叠区；
      //   会话 —— 活跃会话卡片（四态过滤；**已归档（ghost）会话一律不显示**——
      //           v0.13.0 用户拍板去掉「已结束」开关，历史会话不再出现在任何视图）；
      //   设置 —— 采样/外观（tok/s 窗口、图表历史、动画、通道列数；localStorage
      //           持久化）+ 运行时开关（网关 + 子模块，走 tasks action）+
      //           通道信息（配置并发/AIMD 区间/上游数——只读，改并发需改
      //           profile 配置重启，无热切键）。
      //
      // tok/s 数据链：宿主 v0.13.0 起在 wire 行发 tokensTotal（身份台账 input+output
      // 累计，normalize.ts 归一化）；客户端按 1s 采样差分（createRateEngine，累计值
      // 回退=计数器重置防负贡献），速率/历史全在客户端，宿主不做速率统计。
      // v0.16.0 Bug B 口径修正（2026-10-31 十并发实证 1657 vs 真实生成 167）：input+
      // output 合计差分把 prompt 输入（≈9×）算进速率。现 wire additive 拆出
      // tokensOutputTotal（行级生成累计）+ totals.outputTokensTotal/inputTokensTotal
      // （池级 usage 台账）+ totals.estOutputTokPerSecPerSlot（per-upstream 生成速率
      // EMA——output÷serviceMs，×当前在途=瞬时估计）；headline=EMA×在途（新鲜样本
      // 优先）→ 池级窗口均值兜底；输入单列副线；空闲两路都归零。
      // v0.16.0 Bug A：队列卡峰值（totals.queuesPeak/pressurePeak——宿主秒桶区间
      // 最大值，消 1Hz 点采样混叠）+ 卡头「在途 X ＋ 等待 Y（峰值 Z）」+ 点击复位。
      // ------------------------------------------------------------------
      var React = require('react');

      var STATUS_PATH = '/agentos/status';
      var TASKS_PATH = '/agentos/tasks';
      var TASKS_STREAM_PATH = '/agentos/tasks/stream';
      var TASKS_ACTION_PATH = '/agentos/tasks/action';
      // P4-B 任务与记忆页：execmem 三路由（token 口径与 taskmgr 同——config.token
      // 注入或 fetchSys 自举；此处只被动消费）。
      var EXECPMEM_TREE_PATH = '/agentos/execmem/tree';
      var EXECPMEM_TRANSCRIPT_PATH = '/agentos/execmem/transcript';
      var EXECPMEM_ACTION_PATH = '/agentos/execmem/action';
      var EM_POLL_MS = 2500; // 在途轮询间隔（future-session 1.2s 先例放宽——树快照轻读）
      var SLOT_KEY = 'sidebar.right.pane.tab';
      var TAB_DEF_ID = 'dsh-plugin-agentos'; // tab 正文按「类型定义 id」分发（文档契约）
      var TAB_KIND = 'agentos';              // openTab 点名的 kind
      var CHIP_SLOT_KEY = 'conversation.input.left';
      var CHIP_ID = 'agentos-toggle';
      var CHIP_ORDER = 42;
      // v0.17.0 换钥 v2：设置精简批（kpi/showQueues 键面废弃 + 折叠组新键）。
      // 换钥 = 一次性回缺省，不做键内迁移——v0.14.2 的 10→60 迁移有「显式设 10
      // 存不住」的注释失实问题，随换钥整体退役。
      var SETTINGS_KEY = 'dsh-plugin-agentos.settings.v2';

      /** 运行时配置（apply(ctx, opts) 注入；token 为空 = 路由未启用鉴权）。 */
      var config = { token: '' };
      // AG-15：启动即采纳本地已存 token（配置注入优先——adoptToken 非空不覆盖）。
      var storedToken = loadStoredToken();
      if (storedToken !== '') adoptToken(storedToken);

      // v0.20.1 C-1 token 自举：生成态部署的 taskmgr 路由启用 Bearer 后，面板在
      // 配置注入缺席（config.token=''）时经 /agentos/status 的
      // subsystems.taskmgr.token（生成态回灌才披露）自举（同源轮询），自举成功
      // 即重建 SSE（EventSource 重连复用旧 URL，须换带 token 的新连接）。
      // tokenWaiters = createStream 注册的重建回调。
      var tokenWaiters = [];
      /** 采纳自举 token（仅首次变化返回 true；配置注入优先——非空不覆盖）。 */
      function adoptToken(t) {
        if (typeof t !== 'string' || t === '' || config.token !== '') return false;
        config.token = t;
        return true;
      }
      function notifyTokenAdopted() {
        for (var i = 0; i < tokenWaiters.length; i++) {
          try { tokenWaiters[i](); } catch (e) { /* 重建失败交原生重连兜底 */ }
        }
      }
      /** 注册「token 自举完成」回调（createStream 重建 SSE 用）；返回反注册。 */
      function onTokenAdopted(fn) {
        tokenWaiters.push(fn);
        return function () {
          var i = tokenWaiters.indexOf(fn);
          if (i >= 0) tokenWaiters.splice(i, 1);
        };
      }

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
            title: function () { return 'AgentOS 面板'; },
            description: function () { return '并发通道、tok/s 与调度队列一览；网关与子模块开关'; },
          },
        ],
      };

      // MODULE_CHIPS 子模块 chip 清单随 v0.17.0 设置精简撤下（宿主 src/modules.ts 为事实源）。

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
            // P3-22：按条目结构匹配（e.key === k），不按第一个 '|' 切复合键——
            // key 本身含 '|' 时首管切分取错前缀，红灯清除静默落空（暗雷收口）。
            if (redsMap[id].key === k) delete redsMap[id];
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
       * 仅 session 档渲染 中断/暂停受理；children>0 加「结束子会话」（不依赖
       * 网关身份，始终可用）；prefix/route 档返回空 = 隐藏而非点了报错。
       */
      function rowActions(row) {
        if (!row || row.identityClass !== 'session') return [];
        var acts = [
          { action: 'interrupt', label: '中断' },
          { action: 'pause-admission', label: '暂停受理' }
        ];
        if (row.children > 0) acts.push({ action: 'kill-subagent', label: '结束子会话' });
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
          .then(function (data) {
            // v0.20.1 C-1：生成态 taskmgr Bearer 自举——status 披露回灌 token 时采纳
            // 并通知 SSE 重建（下一拍动作口/流连接即带鉴权；≤1 个轮询周期收敛）。
            // 键面 = subsystems.taskmgr.token（宿主 src/index.ts 的 status 载荷；
            // 生成态回灌才带 token 字段）。此前误读 taskmgrAuth.token——宿主不发
            // 该键，生成态面板永远自举不到（0.20.1 总校验 P0-1）。
            var sub = data && data.subsystems;
            var tk = sub && sub.taskmgr && sub.taskmgr.token;
            if (typeof tk === 'string' && tk !== '' && adoptToken(tk)) {
              notifyTokenAdopted();
            }
            return data;
          })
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
        var es = null;
        var closed = false;
        var reopenTimer = null;
        var backoffMs = 1000;
        // v0.20.1 C-1：token 自举晚于本连接时（生成态部署首轮询前），EventSource
        // 原生重连复用旧 URL 会 401 循环——采纳通知到达即换带 token 的新连接。
        // P3-9：rebuild 先清退避定时器再开新连接——token 自举落在退避窗内时，挂起
        // 的 reopenTimer 到点会再 open() 一条 EventSource（双连接双帧，close 只关
        // 最新一条，旧连接泄漏到服务端订阅面）。清掉后由本函数的 open() 单路重建。
        var rebuild = function () {
          if (closed || !config.token) return;
          if (reopenTimer !== null) { clearTimeout(reopenTimer); reopenTimer = null; }
          try { es.close(); } catch (e) { /* 已关则忽略 */ }
          open();
        };
        var offToken = onTokenAdopted(rebuild);
        function open() {
          var url = TASKS_STREAM_PATH;
          if (config.token) url += '?token=' + encodeURIComponent(config.token);
          es = new ES(url);
          es.onopen = function () {
            backoffMs = 1000; // 连上了：退避归位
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
            // P3-24：关掉原生重连（固定 ~3s——401 死循环时每 3s 一发），改自管
            // 指数退避 1s→2s→…→30s 封顶；连接成功即归位。401（token-pending/
            // 配置态未填 token）与网络抖动同一退避通道，服务器不再被匀速打点。
            if (handlers.onStatus) handlers.onStatus(false, 'reconnecting');
            try { es.close(); } catch (e) { /* 已关则忽略 */ }
            es = null;
            if (reopenTimer === null && !closed) {
              reopenTimer = setTimeout(function () {
                reopenTimer = null;
                if (!closed) open();
              }, backoffMs);
              backoffMs = Math.min(backoffMs * 2, 30000);
            }
          };
        }
        open();
        return {
          close: function () {
            closed = true;
            offToken();
            if (reopenTimer !== null) { clearTimeout(reopenTimer); reopenTimer = null; }
            try { es.close(); } catch (e) { /* 已关则忽略 */ }
          }
        };
      }

      // ------------------------------------------------------------------
      // 设置（localStorage 持久化；纯函数 + 防御式读写——沙箱/隐私模式抛错吞掉）。
      // v0.14.0：选项全面「可输入化」——原先的档位枚举（rateWindow/chartWindow/
      // coreColumns）改为自由数字（clamp 收敛），并新增采样/外观/图表/KPI 显隐/
      // 运行时调参展示等自定义面（详见 defaultSettings 键注释）。
      // ------------------------------------------------------------------
      /** 设置缺省值（v0.14.0 扩充面）。 */
      function defaultSettings() {
        return {
          tab: 'overview',
          // ---- UI 可调（v0.17.0 精简：设置页只留这两组 + 网关开关/通道信息）----
          rateWindow: 60,     // tok/s 统计窗口（秒，1–600；「高级·调度」折叠组）
          zoom: 100,          // 面板整体缩放（%，80–150；「外观」折叠组）
          accent: '',         // 强调色（''=主题默认；「外观」折叠组）
          advOpen: false,     // 「高级·调度」折叠组展开态（持久化）
          lookOpen: false,    // 「外观」折叠组展开态（持久化）
          // ---- 内部常量（v0.17.0 起不再暴露 UI；字段保留供运行时消费）----
          chartWindow: 120,   // 利用率图历史窗（秒，30–3600）
          sampleMs: 1000,     // 采样间隔（毫秒，250–5000）
          pollSec: 10,        // 控制面（/agentos/status）轮询间隔（秒，5–120）
          animations: true,   // 过渡动画
          coreColumns: 0,     // 通道矩阵列数（0=自动）
          decimals: 1,        // tok/s 小数位（0–2）
          chartHeight: 110,   // 利用率图高度（px，60–300）
          chartUtil: true,    // 图表：利用率面积/线
          chartTok: true,     // 图表：tok/s 折线
          chartGrid: true,    // 图表：25% 网格
          coreFill: 'rate',   // 通道填充：'rate'=按 tok/s 相对峰值（信息量更大的口径恒选）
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
        out.tab = ['overview', 'sessions', 'execmem', 'upstream', 'settings'].indexOf(partial.tab) >= 0 ? partial.tab : d.tab;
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
        out.advOpen = typeof partial.advOpen === 'boolean' ? partial.advOpen : d.advOpen;
        out.lookOpen = typeof partial.lookOpen === 'boolean' ? partial.lookOpen : d.lookOpen;
        out.coreFill = partial.coreFill === 'busy' ? 'busy' : 'rate';
        out.identOpen = typeof partial.identOpen === 'boolean' ? partial.identOpen : d.identOpen;
        return out;
      }
      /** 读设置（损坏/缺失 → 缺省；异常静默——隐私模式无 localStorage）。
       *  v0.17.0 换钥 settings.v2：键内迁移整体退役（v0.14.2 的 10→60 迁移与
       *  「显式设回 10 不再迁移」的注释承诺矛盾——无条件迁移使 10 永远存不住；
       *  换钥一次性回缺省，诚实且简单）。 */
      function loadSettings(storage) {
        try {
          var store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
          if (!store) return defaultSettings();
          var raw = store.getItem(SETTINGS_KEY);
          var parsed = JSON.parse(raw);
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
      // AG-15：配置态 adminToken 部署的管理 token 手动口。配置态 token 不经
      // status 披露（部署私密——宿主口径），面板两条既有来源（opts.token 注入
      // 无供给机制 / status 自举只覆盖生成态）都接不到 ⇒ SSE 401 死循环「连接
      // 中…」无指引。补第三条：用户在设置页手动粘贴 token，localStorage 持久
      // （同源浏览器本地，与 dsh 认证 cookie 同级安全边界）；采纳后重建 SSE。
      // ------------------------------------------------------------------
      var ADMIN_TOKEN_KEY = 'agentos.adminToken';
      function loadStoredToken(storage) {
        try {
          var store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
          if (!store) return '';
          var v = store.getItem(ADMIN_TOKEN_KEY);
          return typeof v === 'string' ? v.trim() : '';
        } catch (e) { return ''; }
      }
      function saveStoredToken(token, storage) {
        try {
          var store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
          if (!store) return false;
          if (token === '') store.removeItem(ADMIN_TOKEN_KEY);
          else store.setItem(ADMIN_TOKEN_KEY, token);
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
       * 通道规划（纯函数）：把「占 slot 的会话」按稳定序铺到通道位上。
       * cores = 通道数（totals.slotCap，AIMD 现值）；busy = 真实占 slot 数
       * （totals.slotUsed——console job 计入行 inFlight 但不占 LLM slot，故用
       * slotUsed 而非行 inFlight 合计）。候选行 = session 档 inFlight>0，态权重
       * 降序 + key 决胜（与卡片排序同词汇）；每行最多铺 inFlight 个通道，铺满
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
        blocked: { label: '阻塞态', cls: 'agtm-st-blocked', weight: 5 },
        running: { label: '运行态', cls: 'agtm-st-running', weight: 4 },
        ready: { label: '就绪态', cls: 'agtm-st-ready', weight: 3 },
        suspended: { label: '挂起态', cls: 'agtm-st-suspended', weight: 2 },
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
       *  inputTokensTotal（生成/输入累计拆分）、estOutputTokPerSecPerSlot+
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
      // 通道卡：通道矩阵（Windows 任务管理器隐喻——忙/闲 + 绑定会话 + tok/s 填充）
      // ------------------------------------------------------------------
      /**
       * 通道填充高度：该通道绑定会话的 tok/s ÷ 全局面内峰值（有速率数据时），无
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
       * 合计把 prompt 输入算进速率（≈9× 于生成，2026-10-31 实测 1657 vs 167），
       * 有生成拆分时一律用生成口径。
       */
      function pickRate(key, ratesOut, rates) {
        var o = ratesOut ? ratesOut[key] : null;
        if (typeof o === 'number' && o > 0) return o;
        var c = rates ? rates[key] : null;
        return typeof c === 'number' && c > 0 ? c : 0;
      }
      /** 生效速率表（生成口径优先合并；通道矩阵峰值归一分母同源）。 */
      function effectiveRates(ratesOut, rates) {
        var out = {};
        Object.keys(rates || {}).forEach(function (k) { out[k] = pickRate(k, ratesOut, rates); });
        Object.keys(ratesOut || {}).forEach(function (k) {
          if (!(k in out)) out[k] = ratesOut[k];
        });
        return out;
      }

      /** 单通道方块（v0.14.0：fillMode 'rate'=按 tok/s 相对峰值填充 | 'busy'=忙即满格）。 */
      function renderCore(core, rates, peakRate, off, turboFrom, animations, fillMode, decimals) {
        var holder = core.holder;
        var busy = holder !== null;
        var rate = busy && rates && rates[holder.key] ? rates[holder.key] : 0;
        var fill = fillMode === 'busy' ? (busy ? 100 : 0) : coreFillPct(holder, rate, peakRate);
        var cls = 'agtm-core' + (busy ? ' agtm-core-busy' : '') + (off ? ' agtm-core-off' : '') +
          (turboFrom !== null && core.i >= turboFrom ? ' agtm-core-turbo' : '');
        var est = busy && holder !== null && holder.tokensEst === true;
        var tip = '通道 ' + (core.i + 1) + (busy
          ? ' · ' + displayTitle(holder) + (rate > 0 ? ' · ' + (est ? '≈' : '') + fmtRate(rate, decimals) + ' tok/s' + (holder.tokensShared === true ? '（共享均摊）' : '') : '')
          : ' · 空闲');
        var fillStyle = { height: (off ? 0 : fill) + '%' };
        if (!animations) fillStyle.transition = 'none';
        var children = [
          h('span', { className: 'agtm-coreidx' }, String(core.i + 1)),
          h('i', { className: 'agtm-corefill', style: fillStyle }),
        ];
        if (busy && rate > 0) children.push(h('span', { className: 'agtm-coretok' }, (est ? '≈' : '') + fmtRate(rate, decimals)));
        return h('div', { key: core.i, className: cls, title: tip }, children);
      }

      /** 通道卡：通道矩阵 + AIMD 徽章 + 图例（v0.16.0：速率取生成口径优先）。 */
      function renderProcessor(state, totals, sys, rates, settings, ratesOut) {
        var gwEnabled = sys ? (typeof sys.gatewayEnabled === 'boolean' ? sys.gatewayEnabled : null) : null;
        var gcfg = sys && sys.gatewayConfig && typeof sys.gatewayConfig === 'object' ? sys.gatewayConfig : null;
        var configured = gcfg && typeof gcfg.concurrency === 'number' ? gcfg.concurrency : null;
        var cap = totals.slotCap;
        var used = totals.slotUsed;
        var off = cap === 0 || gwEnabled === false;
        // 通道数 = AIMD 现值；网关未跑（cap=0）→ 摆配置并发个「断电通道」示意
        var coreCount = cap > 0 ? cap : (configured || 0);
        var turboFrom = cap > 0 && configured !== null && cap > configured ? configured : null;
        var joined = joinReds(state.rows, state.reds);
        var cores = planCores(joined, coreCount, used);
        var effRates = effectiveRates(ratesOut, rates); // 生成口径优先（峰值归一分母同源）
        var peakRate = 0;
        Object.keys(effRates).forEach(function (k) { if (effRates[k] > peakRate) peakRate = effRates[k]; });
        var utilPct = cap > 0 ? Math.min(100, (used / cap) * 100) : 0;
        // AIMD 徽章：cap 对配置并发的偏移 = 自动收缩/扩容信号
        var aimd = null;
        if (cap > 0 && configured !== null && cap !== configured) {
          aimd = cap < configured
            ? { cls: 'agtm-badge-aimd', text: '自动收缩 ' + cap + '/' + configured }
            : { cls: 'agtm-badge-aimd', text: '自动扩容 ' + cap + '/' + configured };
        }
        var badge = off
          ? h('span', { className: 'agtm-badge agtm-badge-off' }, gwEnabled === false ? '网关已关闭' : '网关未运行')
          : aimd !== null
            ? h('span', { className: 'agtm-badge ' + aimd.cls }, aimd.text)
            : h('span', { className: 'agtm-badge agtm-badge-ok' }, '并发 ' + cap + '（满载）');
        var cols = settings.coreColumns > 0 ? settings.coreColumns : Math.min(8, Math.max(4, Math.ceil(Math.sqrt(Math.max(coreCount, 4)) * 1.4)));
        var fillStyle = { '--agtm-cols': String(cols) };
        return h('div', { className: 'agtm-card2' },
          h('div', { className: 'agtm-cardhead' },
            h('span', { className: 'agtm-cardtitle' }, '通道'),
            h('span', { className: 'agtm-cardsub' },
              cap > 0 ? '通道数 ' + used + '/' + cap + ' · ' + Math.round(utilPct) + '%' : '—')),
          coreCount > 0
            ? h('div', { className: 'agtm-cores', style: fillStyle },
              cores.map(function (c) {
                return renderCore(c, effRates, peakRate, off, turboFrom, settings.animations, settings.coreFill, settings.decimals);
              }))
            : h('div', { className: 'agtm-empty' }, '网关未运行——无通道可显示'),
          h('div', { className: 'agtm-legend' },
            h('span', null, h('span', { className: 'agtm-swatch' }), '空闲'),
            h('span', null, h('span', { className: 'agtm-swatch agtm-swatch-busy' }), '忙'),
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
        return h('div', { className: 'agtm-card2' },
          h('div', {
            className: 'agtm-cardhead', title: '点击复位峰值',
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
          h('div', { className: 'agtm-qrow', style: { opacity: waitPeak + pressurePeak > 0 ? 1 : 0.55 } },
            h('span', { className: 'agtm-qname' }, '峰值'),
            h('span', { className: 'agtm-qpeak' },
              '等待 ' + waitPeak + ' · 含在途 ' + pressurePeak),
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
          isSub ? h('span', { className: 'agtm-submark', title: '子会话（父 ' + row.parentSessionId + '）' }, '↳') : null,
          h('span', { className: 'agtm-title' }, title),
          red ? h('span', { className: 'agtm-red', title: red.detail || red.reason },
            red.reason === 'backpressure' ? '限流' : '排队超时') : null);
        var line2Parts = [];
        if (wsBase !== null) {
          line2Parts.push(h('span', { className: 'agtm-ws', title: row.workspace }, '📁', wsBase));
        }
        if (showId) line2Parts.push(h('span', { className: 'agtm-id' }, sid));
        if ((row.children || 0) > 0) {
          line2Parts.push(h('span', { className: 'agtm-kids', title: '子会话 ' + row.children + ' 个' }, ' 子会话 ×' + row.children));
        }
        var line2 = line2Parts.length > 0 ? h('div', { className: 'agtm-line2' }, line2Parts) : null;
        var line3 = h('div', { className: 'agtm-line3' },
          h('span', { className: 'agtm-metric' }, '在途 ' + String(row.inFlight || 0)),
          h('span', { className: 'agtm-metric' }, '排队 ' + String(row.queued || 0)),
          bar(row.slot && row.slot.cap > 0 ? (row.slot.used / row.slot.cap) * 100 : 0),
          h('span', { className: 'agtm-metric agtm-rate' },
            (row.tokensEst && rate > 0 ? '≈' : '') + fmtRate(rate, dec) + ' tok/s' + (row.tokensShared && rate > 0 ? ' 共享' : '')),
          h('span', { className: 'agtm-metric' },
            row.tokensTotal === null || row.tokensTotal === undefined ? '' : (row.tokensEst ? '≈' : '') + fmtTokens(row.tokensTotal) + ' tok'));
        // ghost（已结束）行不渲染动作：agent 已不活，中断/暂停受理只会 agent-not-live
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
            h('th', null, '身份'), h('th', null, '在途'), h('th', null, '排队'),
            h('th', null, 'tok/s'),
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
      // seg() 分段选择器随 v0.17.0 设置精简撤下（coreFill/queueDeadlineMode 两处调用方皆删）。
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
      /** AG-15：管理 token 手动输入行（配置态 adminToken 部署的第三条 token 来源）。
       *  保存 = localStorage 持久 + 采纳（非空不覆盖配置注入）+ 重建 SSE；清除 =
       *  移除存档。组件自带草稿态（renderSettings 按 tab 条件渲染，不能在里面用 hooks）。 */
      function TokenApplyField(props) {
        var stF = React.useState('');
        var f = stF[0], setF = stF[1];
        var stN = React.useState('');
        var note = stN[0], setNote = stN[1];
        var apply = function () {
          var v = f.trim();
          if (v === '') return;
          saveStoredToken(v);
          var adopted = adoptToken(v);
          if (adopted) notifyTokenAdopted(); // 重建 SSE/动作口（带 token 新连接）
          setF('');
          setNote(adopted ? '已采纳并重连' : '已保存（面板已有其他 token 来源，未覆盖）');
        };
        var clear = function () {
          saveStoredToken('');
          setNote('已清除（重启面板或下次自举后生效）');
        };
        return h('div', { className: 'agtm-setrow', key: 'admintoken' },
          h('span', { className: 'agtm-setlabel' }, '管理 token'),
          h('input', {
            type: 'password', className: 'agtm-numin', value: f,
            placeholder: '配置态 adminToken（生成态部署留空即可）',
            title: '仅配置态 adminToken 部署需要：从部署者处取得 token 后粘贴保存；生成本地持久（localStorage，同源浏览器本地）',
            onChange: function (e) { setF(e.target.value); },
          }),
          h('button', { className: 'agtm-chipbtn', onClick: apply, disabled: f.trim() === '' }, '保存'),
          h('button', { className: 'agtm-chipbtn', onClick: clear }, '清除'),
          note !== '' ? h('span', { className: 'agtm-setnote' }, note) : null);
      }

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
          h('button', { className: 'agtm-applybtn', disabled: !dirty, title: props.title, onClick: apply }, '应用'));
      }
      /** 调参行现值徽注（值缺失显示 —；大数值走人读格式）。 */
      function curNote(prefix, v, fmt) {
        var body = v === null || v === undefined ? '—' : (fmt === 'tokens' ? fmtTokens(v) + ' tok' : String(v));
        return h('span', { className: 'agtm-curval' }, prefix + ' ' + body);
      }

      /**
       * 设置页（v0.17.0 精简：32 控件 → 常驻 2 组 + 两个折叠组）。原则 = 观测面板
       * 不是配置中心：能自动的自动（性能/审美旋钮常量化进 defaultSettings，字段
       * 保留供运行时消费），只留真场景。
       * 常驻：运行时开关（调度网关安全阀）+ 通道信息（只读）。
       * 「高级·调度」（默认折叠）：tok/s 窗口 + 宿主热切键（rpm/预留槽/park 水位/
       * 调度热切键）+ 动作回执行。queueDeadlineMode 撤下（配置文件已定 adaptive，
       * 运行时切回无场景）；模块 chip 撤下（agentos-modules.json 与 admin API
       * 承接调试场景，且消除误关跨重启持久的隐患）。
       * 「外观」（默认折叠）：缩放 + 强调色。
       * 本地项走 onSet（localStorage）；调参项走 onAct('admin-set', key, value)
       * （宿主热切，运行时生效不回写配置文件）。
       */
      function renderSettings(state, sys, onSet, onAct) {
        var s = state.settings && typeof state.settings === 'object' ? state.settings : defaultSettings();
        var gwEnabled = sys ? (typeof sys.gatewayEnabled === 'boolean' ? sys.gatewayEnabled : null) : null;
        var gcfg = sys && sys.gatewayConfig && typeof sys.gatewayConfig === 'object' ? sys.gatewayConfig : null;
        var rt = sys && sys.runtime && typeof sys.runtime === 'object' ? sys.runtime : {};
        var rows = [];
        /** 折叠组（v0.17.0）：标题点击经 onSet 持久化展开态；收起时不渲染子行。 */
        var foldGroup = function (key, openKey, open, label, children) {
          var patch = {};
          patch[openKey] = !open;
          return h('div', { className: 'agtm-setgroup', key: key },
            h('button', {
              key: 'fold', className: 'agtm-setfold',
              title: (open ? '收起' : '展开') + '「' + label + '」组',
              onClick: function () { onSet(patch); },
            }, (open ? '▾ ' : '▸ ') + label),
            open ? children : null);
        };
        // ---- 运行时开关（常驻：调度安全阀）----
        rows.push(h('div', { className: 'agtm-setgroup', key: 'runtime' },
          h('div', { className: 'agtm-setgtitle' }, '运行时开关'),
          h('div', { className: 'agtm-setrow' },
            h('span', { className: 'agtm-setlabel' }, '调度网关'),
            toggle(gwEnabled === true, function (v) { onAct(v ? 'gateway-on' : 'gateway-off', 'gateway'); },
              gwEnabled === false ? '开启网关' : '关闭网关'),
            h('span', { className: 'agtm-setnote' },
              gwEnabled === true ? '运行中' : gwEnabled === false ? '已关闭' : '状态未知'))));
        // ---- 连接与鉴权（常驻；AG-15 配置态 token 手动口 + 401 指引） ----
        var taskmgrAuth = sys && sys.subsystems && sys.subsystems.taskmgr && sys.subsystems.taskmgr.auth === true;
        rows.push(h('div', { className: 'agtm-setgroup', key: 'auth' },
          h('div', { className: 'agtm-setgtitle' }, '连接与鉴权'),
          taskmgrAuth && !config.token
            ? h('div', { className: 'agtm-setnote agtm-setnote2', key: 'authhint' },
              '宿主已启用管理鉴权而面板尚未持有 token（配置态 adminToken 不经 status 披露）——下方粘贴保存后自动重连。')
            : null,
          h(TokenApplyField, { key: 'tokenfield' })));
        // ---- 网关信息（只读，常驻）----
        var kv = function (k, v) { return h('div', { className: 'agtm-kv', key: k }, h('span', { className: 'agtm-kv-k' }, k), h('span', { className: 'agtm-kv-v' }, v)); };
        rows.push(h('div', { className: 'agtm-setgroup', key: 'info' },
          h('div', { className: 'agtm-setgtitle' }, '网关信息'),
          gcfg === null
            ? h('div', { className: 'agtm-setnote' }, '网关未挂载')
            : [
              kv('配置并发', (function () {
                var conc = typeof rt.concurrency === 'number' ? rt.concurrency : gcfg.concurrency;
                var range = typeof rt.aimdMin === 'number' && typeof rt.aimdMax === 'number'
                  ? rt.aimdMin + '–' + rt.aimdMax
                  : (gcfg.minConcurrency + '–' + gcfg.maxConcurrency);
                return conc + '（并发区间 ' + range + '）';
              })()),
              kv('上游', String(gcfg.upstreams) + ' 个'),
              kv('网关端口', String(gcfg.port)),
              kv('插件版本', String(sys && sys.version ? sys.version : '—')),
            ]));
        // ---- 高级·调度（默认折叠：宿主热切键）----
        rows.push(foldGroup('adv', 'advOpen', s.advOpen, '高级 · 调度', [
          h('div', { className: 'agtm-setnote agtm-setnote2', key: 'hint' },
            '热切即生效，重启回配置文件值。'),
          h('div', { className: 'agtm-setrow', key: 'conc' },
            h('span', { className: 'agtm-setlabel' }, '并发数'),
            h(NumApplyField, { key: 'tune-conc', value: typeof rt.concurrency === 'number' ? rt.concurrency : (gcfg !== null && typeof gcfg.concurrency === 'number' ? gcfg.concurrency : null), min: 1, max: 1000, step: 1, title: '网关直连通道（HTTP upstream）的每上游缺省并发；混合通道各上游的并发在上游页各自卡内设置', onApply: function (n) { onAct('admin-set', 'concurrency', n); } }),
            curNote('现值', typeof rt.concurrency === 'number' ? rt.concurrency : null)),
          h('div', { className: 'agtm-setrow', key: 'rw' },
            h('span', { className: 'agtm-setlabel' }, '速率窗口'),
            NumInput({ value: s.rateWindow, min: 1, max: 600, step: 1, title: '1–600 秒', onSet: function (v) { onSet({ rateWindow: v }); } }),
            h('span', { className: 'agtm-unit' }, '秒')),
          h('div', { className: 'agtm-setrow', key: 'rpm' },
            h('span', { className: 'agtm-setlabel' }, '请求速率上限'),
            h(NumApplyField, { key: 'tune-rpm', value: typeof rt.rpm === 'number' ? rt.rpm : null, min: 1, max: 1000000, step: 50, unit: '次/分', onApply: function (n) { onAct('admin-set', 'rpm', n); } }),
            curNote('现值', typeof rt.rpm === 'number' ? rt.rpm : null)),
          h('div', { className: 'agtm-setrow', key: 'reserve' },
            h('span', { className: 'agtm-setlabel' }, '高优先级保留通道'),
            toggle(rt.reserveSlotForHigh === true, function (v) { onAct('admin-set', 'reserveSlotForHigh', v); }),
            h('span', { className: 'agtm-setnote' }, '现值 ' + (rt.reserveSlotForHigh === true ? '开' : '关'))),
          h('div', { className: 'agtm-setrow', key: 'qfull' },
            h('span', { className: 'agtm-setlabel' }, '429 冷却水位'),
            h(NumApplyField, { key: 'tune-qfull', value: typeof rt.queueFullRatio === 'number' ? rt.queueFullRatio : null, min: 0.05, max: 1, step: 0.05, title: '0.05–1', onApply: function (n) { onAct('admin-set', 'queueFullRatio', n); } }),
            curNote('现值', typeof rt.queueFullRatio === 'number' ? rt.queueFullRatio : null)),
          state.note && typeof state.note === 'object'
            ? h('div', {
              className: 'agtm-setnote agtm-setnote2', key: 'note',
              style: { color: state.note.ok === false ? '#c85050' : undefined },
            }, '最近动作：' + state.note.text)
            : null,
        ]));
        // ---- 外观（默认折叠：缩放 + 强调色）----
        rows.push(foldGroup('look', 'lookOpen', s.lookOpen, '外观', [
          h('div', { className: 'agtm-setrow', key: 'zoom' },
            h('span', { className: 'agtm-setlabel' }, '界面缩放'),
            NumInput({ value: s.zoom, min: 80, max: 150, step: 5, title: '80–150%', onSet: function (v) { onSet({ zoom: v }); } }),
            h('span', { className: 'agtm-unit' }, '%')),
          h('div', { className: 'agtm-setrow', key: 'accent' },
            h('span', { className: 'agtm-setlabel' }, '强调色'),
            h('input', {
              type: 'color', className: 'agtm-colorin', value: s.accent || '#3fb96f',
              title: '点选强调色（状态点/占用率/开关等绿色元素跟随）',
              onChange: function (e) { onSet({ accent: e.target.value }); },
            }),
            h('button', { className: 'agtm-applybtn', title: '清除自定义色，回主题默认', onClick: function () { onSet({ accent: '' }); } }, '跟随主题')),
        ]));
        return rows;
      }

      // ------------------------------------------------------------------
      // 上游页（v0.19.0）：网关 upstream 的查看与热改。
      //   数据源 = /agentos/status → gatewayConfig.upstreamDetails（§14.2 脱敏后
      //   明细，内联 key 不回传）+ gatewayConfig.providers（dsh llm 目录带出；
      //   缺席/旧宿主 = 空表，回退手填）。
      //   保存 = onAct('upstream-set', alias, patch)：宿主先在候选对象上校验再
      //   热切（数据面逐请求现读 upstream 对象，新请求即用新值；在途跑完旧值）+
      //   覆盖文件落盘（重启保持）。baseConcurrency 只进覆盖文件（unit 启动构建，
      //   下次重启生效），本页不提供。新增/删除上游不在此页（改配置文件 + 重启）。
      // ------------------------------------------------------------------
      var GLM_REWRITE_PRESETS = [
        { label: '编码计划端点', to: '/api/coding/paas/v4' },
        { label: '标准端点', to: '/api/paas/v4' },
      ];

      /** 文本输入（受控；style 可选覆盖宽度）。 */
      function TxInput(props) {
        return h('input', {
          className: 'agtm-txin' + (props.small === true ? ' agtm-txin-sm' : ''),
          type: 'text',
          value: props.value,
          placeholder: props.placeholder || '',
          style: props.style,
          onChange: function (e) { props.onChange(e.target.value); },
        });
      }

      /** 分段选择（三态语义：再点选中项 = 回「未改」空档）。 */
      function Seg3(props) {
        return h('span', { className: 'agtm-seg' },
          props.options.map(function (o) {
            return h('button', {
              key: o.value,
              className: 'agtm-segbtn' + (props.value === o.value ? ' agtm-segbtn-active' : ''),
              onClick: function () { props.onChange(props.value === o.value ? '' : o.value); }
            }, o.label);
          }));
      }

      /** 单 upstream 卡（本地草稿态；「应用」组装 patch POST upstream-set）。 */
      function UpstreamCard(props) {
        var d = props.detail;
        var providers = Array.isArray(props.providers) ? props.providers : [];
        var st = React.useState(function () {
          return {
            baseUrl: d.baseUrl,
            rewriteFrom: d.rewrite !== null ? d.rewrite.from : '',
            rewriteTo: d.rewrite !== null ? d.rewrite.to : '',
            keyEnv: d.apiKeyEnv || '',
            inlineKey: '',
            classSeg: d.class || '',
            prioSeg: d.defaultPriority || '',
            providerSel: '',
          };
        });
        var f = st[0];
        var setF = st[1];
        // P3-23b：外部刷新回填——draft 只在首次挂载播种，此后 detail 被外部刷新
        //（别的面板/客户端 upstream-set 或 status 轮询回写）时草稿滞留旧值，卡面
        // 恒显「有未应用改动」的幽灵 diff。对齐 MixUpstreamCard 的 lastRef 模式：
        // detail 关键字段变化即整卡回填（与并发卡的受控回显同口径）。
        var detailKey = [d.baseUrl, d.rewrite !== null ? d.rewrite.from + '>' + d.rewrite.to : '', d.apiKeyEnv || '', d.hasInlineKey === true ? '1' : '0', d.class || '', d.defaultPriority || ''].join('|');
        var lastDetailRef = React.useRef(null);
        if (lastDetailRef.current === null) {
          lastDetailRef.current = detailKey;
        } else if (lastDetailRef.current !== detailKey) {
          lastDetailRef.current = detailKey;
          setF({
            baseUrl: d.baseUrl,
            rewriteFrom: d.rewrite !== null ? d.rewrite.from : '',
            rewriteTo: d.rewrite !== null ? d.rewrite.to : '',
            keyEnv: d.apiKeyEnv || '',
            inlineKey: '',
            classSeg: d.class || '',
            prioSeg: d.defaultPriority || '',
            providerSel: '',
          });
        }
        var patch = function (p) { setF(function (prev) { return Object.assign({}, prev, p); }); };
        var isGlm = f.baseUrl.indexOf('bigmodel.cn') >= 0;
        var curFrom = d.rewrite !== null ? d.rewrite.from : '';
        var curTo = d.rewrite !== null ? d.rewrite.to : '';
        // 脏字段组装（只发变化键；inlineKey 仅在输入非空时发——宿主不回显内联 key）
        var changes = {};
        if (f.baseUrl !== d.baseUrl && f.baseUrl !== '') changes.baseUrl = f.baseUrl;
        if (f.rewriteFrom !== curFrom || f.rewriteTo !== curTo) {
          if (f.rewriteFrom === '' && f.rewriteTo === '') changes.rewrite = null;
          else if (f.rewriteFrom !== '' && f.rewriteTo !== '') changes.rewrite = { from: f.rewriteFrom, to: f.rewriteTo };
        }
        if (f.keyEnv !== (d.apiKeyEnv || '') && f.keyEnv !== '') changes.apiKeyEnv = f.keyEnv;
        if (f.inlineKey !== '') changes.apiKey = f.inlineKey;
        if (f.classSeg !== '' && f.classSeg !== (d.class || '')) changes.class = f.classSeg;
        if (f.prioSeg !== '' && f.prioSeg !== (d.defaultPriority || '')) changes.defaultPriority = f.prioSeg;
        Object.keys(changes).forEach(function (k) { if (changes[k] === undefined) delete changes[k]; });
        var dirty = Object.keys(changes).length > 0;
        var applyProvider = function (id) {
          var p = null;
          for (var i = 0; i < providers.length; i++) {
            if (providers[i] && providers[i].provider === id) { p = providers[i]; break; }
          }
          if (p === null) { patch({ providerSel: id }); return; }
          var next = { providerSel: id };
          // catalog defaultBaseURL 是完整端点（如 https://open.bigmodel.cn/api/coding/paas/v4），
          // 网关只取 baseUrl 的 origin + 路径改写（upstreamPathOf）——预填须拆开：
          // origin 进 baseUrl，非平凡路径进 rewriteTo（平凡 /v1 或空不改写）。
          if (typeof p.defaultBaseURL === 'string' && p.defaultBaseURL !== '') {
            try {
              var u2 = new URL(p.defaultBaseURL);
              next.baseUrl = u2.origin;
              var pth = u2.pathname.replace(/\/+$/, '');
              if (pth !== '' && pth !== '/v1') { next.rewriteFrom = '/v1'; next.rewriteTo = pth; }
            } catch (e2) { next.baseUrl = p.defaultBaseURL; }
          }
          if (Array.isArray(p.keyEnvs) && p.keyEnvs.length > 0) next.keyEnv = p.keyEnvs[0];
          patch(next);
        };
        return h('div', { className: 'agtm-setgroup', key: d.alias },
          h('div', { className: 'agtm-setgtitle' }, '上游 ' + d.alias),
          providers.length > 0
            ? h('div', { className: 'agtm-setrow' },
              h('span', { className: 'agtm-setlabel' }, '从模型配置带出'),
              h('select', {
                className: 'agtm-upsel', value: f.providerSel,
                onChange: function (e) { applyProvider(e.target.value); },
              },
                h('option', { value: '' }, '— 选择 provider 预填 —'),
                providers.map(function (p) {
                  return h('option', { key: p.provider, value: p.provider },
                    (p.displayName || p.provider) + (p.defaultBaseURL ? '（' + p.provider + '）' : ''));
                })))
            : null,
          h('div', { className: 'agtm-setrow' },
            h('span', { className: 'agtm-setlabel' }, '端点 baseUrl'),
            TxInput({ value: f.baseUrl, placeholder: 'https://…', onChange: function (v) { patch({ baseUrl: v }); } })),
          isGlm
            ? h('div', { className: 'agtm-setrow' },
              h('span', { className: 'agtm-setlabel' }, 'GLM 端点预置'),
              GLM_REWRITE_PRESETS.map(function (p) {
                return h('button', {
                  key: p.label, className: 'agtm-chipbtn',
                  title: '/v1 → ' + p.to,
                  onClick: function () { patch({ rewriteFrom: '/v1', rewriteTo: p.to }); }
                }, p.label);
              }))
            : null,
          h('div', { className: 'agtm-setrow' },
            h('span', { className: 'agtm-setlabel' }, '路径改写'),
            TxInput({ small: true, value: f.rewriteFrom, placeholder: '/v1', onChange: function (v) { patch({ rewriteFrom: v }); } }),
            h('span', { className: 'agtm-arrow' }, '→'),
            TxInput({ small: true, value: f.rewriteTo, placeholder: '（无）', onChange: function (v) { patch({ rewriteTo: v }); } })),
          h('div', { className: 'agtm-setrow' },
            h('span', { className: 'agtm-setlabel' }, 'Key 环境变量'),
            TxInput({ value: f.keyEnv, placeholder: 'ZAI_CODING_CN_API_KEY', onChange: function (v) { patch({ keyEnv: v }); } })),
          h('div', { className: 'agtm-setrow' },
            h('span', { className: 'agtm-setlabel' }, '内联 Key'),
            TxInput({ value: f.inlineKey, placeholder: d.hasInlineKey === true ? '已设置（留空不改）' : '留空 = 用环境变量', onChange: function (v) { patch({ inlineKey: v }); } })),
          h('div', { className: 'agtm-setrow' },
            h('span', { className: 'agtm-setlabel' }, '分档'),
            h(Seg3, {
              value: f.classSeg,
              options: [{ value: 'big', label: 'big' }, { value: 'little', label: 'little' }],
              onChange: function (v) { patch({ classSeg: v }); },
            }),
            h('span', { className: 'agtm-setlabel' }, '默认优先级'),
            h(Seg3, {
              value: f.prioSeg,
              options: [{ value: 'high', label: 'high' }, { value: 'normal', label: 'normal' }, { value: 'batch', label: 'batch' }],
              onChange: function (v) { patch({ prioSeg: v }); },
            })),
          h('div', { className: 'agtm-setrow' },
            h('button', {
              className: 'agtm-applybtn', disabled: !dirty,
              title: dirty ? '应用（即生效 + 落盘，重启保持）' : '无改动',
              onClick: function () { if (dirty) props.onAct('upstream-set', d.alias, changes); }
            }, '应用'),
            h('span', { className: 'agtm-setnote' }, dirty ? '有未应用改动' : '与当前一致')));
      }

      // ------------------------------------------------------------------
      // 混合通道区（v0.20.0）：上游 = 用户在 dsh 已配置的模型 provider（qwen/glm/…）。
      //   数据源 = /agentos/status → gatewayConfig.mix（sources=导入源目录现读；
      //   upstreams=混合上游条目 + 运行统计 + 绑定数）。
      //   动作 = onAct('mix-import', '', null) 导入/刷新；onAct('mix-upstream-set',
      //   provider, patch) 启停/并发/autoModel（宿主热改 + 落盘 + 触发选择器刷新）。
      //   会话侧：右下角「AgentOS 混合通道」分组——「智能调度」= 启用上游间自动
      //   选源（绑定优先）；选具体模型 = 本会话绑定该上游。
      // ------------------------------------------------------------------
      /** 单混合上游卡（启停即改；并发/autoModel 用草稿态 + 应用）。 */
      function MixUpstreamCard(props) {
        var u = props.entry;
        var s = React.useState(function () { return { conc: String(u.concurrency), auto: u.autoModel || '' }; });
        var f = s[0];
        var setF = s[1];
        // 外部值刷新（sys 轮询回写）时同步草稿（受控回显）
        var lastRef = React.useRef(u.concurrency);
        if (lastRef.current !== u.concurrency) {
          lastRef.current = u.concurrency;
          if (f.conc !== String(u.concurrency)) setF(function (p) { return Object.assign({}, p, { conc: String(u.concurrency) }); });
        }
        var concNum = parseInt(f.conc, 10);
        var concDirty = Number.isInteger(concNum) && concNum >= 1 && concNum !== u.concurrency;
        var autoDirty = f.auto !== (u.autoModel || '');
        var stats = u.stats || { busy: 0, requests: 0, ok: 0, errors: 0, inputTokens: 0, outputTokens: 0, lastUsedAt: 0 };
        var modelNames = (u.models || []).map(function (m) { return m.name; });
        var modelText = modelNames.length === 0 ? '（无模型——重新导入）'
          : modelNames.length <= 4 ? modelNames.join('、')
          : modelNames.slice(0, 4).join('、') + ' 等 ' + modelNames.length + ' 个';
        return h('div', { className: 'agtm-setgroup', key: u.provider },
          h('div', { className: 'agtm-setgtitle' },
            h('span', { className: 'agtm-dot' + (u.enabled === true ? ' agtm-dot-on' : ' agtm-dot-off') }),
            ' ' + (u.displayName || u.provider) + ' ',
            h('span', { className: 'agtm-fcount' }, u.provider)),
          h('div', { className: 'agtm-setrow' },
            h('span', { className: 'agtm-setlabel' }, '启用'),
            h('button', {
              className: 'agtm-segbtn' + (u.enabled === true ? ' agtm-segbtn-active' : ''),
              onClick: function () { props.onAct('mix-upstream-set', u.provider, { enabled: !(u.enabled === true) }); }
            }, u.enabled === true ? '已启用（点此停用）' : '已停用（点此启用）'),
            h('span', { className: 'agtm-setlabel' }, '绑定会话'),
            h('span', { className: 'agtm-fcount' }, String(u.bound || 0))),
          h('div', { className: 'agtm-setrow' },
            h('span', { className: 'agtm-setlabel' }, '并发上限'),
            h('input', {
              className: 'agtm-txin agtm-txin-sm', type: 'number', min: 1, max: 64, step: 1,
              value: f.conc,
              title: '该上游同时在途请求数上限（智能调度受此约束；1–64）',
              onChange: function (e) { setF(function (p) { return Object.assign({}, p, { conc: e.target.value }); }); },
            }),
            h('button', {
              className: 'agtm-applybtn', disabled: !concDirty,
              title: concDirty ? '应用并发（即生效 + 落盘）' : '无改动',
              onClick: function () { if (concDirty) props.onAct('mix-upstream-set', u.provider, { concurrency: concNum }); }
            }, '应用'),
            h('span', { className: 'agtm-setlabel' }, '调度模型'),
            h('select', {
              className: 'agtm-upsel', value: f.auto,
              title: '「智能调度」命中该上游时使用的模型（缺省 = 第一个）',
              onChange: function (e) {
                var v = e.target.value;
                setF(function (p) { return Object.assign({}, p, { auto: v }); });
                props.onAct('mix-upstream-set', u.provider, { autoModel: v === '' ? null : v });
              },
            },
              h('option', { value: '' }, '（第一个模型）'),
              (u.models || []).map(function (m) {
                return h('option', { key: m.id, value: m.id }, m.name);
              })),
            autoDirty ? h('span', { className: 'agtm-setnote' }, '…') : null),
          h('div', { className: 'agtm-setrow' },
            h('span', { className: 'agtm-setlabel' }, '模型'),
            h('span', { className: 'agtm-setnote' }, modelText)),
          h('div', { className: 'agtm-setrow' },
            h('span', { className: 'agtm-setlabel' }, '在途/累计'),
            h('span', { className: 'agtm-setnote' },
              stats.busy + ' 在途 · ' + stats.requests + ' 次（成 ' + stats.ok + ' / 败 ' + stats.errors + '）· '
              + 'tok ' + (stats.inputTokens + stats.outputTokens))),
          u.baseUrl ? h('div', { className: 'agtm-setrow' },
            h('span', { className: 'agtm-setlabel' }, '端点'),
            h('span', { className: 'agtm-setnote' }, u.baseUrl)) : null);
      }

      /** 混合通道区（注册态 + 导入按钮 + 上游卡列表）。 */
      function MixSection(props) {
        var mix = props.mix;
        var upstreams = mix !== null && Array.isArray(mix.upstreams) ? mix.upstreams : null;
        if (mix === null || upstreams === null) return null; // 旧宿主（无 mix 段）= 不渲染本区
        var sources = Array.isArray(mix.sources) ? mix.sources : [];
        var srcText = sources.length === 0
          ? 'dsh 侧暂无已激活的模型 provider（先在 dsh 模型页配置 qwen/glm 等）'
          : sources.map(function (p) { return p.displayName + '（' + p.models + ' 模型）'; }).join('、');
        return h('div', null,
          h('div', { className: 'agtm-setnote agtm-setnote2', key: 'mixhint' },
            '混合通道 = 会话右下角「AgentOS 混合通道」分组：选「智能调度」自动在启用上游间调度（绑定会话优先）；选具体模型 = 本会话绑定该上游。上游来自 dsh 已配置的模型，密钥不出 dsh。'),
          h('div', { className: 'agtm-setrow', key: 'mixstate' },
            h('span', { className: 'agtm-dot' + (mix.registered === true ? ' agtm-dot-on' : ' agtm-dot-off') }),
            h('span', { className: 'agtm-setnote' },
              mix.registered === true ? '虚拟 provider 已注册' : '未注册：' + (mix.note || '…')),
            h('button', {
              className: 'agtm-applybtn',
              title: '从 dsh llm 服务现读模型 provider 目录，导入/刷新为混合上游（已保留启用/并发设置）',
              onClick: function () { props.onAct('mix-import', '', null); }
            }, '从 dsh 模型配置导入 / 刷新')),
          h('div', { className: 'agtm-setrow', key: 'mixsrc' },
            h('span', { className: 'agtm-setlabel' }, '可导入'),
            h('span', { className: 'agtm-setnote' }, srcText)),
          upstreams.length === 0
            ? h('div', { className: 'agtm-empty', key: 'mixempty' }, '尚无混合上游——点上方「导入 / 刷新」')
            : upstreams.map(function (u) {
              return h(MixUpstreamCard, { key: u.provider, entry: u, onAct: props.onAct });
            }));
      }

      /** 上游页（v0.20.0）：混合通道区（主）+ 网关直连 upstream（高级，折叠）。 */
      function UpstreamPanel(props) {
        var sys = props.sys;
        var gcfg = sys && sys.gatewayConfig && typeof sys.gatewayConfig === 'object' ? sys.gatewayConfig : null;
        var details = gcfg !== null && Array.isArray(gcfg.upstreamDetails) ? gcfg.upstreamDetails : null;
        if (gcfg === null || details === null) {
          return h('div', { className: 'agtm-empty' }, '网关未挂载——上游信息不可用');
        }
        var adv = React.useState(false);
        var advOpen = adv[0];
        var setAdvOpen = adv[1];
        var kids = [
          h(MixSection, { key: 'mix', mix: gcfg.mix || null, onAct: props.onAct }),
          h('button', {
            className: 'agtm-sechead', key: 'advhead',
            title: 'HTTP 网关直连通道（外部 OpenAI 客户端 / 手动指向网关的 provider 用；与混合通道平行）',
            onClick: function () { setAdvOpen(!advOpen); }
          }, advOpen ? '▾' : '▸', '网关直连 upstream（高级）', h('span', { className: 'agtm-fcount' }, String(details.length))),
        ];
        if (advOpen) {
          kids.push(h('div', { className: 'agtm-setnote agtm-setnote2', key: 'hint' },
            '改动即生效（新请求用新值，重启保持）；新增/删除上游需改配置文件并重启。'));
          details.forEach(function (d) {
            if (d && typeof d.alias === 'string') kids.push(h(UpstreamCard, { key: d.alias, detail: d, providers: gcfg.providers, onAct: props.onAct }));
          });
        }
        return h('div', { className: 'agtm-cards' }, kids);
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
      /** 祖先链（面包屑/嵌套深度）：沿 parentExecutionId 上溯，8 级有界防环。
       *  factory 作用域导出（校对批 N-3：行为可测，与 EM_TERMINAL 同入 __internals）。 */
      function chainOf(execs, executionId) {
        var chain = [];
        var cur = executionId;
        var guard = 0;
        while (typeof cur === 'string' && cur !== '' && guard++ < 8) {
          var found = null;
          for (var i = 0; i < execs.length; i++) {
            if (execs[i].executionId === cur) { found = execs[i]; break; }
          }
          if (found === null) break;
          chain.unshift(found);
          cur = found.parentExecutionId;
        }
        return chain;
      }

      // ------------------------------------------------------------------
      // 任务与记忆面板（P4-B，设计书 §8.1/§8.2）：execmem 任务树 + 记忆节点 +
      // 回想原文 + 取消动作。数据源 = /agentos/execmem/* 三路由（token 口径与
      // taskmgr 面板同构——config.token 注入/自举，此处只被动消费）。面板无会话
      // 身份 ⇒ tree 路由无 root 模式先取全根列表，根选择器缺省最近活动。
      // 在途 2.5s 自轮询、终态停（future-session 先例「在途轮询终态停」；手动
      // 刷新按钮兜底）；组件仅 tab 激活时挂载，卸载清定时器（aliveRef 模式，
      // 同 P3-23a）。「打开完整会话」走 uiFace（apply 注入的 uiWorkspace——
      // dsh-notify 点击跳会话同先例）；服务缺席如实提示原生会话 id。
      // ------------------------------------------------------------------
      /** 终态集合（P4-B 轮询闸：存在非终态记录才轮询）。 */
      var EM_TERMINAL = { succeeded: 1, failed: 1, partial: 1, cancelled: 1, interrupted: 1 };

      function ExecmemPanel() {
        var st = React.useState(function () {
          return {
            roots: [], root: '', tree: null, sel: null,
            transcript: null, // { loading, executionId, ok?, error?, transcriptText? }
            note: null, err: null, loaded: false,
          };
        });
        var state = st[0];
        var setState = st[1];
        var aliveRef = React.useRef(true);
        var stateRef = React.useRef(state);
        stateRef.current = state;
        React.useEffect(function () {
          aliveRef.current = true;
          return function () { aliveRef.current = false; };
        }, []);

        var getJson = function (path) {
          var headers = {};
          if (config.token) headers.Authorization = 'Bearer ' + config.token;
          return fetch(path, { headers: headers })
            .then(function (r) { return r.ok ? r.json() : null; })
            .catch(function () { return null; });
        };
        var setNote = function (text) {
          setState(function (s) { return Object.assign({}, s, { note: text }); });
        };
        var fetchRoots = function () {
          getJson(EXECPMEM_TREE_PATH).then(function (body) {
            if (!aliveRef.current) return;
            if (body === null || body.ok !== true || !Array.isArray(body.roots)) {
              setState(function (s) { return Object.assign({}, s, { err: '任务服务读不到（execmem 未启用或路由不可用）', loaded: true }); });
              return;
            }
            setState(function (s) {
              var roots = body.roots;
              var keep = s.root !== '' && roots.some(function (r) { return r.rootSessionId === s.root; });
              var root = keep ? s.root : (roots.length > 0 ? String(roots[0].rootSessionId) : '');
              return Object.assign({}, s, { roots: roots, root: root, err: null, loaded: true });
            });
          });
        };
        var fetchTree = function (root) {
          if (root === '') {
            setState(function (s) { return Object.assign({}, s, { tree: null, sel: null }); });
            return;
          }
          getJson(EXECPMEM_TREE_PATH + '?root=' + encodeURIComponent(root)).then(function (body) {
            if (!aliveRef.current) return;
            if (body === null || body.ok !== true || !Array.isArray(body.executions)) {
              setState(function (s) { return Object.assign({}, s, { tree: null, err: '该根会话的任务树读取失败' }); });
              return;
            }
            setState(function (s) {
              var sel = s.sel;
              if (sel !== null && !body.executions.some(function (v) { return v.executionId === sel; })) sel = null;
              return Object.assign({}, s, { tree: body, sel: sel, err: null });
            });
          });
        };
        // 挂载先取全根列表；根选择变化自动跟取任务树（'' 空转，缺省选定后 effect 再触发）
        React.useEffect(function () {
          fetchRoots();
          // 校对批 N-4：v0.20.1 C-1 同款 token 自举——生成态部署回灌完成即重取
          // （自举前首轮 401 不再需要手动刷新；taskmgr 面板同口径）。
          var off = onTokenAdopted(function () { fetchRoots(); fetchTree(stateRef.current.root); });
          return off;
        }, []);
        React.useEffect(function () { fetchTree(state.root); }, [state.root]);
        // 在途轮询：存在非终态记录才转；终态停（手动刷新兜底）
        var inflight = state.tree !== null && state.tree.executions.some(function (v) { return EM_TERMINAL[v.status] !== 1; });
        React.useEffect(function () {
          if (!inflight) return;
          var timer = setInterval(function () {
            if (!aliveRef.current) return;
            fetchRoots();
            fetchTree(stateRef.current.root);
          }, EM_POLL_MS);
          return function () { clearInterval(timer); };
        }, [inflight]);

        var doCancel = function (exec) {
          var headers = { 'Content-Type': 'application/json' };
          if (config.token) headers.Authorization = 'Bearer ' + config.token;
          fetch(EXECPMEM_ACTION_PATH, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({ action: 'cancel', execution_id: exec.executionId, root: state.root }),
          }).then(function (r) {
            return r.json().catch(function () { return null; });
          }).then(function (body) {
            if (!aliveRef.current) return;
            if (body !== null && body.ok === true) {
              var tail = body.alreadySettled === true ? '（已终态，未重复取消）' : '';
              if (typeof body.cascadedChildren === 'number' && body.cascadedChildren > 0) {
                tail += '（级联 ' + body.cascadedChildren + ' 个在途子任务）';
              }
              setNote('取消信号已发出' + tail);
            } else {
              var msg = '未知失败';
              if (body !== null) {
                if (body.error && typeof body.error.message === 'string') msg = body.error.message;
                else if (typeof body.reason === 'string') msg = body.reason;
              }
              setNote('取消失败：' + msg);
            }
            fetchTree(stateRef.current.root);
          }).catch(function () {
            if (aliveRef.current) setNote('取消请求失败（网络或路由不可用）');
          });
        };
        var openSession = function (nativeSessionId) {
          if (typeof nativeSessionId !== 'string' || nativeSessionId === '') return;
          if (uiFace !== null) {
            try { uiFace.openSession(nativeSessionId); return; } catch (e) { /* 落空如实提示 */ }
          }
          setNote('无法自动跳转：工作区服务不可用——原生会话 ' + nativeSessionId);
        };
        var showTranscript = function (exec) {
          setState(function (s) { return Object.assign({}, s, { transcript: { loading: true, executionId: exec.executionId } }); });
          getJson(EXECPMEM_TRANSCRIPT_PATH + '?executionId=' + encodeURIComponent(exec.executionId)).then(function (body) {
            if (!aliveRef.current) return;
            var merged = body === null
              ? { loading: false, executionId: exec.executionId, ok: false, error: { message: '转录请求失败' } }
              : Object.assign({ loading: false }, body);
            setState(function (s) { return Object.assign({}, s, { transcript: merged }); });
          });
        };
        var fmtTime = function (ts) {
          if (typeof ts !== 'number' || !isFinite(ts) || ts <= 0) return '—';
          var d = new Date(ts);
          var p2 = function (n) { return n < 10 ? '0' + n : String(n); };
          return p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
        };

        var kids = [];
        // ---- 工具条：根选择器 + 刷新 ----
        kids.push(h('div', { className: 'agtm-ex-bar', key: 'bar' },
          h('span', { className: 'agtm-setlabel' }, '根会话'),
          state.roots.length > 0
            ? h('select', {
                className: 'agtm-upsel',
                value: state.root,
                title: '任务树按根会话隔离（§3.3.1）；列表按最近活动降序',
                onChange: function (e) {
                  var v = e.target.value;
                  setState(function (s) { return Object.assign({}, s, { root: v, tree: null, sel: null, transcript: null }); });
                },
              }, state.roots.map(function (r) {
                return h('option', { key: r.rootSessionId, value: r.rootSessionId },
                  (shortId(r.rootSessionId) || r.rootSessionId) + ' · 任务 ' + r.executions + ' · 记忆 ' + r.memory);
              }))
            : h('span', { className: 'agtm-setnote' }, state.loaded ? '无记录' : '读取中…'),
          h('button', {
            className: 'agtm-ex-btn',
            title: '立即重取全根列表 + 当前根任务树',
            onClick: function () { fetchRoots(); fetchTree(stateRef.current.root); },
          }, '刷新')));
        if (state.err !== null) kids.push(h('div', { className: 'agtm-ex-note', key: 'err' }, state.err));
        if (state.note !== null) kids.push(h('div', { className: 'agtm-ex-note', key: 'note' }, state.note));
        if (state.loaded && state.roots.length === 0 && state.err === null) {
          kids.push(h('div', { className: 'agtm-empty', key: 'none' },
            '还没有委托任务记录——在会话里调用 agentos_delegate 试试'));
        }
        var execs = state.tree !== null ? state.tree.executions : [];
        var mems = state.tree !== null ? state.tree.memory : [];
        // ---- 选中任务：面包屑 + 动作 + 转录窗 ----
        var selExec = null;
        if (state.sel !== null) {
          for (var si = 0; si < execs.length; si++) { if (execs[si].executionId === state.sel) { selExec = execs[si]; break; } }
        }
        if (selExec !== null) {
          var chain = chainOf(execs, selExec.executionId);
          kids.push(h('div', { className: 'agtm-ex-crumb', key: 'crumb' },
            chain.map(function (v, idx) {
              return h('span', { key: v.executionId },
                (idx > 0 ? ' → ' : ''),
                v.level === 2 ? '[L2] ' : '[L3] ',
                v.purpose || v.executionId);
            })));
          var btns = [];
          if (typeof selExec.nativeSessionId === 'string' && selExec.nativeSessionId !== '') {
            btns.push(h('button', {
              key: 'open', className: 'agtm-ex-btn',
              title: '跳转到该任务实际运行的原生会话（§8.1「打开完整会话」兜底）',
              onClick: function () { openSession(selExec.nativeSessionId); },
            }, '打开完整会话'));
          }
          if (selExec.memoryId !== null && selExec.memoryId !== undefined) {
            btns.push(h('button', {
              key: 'tr', className: 'agtm-ex-btn',
              title: '读结论锚点附近的有界原文窗口（与 memory_read transcript 档同口径）',
              onClick: function () { showTranscript(selExec); },
            }, '查看转录'));
          }
          if (EM_TERMINAL[selExec.status] !== 1) {
            btns.push(h('button', {
              key: 'cancel', className: 'agtm-ex-btn',
              title: '取消该任务（级联在途子任务，§5.5）',
              onClick: function () { doCancel(selExec); },
            }, '取消'));
          }
          if (btns.length > 0) kids.push(h('div', { className: 'agtm-ex-bar', key: 'selbar' }, btns));
          if (state.transcript !== null && state.transcript.executionId === selExec.executionId) {
            var t = state.transcript;
            if (t.loading === true) {
              kids.push(h('div', { className: 'agtm-ex-note', key: 'trl' }, '读取转录…'));
            } else if (t.ok === true && typeof t.transcriptText === 'string') {
              kids.push(h('pre', { className: 'agtm-ex-pre', key: 'trp' }, t.transcriptText));
            } else {
              var emsg = t.error && typeof t.error.message === 'string' ? t.error.message : '转录不可用';
              kids.push(h('div', { className: 'agtm-ex-note', key: 'tre' }, emsg));
            }
          }
        }
        // ---- 任务行（嵌套缩进 = 祖先链深度；在途行尾 ●）----
        if (execs.length > 0) {
          kids.push(h('div', { className: 'agtm-ex-sub', key: 'exhead' }, '任务（' + execs.length + '）'));
          execs.forEach(function (v) {
            var depth = Math.max(0, chainOf(execs, v.executionId).length - 1);
            var live = EM_TERMINAL[v.status] !== 1;
            var when = typeof v.settledAt === 'number' && v.settledAt > 0 ? v.settledAt : v.createdAt;
            kids.push(h('div', {
              key: v.executionId,
              className: 'agtm-ex-row' + (state.sel === v.executionId ? ' agtm-ex-sel' : ''),
              style: { paddingLeft: (4 + depth * 14) + 'px' },
              title: v.executionId + (typeof v.parentExecutionId === 'string' && v.parentExecutionId !== '' ? '\n父任务 ' + v.parentExecutionId : ''),
              onClick: function () {
                setState(function (s) { return Object.assign({}, s, { sel: s.sel === v.executionId ? null : v.executionId, transcript: null }); });
              },
            },
              h('span', { className: 'agtm-ex-badge' }, v.level === 2 ? 'L2' : 'L3'),
              h('span', { className: 'agtm-ex-status' }, String(v.status)),
              h('span', { className: 'agtm-ex-purpose' }, typeof v.purpose === 'string' && v.purpose !== '' ? v.purpose : '（无任务说明）'),
              h('span', { className: 'agtm-ex-status' }, fmtTime(when)),
              live ? h('span', { className: 'agtm-ex-status', title: '在途（轮询刷新中）' }, '●') : null));
          });
        }
        // ---- 记忆行（点击 → 选中来源执行）----
        if (mems.length > 0) {
          kids.push(h('div', { className: 'agtm-ex-sep', key: 'memsep' }));
          kids.push(h('div', { className: 'agtm-ex-sub', key: 'memhead' }, '记忆（' + mems.length + '）'));
          mems.forEach(function (m) {
            var integ = m.integrity && typeof m.integrity.state === 'string' && m.integrity.state !== 'unverified' ? m.integrity.state : null;
            kids.push(h('div', {
              key: m.memoryId,
              className: 'agtm-ex-row',
              title: m.memoryId + (m.hasAnchor === true ? '\n有消息级原文锚点' : '\n无原文锚点'),
              onClick: function () {
                var has = execs.some(function (v) { return v.executionId === m.originExecutionId; });
                setState(function (s) { return Object.assign({}, s, { sel: has ? m.originExecutionId : null, transcript: null }); });
              },
            },
              h('span', { className: 'agtm-ex-badge' }, String(m.outcome)),
              h('span', { className: 'agtm-ex-status' }, m.hasAnchor === true ? '有锚' : '无锚'),
              integ !== null ? h('span', { className: 'agtm-ex-status', title: '证据完整性标记（§6.9 懒核对）' }, integ) : null,
              h('span', { className: 'agtm-ex-purpose' }, typeof m.summary === 'string' && m.summary !== '' ? m.summary : '（无摘要）')));
          });
        }
        return h('div', { className: 'agtm-cards', key: 'execmem' }, kids);
      }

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
            rateIn: 0, // 输入 tok/s（prompt 输入池级窗口均值，副线；v0.16.0）
            tick: 0, // 采样时钟（重渲染信号）
            note: null // 最近动作回执 { ok, text, at }（设置页「运行时调参」反馈行）
          };
        });
        var state = st[0];
        var setState = st[1];
        // P3-23a：卸载守卫——动作回执链（postAction.then → setState + 延迟 fetchSys
        // 再 setState）此前无 unmount 检查，面板关闭后回执仍写已卸载组件。
        var aliveRef = React.useRef(true);
        React.useEffect(function () {
          aliveRef.current = true;
          return function () { aliveRef.current = false; };
        }, []);
        // 纵深防御（2026-10-26 空白面板事故）：tab/settings 缺失一律回缺省——正常路径
        // mergeFrame 已保留本地字段，这里保「万一」（外部重塑 state / 未来重构不再炸面板）。
        var tab = state.tab === 'sessions' || state.tab === 'execmem' || state.tab === 'upstream' || state.tab === 'settings' ? state.tab : 'overview';
        var settings = state.settings && typeof state.settings === 'object' ? state.settings : defaultSettings();
        // refs：采样器读最新态（不触发重渲染）；速率引擎/历史环跨渲染持有。
        // v0.16.0：三引擎并行——行级合计（回退口径）、行级生成（output 口径）、
        // 池级生成/输入（outputTokensTotal/inputTokensTotal 差分 = headline 兜底 +
        // 输入副线；池级累计来自 upstream usage 台账，不受行归因/台账 top 截断影响）。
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
          // 池级差分：真实生成速率兜底副线 + 输入副线（usage 台账累计，无归因缺口）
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
                if (!aliveRef.current) return; // P3-23a：面板已卸载，回执链就此收束
                var ok = j && typeof j.ok === 'boolean' ? j.ok : null;
                var reason = j && typeof j.reason === 'string' ? j.reason : null;
                var text = action + (key ? ' · ' + key : '') + ' → ' +
                  (ok === false ? '失败' + (reason ? '：' + reason : '') : '已应用');
                setState(function (prev) {
                  return Object.assign({}, prev, { note: { ok: ok !== false, text: text, at: Date.now() } });
                });
                setTimeout(function () {
                  if (!aliveRef.current) return; // P3-23a：延迟刷新同守卫
                  fetchSys().then(function (s) {
                    if (!aliveRef.current) return;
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
            onClick: function () { act(gwEnabled === false ? 'gateway-on' : 'gateway-off', 'gateway'); }
          }, gwDot(gwEnabled), gwEnabled === true ? '运行中' : gwEnabled === false ? '已关闭' : '…'),
          h('span', { className: 'agtm-conn' }, state.connected ? '' : '连接中…')));
        // ---- tabs ----
        var TABS = [
          { id: 'overview', label: '概览' },
          { id: 'sessions', label: '会话' },
          { id: 'execmem', label: '任务与记忆' },
          { id: 'upstream', label: '上游' },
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
          // P3-25：degraded 只由 no-fetch/no-eventsource 置位 = 运行环境不支持实时
          // 流（非「网关未启用」）——文案分开，不再误导排障方向。
          children.push(h('div', { className: 'agtm-empty' },
            '当前运行环境不支持实时流（无 fetch / EventSource）——实时面板不可用，静态数据仍随控制面轮询刷新'));
        } else if (tab === 'overview') {
          // ---- KPI 行（v0.17.0：显隐设置撤下，五卡恒显——把偏好做成设置是伪需求） ----
          // v0.16.0 Bug B：主卡改「生成速率」双线——生成（EMA×在途 优先/池级窗口
          // 均值兜底）+ 输入（prompt 输入窗口均值副线）。旧「聚合速率」把 prompt
          // 输入算进差分恒虚高一个量级（实测 1657 vs 真实生成 167）。
          var kpiCards = [];
          kpiCards.push(
            h('div', { className: 'agtm-kpi', key: 'rate' },
              h('div', { className: 'agtm-kpi-v' }, fmtRate(state.rateGen || 0, settings.decimals), h('small', null, 'tok/s')),
              h('div', { className: 'agtm-kpi-l' }, state.rateGenSource === 'ema' ? '生成速率（估算）' : '生成速率（实测）'),
              h('div', { className: 'agtm-kpi-l' },
                '输入 ' + fmtRate(state.rateIn || 0, settings.decimals) + ' tok/s')));
          kpiCards.push(
            h('div', { className: 'agtm-kpi', key: 'util' },
              h('div', { className: 'agtm-kpi-v' }, String(utilPct), h('small', null, '%')),
              h('div', { className: 'agtm-kpi-l' }, '利用率（通道数 ' + busyCores + '/' + totals.slotCap + '）')));
          kpiCards.push(
            h('div', { className: 'agtm-kpi', key: 'inflight' },
              h('div', { className: 'agtm-kpi-v' }, String(totals.inFlight)),
              h('div', { className: 'agtm-kpi-l' }, '在途请求')));
          kpiCards.push(
            h('div', { className: 'agtm-kpi', key: 'queued' },
              h('div', { className: 'agtm-kpi-v' }, String(totals.queued)),
              h('div', { className: 'agtm-kpi-l' }, '排队等待')));
          kpiCards.push(
            h('div', { className: 'agtm-kpi', key: 'sessions' },
              h('div', { className: 'agtm-kpi-v' }, String(activeCount)),
              h('div', { className: 'agtm-kpi-l' }, '活跃会话')));
          children.push(h('div', { className: 'agtm-kpis', key: 'kpis' }, kpiCards));
          // ---- 通道卡（v0.16.0：每通道速率取生成口径优先） ----
          children.push(renderProcessor(state, totals, sys, state.rates, settings, state.ratesOut));
          // ---- 利用率图（v0.14.0：高度/网格/双线显隐/强调色可设） ----
          children.push(h('div', { className: 'agtm-card2', key: 'chart' },
            h('div', { className: 'agtm-cardhead' },
              h('span', { className: 'agtm-cardtitle' }, '利用率'),
              h('span', { className: 'agtm-cardsub' }, '绿 = 通道占用率 · 黄 = tok/s')),
            h('div', { style: { height: settings.chartHeight + 'px' } },
              h(UtilChart, {
                series: historyRef.current.series(settings.chartWindow),
                winSec: settings.chartWindow,
                opts: { grid: settings.chartGrid, util: settings.chartUtil, tok: settings.chartTok, accent: settings.accent || null },
              }))));
          // ---- 队列卡（v0.16.0：区间峰值 + 在途+等待合计 + 点击复位；v0.17.0 显隐设置撤下恒渲染） ----
          children.push(renderQueues(totals.queues, {
            inFlight: totals.inFlight,
            waitPeak: queuePeakRef.current.wait,
            pressurePeak: queuePeakRef.current.pressure,
            onReset: resetQueuePeaks,
          }));
          // ---- prefix/route 折叠区（非会话档，不占状态过滤；展开态持久化） ----
          if (split.identities.length > 0) {
            children.push(h('button', {
              className: 'agtm-sechead',
              onClick: function () {
                var nv = !state.identOpen;
                setState(function (p) { return Object.assign({}, p, { identOpen: nv }); });
                setSetting({ identOpen: nv });
              }
            }, state.identOpen ? '▾' : '▸', '网关身份（前缀/路由）', h('span', { className: 'agtm-fcount' }, String(split.identities.length))));
            if (state.identOpen) children.push(renderIdentityTable(split.identities, state.rates, settings, state.ratesOut));
          }
        } else if (tab === 'sessions') {
          // ---- 状态过滤 chips（活跃四态；已归档会话不显示） ----
          children.push(h('div', { className: 'agtm-filter' },
            h('button', {
              className: 'agtm-fchip' + (state.filter === null ? ' agtm-fchip-active' : ''),
              onClick: function () { setState(function (p) { return Object.assign({}, p, { filter: null }); }); }
            }, '活跃 ', h('span', { className: 'agtm-fcount' }, String(activeCount))),
            STATE_ORDER.map(function (s) {
              var m = STATE_META[s];
              var n = counts[s] || 0;
              return h('button', {
                key: s,
                className: 'agtm-fchip' + (state.filter === s ? ' agtm-fchip-active' : ''),
                onClick: function () { setState(function (p) { return Object.assign({}, p, { filter: p.filter === s ? null : s }); }); }
              }, m.label, ' ', h('span', { className: 'agtm-fcount' }, String(n)));
            })));
          var visible = sortRows(filterRows(split.sessions, state.filter));
          if (visible.length === 0) {
            children.push(h('div', { className: 'agtm-empty' }, '暂无活跃会话'));
          } else {
            children.push(h('div', { className: 'agtm-cards' },
              visible.map(function (r) { return renderCard(r, act, state.rates, settings, state.ratesOut); })));
          }
        } else if (tab === 'upstream') {
          // ---- 上游页（v0.19.0：查看 + 热改 + 落盘；详见 UpstreamPanel 注释） ----
          children.push(h(UpstreamPanel, { key: 'upstream', sys: sys, onAct: act }));
        } else if (tab === 'execmem') {
          // ---- 任务与记忆页（P4-B：execmem 任务树/记忆/转录/取消，自取三路由） ----
          children.push(h(ExecmemPanel, { key: 'execmem' }));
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
        return h('button', { className: 'agtm-chipbtn', title: '打开 AgentOS 面板', onClick: openPanel },
          gwDot(null), 'AgentOS');
      }

      /** apply 时注入的 openTab 出口（chip 闭包经 chipOpen 调用）。 */
      var chipOpen = null;
      /** apply 时注入的 uiWorkspace 出口（P4-B 任务与记忆面板「打开完整会话」——
       *  L2/L3 原生会话跳转，dsh-notify 点击跳会话同先例）；缺席 = 按钮如实提示。 */
      var uiFace = null;

      // ------------------------------------------------------------------
      // 插件入口（防御式：三个挂点各自独立可用——缺 sidebarRightTabs 只少引导页
      // 入口、缺 sidebarRight 只少 chip，正文 slot 永远先挂；宿主形状变更零干扰 §12）
      // ------------------------------------------------------------------
      function apply(ctx, opts) {
        if (opts && typeof opts === 'object' && typeof opts.token === 'string') {
          config.token = opts.token;
        }
        if (ctx && ctx.uiWorkspace && typeof ctx.uiWorkspace.openSession === 'function') {
          uiFace = ctx.uiWorkspace;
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
      exports.inject = ['slots', 'sidebarRightTabs', 'sidebarRight', 'uiWorkspace'];
      // 供自检/单测复用：纯逻辑与常量（组件本身不导出依赖）。
      exports.__internals = {
        constants: {
          STATUS_PATH: STATUS_PATH,
          TASKS_PATH: TASKS_PATH,
          TASKS_STREAM_PATH: TASKS_STREAM_PATH,
          TASKS_ACTION_PATH: TASKS_ACTION_PATH,
          EXECPMEM_TREE_PATH: EXECPMEM_TREE_PATH,
          EXECPMEM_TRANSCRIPT_PATH: EXECPMEM_TRANSCRIPT_PATH,
          EXECPMEM_ACTION_PATH: EXECPMEM_ACTION_PATH,
          EM_POLL_MS: EM_POLL_MS,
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
        mergeFrame: mergeFrame,
        rowActions: rowActions,
        postAction: postAction,
        loadStoredToken: loadStoredToken,
        saveStoredToken: saveStoredToken,
        fetchSys: fetchSys,
        createStream: createStream,
        // 校对批 N-3：终态表/祖先链导出——EM_TERMINAL 与宿主 TERMINAL_STATUSES
        // 同源锁定（tests/p5/client.test.mjs 比对测试），chainOf 行为可测。
        emTerminal: EM_TERMINAL,
        chainOf: chainOf,
        adoptToken: adoptToken,
        onTokenAdopted: onTokenAdopted,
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
        UpstreamPanel: UpstreamPanel,
        UpstreamCard: UpstreamCard,
        TaskManagerPanel: TaskManagerPanel,
        AgentosChip: AgentosChip
      };
      return module.exports;
    }
  });
})();
