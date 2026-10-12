/**
 * 看板首屏页面渲染：一个纯函数把 `BoardModel` 画成完整的 HTML 文档。
 *
 * **为什么是服务端渲染的字符串**：超声科工位机常常只有内网，装不上打包器与前端依赖；
 * 页面能出得来，比页面动画顺滑重要。字符串渲染还能被单测逐字断言——
 * 「驳回理由为空时按钮是禁用的」「回写卡上一定写着状态不回退」这些要求，
 * 写成测试比等到浏览器里再看要可靠得多。
 *
 * 交互（确认/驳回/实时推送）由页面底部那段**极小的原生脚本**接管，不引框架。
 * 断线重连按指数退避，公式由 `board-realtime.ts` 与服务端共用同一份源码注入；
 * 收到推送只换受影响的那张卡，整页重载会打断组长正在做的确认。
 */

import { escapeHtml, formatClock, renderLeaderCard, renderTechnicianCard, renderWritebackCard } from './cards.js';
import { reconnectDelayHelperSource } from './board-realtime.js';
import { BOARD_THEME, themeCssVars } from './theme.js';
import { NOTIFICATION_TONES, NOTIFICATIONS_POSITION, type AppNotification } from './notifications.js';
import type { BoardLane, BoardModel, LeaderCardModel, TechnicianCardModel, WritebackCardModel } from './board-model.js';

function e(input: string | null | undefined): string {
  return escapeHtml(input ?? '');
}

/**
 * 页内样式。
 *
 * 配色一律走 `themeCssVars()` 的变量，严重度色值取自 gate 层真源——页面不自己挑红/橙/黄。
 * 三栏用 `grid-template-columns` 均分，窄屏（组长工位机 1366×768）自动折行成纵向，
 * 不做横向滚动：横向滚动会让「看全三条泳道」这件事在一屏内无法核对。
 */
export const BOARD_STYLES = `
*{box-sizing:border-box}
body{margin:0;background:var(--page-bg);color:var(--text-primary);
  font-family:'PingFang SC','Microsoft YaHei','Noto Sans SC',system-ui,sans-serif;font-size:var(--font-sm)}
.page-head{display:flex;align-items:baseline;gap:var(--gap);padding:var(--gap) calc(var(--gap)*1.5);
  background:var(--panel-bg);border-bottom:1px solid var(--divider)}
.page-head h1{font-size:var(--h1-size);font-weight:var(--h1-weight);line-height:var(--h1-line);margin:0}
.page-head .stamp{font-size:var(--font-xs);color:var(--text-secondary);margin-left:auto}
.counts{display:flex;gap:var(--gap);flex-wrap:wrap;padding:0 calc(var(--gap)*1.5);margin-top:calc(var(--gap)/2)}
.count{font-size:var(--font-xs);color:var(--text-secondary);background:var(--lane-head-bg);
  border-radius:var(--radius);padding:2px 8px}
.lanes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--gap);
  padding:calc(var(--gap)*1.5);align-items:start}
@media (max-width:1180px){.lanes{grid-template-columns:1fr}}
.lane{background:var(--lane-head-bg);border-radius:var(--radius);min-height:120px}
.lane-head{padding:8px calc(var(--gap));color:var(--lane-head-text)}
.lane-head h2{font-size:var(--h2-size);font-weight:var(--h2-weight);line-height:var(--h2-line);margin:0}
.lane-head p{margin:2px 0 0;font-size:var(--font-xs);color:var(--text-secondary)}
.lane-body{display:flex;flex-direction:column;gap:var(--gap);padding:0 calc(var(--gap)/2) var(--gap)}
.lane-empty{margin:var(--gap);padding:var(--gap);font-size:var(--font-sm);color:var(--text-secondary);
  background:var(--panel-bg);border:1px dashed var(--divider);border-radius:var(--radius)}
.board-empty{margin:calc(var(--gap)*2);padding:calc(var(--gap)*2);text-align:center;
  background:var(--panel-bg);border:1px dashed var(--divider);border-radius:var(--radius);color:var(--text-secondary)}
.card{background:var(--panel-bg);border:1px solid var(--divider);border-radius:var(--radius);
  padding:calc(var(--gap)/2) var(--gap);display:flex;flex-direction:column;gap:6px}
.card:focus-within{outline:2px solid var(--focus-ring);outline-offset:1px}
.card-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.card-head .exam-no{font-weight:600}
.card-head .patient{font-family:ui-monospace,Menlo,Consolas,monospace;color:var(--text-secondary)}
.card-head .meta{font-size:var(--font-xs);color:var(--text-secondary);margin-right:auto}
.card-title{font-size:var(--font-xs);font-weight:600;color:var(--text-secondary);margin:4px 0 0}
.chip,.degrade{display:inline-block;font-size:var(--font-xs);border:1px solid;border-radius:10px;padding:0 8px}
.badges{display:flex;gap:6px;flex-wrap:wrap}
.findings{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px}
.finding{border-left:3px solid var(--divider);padding-left:6px;font-size:var(--font-xs);display:flex;gap:6px;flex-wrap:wrap}
.finding .code{font-family:ui-monospace,Menlo,Consolas,monospace;color:var(--text-secondary)}
.finding .label{font-weight:600}
.empty-inline{margin:0;font-size:var(--font-xs);color:var(--text-secondary)}
.rem-summary{margin:0;font-size:var(--font-xs)}
.rem-steps{margin:2px 0 0;padding-left:18px;font-size:var(--font-xs)}
.rem-steps .expect{display:block;color:var(--text-secondary)}
.cautions{margin:4px 0 0;font-size:var(--font-xs);color:var(--danger)}
.disclaimer{margin:4px 0 0;font-size:var(--font-xs);color:var(--text-secondary)}
.param-note,.confirm-hint{margin:0;font-size:var(--font-xs);color:var(--text-secondary)}
.detail-link{color:var(--link-fg,var(--text-primary));text-decoration:none;border-bottom:1px dotted var(--divider)}
.detail-link:hover{border-bottom-color:var(--sev-advisory-border)}
.actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.btn{font-size:var(--font-xs);border-radius:var(--radius);border:1px solid var(--divider);
  background:var(--panel-bg);padding:4px 10px;cursor:pointer}
.btn-confirm{border-color:var(--sev-clear-border);color:var(--sev-clear-fg);background:var(--sev-clear-bg)}
.btn-reject{border-color:var(--sev-blocking-border);color:var(--sev-blocking-fg);background:var(--sev-blocking-bg)}
.btn[disabled]{opacity:.5;cursor:not-allowed}
.reason-input{font-size:var(--font-xs);border:1px solid var(--divider);border-radius:var(--radius);
  padding:4px 6px;flex:1 1 160px;min-width:140px}
.card-foot{font-size:var(--font-xs);color:var(--text-secondary);border-top:1px solid var(--divider);padding-top:4px}
.wb-summary,.retry,.state-note,.owner{margin:0;font-size:var(--font-xs)}
.state-note{color:var(--danger)}
.owner{color:var(--text-secondary)}
.notifications{position:fixed;right:var(--gap);bottom:var(--gap);display:flex;flex-direction:column;gap:6px;max-width:340px;z-index:20}
.notification{border:1px solid;border-radius:var(--radius);padding:6px 10px;font-size:var(--font-xs)}
.notification .t{font-weight:600;display:block}
.hint{font-size:var(--font-xs);color:var(--text-secondary);padding:0 calc(var(--gap)*1.5) calc(var(--gap));
}
`;

function laneSection<T>(lane: BoardLane<T>, renderItem: (item: T) => string): string {
  const body =
    lane.items.length === 0
      ? `<p class="lane-empty">${e(lane.empty)}</p>`
      : lane.items.map(renderItem).join('');
  return [
    `<section class="lane" data-lane="${lane.key}" data-count="${lane.items.length}">`,
    '<div class="lane-head">',
    `<h2>${e(lane.title)}（${lane.items.length}）</h2>`,
    `<p>${e(lane.subtitle)}</p>`,
    '</div>',
    `<div class="lane-body">${body}</div>`,
    '</section>',
  ].join('');
}

/** 页头计数：泳道内的三条 + 在途/已准入两条。在途与已准入不进泳道，避免组长翻在途记录。 */
function renderCounts(model: BoardModel): string {
  const items: [string, number][] = [
    ['待补', model.counts.technician],
    ['待审核', model.counts.leader],
    ['待回写', model.counts.writeback],
    ['在途', model.counts.inflight],
    ['已准入', model.counts.admitted],
    ['当日记录', model.counts.total],
  ];
  return `<div class="counts">${items.map(([label, n]) => `<span class="count">${e(label)} ${n}</span>`).join('')}</div>`;
}

/** 右下角通知浮层；位置与源应用引导一致（bottom-right）。 */
export function renderNotificationStack(items: readonly AppNotification[]): string {
  if (items.length === 0) return '';
  const body = items
    .map((n) => {
      const tint = NOTIFICATION_TONES[n.tone];
      return `<div class="notification" data-tone="${n.tone}" style="color:${tint.fg};background:${tint.bg};border-color:${tint.border}"><span class="t">${e(n.title)}</span>${e(n.message)}</div>`;
    })
    .join('');
  return `<div class="notifications" data-position="${NOTIFICATIONS_POSITION}">${body}</div>`;
}

/**
 * 页面底部的原生脚本：**定点换卡 + 指数退避重连 + 重连后全量补拉**。
 *
 * 上一版是「收到事件就整页 `location.reload()`」，早班时组长正要点确认，
 * 输入框里刚打了一半的驳回理由会被冲掉。现在换成三条规矩：
 *
 * 1. **定点换卡**：一条事件只换那一张卡的 DOM 节点（`GET /records/:id/fragment`），
 *    其余卡片原地不动，组长正在看的另一条不会被顶掉；
 * 2. **忙碌优先**：点了确认/驳回就把该记录记为忙碌，期间到达的推送对它只记账不换卡，
 *    操作结束（无论成功失败）再补一次全量补拉——**宁可晚 200ms 到位，也不能换掉他正在点的按钮**；
 * 3. **退避重连**：断线后按 `computeReconnectDelay` 指数退避重连（该函数由
 *    `board-realtime.ts` 序列化注入，与服务端 `ReconnectingBoardClient` 同一个函数体），
 *    连上后服务端补一份全量快照，页面据此走 `/board/sync` 把三条泳道一次追平。
 *
 * 增量差量的算法在 `board-incremental.ts`（Node 侧可单测），这里是它在页面里的执行体；
 * 两边只共享「忙碌记录不换卡」这一条纪律，不共用代码。
 */
const BOARD_SCRIPT = `
(function(){
  var busy={};            // recordId -> true：组长正在操作，卡不许被推送换掉
  var lastRevision=null;  // 见过的最高修订号：重连时随 resume 声明，也是去重依据
  var ws=null, retryCount=0, retryTimer=null, stopped=false;

  function status(text){ var el=document.querySelector('[data-realtime-status]'); if(el){el.textContent=text;} }
  function post(id,action,reason,actor){
    var url='/api/records/'+encodeURIComponent(id)+'/'+action;
    return fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({reason:reason,actor:actor||'看板操作人'})})
      .then(function(r){return r.json().then(function(b){return {status:r.status,body:b};});});
  }
  function laneBody(lane){return document.querySelector('[data-lane="'+lane+'"] .lane-body');}
  function cardNode(id){return document.querySelector('[data-record-id="'+id+'"]');}
  function setCounts(counts){
    if(!counts) return;
    var map={'待补':counts.technician,'待审核':counts.leader,'待回写':counts.writeback,'在途':counts.inflight,'已准入':counts.admitted,'当日记录':counts.total};
    var spans=document.querySelectorAll('.counts .count');
    for(var i=0;i<spans.length;i++){
      var label=(spans[i].textContent||'').split(' ')[0];
      if(Object.prototype.hasOwnProperty.call(map,label)){spans[i].textContent=label+' '+map[label];}
    }
  }
  /** 一条记录的定点更新：摘掉旧节点、按新泳道插入；lane=null 就是该记录不上卡了。 */
  function applyFragment(d){
    if(!d) return;
    var old=cardNode(d.recordId);
    if(old&&old.parentNode){old.parentNode.removeChild(old);}
    if(d.lane!==null&&d.html){
      var body=laneBody(d.lane);
      // 插到泳道最前：刚变动的卡排在最上面，组长不用往下滚才看见
      if(body){body.insertAdjacentHTML('afterbegin',d.html);}
    }
    setCounts(d.counts);
  }
  function refreshCard(id){
    if(busy[id]){return Promise.resolve();}   // 正在被操作：这一条跳过，操作结束会补拉
    return fetch('/records/'+encodeURIComponent(id)+'/fragment',{headers:{'Accept':'application/json'}})
      .then(function(r){return r.ok?r.json():null;})
      .then(function(d){applyFragment(d);})
      .catch(function(){});
  }
  /** 全量补拉：断线重连成功后把三条泳道一次追平。忙碌中的卡沿用旧节点，不被覆盖。 */
  function syncLanes(){
    return fetch('/board/sync',{headers:{'Accept':'application/json'}})
      .then(function(r){return r.ok?r.json():null;})
      .then(function(d){
        if(!d||!d.lanes) return;
        var keep={};
        var lanes=['technician','leader','writeback'];
        var i,j,node,id;
        for(i=0;i<lanes.length;i++){
          var kb=laneBody(lanes[i]); if(!kb) continue;
          var nodes=kb.querySelectorAll('[data-record-id]');
          for(j=0;j<nodes.length;j++){
            id=nodes[j].getAttribute('data-record-id');
            if(busy[id]) keep[lanes[i]+'#'+id]=nodes[j].outerHTML;
          }
        }
        for(i=0;i<lanes.length;i++){
          var body=laneBody(lanes[i]); if(!body) continue;
          var items=d.lanes[lanes[i]]||[], html='';
          for(j=0;j<items.length;j++){
            var item=items[j];
            var kept=item.recordId!==null&&item.recordId!==undefined?keep[lanes[i]+'#'+item.recordId]:null;
            html+=kept?kept:item.html;
          }
          body.innerHTML = html || '<p class="lane-empty">本页暂无卡片</p>';
        }
        setCounts(d.counts);
      })
      .catch(function(){});
  }
  function handleEvent(m){
    var rev=typeof m.revision==='number'?m.revision:0;
    if(rev>0&&lastRevision!==null&&rev<=lastRevision){return;}   // 重连后旧批次被重放：丢弃
    if(rev>0){lastRevision=rev;}
    var payload=m.payload||{};
    var id=typeof payload.recordId==='number'?payload.recordId:null;
    if(id===null){syncLanes();return;}   // 拿不到定位就整页泳道追平，不猜
    refreshCard(id);
  }
  function sendResume(){
    if(!ws) return;
    try{ ws.send(JSON.stringify(lastRevision===null?{type:'resume'}:{type:'resume',lastRevision:lastRevision})); }catch(err){}
  }
  function connect(){
    if(stopped) return;
    if(retryTimer){clearTimeout(retryTimer);retryTimer=null;}
    var proto=location.protocol==='https:'?'wss:':'ws:';
    try{ ws=new WebSocket(proto+'//'+location.host+'/ws/board'); }
    catch(err){ status('实时通道不可用，看板退化为手动刷新'); return; }
    ws.onopen=function(){ retryCount=0; sendResume(); status('实时通道已连接'); };
    ws.onmessage=function(ev){
      var m;
      try{ m=JSON.parse(ev.data); }catch(err){ return; }   // 代理塞进来的心跳文本：忽略，不打断看板
      if(m.type==='snapshot'){
        if(typeof m.snapshot.revision==='number'){lastRevision=m.snapshot.revision;}
        syncLanes();
        return;
      }
      if(m.type==='batch'){
        if(typeof m.dropped==='number'&&m.dropped>0){syncLanes();return;}   // 服务端说丢过：只能靠补拉追平
        var evs=m.events||[];
        for(var i=0;i<evs.length;i++){handleEvent(evs[i]);}
        return;
      }
      if(m.type==='event'){handleEvent(m);}
    };
    ws.onerror=function(){/* 浏览器随后必发 close，重连只排一次，避免一次抖动排两个定时器 */};
    ws.onclose=function(){
      if(stopped) return;
      retryCount+=1;
      var delay=computeReconnectDelay(BOARD_RECONNECT_POLICY,retryCount);
      status('连接已断开，'+Math.round(delay/100)/10+'s 后重连（第 '+retryCount+' 次）');
      retryTimer=setTimeout(connect,delay);
    };
  }
  document.addEventListener('click',function(ev){
    var btn=ev.target.closest?ev.target.closest('button[data-action]'):null;
    if(!btn) return;
    var id=btn.getAttribute('data-record-id');
    var action=btn.getAttribute('data-action');
    var input=document.querySelector('.reason-input[data-reason-for="'+id+'"]');
    var reason=input&&input.value?input.value.trim():'';
    if(action==='reject'&&reason===''){ if(input){input.focus();input.style.borderColor='var(--danger)';} return; }
    btn.disabled=true;
    busy[id]=true;
    post(id,action,reason).then(function(res){
      if(res.status>=200&&res.status<300){delete busy[id];syncLanes();return;}
      var code=(res.body&&res.body.errorCode)||'API_BAD_REQUEST';
      if(code==='API_REASON_REQUIRED'&&input){input.focus();input.style.borderColor='var(--danger)';}
      delete busy[id];
      btn.disabled=false;
    }).catch(function(){delete busy[id];btn.disabled=false;});
  });
  window.addEventListener('beforeunload',function(){stopped=true;});
  connect();
})();
`;

export interface BoardPageOptions {
  /** 顶部提示条，例如「模型服务暂不可达，本次判定仅规则层」。 */
  readonly banner?: string | null;
  readonly notifications?: readonly AppNotification[];
}

/** 完整 HTML 文档：主题变量 + 页头计数 + 三泳道 + 通知浮层 + 极简交互脚本。 */
export function renderBoardPage(model: BoardModel, opts: BoardPageOptions = {}): string {
  const lanes = [
    laneSection<TechnicianCardModel>(model.lanes.technician, renderTechnicianCard),
    laneSection<LeaderCardModel>(model.lanes.leader, renderLeaderCard),
    laneSection<WritebackCardModel>(model.lanes.writeback, renderWritebackCard),
  ].join('');

  const banner =
    opts.banner === null || opts.banner === undefined || opts.banner === ''
      ? ''
      : `<p class="hint" role="status">${e(opts.banner)}</p>`;

  const empty = model.isEmpty
    ? '<div class="board-empty">当日暂无需处理的采集记录：新单下达后会出现在对应泳道，页面会自动刷新。</div>'
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>超声采集审核看板</title>
<style>${themeCssVars(BOARD_THEME)}${BOARD_STYLES}</style>
</head>
<body data-lane-count="3" data-empty="${model.isEmpty ? 'true' : 'false'}">
<header class="page-head">
  <h1>超声采集审核看板</h1>
  <span class="stamp">数据时间 ${e(formatClock(model.generatedAt))}</span>
  <span class="stamp" data-realtime-status>实时通道连接中…</span>
</header>
${renderCounts(model)}
${banner}
${empty}
<main class="lanes">${lanes}</main>
${renderNotificationStack(opts.notifications ?? [])}
<script>${reconnectDelayHelperSource()}
${BOARD_SCRIPT}</script>
</body>
</html>
`;
}

export { BOARD_SCRIPT };