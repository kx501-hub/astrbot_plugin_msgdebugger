import {el, card, raw, button, select, searchBox, hint, dataOf, scrollTopButton} from './ui.js';
import {requestSkills} from './skills.js';
import {conversationGroup, buildJourney, pluginChanges, overviewView, inputView} from './conversation.js';

const bridge = window.AstrBotPluginPage;
const tabs = [['overview','过程总览'],['input','模型输入'],['plugins','插件改动'],['tools','工具'],['skills','技能'],['compare','请求对比'],['usage','Token 与耗时'],['settings','复读与采集']];
const narrow = window.matchMedia('(max-width:650px), (max-height:500px)');
const recordsToggle = document.querySelector('#toggle-records');
const refreshButton = document.querySelector('#refresh');
const state = {
  traces:[], trace:null, tab:'overview', attempt:0, runtime:{}, inventory:null, expandedTitle:false,
  left:null, leftAttempt:0, scope:'base', changesOnly:true,
  groupOpen:new Map(), groupPages:new Map(), pinnedGroups:new Set(),
  inputView:'chat', inputFilter:'all', inputQuery:'', decodeUnicode:true, collapseBase64:true,
  toolCatalogScope:'request', toolQuery:'', toolPage:0, toolStatusFilter:'all',
  skillCatalogScope:'request', skillQuery:'', skillPage:0, skillStatusFilter:'all',
};
let inventoryRequest = null;
let inventoryError = '';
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
const modelLabel = req => [...new Set([req.model, req.provider].filter(Boolean))].join(' · ') || '模型名称未记录';
const requestOption = (req, index) => [String(index), '第 ' + (index + 1) + ' 次 · ' + modelLabel(req)];
const titleSize = new ResizeObserver(entries => {
  for (const {target} of entries) {
    if (!target.isConnected) continue;
    const limit = parseFloat(getComputedStyle(target).lineHeight) * 2;
    target.nextElementSibling.hidden = target.scrollHeight <= limit + 1;
  }
});

function updateRefreshButton() {
  const latest = state.trace && state.traces.find(item => item.id === state.trace.id);
  const changed = latest && (latest.stage_count > state.trace.stages.length ||
    (latest.truncated && !state.trace.truncated));
  refreshButton.classList.toggle('has-updates', !!changed);
  refreshButton.textContent = refreshButton.disabled ? '刷新中' : changed ? '有更新' : '刷新';
  refreshButton.title = changed ? '当前记录有新内容，点击刷新' : '更新列表和当前记录';
}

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
        tab:'overview', attempt:0, inputFilter:'all', inputQuery:'', left:null, expandedTitle:false,
        toolCatalogScope:'request', toolPage:0, toolQuery:'', toolStatusFilter:'all',
        skillCatalogScope:'request', skillPage:0, skillQuery:'', skillStatusFilter:'all',
      });
    }
    state.trace = result.trace;
    updateRefreshButton();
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
          updateRefreshButton();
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
  const live = (key === 'tools' && (!current() || state.toolCatalogScope === 'live')) ||
    (key === 'skills' && (!current() || state.skillCatalogScope === 'local'));
  const loading = live && !state.inventory ? loadInventory() : null;
  const target = pendingTarget;
  render();
  if (loading) {
    const loadingView = renderedView;
    await loading;
    if (state.tab === key) {
      if (renderedView === loadingView) pendingTarget = target;
      render();
    }
  }
}

async function loadInventory() {
  if (!inventoryRequest) {
    inventoryError = '';
    inventoryRequest = api('inventory').then(data => {
      state.inventory = data;
    }).catch(error => {
      inventoryError = '读取目录失败，请点击“刷新目录”重试。' + error.message;
    }).finally(() => { inventoryRequest = null; });
  }
  await inventoryRequest;
}


function requestPicker(parent,inline=false) {
  const list = requests(state.trace);
  if (!list.length) {
    return;
  }
  const row = inline ? parent : el('div', null, 'toolbar request-picker');
  if(!inline)parent.append(row);
  const target = inline ? (state.tab === 'tools' ? 'tool-catalog' : 'skill-catalog') : null;
  const picker = select('模型请求', list.map(requestOption), String(state.attempt),
    value => openView(state.tab, Number(value), target), row);
  picker.title = picker.selectedOptions[0]?.textContent || '';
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
  if(resetReading) { readingViews.delete(readingKey);resetReading=false; }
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
  const journey = document.querySelector('.journey');
  const railLeft = journey.scrollLeft;
  journey.replaceChildren();
  titleSize.disconnect();
  selection.replaceChildren();
  if (state.trace) {
    const heading = el('div', null, 'selection-heading');
    const context = el('div', null, 'selection-context');
    const group = conversationGroup(state.trace);
    const meta = [group.label, state.trace.chat_type === 'private' ? '' : state.trace.sender_name || state.trace.sender_id, state.trace.started_at];
    const title = el('h2', state.trace.summary || '无文本消息');
    title.id = 'selected-message';
    context.append(title);
    const expand = button('', () => {
      state.expandedTitle = !state.expandedTitle;
      showTitle();
    }, context);
    const showTitle = () => {
      title.classList.toggle('compact', !state.expandedTitle);
      expand.textContent = state.expandedTitle ? '收起消息' : '展开消息';
      expand.setAttribute('aria-expanded', String(state.expandedTitle));
    };
    expand.className = 'text-link';
    expand.setAttribute('aria-controls', title.id);
    expand.hidden = true;
    showTitle();
    titleSize.observe(title);
    context.append(el('small', meta.filter(Boolean).join(' · '), 'muted'));
    heading.append(context);
    const actions = el('div', null, 'toolbar selection-actions');
    heading.append(actions);
    button('导出预览', exportPreview, actions);
    selection.append(heading);
    const blocks = state.tab === 'overview' || state.tab === 'settings' ? [] : buildJourney(state.trace);
    if (blocks.length > 1) {
      journey.append(el('small', '流程', 'muted'));
      for (const [index, block] of blocks.entries()) {
        if (index) journey.append(el('span', '→', 'muted'));
        const request = Number.isInteger(block.attempt);
        const stageIndex = state.trace.stages.indexOf(block.stages[0]);
        const tool = block.kind === 'tool';
        const title = tool && block.stages[0].key === 'tool_end' ? '返回 · ' + block.title : block.title;
        const item = button(title, () => {
          if (request) return openView('input', block.attempt);
          if (tool) return openView('tools', undefined, 'tool-event-' + stageIndex);
          return openView('overview', undefined, 'flow-' + stageIndex);
        }, journey);
        if (request && block.attempt === state.attempt) {
          item.className = 'active';
          item.setAttribute('aria-current', 'step');
        }
      }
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
      if (target.tagName === 'DETAILS') target.open = true;
      const instruction = target.querySelector('.message-instruction');
      if (instruction) instruction.open = true;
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
  const row = el('div', null, 'toolbar');
  content.append(row);
  select('显示', [['changed','有改动或异常'], ['all','所有执行记录']], state.changesOnly ? 'changed' : 'all',
    value => { state.changesOnly = value === 'changed'; render(); }, row);
  const entries = state.trace.stages.filter(stage => stage.key === 'extension' ||
    (stage.key === 'plugin_change' && (!state.changesOnly || dataOf(stage).changed || dataOf(stage).error)));
  row.append(el('small', '整条记录 · ' + entries.length + ' 条', 'muted'));
  if (!entries.length) {
    content.append(el('div', state.changesOnly ? '没有记录到插件改动或异常。可切换到“所有执行记录”查看其他插件活动。'
      : '没有采集到插件执行记录。', 'empty'));
    return;
  }

  for (const stage of entries) {
    const data = dataOf(stage);
    const box = card(data.source || data.report?.source || '来源未知', content);
    box.id = 'plugin-' + state.trace.stages.indexOf(stage);
    box.dataset.readKey = box.id;
    const meta = [stage.at?.split(' ').at(-1), data.duration_ms != null ? data.duration_ms + ' ms' : '',
      stage.key === 'extension' ? '插件自行报告' : ''];
    box.querySelector('h3').append(el('small', meta.filter(Boolean).join(' · '), 'muted'));
    if (data.error) box.append(el('p', data.error, 'bad'));
    if (data.changed) {
      const changes = pluginChanges(data);
      box.append(el('p', changes.summary));
      const diff = el('details');
      diff.append(el('summary', '变化内容  ·  − 删除 / + 新增'));
      box.append(diff);
      if (data.diff?.lines?.length) {
        const pre = el('pre');
        for (const line of data.diff.lines) {
          const kind = line.startsWith('+') ? ' add' : line.startsWith('-') ? ' remove' : '';
          pre.append(el('span', line, 'diff-line' + kind));
        }
        diff.append(pre);
      } else hint('没有可显示的逐行差异，请查看修改前后的内容。', diff);
      if (data.diff?.truncated) hint('差异过长，已截断。请结合下方内容查看。', diff);
      for (const {key, name} of changes.fields) {
        raw(name + ' · 修改前', data.before?.[key] === undefined ? '无此字段' : data.before[key], box);
        raw(name + ' · 修改后', data.after?.[key] === undefined ? '无此字段' : data.after[key], box);
      }
    } else if (stage.key !== 'extension') box.append(el('p', '采集的字段没有变化。', 'muted'));
    if (data.yielded) raw('插件返回的结果', data.yielded, box);
    if (data.report) raw('补充报告', data.report, box);
    const handler = [data.hook, data.handler].filter(Boolean).join(' · ');
    if (handler) box.append(el('small', handler, 'muted'));
  }
}

function tools() {
  const names = new Set();
  const executions=[];
  const pending=new Map();
  for(const stage of (state.trace?.stages||[]).filter(s=>s.key==='tool_start'||s.key==='tool_end')) {
    const data=dataOf(stage);
    const key=`${data.agent_scope||'main'}\u0000${data.tool?.name||'未知工具'}`;
    if(stage.key==='tool_start') {
      if (data.tool?.name) names.add(data.tool.name);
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
  const heading = el('h2', '工具执行记录');
  heading.append(el('small', '整条记录 · ' + executions.length + ' 次', 'muted'));
  content.append(heading);
  if (executions.length) {
    button('跳到工具目录', () => document.getElementById('tool-catalog').scrollIntoView({block:'start'}), heading).className = 'text-link';
  }
  if(executions.length) raw('工具记录说明','同一主/子代理范围内的同名工具按采集顺序配对，并发时不能保证一一对应。“未采集到返回”可能是仍在执行、记录被截断，或该路径没有结束事件。',content);
  else content.append(el('div',state.trace?'这条记录没有观测到实际工具执行。':'选择一条记录后查看实际工具执行。','empty'));
  for(const [index,execution] of executions.entries()) {
    const box=card(`${execution.scope==='nested'?'子代理':'主代理'} · ${execution.name}`,content);
    box.className+=' tool-execution';
    box.dataset.readKey=`tool-execution-${index}`;
    box.id = 'tool-event-' + state.trace.stages.indexOf(execution.events[0]);
    if (execution.events[1]) box.dataset.returnId = 'tool-event-' + state.trace.stages.indexOf(execution.events[1]);
    const status = execution.end?.error ? '执行失败' : execution.start && execution.end ? '已返回'
      : execution.start ? '未采集到返回' : '缺少开始记录';
    const title = box.querySelector('h3');
    title.append(el('small', status, execution.end?.error ? 'bad' : execution.start && execution.end ? 'good' : 'muted'));
    const source = execution.start?.tool?.source || execution.end?.tool?.source;
    if (source) title.append(el('small', source, 'muted'));
    const args=execution.start?.arguments??execution.end?.arguments;
    if(args!==undefined)raw('调用参数',args,box);
    if(execution.end?.error)box.append(el('p',execution.end.error,'bad'));
    if(execution.end&&execution.end.result!==undefined)raw('工具返回',execution.end.result,box);
    raw('原始采集数据',{start:execution.start,end:execution.end},box);
  }
  catalog('tool', names);
}

function skills() {
  catalog('skill');
}

function catalog(type, called = new Set()) {
  const isTool = type === 'tool';
  const name = isTool ? '工具' : '技能';
  const req = current();
  const live = isTool ? 'live' : 'local';
  const liveLabel = isTool ? '实时注册' : '本地文件';
  const scopeKey = type + 'CatalogScope';
  const pageKey = type + 'Page';
  const queryKey = type + 'Query';
  const filterKey = type + 'StatusFilter';
  const inRequest = !!req && state[scopeKey] === 'request';
  const offered = isTool ? (req?.tools || []) : requestSkills(req?.messages || []);
  const local = state.inventory?.[type + 's'];
  const source = inRequest ? offered : (local || []);
  const title = el('h2', name + '目录', 'catalog-heading');
  title.id = type + '-catalog';
  content.append(title);
  const controls = el('div', null, 'toolbar catalog-scope');
  content.append(controls);
  if (req) {
    const modes = el('div', null, 'view-switch');
    controls.append(modes);
    for (const [scope, label] of [['request', '本次请求'], [live, liveLabel]]) {
      const toggle = button(label, () => {
        if (scope === state[scopeKey]) return;
        state[scopeKey] = scope;
        state[pageKey] = 0;
        state[queryKey] = '';
        state[filterKey] = 'all';
        return openView(state.tab, undefined, title.id);
      }, modes);
      toggle.setAttribute('aria-pressed', String(scope === state[scopeKey]));
    }
    if (inRequest) requestPicker(controls, true);
  } else controls.append(el('strong', liveLabel));
  if (!inRequest) {
    const reload = button('刷新目录', async () => {
      await loadInventory();
      if (title.isConnected) render();
    }, controls);
    reload.disabled = !!inventoryRequest;
  }
  const explanation = inRequest
    ? (isTool ? '这些工具随选中的请求提供给模型。调用情况见上方执行记录。'
      : '从所选请求的 system 和 developer 指令中识别。模型看到目录后不一定会读取技能。')
    : (isTool ? '当前注册的工具可能与历史请求不同。'
      : '启用状态同时考虑技能开关和所属插件。每次请求还可能受人格或配置限制。');
  content.append(el('p', explanation, 'catalog-note muted'));
  if (!inRequest && !local) {
    content.append(el('div', inventoryError || '正在加载目录…', 'empty'));
    return;
  }
  if (!inRequest) {
    for (const error of state.inventory?.errors || []) hint(error, content);
    if (inventoryError) hint(inventoryError, content);
  }
  const enabled = item => {
    if (isTool || !item.plugin_name || item.active === false) return item.active;
    if (item.plugin_registered === false || item.plugin_active === false) return false;
    if (item.plugin_active === true) return item.active;
    return null;
  };
  const filters = el('div', null, 'toolbar catalog-filters');
  content.append(filters);
  if (!inRequest) select('状态', [['all','全部'], ['enabled','已启用'], ['disabled','未启用']],
    state[filterKey], value => {
      state[filterKey] = value;
      state[pageKey] = 0;
      render();
    }, filters);
  searchBox('名称、说明或来源', state[queryKey], value => {
    state[queryKey] = value;
    state[pageKey] = 0;
    render();
  }, filters);
  const query = state[queryKey].trim().toLowerCase();
  const filtered = source.filter(item => {
    if (inRequest || state[filterKey] === 'all' || enabled(item) === (state[filterKey] === 'enabled')) {
      return [item.name, item.description, item.source, item.plugin_name, item.source_label, item.source_type, item.path]
        .join(' ').toLowerCase().includes(query);
    }
    return false;
  });
  const pages = Math.max(1, Math.ceil(filtered.length / 20));
  const page = Math.min(state[pageKey], pages - 1);
  state[pageKey] = page;
  const pager = el('div', null, 'toolbar catalog-pager');
  filters.append(pager);
  pager.append(el('small', filtered.length === source.length
    ? `共 ${source.length} 项` : `匹配 ${filtered.length} / ${source.length} 项`, 'muted'));
  if (pages > 1) {
    button('上一页', () => { state[pageKey]--; pendingTarget = title.id; render(); }, pager).disabled = page === 0;
    pager.append(el('small', `${page + 1} / ${pages}`));
    button('下一页', () => { state[pageKey]++; pendingTarget = title.id; render(); }, pager).disabled = page + 1 >= pages;
  }
  if (!filtered.length) {
    const empty = inRequest ? (isTool ? '这次请求没有提供工具。' : '这次请求没有识别到技能目录。') :
      '当前没有可显示的' + name + '。';
    content.append(el('div', source.length ? '没有符合筛选条件的' + name + '。' : empty, 'empty'));
    return;
  }
  const list = el('div', null, 'catalog-list');
  content.append(list);
  for (const item of filtered.slice(page * 20, page * 20 + 20)) {
    const box = el('article', null, 'catalog-item');
    list.append(box);
    box.dataset.readKey = type + '-' + (item.path || item.name);
    const heading = el('h3', item.name || '未命名' + name);
    box.append(heading);
    if (isTool && called.has(item.name)) heading.append(el('span', '本条记录已调用', 'badge'));
    if (inRequest && !isTool) {
      const link = button('消息 #' + (item.messageIndex + 1), () => {
        state.inputView = 'chat';
        state.inputFilter = 'all';
        state.inputQuery = '';
        return openView('input', undefined, 'input-message-' + item.messageIndex);
      }, heading);
      link.className = 'text-link';
    }
    if (!inRequest) {
      const active = enabled(item);
      const status = active === true ? '已启用' : active === false ? '未启用' : '状态未知';
      heading.append(el('small', status, active ? 'good' : 'muted'));
      if (!isTool && item.plugin_name && item.active === true && active !== true) {
        const owner = item.plugin_registered === false ? '插件未注册' :
          item.plugin_active === false ? '插件已停用' : '插件状态未知';
        heading.append(el('small', '技能开关已开，' + owner, 'muted'));
      }
    }
    if (item.description) box.append(el('p', item.description));
    const source = item.source || item.plugin_name || item.source_label || item.source_type;
    if (source) box.append(el('small', '来源 · ' + (source === 'local' ? '本地' : source), 'muted'));
    if (isTool) raw('参数定义', item.parameters || {}, box);
    else {
      if (item.path) raw('文件路径', item.path, box);
      if (!inRequest) raw('SKILL.md 当前内容', item.content ?? item.content_error ?? '没有本地文件', box);
    }
  }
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
    select('模型请求', baseline.map(requestOption),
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
  const list = requests(state.trace);
  if (!list.length) {
    content.append(el('h2', 'Token 与耗时'), el('div', '这条记录没有模型请求快照，无法汇总用量和耗时。', 'empty'));
    return;
  }
  const responses = new Map();
  for (const stage of state.trace.stages) {
    if (!['model_response', 'model_error', 'model_interrupted'].includes(stage.key)) continue;
    const data = dataOf(stage);
    if (stage.key === 'model_response' || !responses.has(data.attempt_id)) responses.set(data.attempt_id, data);
  }
  const models = new Map();
  const labels = {input:'输入', output:'输出', cached:'缓存命中'};
  const roles = {system:'系统指令', developer:'系统指令', user:'用户消息', assistant:'历史回复', tool:'工具结果'};
  const format = value => value == null ? '未提供' : value.toLocaleString();
  let reported = 0;
  const details = list.map(req => {
    const key = JSON.stringify([req.provider || '', req.model || '']);
    const name = modelLabel(req);
    const summary = models.get(key) || {name, totals:{}, requests:0, reported:0, estimate:{}};
    summary.requests++;
    models.set(key, summary);
    const segments = {系统指令:[], 用户消息:[], 历史回复:[], 工具结果:[], 其他:[], 工具定义:req.tools || []};
    for (const message of req.messages || []) (segments[roles[message?.role]] || segments.其他).push(message);
    const estimates = {};
    for (const [field, items] of Object.entries(segments)) {
      estimates[field] = items.length ? Math.ceil(JSON.stringify(items).length / 4) : 0;
      summary.estimate[field] = (summary.estimate[field] || 0) + estimates[field];
    }
    const response = responses.get(req.attempt_id);
    const usage = response?.response?.usage || {};
    const input = usage.input ?? (usage.input_other != null && usage.input_cached != null
      ? Number(usage.input_other) + Number(usage.input_cached) : null);
    const values = {};
    for (const [field, value] of Object.entries({input, output:usage.output, cached:usage.input_cached})) {
      if (value == null || !Number.isFinite(Number(value))) continue;
      values[field] = Number(value);
      summary.totals[field] = (summary.totals[field] || 0) + values[field];
    }
    if (Object.keys(values).length) {
      reported++;
      summary.reported++;
    }
    return {name, req, response, values, estimates};
  });

  content.append(el('p', '整条记录 · ' + reported + ' / ' + list.length + ' 次请求返回用量。缓存命中已包含在输入中。', 'muted'));
  raw('如何计算用量和粗估值', '只累计服务商实际返回的数字。缺失、失败、截断或内部重试都可能让统计不完整。内容分布按输入消息和工具定义的 JSON 字符数除以 4 粗估，不能用于核对账单。', content);
  for (const summary of models.values()) {
    const box = card(summary.name, content);
    box.classList.add('usage-model');
    box.querySelector('h3').append(el('small', summary.requests + ' 次请求 · 回报 ' + summary.reported + ' 次', 'muted'));
    const reportedLine = el('p', null, 'usage-line');
    const totals = Object.entries(labels).map(([field, label]) => label + ' ' + format(summary.totals[field]));
    reportedLine.append(el('strong', '服务商累计用量　'), el('span', totals.join(' · ')));
    const estimatedLine = el('p', null, 'usage-line');
    const estimates = Object.entries(summary.estimate).map(([name, value]) => name + ' ≈ ' + format(value));
    estimatedLine.append(el('strong', '内容分布粗估　'), el('span', estimates.join(' · ')));
    box.append(reportedLine, estimatedLine);
  }
  content.append(el('h2', '逐次请求'));
  for (const [index, {name, req, response, values, estimates}] of details.entries()) {
    const box = card('请求 ' + (index + 1) + ' · ' + name, content);
    box.dataset.readKey = 'usage-' + req.attempt_id;
    const heading = box.querySelector('h3');
    const time = response?.duration_ms;
    heading.append(el('small', time == null ? '耗时未记录' : time + ' ms', 'muted'));
    button('查看输入', () => openView('input', index), heading).className = 'text-link';
    if (Object.keys(values).length) {
      const parts = Object.entries(labels).map(([field, label]) => label + ' ' + format(values[field]));
      box.append(el('p', parts.join(' · ')));
    } else box.append(el('p', '没有采集到服务商返回的用量。', 'muted'));
    raw('内容分布粗估', estimates, box);
  }
}

function settings() {
  const r = state.runtime;
  const box = card('复读', content);
  const echo = r.echo_active || r.echo;
  const active = echo === '开';
  const followsConfig = r.echo?.startsWith('配置默认');
  const status = ['开', '关'].includes(echo) ? (active ? '已开启' : '已关闭') : '状态未知';
  box.querySelector('h3').append(el('small', status + (followsConfig ? ' · 跟随配置' : ''), active ? 'good' : 'muted'));
  const mode = r.send_mode === 'proactive' ? '主动发送' : '被动回复';
  const kind = r.echo_content === 'chain' ? '完整消息链' : '纯文本';
  box.append(el('p', mode + ' · ' + kind + '。复读范围和发送方式可在插件配置中设置。'));
  const row = el('div', null, 'toolbar');
  box.append(row);
  for (const [action, label] of [['on','开启复读'], ['off','关闭复读'], ['reset','恢复配置']]) {
    const control = button(label, async () => {
      state.runtime = await api('echo', {action});
      render();
    }, row);
    control.disabled = action === 'reset' ? !!followsConfig : action === 'on' ? echo === '开' : echo === '关';
  }
  box.append(el('p', '这里的开关临时生效。重载插件或点击“恢复配置”后，重新使用插件配置。', 'muted'));
  raw('两种发送方式有什么区别？', '被动回复会经过 AstrBot 的回复处理流程。主动发送直接调用发送接口。', box);

  const coverage = card('采集范围', content);
  if (r.trace_enabled === false) hint('采集已关闭。可在插件配置中开启并重载插件。', coverage);
  const list = el('div', null, 'coverage-list');
  coverage.append(list);
  for (const [key, title] of [['handlers','插件执行前后的变化'], ['runner','内置代理的模型请求'],
    ['runner_tools','内置代理的工具调用'], ['wire_payload','最终发出的 HTTP 报文']]) {
    const item = el('div', title);
    const enabled = r.trace_enabled !== false && r.coverage?.[key];
    item.append(el('span', enabled ? '已启用' : '未覆盖', enabled ? 'good' : 'muted'));
    list.append(item);
  }
  coverage.append(el('p', '仅记录开启采集后发生的事件。插件后台任务、第三方代理和绕过 AstrBot 的请求可能无法采集。', 'muted'));
  raw('如何判断插件来源？', '通过比较插件处理前后的内容识别改动。如果多个插件同时运行或互相调用，只能确定变化发生在这段时间内。', coverage);

  const storage = card('本机记录', content);
  if (r.storage_error) hint(r.storage_error, storage);
  storage.append(el('p', '记录可能包含聊天正文和工具参数，导出分享前请先检查隐私。', 'muted'));
  raw('存储上限', '每个阶段最多 256 KiB，每条记录最多 2 MiB 或 300 个阶段。全部记录的内容上限约为 64 MiB。超过单条限制时，面板会标记截断。', storage);
  button('清空调试记录', async () => {
    if (!window.confirm('清空内存和数据库中的所有调试记录？此操作无法撤销。旧版 JSONL 备份会保留。')) return;
    await api('traces/clear', {});
    ++selectionVersion;
    ++compareSelectionVersion;
    loadingDetail = false;
    compareSearch.loading = false;
    state.trace = null;
    state.left = null;
    state.traces = [];
    updateRefreshButton();
    renderList();
    render();
    await refresh();
  }, storage).className = 'danger';
}

function exportPreview() {
  const trace=structuredClone(state.trace);
  for(const key of ['umo','sender_id','sender_name','group_id','group_name','platform_id'])trace[key]='[已隐藏]';
  const text=JSON.stringify(trace,null,2).replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+/gi,'Bearer [已隐藏]').replace(/\bsk-[A-Za-z0-9_-]{12,}/g,'[已隐藏密钥]');
  const dialog = el('dialog', null, 'export-preview');
  const title = el('h2', '导出这条记录');
  title.id = 'export-title';
  dialog.setAttribute('aria-labelledby', title.id);
  dialog.append(title);
  hint('已隐藏记录头部的身份信息和部分常见密钥。正文、工具参数和路径仍可能包含隐私，分享前请先检查。', dialog);
  const preview = el('pre', text);
  preview.tabIndex = 0;
  const row = el('div', null, 'toolbar export-actions');
  dialog.append(preview, row);
  button('关闭', () => dialog.close(), row);
  button('下载此 JSON',()=>{
    const url=URL.createObjectURL(new Blob([text],{type:'application/json'}));
    const link=el('a');link.href=url;link.download=`msgdebugger-${trace.id}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  },row);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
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
  updateRefreshButton();
  try { await refresh(true); }
  finally { refreshButton.disabled = false; updateRefreshButton(); }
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
