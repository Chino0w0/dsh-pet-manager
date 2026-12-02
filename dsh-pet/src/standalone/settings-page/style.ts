/**
 * 桌面原生「电脑管家」与桌宠控制台样式表（方案 A：深海鲸韵 · Win11 轻磨砂）。
 *
 * 以大肥鱼深海蓝 / 冰川青为主色，融合 Win11 Fluent 轻量分层卡片、原生无边框标题栏（drag/no-drag）、
 * 胶囊开关、等宽数字指标与柔和阴影；同时完整保留 `--dsw-*` 令牌供内嵌对话面板无缝复用。
 * 不内联样式、不引 CDN：页面 CSP 是 default-src 'none'。
 * @module dsh-pet/src/standalone/settings-page/style
 */
import { PANEL_CSS } from '../../client/chat/panel-css.ts';

/** 控制台样式表（深海鲸韵 · Win11 轻磨砂）。 */
export const settingsStyle = `:root{
  color-scheme:light;
  --dsw-static-neutral-bluish-00:#ffffff;--dsw-static-neutral-bluish-50:#f2f6fc;--dsw-static-neutral-bluish-75:#e9f1fc;
  --dsw-static-neutral-bluish-100:#e2ecfa;--dsw-static-neutral-bluish-200:#d2e0f5;--dsw-static-neutral-bluish-300:#b8cbe8;
  --dsw-static-neutral-bluish-600:#64748b;--dsw-static-neutral-bluish-700:#475569;--dsw-static-neutral-bluish-1000:#0f172a;
  --dsw-static-blue-500:#2563eb;--dsw-static-red-500:#dc2626;--dsw-static-green-600:#059669;--dsw-static-amber-600:#d97706;
  --dsw-alias-bg-safe:rgba(5,150,105,.11);--dsw-alias-bg-caution:rgba(217,119,6,.12);--dsw-alias-bg-danger:rgba(220,38,38,.11);--dsw-alias-bg-info:rgba(37,99,235,.11);
  --dsw-alias-bg-base:var(--dsw-static-neutral-bluish-50);--dsw-alias-bg-layer-2:rgba(255,255,255,.96);
  --dsw-alias-label-primary:var(--dsw-static-neutral-bluish-1000);--dsw-alias-label-secondary:var(--dsw-static-neutral-bluish-700);
  --dsw-alias-label-tertiary:var(--dsw-static-neutral-bluish-600);
  --dsw-alias-border-l1:rgba(37,99,235,.08);--dsw-alias-border-l2:rgba(37,99,235,.13);--dsw-alias-border-l3:rgba(37,99,235,.18);--dsw-alias-border-l4:rgba(37,99,235,.22);
  --dsw-alias-interactive-bg-hover:rgba(37,99,235,.07);--dsw-alias-interactive-bg-active:rgba(37,99,235,.13);
  --dsw-alias-settings-card-fill:var(--dsw-alias-bg-layer-2);--dsw-alias-settings-card-stroke:var(--dsw-alias-border-l2);
  --dsw-specific-sidebar-nav-item-active:rgba(37,99,235,.12);
  --dsw-elevation-prominent:0 8px 26px -6px rgba(15,23,42,.12),0 0 0 1px rgba(37,99,235,.14);
  --dsw-alias-bg-mask-1:rgba(15,23,42,.32);
  --dsw-radius-xs:6px;--dsw-radius-sm:9px;--dsw-radius-md:13px;--dsw-radius-lg:16px;--dsw-radius-panel:24px;
  --dsw-font-family:"Segoe UI Variable","Segoe UI","PingFang SC","Microsoft YaHei UI",-apple-system,BlinkMacSystemFont,sans-serif;
  --dsh-scrollbar-thumb:rgba(37,99,235,.22);--dsh-scrollbar-thumb-hover:rgba(37,99,235,.38);
  --dsh-sidebar-width:214px;--dsh-content-width:920px;
  --dsw-static-neutral-00:#ffffff;--dsw-alias-bg-layer-1:#ffffff;
  --dsw-font-s-14:14px/1.55 var(--dsw-font-family);--dsw-font-xxs-12:12px/1.55 var(--dsw-font-family);
  --dsw-font-xxxs-11:11px/1.45 var(--dsw-font-family);
  --dsw-radius-xl:20px;
  --dsw-specific-bubble:#e6f0ff;--dsw-specific-input-major:#ffffff;
  --dsw-alias-bg-module-platform:#eef4fd;--dsw-alias-bg-multi-select:rgba(37,99,235,.14);
  --dsw-alias-button-info-fill:#2563eb;--dsw-alias-button-info-hover:#1d4ed8;
  --dsw-alias-interactive-bg-hover-danger:rgba(220,38,38,.12);
  --dsw-alias-label-caption:var(--dsw-static-neutral-bluish-600);
  --dsw-alias-label-primary-foreground:#ffffff;
  --dsw-alias-state-business-primary:#2563eb;
  --dsw-alias-state-error-primary:#dc2626;--dsw-alias-state-error-secondary:#dc2626;
  --dsw-alias-tooltip-bg:#0f172a;
  --ds-ease-in-out:cubic-bezier(.4,0,.2,1);--ds-transition-duration-fast:.12s;
  --whale-card-shadow:0 4px 18px -6px rgba(15,23,42,.07),0 1px 2px rgba(15,23,42,.03);
  --whale-accent-text:#1d4ed8;
}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{height:100%;overflow:hidden}
body{margin:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:14px/1.55 var(--dsw-font-family);-webkit-font-smoothing:antialiased}
a{color:var(--dsw-static-blue-500)}
::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-thumb{background:var(--dsh-scrollbar-thumb);border-radius:99px;border:3px solid transparent;background-clip:content-box}::-webkit-scrollbar-thumb:hover{background:var(--dsh-scrollbar-thumb-hover);background-clip:content-box}
.appFrame{display:flex;flex-direction:column;width:100vw;height:100vh;overflow:hidden;background:radial-gradient(circle at 8% 0%,rgba(56,189,248,.12),transparent 42%),radial-gradient(circle at 96% 100%,rgba(37,99,235,.08),transparent 46%),var(--dsw-alias-bg-base)}
.winBar{flex:none;display:flex;align-items:center;justify-content:space-between;height:40px;padding:0 8px 0 14px;background:rgba(237,244,254,.94);border-bottom:1px solid var(--dsw-alias-border-l2);user-select:none;-webkit-app-region:drag}
.winBarBrand{display:flex;align-items:center;gap:9px;min-width:0}
.winBarLogo{width:20px;height:20px;border-radius:6px;object-fit:cover;flex:none}
.winBarTitle{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);white-space:nowrap}
.winBarTag{font-size:11px;padding:2px 8px;border-radius:99px;background:var(--dsw-alias-bg-info);color:var(--whale-accent-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.winBarActions{display:flex;align-items:center;gap:4px;-webkit-app-region:no-drag}
.winCtrlBtn{height:28px;min-width:34px;padding:0 10px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:500 12px/1 var(--dsw-font-family);cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
.winCtrlBtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.winCtrlPin{border:1px solid var(--dsw-alias-border-l2);background:rgba(255,255,255,.72);margin-right:4px}
.winCtrlPin[aria-pressed=true]{background:var(--dsw-static-blue-500);border-color:var(--dsw-static-blue-500);color:#fff}
.winCtrlClose:hover{background:#e81123;color:#fff}
.shell{display:grid;grid-template-columns:var(--dsh-sidebar-width) minmax(0,1fr);flex:1;min-height:0;width:100%;overflow:hidden}
.side{display:flex;flex-direction:column;min-width:0;min-height:0;padding:16px 12px 12px;background:linear-gradient(180deg,rgba(235,243,254,.92) 0%,rgba(244,248,255,.88) 100%);border-right:1px solid var(--dsw-alias-border-l2)}
.brand{display:flex;align-items:center;gap:10px;padding:2px 8px 16px}
.brandLogo{flex:none;width:30px;height:30px;border-radius:10px;object-fit:cover;background:#fff;box-shadow:0 2px 8px rgba(37,99,235,.16)}
.brandText{display:flex;flex-direction:column;min-width:0}
.brandName{font-size:14px;font-weight:700;line-height:1.25;color:var(--dsw-alias-label-primary)}
.brandSub{font-size:11px;line-height:1.3;color:var(--dsw-alias-label-tertiary)}
.nav{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0}
.navList{display:flex;flex-direction:column;gap:4px;min-height:0;overflow-y:auto}
.navGroupLabel{padding:8px 10px 4px;font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary)}
.navGroupLabel:first-child{padding-top:2px}
.navCell{display:flex;align-items:center;gap:10px;height:38px;padding:0 12px;border:1px solid transparent;border-radius:10px;background:transparent;color:var(--dsw-alias-label-secondary);font:500 13px/20px var(--dsw-font-family);text-align:left;cursor:pointer}
.navCell:hover{background:rgba(255,255,255,.72);color:var(--dsw-alias-label-primary)}
.navCell[aria-selected=true]{background:#fff;border-color:var(--dsw-alias-border-l2);color:var(--whale-accent-text);font-weight:600;box-shadow:0 2px 10px rgba(37,99,235,.09)}
.navGlyph{flex:none;width:16px;height:16px;display:block}
.navLabel{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sideFoot{flex:none;display:flex;align-items:center;gap:7px;margin-top:10px;padding:10px 10px 2px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11px;line-height:1.45;color:var(--dsw-alias-label-tertiary)}
.sideFootDot{width:7px;height:7px;border-radius:50%;background:var(--dsw-static-green-600);flex:none}
.main{display:flex;flex-direction:column;min-width:0;min-height:0}
.topbar{flex:none;display:flex;align-items:center;justify-content:space-between;gap:16px;height:52px;padding:0 28px;background:rgba(255,255,255,.78);border-bottom:1px solid var(--dsw-alias-border-l1);backdrop-filter:blur(12px)}
.pageTitle{margin:0;font-size:15px;font-weight:700;line-height:24px;color:var(--dsw-alias-label-primary)}
.dirty{font-size:12px;padding:3px 10px;border-radius:99px;background:var(--dsw-alias-bg-caution);color:var(--dsw-static-amber-600);font-weight:500}
.options{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0}
.panel{display:flex;flex:1;flex-direction:column;min-height:0;overflow:hidden}
.scroll{flex:1;min-height:0;overflow-y:auto;padding:20px 28px 18px}
.scroll>*{width:100%;max-width:var(--dsh-content-width);margin-left:auto;margin-right:auto}
.pet-chat-host{display:flex;flex:1;flex-direction:column;min-height:0;overflow:hidden;width:100%;max-width:var(--dsh-content-width);margin-left:auto;margin-right:auto}
.card{background:var(--dsw-alias-settings-card-fill);border:1px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-lg);padding:18px 20px;margin-bottom:14px;box-shadow:var(--whale-card-shadow)}
.card:first-child{margin-top:2px}
.cardHead{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin:0 0 4px}
.cardTitle{margin:0;font-size:15px;font-weight:700;line-height:22px;color:var(--dsw-alias-label-primary)}
.cardHint{margin:0 0 12px;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.field{margin:12px 0 0}
.field>label,.fieldLabel{display:block;margin:0 0 6px;font-size:13px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.fieldHint{margin:6px 0 0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.row{display:flex;gap:8px;align-items:center}
.row>input{flex:1;min-width:0}
input[type=text],input[type=url],input[type=password],input[type=number],select,textarea{display:block;width:100%;min-height:36px;padding:7px 11px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background:#fff;color:var(--dsw-alias-label-primary);font:inherit;font-size:13.5px}
textarea{min-height:72px;resize:vertical;line-height:1.6}
input:hover,select:hover,textarea:hover{border-color:var(--dsw-static-neutral-bluish-300)}
:where(input,select,textarea,button):focus-visible,.navCell:focus-visible{outline:2px solid var(--dsw-static-blue-500);outline-offset:1px}
input:disabled,select:disabled,textarea:disabled{background:var(--dsw-static-neutral-bluish-50);color:var(--dsw-alias-label-tertiary);cursor:not-allowed}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
.rowCheck{display:flex;align-items:flex-start;gap:10px;padding:10px 0;border-top:1px solid var(--dsw-alias-border-l1);cursor:pointer}
.rowCheck:first-of-type{border-top:0}
.rowCheck input{width:16px;height:16px;margin:3px 0 0;accent-color:var(--dsw-static-blue-500);flex:none}
.rowCheckText{min-width:0;flex:1}
.rowCheckTitle{display:block;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);line-height:1.45}
.rowCheckHint{display:block;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary)}
.btn{height:34px;padding:0 14px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background:#fff;color:var(--dsw-alias-label-primary);font:600 13px/1 var(--dsw-font-family);cursor:pointer;white-space:nowrap}
.btn:hover:not(:disabled){background:var(--dsw-static-neutral-bluish-75);border-color:var(--dsw-alias-border-l4)}
.btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}
.btn.primary{background:linear-gradient(135deg,#2563eb 0%,#1d4ed8 100%);border-color:transparent;color:#fff;box-shadow:0 3px 10px rgba(37,99,235,.26)}
.btn.primary:hover:not(:disabled){filter:brightness(1.06);background:linear-gradient(135deg,#2563eb 0%,#1d4ed8 100%)}
.btn.ghost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary)}
.btn.ghost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.btn:disabled{opacity:.48;cursor:not-allowed;box-shadow:none}
.tabs{display:flex;gap:4px;flex-wrap:wrap;margin:0 0 12px}
.tab{height:30px;padding:0 12px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:500 13px/1 var(--dsw-font-family);cursor:pointer}
.tab:hover{background:var(--dsw-alias-interactive-bg-hover)}
.tab[aria-selected=true]{background:var(--dsw-specific-sidebar-nav-item-active);color:var(--whale-accent-text);font-weight:600}
.footer{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 0;border-top:1px solid var(--dsw-alias-border-l1)}
.status{margin:0;min-height:20px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.status[data-error=true]{color:var(--dsw-static-red-500);font-weight:500}
.status[data-ok=true]{color:var(--dsw-static-green-600);font-weight:500}
.pathRow{display:flex;align-items:center;gap:8px;padding:6px 0;font-size:12px;color:var(--dsw-alias-label-secondary);border-top:1px solid var(--dsw-alias-border-l1)}
.pathRow:first-child{border-top:0}
.pathKey{flex:none;width:80px;color:var(--dsw-alias-label-tertiary)}
.pathValue{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,"SF Mono",Consolas,monospace;font-size:11.5px}
.hintInline{font-weight:400;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.testRow{display:flex;align-items:center;gap:12px;margin-top:14px;flex-wrap:wrap}
.combo{position:relative;display:flex;align-items:center}
.combo input{padding-right:40px}
.comboToggle{position:absolute;right:4px;display:flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:var(--dsw-radius-xs);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.comboToggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.comboToggle:disabled{opacity:.45;cursor:not-allowed}
.keyActions{display:flex;justify-content:flex-end;margin-top:8px}
.keyActions .btn{height:26px;padding:0 10px;font-size:12px}
.avatarRow{display:flex;align-items:center;gap:12px;margin:0 0 14px}
.avatarImg{flex:none;width:56px;height:56px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);object-fit:cover;background:var(--dsw-alias-bg-layer-1)}
.avatarBox{display:flex;flex-direction:column;gap:6px;min-width:0;align-items:flex-start}
.avatarBox .fieldHint{margin:0}
.avatarBox .status{margin:0;min-height:0}
.gridTight{margin-top:14px}
.fieldTight{margin:0}
.fineprint{margin:8px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.petBar{display:flex;align-items:center;gap:8px;margin:0 0 10px}
.select{position:relative}
.selectTrigger{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:36px;padding:7px 10px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background:#fff;color:var(--dsw-alias-label-primary);font:inherit;font-size:13.5px;text-align:left;cursor:pointer}
.selectTrigger:hover:not(:disabled){border-color:var(--dsw-static-neutral-bluish-300)}
.selectTrigger:disabled{background:var(--dsw-static-neutral-bluish-50);color:var(--dsw-alias-label-tertiary);cursor:not-allowed}
.selectValue{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.selectChevron{flex:none;width:16px;height:16px;color:var(--dsw-alias-label-tertiary);transition:transform .1s ease}
.selectTrigger[aria-expanded=true] .selectChevron{transform:rotate(180deg)}
.selectMenu{position:fixed;z-index:60;margin:0;padding:4px;list-style:none;overflow-y:auto;background:#fff;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);box-shadow:var(--dsw-elevation-prominent)}
.selectGroup{padding:6px 10px 2px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.selectItem{padding:7px 10px;border-radius:var(--dsw-radius-sm);font-size:13.5px;line-height:20px;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.selectItem:hover,.selectItem.active{background:var(--dsw-alias-interactive-bg-hover)}
.selectItem[aria-selected=true]{background:var(--dsw-specific-sidebar-nav-item-active);color:var(--whale-accent-text);font-weight:600}
.selectSearchRow{position:sticky;top:0;z-index:1;margin:-4px -4px 4px;padding:6px;background:#fff;border-bottom:1px solid var(--dsw-alias-border-l2)}
.selectSearch{width:100%;box-sizing:border-box;padding:6px 8px;font-size:13.5px;line-height:20px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);outline:none}
.selectEmpty{padding:8px 10px;font-size:13px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dialogMask{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-mask-1);backdrop-filter:blur(4px)}
.dialog{width:min(430px,100%);padding:20px 22px 18px;border-radius:var(--dsw-radius-lg);background:#fff;border:1px solid var(--dsw-alias-border-l2);box-shadow:var(--dsw-elevation-prominent)}
.dialogTitle{margin:0 0 8px;font-size:15px;font-weight:700;line-height:22px}
.dialogText{margin:0;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-secondary);white-space:pre-line;word-break:break-word}
.dialogActions{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}
.personaWrap{position:relative}
.personaCount{position:absolute;right:10px;bottom:8px;padding:2px 5px;border-radius:var(--dsw-radius-xs);background:#fff;font-size:11px;line-height:1.2;color:var(--dsw-alias-label-tertiary);pointer-events:none}
.btn.danger{background:var(--dsw-static-red-500);border-color:transparent;color:#fff}
.btn.danger:hover:not(:disabled){opacity:.9}
.petBar .select{flex:1;min-width:0}
.empty{padding:16px 0;font-size:13px;color:var(--dsw-alias-label-tertiary)}
.mgrSubNav{display:flex;gap:6px;flex-wrap:wrap;padding:5px;margin:0 0 10px;background:rgba(232,240,253,.88);border:1px solid var(--dsw-alias-border-l2);border-radius:12px}
.mgrSubTab{height:34px;padding:0 14px;border:1px solid transparent;border-radius:9px;background:transparent;color:var(--dsw-alias-label-secondary);font:600 13px/1 var(--dsw-font-family);cursor:pointer;white-space:nowrap}
.mgrSubTab:hover{background:rgba(255,255,255,.68);color:var(--dsw-alias-label-primary)}
.mgrSubTab[aria-selected=true]{background:#fff;border-color:var(--dsw-alias-border-l2);color:var(--whale-accent-text);box-shadow:0 2px 8px rgba(37,99,235,.1)}
.mgrGuideStrip{margin:0 0 14px;padding:9px 14px;border-radius:11px;background:linear-gradient(90deg,rgba(37,99,235,.08) 0%,rgba(56,189,248,.07) 100%);border:1px solid var(--dsw-alias-border-l2);font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-secondary)}
.mgrHero{display:flex;align-items:center;gap:20px;flex-wrap:wrap;padding:14px 16px;border-radius:14px;background:linear-gradient(135deg,rgba(239,246,255,.95) 0%,rgba(248,251,255,.96) 100%);border:1px solid var(--dsw-alias-border-l2)}
.mgrScoreRing{flex:none;display:flex;flex-direction:column;align-items:center;justify-content:center;width:88px;height:88px;border-radius:50%;border:5px solid var(--dsw-static-blue-500);background:#fff;box-shadow:0 6px 18px -6px rgba(37,99,235,.28)}
.mgrScoreRing[data-grade=excellent]{border-color:var(--dsw-static-green-600);box-shadow:0 6px 18px -6px rgba(5,150,105,.28)}
.mgrScoreRing[data-grade=good]{border-color:var(--dsw-static-blue-500)}
.mgrScoreRing[data-grade=attention]{border-color:var(--dsw-static-amber-600);box-shadow:0 6px 18px -6px rgba(217,119,6,.28)}
.mgrScoreRing[data-grade=warning]{border-color:var(--dsw-static-red-500);box-shadow:0 6px 18px -6px rgba(220,38,38,.28)}
.mgrScoreNum{font-size:28px;font-weight:800;line-height:1.05;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.mgrScoreGrade{font-size:11.5px;font-weight:600;margin-top:2px;color:var(--dsw-alias-label-secondary)}
.mgrHeroBody{flex:1;min-width:210px}
.mgrHeroHeadline{margin:0 0 4px;font-size:15.5px;font-weight:700;color:var(--dsw-alias-label-primary)}
.mgrHeroActions{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.mgrMetricGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(168px,1fr));gap:11px;margin-top:12px}
.mgrMetricCard{padding:13px 15px;border:1px solid var(--dsw-alias-border-l2);border-radius:13px;background:linear-gradient(180deg,#ffffff 0%,#f8fbff 100%)}
.mgrMetricLabel{font-size:12px;font-weight:500;color:var(--dsw-alias-label-tertiary)}
.mgrMetricValue{margin-top:4px;font-size:20px;font-weight:700;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.mgrMetricSub{margin-top:4px;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary);word-break:break-word}
.mgrProgress{display:block;width:100%;height:7px;margin-top:9px;border:0;border-radius:99px;overflow:hidden;background:var(--dsw-static-neutral-bluish-100);accent-color:var(--dsw-static-blue-500)}
.mgrProgress::-webkit-progress-bar{background:var(--dsw-static-neutral-bluish-100);border-radius:99px}
.mgrProgress::-webkit-progress-value{background:linear-gradient(90deg,#38bdf8 0%,#2563eb 100%);border-radius:99px}
.mgrSwitchGrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 14px;margin-top:4px}
.mgrSwitchGrid .rowCheck{padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:11px;background:#f8fbff;align-items:center}
.mgrSwitchGrid .rowCheck:hover{background:#f1f6fe}
.mgrSwitchGrid .rowCheck input[type=checkbox]{appearance:none;-webkit-appearance:none;position:relative;width:36px;height:20px;margin:0;border-radius:999px;background:#cbd5e1;cursor:pointer;transition:background-color .15s ease}
.mgrSwitchGrid .rowCheck input[type=checkbox]::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(15,23,42,.24);transition:transform .15s ease}
.mgrSwitchGrid .rowCheck input[type=checkbox]:checked{background:var(--dsw-static-blue-500)}
.mgrSwitchGrid .rowCheck input[type=checkbox]:checked::after{transform:translateX(16px)}
.mgrToolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:10px 0}
.mgrToolbar>*{flex:0 0 auto}
.mgrGrow{flex:1 1 200px;min-width:160px}
.mgrCompactNum{width:110px}
.mgrChipRow{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
.mgrCheckChip{display:inline-flex;align-items:center;gap:6px;padding:6px 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:#f8fbff;font-size:12.5px;font-weight:500;color:var(--dsw-alias-label-secondary);cursor:pointer}
.mgrCheckChip:hover{background:#eef4fd;color:var(--dsw-alias-label-primary)}
.mgrCheckChip input{width:14px;height:14px;margin:0;accent-color:var(--dsw-static-blue-500)}
.mgrTableWrap{width:100%;overflow-x:auto;margin-top:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:#fff}
.mgrTable{width:100%;border-collapse:collapse;font-size:12.5px;text-align:left}
.mgrTable th{padding:9px 11px;background:#f4f8fe;color:var(--dsw-alias-label-tertiary);font-weight:600;border-bottom:1px solid var(--dsw-alias-border-l2);white-space:nowrap}
.mgrTable td{padding:9px 11px;border-top:1px solid var(--dsw-alias-border-l1);vertical-align:middle;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.mgrTable tbody tr:hover:not(.mgrProtectedRow) td{background:#f8fbff}
.mgrTable tbody tr:first-child td{border-top:0}
.mgrProtectedRow{background:#f4f7fb;color:var(--dsw-alias-label-tertiary)}
.mgrProtectedRow td{color:var(--dsw-alias-label-tertiary)}
.mgrDisabledRow td{opacity:.68}
.mgrMono{font-family:ui-monospace,"SF Mono",Consolas,monospace;font-size:11.5px;word-break:break-all}
.mgrPathCell{max-width:300px;font-family:ui-monospace,"SF Mono",Consolas,monospace;font-size:11.5px;word-break:break-all;color:var(--dsw-alias-label-secondary)}
.mgrCellActions{display:flex;gap:6px;flex-wrap:nowrap;align-items:center}
.mgrBtnSm{height:27px;padding:0 10px;font-size:12px}
.mgrBadge{display:inline-flex;align-items:center;padding:2px 9px;border-radius:99px;font-size:11.5px;font-weight:600;line-height:1.5;white-space:nowrap;background:var(--dsw-static-neutral-bluish-100);color:var(--dsw-alias-label-secondary)}
.mgrBadge[data-tone=safe]{background:var(--dsw-alias-bg-safe);color:var(--dsw-static-green-600)}
.mgrBadge[data-tone=caution]{background:var(--dsw-alias-bg-caution);color:var(--dsw-static-amber-600)}
.mgrBadge[data-tone=danger]{background:var(--dsw-alias-bg-danger);color:var(--dsw-static-red-500)}
.mgrBadge[data-tone=info]{background:var(--dsw-alias-bg-info);color:var(--whale-accent-text)}
.mgrBadge[data-tone=protected]{background:#e2e8f0;color:#475569}
.mgrList{display:flex;flex-direction:column;gap:8px;margin-top:10px}
.mgrListItem{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:11px 13px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:#f8fbff}
.mgrListMain{flex:1;min-width:0}
.mgrListTitle{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.mgrListSub{margin:4px 0 0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);word-break:break-word}
.mgrQuickGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:10px}
.mgrQuickBtn{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:13px 15px;border:1px solid var(--dsw-alias-border-l2);border-radius:13px;background:linear-gradient(180deg,#ffffff 0%,#f7faff 100%);color:var(--dsw-alias-label-primary);text-align:left;cursor:pointer;font:inherit}
.mgrQuickBtn:hover:not(:disabled){background:#eef5ff;border-color:var(--dsw-alias-border-l4);box-shadow:0 3px 10px rgba(37,99,235,.09)}
.mgrQuickBtn:disabled{opacity:.5;cursor:not-allowed}
.mgrQuickTitle{font-size:13px;font-weight:700}
.mgrQuickHint{font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.mgrInlineRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}
.mgrSummaryBar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:10px;padding:10px 13px;border-radius:11px;background:#f4f8fe;border:1px solid var(--dsw-alias-border-l2);font-size:12.5px}
.mgrAlertBox{margin-top:10px;padding:10px 13px;border-radius:11px;border:1px solid rgba(217,119,6,.25);background:var(--dsw-alias-bg-caution);font-size:12.5px;color:var(--dsw-static-amber-600)}
.mgrSectionTitle{margin:14px 0 4px;font-size:13px;font-weight:700;color:var(--dsw-alias-label-primary)}
.mgrBucketName{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary);margin-bottom:2px}
.mgrBucketMeta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:5px}
.mgrStepPanel{margin-top:10px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:linear-gradient(180deg,#f8fbff 0%,#f2f7ff 100%)}
.mgrStepPanelTitle{font-size:12.5px;font-weight:700;color:var(--whale-accent-text);margin-bottom:8px}
.mgrStepList{display:flex;flex-direction:column;gap:8px}
.mgrStepItem{padding:9px 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:#fff}
.mgrStepHead{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.mgrStepTitle{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary)}
.mgrStepThought{margin:5px 0 0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.mgrStepTools{margin-top:6px;padding-left:8px;border-left:2px solid var(--dsw-alias-border-l2);display:flex;flex-direction:column;gap:3px}
.mgrStepTool{font-size:11.5px;line-height:1.45;color:var(--dsw-alias-label-tertiary);word-break:break-word}
.mgrInspectBox{margin-top:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:#f8fbff}
@media(max-width:767px){
  .winBarTag{display:none}
  .shell{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
  .side{padding:10px 8px 8px;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l2)}
  .brand{padding:0 6px 10px}
  .navGroupLabel{display:none}
  .nav{flex:none}
  .navList{flex-direction:row;gap:4px;padding-bottom:2px;overflow-x:auto;overflow-y:hidden}
  .navCell{flex:0 0 auto;padding:0 12px}
  .navLabel{flex:none}
  .sideFoot{display:none}
  .topbar{height:46px;padding:0 16px}
  .scroll{padding:14px 16px 12px}
  .grid2,.grid3,.mgrSwitchGrid{grid-template-columns:1fr}
}
@media(prefers-reduced-motion:no-preference){.navCell,.btn,.tab,.mgrSubTab,.mgrQuickBtn,.winCtrlBtn{transition:background-color .14s ease,border-color .14s ease,box-shadow .14s ease,color .14s ease}}

#mgr-org-disclosure-preview {max-height:40vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
/* 空间账本的读数、范围与授权动作保持同一视觉顺序，窄窗下回到单栏。 */
#mgr-subpanel-space { display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:12px;align-items:start }
#mgr-subpanel-space > * { min-width:0;grid-column:1/-1 }
#mgr-subpanel-space .mgrSpaceVolume {grid-column:1;grid-row:1}
#mgr-subpanel-space .mgrSpaceGoal {grid-column:2;grid-row:1}
#mgr-subpanel-space .mgrCard,#mgrSpaceSlimming {background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);padding:16px 20px;overflow-wrap:anywhere}
#mgr-subpanel-space h3,#mgr-subpanel-space h4 {margin:0 0 8px} #mgr-subpanel-space p {margin:6px 0}
#mgr-subpanel-space .mgrSpaceVolume > strong {display:block;font-size:clamp(1.4rem,3vw,2.15rem);font-variant-numeric:tabular-nums;letter-spacing:-.025em}
#mgr-subpanel-space progress {width:100%;height:8px;accent-color:var(--dsw-static-blue-500)}
#mgr-subpanel-space .row {flex-wrap:wrap;gap:8px} #mgr-subpanel-space button {margin:4px 4px 4px 0} #mgr-subpanel-space label{display:block;color:var(--dsw-alias-label-secondary)}
#mgr-subpanel-space input,#mgr-subpanel-space select{max-width:100%} #mgr-space-root{width:min(100%,34rem)} #mgr-space-target{width:8rem}
#mgr-subpanel-space .status:empty {display:none} #mgr-subpanel-space details summary {cursor:pointer;font-weight:600;padding-block:5px}
#mgr-subpanel-space .hint,#mgrSpaceSlimming .mgrListSub {color:var(--dsw-alias-label-secondary)} #mgr-subpanel-space code{font-size:.85rem;overflow-wrap:anywhere}
@media(max-width:760px){#mgr-subpanel-space{grid-template-columns:minmax(0,1fr)}#mgr-subpanel-space .mgrSpaceVolume,#mgr-subpanel-space .mgrSpaceGoal{grid-column:1;grid-row:auto} #mgr-subpanel-space .mgrCard,#mgrSpaceSlimming{padding:12px 14px}}
${PANEL_CSS}
`;
