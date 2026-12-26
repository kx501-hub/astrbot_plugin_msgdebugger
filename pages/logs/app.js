import {el, card, raw, button, select, searchBox, hint, dataOf, scrollTopButton} from './ui.js';
import {requestSkills} from './skills.js';
import {conversationGroup, buildJourney, overviewView, inputView} from './conversation.js';

const bridge = window.AstrBotPluginPage;
const tabs = [['overview','过程总览'],['input','模型输入'],['plugins','插件改动'],['tools','工具'],['skills','技能'],['compare','请求对比'],['usage','Token 与耗时'],['settings','复读与采集']];
const narrow = window.matchMedia('(max-width:650px)');
const recordsToggle = document.querySelector('#toggle-records');
const refreshButton = document.querySelector('#refresh');
const state = {traces:[], trace:null, tab:'overview', attempt:0, runtime:{}, inventory:null, left:null, leftAttempt:0, scope:'base', changesOnly:true, groupOpen:new Map(), groupPages:new Map(), pinnedGroups:new Set(), inputView:'chat', inputFilter:'all', inputQuery:'', decodeUnicode:true, collapseBase64:true, guideOpen:false, toolCatalogScope:'request', toolQuery:'', toolPage:0, toolStatusFilter:'all', skillCatalogScope:'request', skillQuery:'', skillPage:0, skillStatusFilter:'all'};
let refreshing = null;
let loadingDetail = false;
let selectionVersion = 0;
let compareSelectionVersion = 0;
const readingViews = new Map();
let renderedView = null;
let readingTrace = null;
let resetReading = false;
let pendingTarget = null;
const compareSearch = {query:'', group:'same', page:0, open:false, manual:false, loading:false};
const content = document.querySelector('#content');
const requests = trace => (trace?.stages || []).filter(s => s.key === 'model_request' && dataOf(s).attempt_id).map(dataOf);
const current = () => requests(state.trace)[state.attempt];

async function api(path, body) {
  if (!bridge?.apiGet) throw new Error('请从 AstrBot WebUI 的插件 Pages 打开此页面。');
  let timer;
  try {
    const result = await Promise.race([
      body === undefined ? bridge.apiGet('page/' + path) : bridge.apiPost('page/' + path, body),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('请求超时，请刷新重试。')), 12000); })
    ]);
    if (result?.status === 'error') throw new Error(result.message || '调试接口返回异常');
    // The Pages host normally unwraps the backend envelope before replying.
    if (result?.status === 'ok' && Object.hasOwn(result, 'data')) return result.data;
    if (result && typeof result === 'object') return result;
    throw new Error('调试接口没有返回有效数据，请重载插件后重新打开页面。');
  } finally { clearTimeout(timer); }
}

async function choose(id, fromList = false) {
  const version = ++selectionVersion;
  if (state.trace?.id !== id) {
    ++compareSelectionVersion;
    compareSearch.loading = false;
  }
  loadingDetail = true;
  try {
    const result = await api('detail', {id});
    if (version !== selectionVersion) return;
    if (state.trace?.id !== id) {
      Object.assign(compareSearch, {query:'', group:'same', page:0, open:false, manual:false, loading:false});
      Object.assign(state, {
        tab:'overview', attempt:0, inputFilter:'all', inputQuery:'', left:null,
        toolCatalogScope:'request', toolPage:0, toolQuery:'', toolStatusFilter:'all',
        skillCatalogScope:'request', skillPage:0, skillQuery:'', skillStatusFilter:'all',
      });
    }
    state.trace = result.trace;
    state.attempt = Math.min(state.attempt, Math.max(0, requests(state.trace).length - 1));
    if (state.left?.id === id) state.left = result.trace;
    if (fromList && narrow.matches) setListCollapsed(true);
    renderList();
    render();
    if (fromList && narrow.matches) window.scrollTo({top:0, behavior:'instant'});
  } finally {
    if (version === selectionVersion) loadingDetail = false;
  }
}

async function refresh(updateSelected = false) {
  // A manual refresh can reuse an in-flight list update and still fetch the detail.
  const version = selectionVersion;
  try {
    if (!refreshing) {
      refreshing = Promise.all([api('traces'), api('runtime'), api('pins')])
        .then(async ([listing, runtime, pins]) => {
          const traces = listing.traces || [];
          const groups = pins.groups || [];
          const listChanged = JSON.stringify(traces) !== JSON.stringify(state.traces)
            || JSON.stringify(groups) !== JSON.stringify([...state.pinnedGroups]);
          const runtimeChanged = JSON.stringify(runtime) !== JSON.stringify(state.runtime);
          state.traces = traces;
          state.pinnedGroups = new Set(groups);
          state.runtime = runtime;
          const capture = document.querySelector('#capture-state');
          capture.hidden = typeof runtime.trace_enabled !== 'boolean';
          capture.className = runtime.trace_enabled ? 'good' : 'muted';
          capture.textContent = runtime.trace_enabled ? '采集中' : '采集已关闭';
          if (listChanged || !document.querySelector('#traces').childElementCount) renderList();
          if (!state.trace && traces.length && !loadingDetail) {
            const first = traces.find(t => state.pinnedGroups.has(conversationGroup(t).key)) || traces[0];
            await choose(first.id);
          } else if (runtimeChanged && (state.tab === 'settings' || !state.trace)) {
            render();
          }
          document.querySelector('#notice').textContent = runtime.storage_error || '';
        }).finally(() => { refreshing = null; });
    }
    await refreshing;
    if (updateSelected && state.trace && !loadingDetail && version === selectionVersion) {
      await choose(state.trace.id);
    }
  } catch (error) {
    document.querySelector('#notice').textContent = error.message;
  }
}

function renderList() {
  const node = document.querySelector('#traces');
  const sidebar = node.closest('aside');
  const scrollTop = sidebar.scrollTop;
  const query = document.querySelector('#search').value.trim().toLowerCase();
  const groups = new Map();
  let matches = 0;
  for (const trace of state.traces) {
    const group = conversationGroup(trace);
    if (![trace.summary, trace.sender_id, trace.sender_name, trace.umo, group.label, group.platform]
      .join(' ').toLowerCase().includes(query)) continue;
    matches++;
    if (!groups.has(group.key)) groups.set(group.key, {...group, traces:[]});
    groups.get(group.key).traces.push(trace);
  }
  document.querySelector('#record-count').textContent = query
    ? `匹配 ${matches} 条` : `最近 ${matches} 条`;
  const sorted = [...groups.values()].sort((a,b) =>
    Number(state.pinnedGroups.has(b.key)) - Number(state.pinnedGroups.has(a.key)));
  const active = state.trace && conversationGroup(state.trace).key;
  const fragment = document.createDocumentFragment();
  for (const group of sorted) {
    const wrapper = el('div', null, 'record-group');
    const details = el('details', null, 'conversation-group');
    details.open = !!query || (state.groupOpen.get(group.key) ?? group.key === (active || sorted[0]?.key));
    const title = el('summary');
    const label = el('strong', group.label);
    label.title = group.label;
    title.append(label, el('small', `${group.platform} · ${group.traces.length} 条`));
    details.append(title);
    wrapper.append(details);
    fragment.append(wrapper);
    details.ontoggle = () => {
      if (!details.isConnected || query) return;
      state.groupOpen.set(group.key, details.open);
    };
    if (group.traces[0].chat_type === 'group' && group.traces[0].group_id) {
      const pinned = state.pinnedGroups.has(group.key);
      const pin = button(pinned ? '取消' : '置顶', async () => {
        const result = await api('pins', {key:group.key, pinned:!pinned});
        state.pinnedGroups = new Set(result.groups || []);
        renderList();
      }, wrapper);
      pin.className = 'pin-group';
      pin.setAttribute('aria-pressed', String(pinned));
      pin.setAttribute('aria-label', (pinned ? '取消置顶' : '置顶') + group.label);
    }
    const pages = Math.ceil(group.traces.length / 10);
    const page = Math.min(state.groupPages.get(group.key) || 0, pages - 1);
    if (pages > 1) {
      const row = el('div', null, 'toolbar record-pagination');
      details.append(row);
      button('较新', () => { state.groupPages.set(group.key, page - 1); renderList(); }, row).disabled = page === 0;
      row.append(el('small', `${page + 1} / ${pages}`));
      button('较早', () => { state.groupPages.set(group.key, page + 1); renderList(); }, row).disabled = page + 1 >= pages;
    }
    for (const trace of group.traces.slice(page * 10, page * 10 + 10)) {
      const item = button('', () => choose(trace.id, true), details);
      const selected = state.trace?.id === trace.id;
      item.className = selected ? 'trace active' : 'trace';
      if (selected) item.setAttribute('aria-current', 'true');
      const title = el('strong', trace.summary || '无文本消息');
      const sender = trace.sender_name || trace.sender_id || '';
      const time = trace.started_at || '';
      const meta = el('span', null, 'trace-meta');
      meta.append(el('small', [time.slice(5,16) || time, sender].filter(Boolean).join(' · ')));
      item.title = [title.textContent, time, sender].join('\n');
      if (trace.request_count || trace.has_response || trace.has_preparation) {
        const status = el('span', trace.request_count ? `请求 ${trace.request_count}` :
          trace.has_response ? '模型输出' : '请求准备', 'badge');
        status.title = trace.request_count ? `已记录 ${trace.request_count} 次模型请求` :
          trace.has_response ? '已记录模型输出' : '仅记录了请求准备阶段';
        status.setAttribute('aria-label', status.title);
        meta.append(status);
      }
      if (trace.plugin_changed) {
        meta.append(el('span', trace.input_changed ? '输入改动' : '插件改动', 'badge trace-tag-change'));
      }
      item.append(title, meta);
    }
  }
  if (!groups.size) fragment.append(el('p', query ? '没有匹配的记录，请换个关键词。' : '还没有调试记录。', 'muted'));
  node.replaceChildren(fragment);
  sidebar.scrollTop = scrollTop;
}


async function openView(key,attempt,target) {
  pendingTarget=target||null;
  if(Number.isInteger(attempt) && attempt!==state.attempt) {
    resetReading=true;
    ++compareSelectionVersion;
    compareSearch.loading = false;
    if (!compareSearch.manual) state.left = null;
    state.attempt=attempt;state.inputFilter='all';state.inputQuery='';
    state.toolCatalogScope='request';state.toolPage=0;state.toolQuery='';
    state.skillCatalogScope='request';state.skillPage=0;state.skillQuery='';
  }
  await changeTab(key);
}

async function changeTab(key) {
  state.tab = key;
  if (key === 'compare' && !state.left && current() && !compareSearch.loading) {
    if (state.attempt > 0) {
      state.left = state.trace;
      state.leftAttempt = state.attempt - 1;
    } else {
      const index = state.traces.findIndex(t => t.id === state.trace.id);
      const group = conversationGroup(state.trace).key;
      const previous = index < 0 ? null : state.traces.slice(index + 1).find(t =>
        t.request_count > 0 && conversationGroup(t).key === group);
      if (previous) {
        const version = ++compareSelectionVersion;
        compareSearch.loading = true;
        render();
        try {
          const {trace} = await api('detail', {id:previous.id});
          if (version !== compareSelectionVersion) return;
          state.left = trace;
          state.leftAttempt = Math.max(0, requests(trace).length - 1);
        } finally {
          if (version === compareSelectionVersion) {
            compareSearch.loading = false;
            if (state.tab === key) render();
          }
        }
        return;
      }
      compareSearch.open = true;
    }
  }
  render();
  if (['tools','skills'].includes(key) && !state.inventory) {
    state.inventory = await api('inventory');
    if (state.tab === key) render();
  }
}


function requestPicker(parent,inline=false) {
  const list = requests(state.trace);
  if (!list.length) {
    return;
  }
  const row = inline ? parent : el('div', null, 'toolbar request-picker');
  if(!inline)parent.append(row);
  select('模型请求',list.map((r,i) => [String(i),`第 ${i+1} 次 · ${r.provider || '未知提供商'} · ${r.model || '默认模型'}`]),String(state.attempt),v => openView(state.tab,Number(v)),row);
}

function render() {
  // Save by record, tab and request; stable data keys survive appended stages.
  if(renderedView) {
    renderedView.cleanup?.();
    const nodes=new Map([...content.querySelectorAll('[data-reading-key]')].map(node=>[node.dataset.readingKey,{open:node.tagName==='DETAILS'?node.open:undefined,top:node.scrollTop,left:node.scrollLeft}]));
    readingViews.set(renderedView.key,{nodes,top:content.scrollTop,page:window.scrollY});
  }
  if(readingTrace!==state.trace?.id) { readingViews.clear();readingTrace=state.trace?.id; }
  const readingKey=JSON.stringify([state.trace?.id,state.tab,['input','tools','skills','compare'].includes(state.tab)?current()?.attempt_id:null,
    state.tab==='tools'?[state.toolCatalogScope,state.toolPage,state.toolQuery,state.toolStatusFilter]:
    state.tab==='skills'?[state.skillCatalogScope,state.skillPage,state.skillQuery,state.skillStatusFilter]:
    state.tab==='input'?state.inputView:null]);
  if(resetReading) { readingViews.clear();resetReading=false; }
  const saved=readingViews.get(readingKey);
  if(readingViews.size>40)readingViews.delete(readingViews.keys().next().value);
  renderedView=null;
  content.replaceChildren();content.className=state.tab;
  const nav = document.querySelector('#tabs'); nav.replaceChildren();
  for (const [key,title] of tabs) {
    const item = button(title,() => changeTab(key),nav);
    item.className = state.tab === key ? 'active' : '';
    item.setAttribute('aria-current',state.tab === key ? 'page' : 'false');
  }
  const selection = document.querySelector('#selection');
  const previousRail = selection.querySelector('.journey');
  const railLeft = previousRail?.scrollLeft || 0;
  selection.replaceChildren();
  if (state.trace) {
    const heading = el('div', null, 'selection-heading');
    const context = el('div', null, 'selection-context');
    const group = conversationGroup(state.trace);
    const meta = [group.label, state.trace.sender_name || state.trace.sender_id, state.trace.started_at];
    context.append(el('h2', state.trace.summary || '无文本消息'), el('small', meta.filter(Boolean).join(' · '), 'muted'));
    heading.append(context);
    const actions = el('div', null, 'toolbar selection-actions');
    heading.append(actions);
    button('导出预览', exportPreview, actions);
    selection.append(heading);
    if (state.tab !== 'overview' && state.tab !== 'settings') {
      const journey = el('div', null, 'journey');
      journey.setAttribute('aria-label', '本记录执行流程');
      journey.append(el('small', '流程', 'muted'));
      for (const [index, block] of buildJourney(state.trace).entries()) {
        if (index) journey.append(el('span', '→', 'muted'));
        const request = Number.isInteger(block.attempt);
        const target = 'flow-' + state.trace.stages.indexOf(block.stages[0]);
        const item = button(block.title, () => request
          ? openView('input', block.attempt)
          : openView('overview', undefined, target), journey);
        if (request && block.attempt === state.attempt) {
          item.className = 'active';
          item.setAttribute('aria-current', 'step');
        }
      }
      selection.append(journey);
      journey.scrollLeft = railLeft;
      const active = journey.querySelector('.active');
      if (active && (active.offsetLeft < journey.scrollLeft ||
          active.offsetLeft + active.offsetWidth > journey.scrollLeft + journey.clientWidth)) {
        journey.scrollLeft = active.offsetLeft - (journey.clientWidth - active.offsetWidth) / 2;
      }
    }
    if (state.trace.truncated) hint('这条记录达到采集上限，部分内容、差异和用量可能缺失。', selection);
  }
  if (!state.trace && !['tools','skills','settings'].includes(state.tab)) {
    content.append(el('div', state.runtime.trace_enabled === false
      ? '采集已关闭。请在插件配置中开启采集并重载插件。'
      : '还没有记录。给机器人发一条消息后点击“刷新”，也可以先查看工具、技能或复读设置。', 'empty'));
    return;
  }
  const views = {overview, input, plugins, tools, skills, compare, usage, settings};
  const cleanup = views[state.tab]();
  const counts=new Map();
  for(const node of content.querySelectorAll('details,pre,.message-directory-list')) {
    const base=JSON.stringify([node.closest('[data-read-key]')?.dataset.readKey||'',node.tagName,node.dataset.readKey||node.querySelector(':scope > summary')?.textContent||node.className]);
    const count=counts.get(base)||0;counts.set(base,count+1);
    node.dataset.readingKey=base+count;
    const previous=saved?.nodes.get(node.dataset.readingKey);
    if (node.tagName === 'DETAILS' && previous && !node.classList.contains('compare-picker')) node.open = previous.open;
  }
  const view = {key:readingKey, cleanup};
  renderedView = view;
  const targetId=pendingTarget;pendingTarget=null;
  requestAnimationFrame(()=>{
    if(renderedView!==view)return;
    for(const node of content.querySelectorAll('[data-reading-key]')) {
      const previous=saved?.nodes.get(node.dataset.readingKey);
      if(!previous)continue;
      node.scrollTop=previous.top;node.scrollLeft=previous.left;
    }
    content.scrollTop=saved?.top||0;
    window.scrollTo({top:saved?saved.page:Math.min(window.scrollY,content.getBoundingClientRect().top+window.scrollY),behavior:'instant'});
    const target = targetId ? document.getElementById(targetId) ||
      content.querySelector('[data-return-id="' + CSS.escape(targetId) + '"]') : null;
    if(target) {
      if(target.tagName==='DETAILS')target.open=true;
      target.tabIndex=-1;target.focus({preventScroll:true});
      target.scrollIntoView({block:'start',behavior:'instant'});
    }
  });
}

function overview() {
  overviewView(state.trace,content,openView);
}

function input() {
  requestPicker(content);
  return inputView(state.trace,current(),state,content,render,openView);
}

function plugins() {
  const row = el('div',null,'toolbar'); content.append(row);
  select('显示',[['changed','有改动或异常'],['all','所有已观测执行']],state.changesOnly?'changed':'all',v=>{state.changesOnly=v==='changed';render();},row);
  const stages = state.trace.stages.filter(s=>s.key==='extension'||(s.key==='plugin_change'&&(!state.changesOnly||dataOf(s).changed||dataOf(s).error)));
  if(!stages.length) content.append(el('div','此筛选下没有插件改动记录。未记录不代表插件没有运行。','empty'));
  for(const stage of stages) {
    const data=dataOf(stage);
    const box=card(data.source || data.report?.source || '来源未知',content);
    box.id=`plugin-${state.trace.stages.indexOf(stage)}`;box.dataset.readKey=box.id;
    box.append(el('span',stage.key==='extension'?'插件自行报告':'运行前后对比','badge'));
    box.append(el('p',`${data.handler || ''} ${data.hook || ''}`));
    if(data.duration_ms!==undefined) box.append(el('small',`${data.duration_ms} ms`,'muted'));
    if(data.error) box.append(el('p',data.error,'bad'));
    if(data.changed) {
      const diff=el('details');
      diff.append(el('summary','变化内容 · − 删除 / + 新增'));
      const pre=el('pre');diff.append(pre);box.append(diff);
      for(const line of data.diff?.lines || []) pre.append(el('span',line,'diff-line'+(line.startsWith('+')?' add':line.startsWith('-')?' remove':'')));
      if(!data.diff) hint('请重新打开这条记录以加载差异。',diff);
      if(data.diff?.truncated) hint('差异过长，已截断；请结合下方修改前后内容查看。',diff);
      for(const key of new Set([...Object.keys(data.before||{}),...Object.keys(data.after||{})])) {
        if(JSON.stringify(data.before?.[key])===JSON.stringify(data.after?.[key])) continue;
        raw(`${key} · 修改前`,data.before?.[key],box);
        raw(`${key} · 修改后`,data.after?.[key],box);
      }
    } else if(stage.key!=='extension') box.append(el('p','未观察到所采集字段变化。','muted'));
    if(data.yielded) raw('插件产出的结果',data.yielded,box);
    if(data.report) raw('补充报告',data.report,box);
  }
}

function tools() {
  const offered=current()?.tools || [];
  const called=(state.trace?.stages||[]).filter(s=>s.key==='tool_start').map(dataOf);
  const names=new Set(called.map(c=>c.tool?.name));
  const hasRequest=!!current();
  const executions=[];
  const pending=new Map();
  for(const stage of (state.trace?.stages||[]).filter(s=>s.key==='tool_start'||s.key==='tool_end')) {
    const data=dataOf(stage);
    const key=`${data.agent_scope||'main'}\u0000${data.tool?.name||'未知工具'}`;
    if(stage.key==='tool_start') {
      const execution={name:data.tool?.name||'未知工具',scope:data.agent_scope||'main',start:data,end:null,events:[stage]};
      executions.push(execution);
      if(!pending.has(key))pending.set(key,[]);
      pending.get(key).push(execution);
    } else {
      const waiting=pending.get(key)?.find(item=>!item.end);
      if (waiting) {
        waiting.end = data;
        waiting.events.push(stage);
      } else executions.push({name:data.tool?.name||'未知工具',scope:data.agent_scope||'main',start:null,end:data,events:[stage]});
    }
  }
  content.append(el('h2',`工具执行记录 · 整条记录 · ${executions.length} 次`));
  if(executions.length) raw('工具记录说明','同一主/子代理范围内的同名工具按采集顺序配对，并发时不能保证一一对应。“未采集到返回”可能是仍在执行、记录被截断，或该路径没有结束事件。',content);
  else content.append(el('div',state.trace?'这条记录没有观测到实际工具执行。':'选择一条记录后查看实际工具执行。','empty'));
  for(const [index,execution] of executions.entries()) {
    const box=card(`${execution.scope==='nested'?'子代理':'主代理'} · ${execution.name}`,content);
    box.className+=' tool-execution';
    box.dataset.readKey=`tool-execution-${index}`;
    box.id = 'tool-event-' + state.trace.stages.indexOf(execution.events[0]);
    if (execution.events[1]) box.dataset.returnId = 'tool-event-' + state.trace.stages.indexOf(execution.events[1]);
    const status=execution.end?.error?'执行失败':execution.start&&execution.end?'已采集到返回':execution.start?'未采集到返回':'缺少开始记录';
    box.append(el('span',status,'badge'));
    const args=execution.start?.arguments??execution.end?.arguments;
    if(args!==undefined)raw('调用参数',args,box);
    if(execution.end?.error)box.append(el('p',execution.end.error,'bad'));
    if(execution.end&&execution.end.result!==undefined)raw('工具返回',execution.end.result,box);
    raw('原始采集数据',{start:execution.start,end:execution.end},box);
  }
  const catalogTitle = el('h2', hasRequest && state.toolCatalogScope === 'request'
    ? `工具目录 · 请求 ${state.attempt + 1}` : '工具目录 · 当前注册', 'tool-catalog-heading');
  catalogTitle.id = 'tool-catalog';
  content.append(catalogTitle);
  content.append(el('p',hasRequest&&state.toolCatalogScope==='request'?'当前请求提供给模型的工具；实际执行见上方记录。':'当前实时注册的工具目录，历史请求的工具以请求快照为准。','muted'));
  const catalogControls=el('div',null,'toolbar');content.append(catalogControls);
  requestPicker(catalogControls,true);
  if(hasRequest) select('查看',[['request',`本次请求 · ${offered.length}`],['live',`实时注册 · ${(state.inventory?.tools||[]).length}`]],state.toolCatalogScope,v=>{
    state.toolQuery='';state.toolPage=0;
    state.toolCatalogScope=v;render();
  },catalogControls);
  else state.toolCatalogScope='live';
  select('启用状态',[['all','全部'],['enabled','已启用'],['disabled','未启用']],state.toolStatusFilter,v=>{state.toolStatusFilter=v;state.toolPage=0;render();},catalogControls);
  searchBox('搜索工具名、说明或来源',state.toolQuery,value=>{state.toolQuery=value;state.toolPage=0;render();},catalogControls);
  const source=state.toolCatalogScope==='request'&&hasRequest?offered:(state.inventory?.tools||[]);
  const query=state.toolQuery.trim().toLowerCase();
  const filtered=source.filter(tool=>
    (state.toolStatusFilter==='all'||(state.toolStatusFilter==='enabled'?tool.active===true:tool.active===false))&&
    `${tool.name||''} ${tool.description||''} ${tool.source||''}`.toLowerCase().includes(query)
  );
  const pages=Math.max(1,Math.ceil(filtered.length/20));state.toolPage=Math.min(state.toolPage,pages-1);
  content.append(el('p',`${state.toolCatalogScope==='request'&&hasRequest?`请求 ${state.attempt+1} 提供给模型的工具`:'当前实时注册'} ${source.length} 个 · 当前显示 ${filtered.length} 个匹配项`,'muted'));
  if(!filtered.length) content.append(el('div',source.length?'没有符合搜索条件的工具。':state.toolCatalogScope==='request'?'这次请求没有提供工具。可切换到“实时注册”查看全部目录。':state.inventory?'没有可显示的工具。':'正在加载工具目录…','empty'));
  for(const tool of filtered.slice(state.toolPage*20,state.toolPage*20+20)) {
    const box=card(tool.name,content);box.dataset.readKey=`tool-${tool.name}`;
    box.append(el('span',state.toolCatalogScope==='request'&&hasRequest?'本次提供':'当前注册','badge'));
    if(names.has(tool.name)) box.append(el('span','本次对话已调用','badge'));
    if(tool.active===false) box.append(el('span','未启用','badge'));
    box.append(el('p',tool.description),el('small',`来源：${tool.source}`,'muted'));
    raw('参数定义',tool.parameters,box);
  }
  if(filtered.length>20) {
    const pager=el('div',null,'toolbar');content.append(pager);
    button('上一页',()=>{state.toolPage--;render();},pager).disabled=state.toolPage===0;
    pager.append(el('small',`${state.toolPage+1} / ${pages}`));
    button('下一页',()=>{state.toolPage++;render();},pager).disabled=state.toolPage+1>=pages;
  }
  for(const error of state.inventory?.errors||[]) hint(error,content);
}

function skills() {
  const req=current();
  const offered=requestSkills(req?.messages || []);
  const list=state.inventory?.skills || [];
  const enabled=list.filter(s=>s.active===true).length;
  content.append(el('h2',req&&state.skillCatalogScope==='request'?`技能目录 · 请求 ${state.attempt+1}`:'技能目录 · 本地文件'));
  content.append(el('p',req&&state.skillCatalogScope==='request'?'选中请求的 system / developer 指令中携带的技能目录。携带目录不代表模型读取或执行了技能。':'当前本地技能文件、开关和所属插件状态。请求实际携带的技能以请求快照为准。','muted'));
  const controls=el('div',null,'toolbar');content.append(controls);
  requestPicker(controls,true);
  if(req) select('查看',[['request',`本次请求包含 · ${offered.length}`],['local',`本地文件 · ${list.length}`]],state.skillCatalogScope,v=>{state.skillCatalogScope=v;state.skillPage=0;render();},controls);
  else state.skillCatalogScope='local';
  select('启用状态',[['all','全部'],['enabled','已启用'],['disabled','未启用']],state.skillStatusFilter,v=>{state.skillStatusFilter=v;state.skillPage=0;render();},controls);
  searchBox('搜索技能名、说明或来源',state.skillQuery,value=>{state.skillQuery=value;state.skillPage=0;render();},controls);
  if(state.skillCatalogScope==='local') button('刷新当前目录',async()=>{state.inventory=await api('inventory');render();},controls);
  const source=state.skillCatalogScope==='request'&&req?offered:list;
  const query=state.skillQuery.trim().toLowerCase();
  const filtered=source.filter(skill=>{
    const isEnabled=state.skillCatalogScope==='request'&&req?true:skill.active===true;
    const isDisabled=state.skillCatalogScope==='request'&&req?false:skill.active===false;
    return (state.skillStatusFilter==='all'||(state.skillStatusFilter==='enabled'?isEnabled:isDisabled))&&
      `${skill.name||''} ${skill.description||''} ${skill.path||''} ${skill.plugin_name||''} ${skill.source_label||''} ${skill.source_type||''}`.toLowerCase().includes(query);
  });
  const pages=Math.max(1,Math.ceil(filtered.length/20));state.skillPage=Math.min(state.skillPage,pages-1);
  content.append(el('p',state.skillCatalogScope==='request'&&req?`本次携带 ${offered.length} 项 · 当前显示 ${filtered.length} 项`:`本地文件 ${list.length} 项 · 技能开关开启 ${enabled} 项 · 当前显示 ${filtered.length} 项`,'muted'));
  if(!filtered.length) content.append(el('div',source.length?'没有符合筛选条件的技能。':state.skillCatalogScope==='request'?'这次请求没有识别到技能目录。':state.inventory?'当前没有可读取的技能。':'正在加载技能目录…','empty'));
  for(const skill of filtered.slice(state.skillPage*20,state.skillPage*20+20)) {
    const box=card(skill.name,content);box.dataset.readKey=`skill-${skill.path||skill.name}`;
    if(state.skillCatalogScope==='request'&&req) {
      box.append(el('span',`本次请求包含 · 消息 #${skill.messageIndex+1}`,'badge'));
      box.append(el('p',skill.description),el('small',skill.path,'muted'));
    } else {
      box.append(el('span',skill.active===true?'技能开关：开':skill.active===false?'技能开关：关':'技能开关：未知','badge'));
      if(skill.plugin_name) box.append(el('span',skill.plugin_registered===false?'所属插件未注册':skill.plugin_active===false?'所属插件已停用':skill.plugin_active===true?'所属插件已启用':'所属插件状态未知，请刷新','badge'));
      box.append(el('p',skill.description),el('small',`来源：${skill.plugin_name||skill.source_label||skill.source_type} · ${skill.path}`,'muted'));
      raw('SKILL.md 当前内容',skill.content ?? skill.content_error ?? '没有本地文件',box);
    }
  }
  if(filtered.length>20) {
    const pager=el('div',null,'toolbar');content.append(pager);
    button('上一页',()=>{state.skillPage--;render();},pager).disabled=state.skillPage===0;
    pager.append(el('small',`${state.skillPage+1} / ${pages}`));
    button('下一页',()=>{state.skillPage++;render();},pager).disabled=state.skillPage+1>=pages;
  }
  for(const error of state.inventory?.errors||[]) hint(error,content);
}

function compare() {
  if (!current()) {
    content.append(el('div', '当前记录没有模型请求可供对比。请在对话记录中选择带有“请求”标记的消息。', 'empty'));
    return;
  }
  const baseline = requests(state.left);
  const sides = el('div', null, 'compare-sides');
  content.append(sides);
  const origin = card('基准请求', sides);
  const target = card('当前请求', sides);
  for (const [box, trace] of [[origin, state.left], [target, state.trace]]) {
    if (!trace) {
      box.append(el('p', compareSearch.loading ? '正在读取上一条记录…' : '没有更早的可用请求，请选择基准记录。', 'muted'));
      continue;
    }
    const title = el('p', trace.summary || '无文本消息', 'compare-title');
    title.title = title.textContent;
    box.append(title, el('small', [conversationGroup(trace).label, trace.sender_name, trace.started_at].filter(Boolean).join(' · '), 'muted'));
  }
  if (baseline.length) {
    const row = el('div', null, 'toolbar');
    origin.append(row);
    select('模型请求', baseline.map((r,i) => [String(i), `第 ${i + 1} 次 · ${r.provider || '未知提供商'} · ${r.model || '默认模型'}`]),
      String(state.leftAttempt), v => {
        state.leftAttempt = Number(v);
        compareSearch.manual = true;
        ++compareSelectionVersion;
        render();
      }, row);
  }
  requestPicker(target);
  const picker = el('details', null, 'card compare-picker');
  picker.open = !!compareSearch.open;
  picker.append(el('summary', state.left ? '更换基准记录' : '选择基准记录'));
  content.append(picker);
  picker.ontoggle = () => { if (picker.isConnected) compareSearch.open = picker.open; };
  const filters = el('div', null, 'toolbar compare-filters');
  picker.append(filters);
  const comparable = state.traces.filter(t => t.request_count !== 0);
  const groups = new Map(comparable.map(trace => {
    const group = conversationGroup(trace);
    return [group.key, `${group.label} · ${group.platform}`];
  }));
  groups.delete(conversationGroup(state.trace).key);
  select('会话', [['same','当前会话'], ['all','全部会话'], ...groups], compareSearch.group, value => {
    compareSearch.group = value;
    compareSearch.page = 0;
    render();
  }, filters);
  searchBox('搜索消息、发送者或时间', compareSearch.query, value => {
    compareSearch.query = value;
    compareSearch.page = 0;
    render();
  }, filters);
  const matches = el('div', null, 'compare-matches');
  picker.append(matches);
  const showMatches = () => {
    matches.replaceChildren();
    const query = compareSearch.query.trim().toLowerCase();
    const groupKey = compareSearch.group === 'same' ? conversationGroup(state.trace).key : compareSearch.group;
    const candidates = comparable.filter(trace => {
      const group = conversationGroup(trace);
      return (groupKey === 'all' || group.key === groupKey) &&
        [trace.summary, trace.started_at, trace.sender_name, trace.sender_id, group.label, group.platform]
          .join(' ').toLowerCase().includes(query);
    });
    const pages = Math.max(1, Math.ceil(candidates.length / 8));
    compareSearch.page = Math.min(compareSearch.page, pages - 1);
    if (pages > 1) {
      const pager = el('div', null, 'toolbar record-pagination');
      matches.append(pager);
      button('上一页', () => { compareSearch.page--; showMatches(); }, pager).disabled = !compareSearch.page;
      pager.append(el('small', `${compareSearch.page + 1} / ${pages} · ${candidates.length} 条`, 'muted'));
      button('下一页', () => { compareSearch.page++; showMatches(); }, pager).disabled = compareSearch.page + 1 >= pages;
    }
    const records = el('div', null, pages > 1 ? 'compare-records paged' : 'compare-records');
    matches.append(records);
    if (pages > 1) scrollTopButton(records, '比较对象列表回到顶部');
    for (const trace of candidates.slice(compareSearch.page * 8, compareSearch.page * 8 + 8)) {
      const same = trace.id === state.trace.id;
      const item = button('', async () => {
        const version = ++compareSelectionVersion;
        const left = same ? state.trace : (await api('detail', {id:trace.id})).trace;
        if (version !== compareSelectionVersion) return;
        state.left = left;
        state.leftAttempt = same ? (state.attempt > 0 ? state.attempt - 1 : 1) : Math.max(0, requests(left).length - 1);
        Object.assign(compareSearch, {manual:true, open:false, loading:false});
        picker.open = false;
        if (state.tab === 'compare') render();
      }, records);
      item.className = 'compare-record' + (state.left?.id === trace.id ? ' active' : '');
      item.disabled = same && requests(state.trace).length < 2;
      item.setAttribute('aria-pressed', String(state.left?.id === trace.id));
      item.append(el('strong', trace.summary || '无文本消息'), el('small',
        [trace.started_at, conversationGroup(trace).label, trace.sender_name || trace.sender_id,
          same ? '当前记录' : '', trace.request_count + ' 次请求'].filter(Boolean).join(' · ')));
    }
    if (!candidates.length) records.append(el('div', '没有匹配的请求。可清空搜索或切换到全部会话。', 'empty'));
  };
  showMatches();

  const actions = el('div', null, 'toolbar compare-actions');
  const output = el('div');
  content.append(actions, output);
  select('范围', [['base','提示词与工具'], ['all','全部内容']], state.scope, value => {
    state.scope = value;
    if (!compareSearch.loading) ++compareSelectionVersion;
    output.replaceChildren();
  }, actions);
  const left = baseline[state.leftAttempt];
  const right = current();
  const identical = state.left?.id === state.trace.id && left?.attempt_id === right.attempt_id;
  const compareButton = button('显示差异', async () => {
    const version = ++compareSelectionVersion;
    const result = await api('compare', {
      left:{trace_id:state.left.id, attempt_id:left.attempt_id},
      right:{trace_id:state.trace.id, attempt_id:right.attempt_id}, scope:state.scope,
    });
    if (version !== compareSelectionVersion || !output.isConnected) return;
    output.replaceChildren();
    if (!result.lines.length) {
      hint('所选范围没有变化。', output);
      return;
    }
    const pre = el('pre');
    output.append(pre);
    for (const line of result.lines) pre.append(el('span', line,
      'diff-line' + (line.startsWith('+') ? ' add' : line.startsWith('-') ? ' remove' : '')));
    if (result.truncated) hint('差异过长，仅显示前 5000 行。', output);
  }, actions);
  compareButton.disabled = !left || identical;
  compareButton.className = 'primary';
  if (identical) actions.append(el('small', '两边选中了同一次请求，请更换其中一项。', 'muted'));
  if (requests(state.trace).length > 1) {
    button('选择相邻请求', () => {
      ++compareSelectionVersion;
      compareSearch.loading = false;
      compareSearch.open = false;
      compareSearch.manual = false;
      state.left = null;
      return openView('compare', Math.max(1, state.attempt));
    }, actions);
  }
  const note = el('p', '− 基准中删除的内容　+ 当前新增的内容。提示词与工具包括系统指令、工具定义和额外内容。查看 user 消息的变化，请选“全部内容”。', 'muted compare-note');
  content.insertBefore(note, output);
}


function usage() {
  const list=requests(state.trace);
  const responses=state.trace.stages.filter(s=>s.key==='model_response').map(dataOf);
  let reported=0;
  const requestEstimates=new Map();
  const models=new Map();
  for(const req of list) {
    const key=JSON.stringify([req.provider||'',req.model||'']);
    const summary=models.get(key)||{name:`${req.model||'未知模型'}${req.provider?` · ${req.provider}`:''}`,input:0,output:0,cached:0,requests:0,reported:0,counts:{input:0,output:0,cached:0},estimate:{系统指令:0,用户消息:0,历史回复:0,工具结果:0,其他:0,工具定义:0}};
    summary.requests++;
    models.set(key,summary);
    const segments={系统指令:[],用户消息:[],历史回复:[],工具结果:[],其他:[],工具定义:req.tools||[]};
    for(const message of req.messages||[]) (segments[{system:'系统指令',developer:'系统指令',user:'用户消息',assistant:'历史回复',tool:'工具结果'}[message.role]||'其他']).push(message);
    const estimates={};
    for(const [name,items]of Object.entries(segments)) {
      estimates[name]=items.length?Math.ceil(JSON.stringify(items).length/4):0;
      summary.estimate[name]+=estimates[name];
    }
    requestEstimates.set(req,estimates);
    const u=responses.find(r=>r.attempt_id===req.attempt_id)?.response?.usage;
    if(!u)continue;
    reported++;
    summary.reported++;
    const values={input:u.input??(u.input_other!=null&&u.input_cached!=null?Number(u.input_other)+Number(u.input_cached):null),output:u.output,cached:u.input_cached};
    for(const [field,value]of Object.entries(values)) {
      if(value==null||!Number.isFinite(Number(value)))continue;
      summary[field]+=Number(value);summary.counts[field]++;
    }
  }
  if(!models.size) {
    content.append(el('h2','Token 与耗时'),el('div','这条记录没有模型请求快照，无法汇总 Token 用量与耗时。','empty'));
    return;
  }
  content.append(el('p',`整条记录 · ${reported} / ${list.length} 次请求返回用量。缓存命中已包含在输入中。`,'muted'));
  raw('用量与粗估说明','API 返回用量只累计已提供的数据；缺失、失败、截断或内部重试可能使统计不完整。内容粗估按序列化字符数 ÷ 4 累加，只包含输入消息和工具定义，不能用于确认账单。',content);
  for(const summary of models.values()) {
    const box=card(summary.name,content);box.className+=' usage-model';
    box.querySelector('h3').append(el('small',`${summary.requests} 次请求 · 回报 ${summary.reported} 次`,'muted'));
    const reportedValues=[['累计输入','input'],['累计输出','output'],['缓存命中','cached']].map(([label,field])=>`${label} ${summary.counts[field]?summary[field].toLocaleString():'未提供'}`);
    const reportedLine=el('p',null,'usage-line');reportedLine.append(el('strong','API 返回用量（累计）：'),el('span',reportedValues.join(' · ')));box.append(reportedLine);
    const estimatedValues=Object.entries(summary.estimate).map(([name,value])=>`${name} ≈ ${value.toLocaleString()}`);
    const estimatedLine=el('p',null,'usage-line');estimatedLine.append(el('strong','内容分布粗估：'),el('span',estimatedValues.join(' · ')));box.append(estimatedLine);
  }
  content.append(el('h2','逐次请求'));
  for(const req of list) {
    const response=responses.find(r=>r.attempt_id===req.attempt_id);
    const u=response?.response?.usage;
    const box=card(`请求 ${list.indexOf(req)+1} · ${req.provider||'未知提供商'}`,content);
    box.dataset.readKey=`usage-${req.attempt_id}`;
    if(u) {
      const input=u.input ?? ((u.input_other||0)+(u.input_cached||0));
      box.append(el('p',`服务商回报：输入 ${input} · 输出 ${u.output??'未提供'} · 缓存输入 ${u.input_cached??'未提供'}`));
    } else box.append(el('p','服务商未提供用量；不会计为零。','muted'));
    box.append(el('p',`请求耗时：${response?.duration_ms ?? '未记录'} ms`));
    raw('内容分布粗估（序列化字符数 ÷ 4，非模型分词）',requestEstimates.get(req),box);
  }
}

function settings() {
  const r=state.runtime;
  const box=card('复读探针',content);
  box.append(el('p',`当前：${r.echo||'未知'} · ${r.send_mode==='proactive'?'主动发送':'被动回复'} · ${r.echo_content==='chain'?'完整消息链':'纯文本'}`));
  hint('被动回复会进入 AstrBot 回复处理流程；主动发送直接调用发送接口。群 / 用户白名单和发送方式在插件配置中设置。这里的开关是临时覆盖，重载后恢复配置。',box);
  const row=el('div',null,'toolbar');box.append(row);
  for(const [action,label]of [['on','开启复读'],['off','关闭复读'],['reset','恢复配置']])button(label,async()=>{state.runtime=await api('echo',{action});render();},row);
  const coverage=card('采集能力与边界',content);
  for(const [key,title]of [['handlers','插件执行边界'],['runner','内置 Agent 逐轮请求'],['wire_payload','最终 HTTP 请求报文']])coverage.append(el('p',`${r.coverage?.[key]?'已启用':'未覆盖'} · ${title}`));
  hint('仅采集启用之后发生的事件。插件私有后台任务、第三方 Agent、绕过 AstrBot 的网络请求、模型内部思考均不保证可见。插件名归因覆盖已包装的事件处理函数；并发 / 嵌套修改只证明发生在执行区间。',coverage);
  if(!r.trace_enabled)hint('日志采集已关闭，可在插件配置中开启并重载。',coverage);
  if(r.storage_error)hint(r.storage_error,coverage);
  hint('数据默认保存在本机。单阶段 256 KiB、单记录 2 MiB / 300 阶段，总内容约 64 MiB；触及上限会明确标记。已知密钥字段会隐藏，但聊天正文仍可能含隐私。',coverage);
  button('清空当前调试记录',async()=>{if(!window.confirm('清空当前内存及数据库中的调试记录？旧版 JSONL 备份会保留。'))return;await api('traces/clear',{});state.trace=null;state.left=null;await refresh();render();},coverage).className='danger';
}

function exportPreview() {
  const trace=structuredClone(state.trace);
  for(const key of ['umo','sender_id','sender_name','group_id','group_name','platform_id'])trace[key]='[已隐藏]';
  const text=JSON.stringify(trace,null,2).replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+/gi,'Bearer [已隐藏]').replace(/\bsk-[A-Za-z0-9_-]{12,}/g,'[已隐藏密钥]');
  content.replaceChildren();
  content.append(el('h2','导出预览'));
  hint('已隐藏记录头部身份字段和部分常见密钥格式。正文、工具参数及路径仍可能包含个人信息，请检查后再分享。',content);
  raw('即将导出的内容',text,content,true);
  const row=el('div',null,'toolbar export-actions');content.append(row);
  button('下载此 JSON',()=>{
    const url=URL.createObjectURL(new Blob([text],{type:'application/json'}));
    const link=el('a');link.href=url;link.download=`msgdebugger-${trace.id}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  },row);
  button('返回',()=>render(),row);
}

scrollTopButton(document.querySelector('aside'), '对话记录回到顶部');
scrollTopButton(content, '页面回到顶部', narrow);

function setListCollapsed(collapsed) {
  document.body.classList.toggle('records-collapsed', collapsed);
  recordsToggle.setAttribute('aria-expanded', String(!collapsed));
  recordsToggle.textContent = collapsed ? '展开列表' : '收起列表';
}

setListCollapsed(narrow.matches);
narrow.addEventListener('change', () => setListCollapsed(narrow.matches));
recordsToggle.onclick = () => setListCollapsed(!document.body.classList.contains('records-collapsed'));
refreshButton.onclick = async () => {
  refreshButton.disabled = true;
  refreshButton.textContent = '刷新中';
  try { await refresh(true); }
  finally { refreshButton.disabled = false; refreshButton.textContent = '刷新'; }
};
document.querySelector('#search').oninput = () => {
  state.groupPages.clear();
  document.querySelector('aside').scrollTop = 0;
  renderList();
};
render();
try {
  if (bridge?.ready) await Promise.race([bridge.ready(), new Promise((_, reject) =>
    setTimeout(() => reject(new Error('页面连接超时，请从插件 Pages 重新打开。')), 12000))]);
  await refresh();
} catch (error) { document.querySelector('#notice').textContent = error.message; }
setInterval(() => {
  if (!document.hidden && document.querySelector('#auto').checked && !refreshing) refresh();
}, 4000);
