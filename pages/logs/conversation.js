import {el, card, raw, button, select, searchBox, hint, dataOf, scrollTopButton} from './ui.js';

const roles = {system:'system',developer:'developer',user:'user',assistant:'assistant',tool:'tool'};

export function conversationGroup(trace) {
  const platform = trace.platform_id || String(trace.umo || '').split(':')[0] || '未知平台';
  if(trace.chat_type==='group' && trace.group_id) return {key:JSON.stringify([platform,'group',trace.group_id]),label:`群聊 · ${trace.group_name || trace.group_id}`,platform};
  if(trace.chat_type==='private' && trace.sender_id) return {key:JSON.stringify([platform,'private',trace.sender_id]),label:`私聊 · ${trace.sender_name || trace.sender_id}`,platform};
  // Legacy sessions may encode group/member combinations; do not guess their identity.
  return {key:JSON.stringify(['legacy',trace.umo || trace.id]),label:`旧记录 · ${trace.umo || '未知会话'}`,platform};
}

const originLabel = request => ({
  plugin: request.origin?.source ? '插件发起 · ' + request.origin.source : '插件发起',
  user: '用户消息触发',
  tool: '工具内发起',
  automation: '任务唤醒',
})[request.origin?.kind] || '发起来源未知';

function changedMessageSources(trace, req, messages) {
  const sources = new Map();
  const candidates = new Set();
  const indexes = new Map();
  // Repeated text and quoted fragments cannot identify a particular history entry.
  for (const [index, message] of messages.entries()) {
    if (message?.role !== 'user') continue;
    const parts = Array.isArray(message.content) ? message.content : [message.content];
    const keys = [JSON.stringify(message.content)];
    for (const part of parts) {
      const text = typeof part === 'string' ? part : part?.text;
      if (text?.trim?.()) keys.push(JSON.stringify(text));
    }
    for (const key of new Set(keys)) {
      if (key) indexes.set(key, indexes.has(key) ? null : index);
    }
  }
  for (const [stageIndex, stage] of trace.stages.entries()) {
    const change = dataOf(stage);
    if (stage.key === 'model_request' && change.attempt_id === req.attempt_id) break;
    if (stage.key !== 'plugin_change' || !change.changed || !change.source || !change.before || !change.after) continue;
    const {before, after} = change;
    candidates.clear();
    for (const [oldList, newList] of [[before.agent_messages, after.agent_messages],
      [before.request?.contexts, after.request?.contexts]]) {
      if (!Array.isArray(oldList) || !Array.isArray(newList)) continue;
      const original = new Set(oldList.filter(item => item?.role === 'user').map(item => JSON.stringify(item.content)));
      for (const item of newList) {
        if (item?.role !== 'user') continue;
        const key = JSON.stringify(item.content);
        if (!original.has(key)) candidates.add(key);
      }
    }
    for (const [oldValue, value] of [[before.message, after.message],
      [before.request?.prompt, after.request?.prompt]]) {
      if (oldValue !== value && typeof oldValue === 'string' && typeof value === 'string' && value.trim()) {
        candidates.add(JSON.stringify(value));
      }
    }
    for (const key of candidates) {
      const index = indexes.get(key);
      if (index == null) continue;
      if (!sources.has(index)) sources.set(index, new Map());
      sources.get(index).set(change.source, stageIndex);
    }
  }
  return sources;
}


export function buildJourney(trace) {
  const blocks=[];let attempt=-1;
  for(const stage of trace?.stages || []) {
    let last=blocks.at(-1);
    if(stage.key==='model_request') {
      const req=dataOf(stage);
      if(req.attempt_id)attempt++;
      last={kind:'request',title:req.attempt_id?`请求 ${attempt+1}`:'请求快照缺失',attempt:req.attempt_id?attempt:null,request:req,stages:[]};
      blocks.push(last);
    } else if(stage.key==='tool_start') {
      const data=dataOf(stage);
      last={kind:'tool',title:`${data.agent_scope==='nested'?'子代理工具':'工具'} · ${data.tool?.name || '未知工具'}`,stages:[]};blocks.push(last);
    } else if(stage.key==='tool_end' && (last?.kind!=='tool' || last.stages.some(s=>s.key==='tool_end') || !last.stages.some(s=>s.key==='tool_start' && dataOf(s).tool?.name===dataOf(stage).tool?.name && (dataOf(s).agent_scope||'main')===(dataOf(stage).agent_scope||'main')))) {
      const data=dataOf(stage);
      const scope=data.agent_scope==='nested'?'子代理工具':'工具';
      last={kind:'tool',title:`${scope} · ${data.tool?.name || '未知工具'}`,stages:[]};blocks.push(last);
    } else if(stage.key==='llm_response') {
      last={kind:'output',title:'代理输出',stages:[]};blocks.push(last);
    } else if(stage.key==='decorating' && last?.kind!=='decorate') {
      last={kind:'decorate',title:'发送前处理',stages:[]};blocks.push(last);
    } else if(stage.key==='sent') {
      last={kind:'sent',title:'发送通知',stages:[]};blocks.push(last);
    } else if(['echo_start','echo_sent','echo_error'].includes(stage.key) && last?.kind!=='echo') {
      last={kind:'echo',title:'复读发送',stages:[]};blocks.push(last);
    } else if(!last) {
      last={kind:'prepare',title:'收到消息 → 准备输入',stages:[]};blocks.push(last);
    }
    last.stages.push(stage);
  }
  return blocks.filter(block => block.stages.some(stage =>
    stage.key !== 'plugin_change' || dataOf(stage).changed || dataOf(stage).error));
}

const changeLabels = {
  message:'消息正文', chain:'消息链', agent_messages:'代理消息', result:'待发送的回复',
  response:'模型回复', arguments:'调用参数', stopped:'事件拦截状态', request:'模型请求',
  system_prompt:'系统指令', prompt:'用户提示', contexts:'历史消息', extra_user_content_parts:'附加内容',
  image_urls:'图片', audio_urls:'音频', tools:'工具定义', model:'模型',
};

export function pluginChanges({before, after}) {
  const changedKeys = (a, b) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])]
    .filter(key => JSON.stringify(a?.[key]) !== JSON.stringify(b?.[key]));
  const keys = changedKeys(before, after);
  const names = keys.flatMap(key => {
    if (key !== 'request' || !before?.request || !after?.request ||
        typeof before.request !== 'object' || typeof after.request !== 'object') return [key];
    const changed = changedKeys(before.request, after.request);
    return changed.length ? changed : [key];
  });
  return {
    summary:names.length ? '改动了' + names.map(key => changeLabels[key] || key).join('、') : '检测到内容变化',
    fields:keys.map(key => ({key, name:changeLabels[key] ? changeLabels[key] + '（' + key + '）' : key})),
  };
}

export function overviewView(trace, parent, open) {
  const stages = trace.stages || [];
  const blocks = buildJourney(trace);
  const requests = blocks.filter(block => Number.isInteger(block.attempt));
  const tools = stages.filter(stage => stage.key === 'tool_start');
  const plugins = new Set(stages.filter(stage => stage.key === 'plugin_change' && dataOf(stage).changed)
    .map(stage => dataOf(stage).source).filter(Boolean));
  const summary = el('div', null, 'overview-summary');
  summary.append(el('strong', '处理流程'), el('span', [
    `${requests.length} 次模型请求`, `${tools.length} 次工具调用`, `${plugins.size} 个插件有改动`,
  ].join(' · ')));
  parent.append(summary);

  const response = stages.findLast(stage => stage.key === 'llm_response')
    || stages.findLast(stage => stage.key === 'model_response');
  const result = dataOf(response).response;
  const chain = result?.result_chain?.chain;
  const reply = result?._completion_text || (Array.isArray(chain) ? chain.map(part => part?.text || '').join('') : '');
  if (reply) {
    const preview = el('div', null, 'reply-preview');
    preview.append(el('strong', response.key === 'llm_response' ? '代理回复' : '最近一次模型回复'));
    if (reply.length > 180 || reply.split('\n').length > 3) {
      preview.append(el('p', reply.split('\n').slice(0,3).join('\n').slice(0,180) + '…'));
      raw('查看完整回复', reply, preview);
    } else preview.append(el('p', reply));
    parent.append(preview);
  }

  const timeline = el('div', null, 'timeline');
  parent.append(timeline);
  const labels = {
    inbound:'收到原始消息', request_snapshot:'准备请求快照', model_request:'将输入交给模型',
    model_response:'收到模型响应', model_error:'模型请求异常', model_interrupted:'请求中断，未取得完整响应',
    tool_start:'开始执行工具', tool_end:'收到工具结果', llm_response:'代理输出', decorating:'处理即将发送的消息',
    sent:'AstrBot 发出发送通知', echo_start:'开始复读', echo_sent:'复读发送返回', echo_error:'复读异常',
    extension:'插件补充报告',
  };
  for (const block of blocks) {
    const events = block.stages.filter(stage => stage.key !== 'plugin_change' || dataOf(stage).changed || dataOf(stage).error);
    if (!events.length) continue;
    const changes = events.filter(stage => stage.key === 'plugin_change');
    const row = el('div', null, 'flow-row flow-' + block.kind);
    const first = block.stages[0];
    const time = el('time', events[0].at?.split(' ').at(-1) || '—');
    time.title = events[0].at || '';
    const detail = el('details', null, 'flow-block');
    detail.id = 'flow-' + stages.indexOf(first);
    detail.dataset.readKey = detail.id;
    row.append(time, el('span', null, 'flow-track'), detail);
    timeline.append(row);
    const heading = el('summary');
    const actions = el('div', null, 'flow-actions');
    const info = [];
    const failed = events.some(stage => dataOf(stage).error &&
      !(stage.key === 'model_error' && dataOf(stage).error === 'GeneratorExit' &&
        events.some(s => s.key === 'model_response' && dataOf(s).attempt_id === dataOf(stage).attempt_id)));
    if (failed) row.classList.add('flow-error');
    if (block.kind === 'request' && Number.isInteger(block.attempt)) {
      const response = stages.find(stage => ['model_response','model_error','model_interrupted'].includes(stage.key)
        && dataOf(stage).attempt_id === block.request.attempt_id);
      const data = dataOf(response);
      info.push(originLabel(block.request), `${block.request.messages?.length ?? '未知'} 条输入消息`);
      if (response?.key === 'model_interrupted') info.push('请求中断');
      else if (data.error || data.response?.role === 'err') info.push('请求异常');
      else if (data.response?.tools_call_name?.length) info.push('要求调用 ' + data.response.tools_call_name.join('、'));
      else info.push(response ? '模型已返回' : '尚无响应记录');
      if (data.duration_ms != null) info.push(data.duration_ms + ' ms');
      button('查看输入', () => open('input', block.attempt), actions).className = 'flow-link';
    } else if (block.kind === 'tool') {
      const end = events.find(stage => stage.key === 'tool_end');
      info.push(end ? (dataOf(end).error ? '执行失败' : '已收到结果') : '开始调用');
      button('查看工具', () => open('tools', undefined, 'tool-event-' + stages.indexOf(first)), actions).className = 'flow-link';
    } else if (block.kind === 'echo') info.push(failed ? '复读异常' : '已记录复读操作');
    if (changes.length) {
      const names = [...new Set(changes.map(stage => dataOf(stage).source || '未知插件'))];
      const change = dataOf(changes[0]);
      info.push(changes.length === 1 ? names[0] + (change.error ? ' 执行异常' : ' ' + pluginChanges(change).summary)
        : names.slice(0, 3).join('、') + (names.length > 3 ? ` 等 ${names.length} 个插件` : ''));
      button('查看改动', () => open('plugins', undefined, 'plugin-' + stages.indexOf(changes[0])), actions).className = 'flow-link';
    }
    if (actions.childElementCount) row.append(actions);
    heading.append(el('strong', block.title));
    if (info.length) heading.append(el('span', info.join(' · '), 'muted'));
    detail.prepend(heading);
    for (const stage of events) {
      const data = dataOf(stage);
      let title = labels[stage.key] || stage.key;
      if (stage.key === 'plugin_change') {
        title = (data.source || '未知插件') + ' · ' + (data.error ? '执行异常' : pluginChanges(data).summary);
      }
      if (stage.key === 'tool_end' && data.error) title = '工具执行失败';
      if (stage.key === 'model_error' && data.error === 'GeneratorExit' &&
          stages.some(s => s.key === 'model_response' && dataOf(s).attempt_id === data.attempt_id)) {
        title = '响应返回后迭代器关闭';
      }
      raw([stage.at, title].filter(Boolean).join('  '), Object.keys(data).length ? data : stage.fields, detail);
    }
  }
  if (!timeline.childElementCount) timeline.replaceWith(el('div', '这条记录暂时没有可展示的处理步骤。', 'empty'));
}


function showThinking(parent, text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const details = el('details', null, 'thinking-block');
  details.append(el('summary', 'Thinking'), el('div', text, 'message-copy'));
  parent.append(details);
  return true;
}

function readableText(value, state) {
  if (typeof value !== 'string') return value;
  let text = value;
  if (state.decodeUnicode) {
    text = text.replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
  }
  if (state.collapseBase64) {
    text = text.replace(/base64:\/\/([a-z0-9+/_-]+={0,2})/gi, (match, data) =>
      data.length >= 64 ? `base64://[Base64 内容已折叠，${data.length} 字符]` : match,
    );
    text = text.replace(/data:([^;,\s]+);base64,([a-z0-9+/_-]+={0,2})/gi, (match, type, data) =>
      data.length >= 64 ? `data:${type};base64,[Base64 内容已折叠，${data.length} 字符]` : match,
    );
    text = text.replace(/(^|[^a-z0-9+/_=-])([a-z0-9+/_-]{200,}={0,2})(?![a-z0-9+/_=-])/gi, (_, before, data) =>
      `${before}[Base64 内容已折叠，${data.length} 字符]`,
    );
  }
  return text;
}

function readableStructure(value, state) {
  if (!state.decodeUnicode && !state.collapseBase64) return value;
  const serialized = JSON.stringify(value, (_key, item) =>
    typeof item === 'string' ? readableText(item, state) : item,
  );
  return serialized === undefined ? value : JSON.parse(serialized);
}

export function inputView(trace, req, state, parent, rerender, open) {
  if (!req) {
    const snapshots = trace.stages.filter(stage => stage.key === 'request_snapshot');
    parent.append(el('div', snapshots.length
      ? '只记录了请求准备阶段，可展开下方数据查看。'
      : '这条记录没有模型输入快照。可以在过程总览中查看已记录的步骤。', 'empty'));
    for (const stage of snapshots) raw('请求准备阶段的数据', dataOf(stage), parent);
    return;
  }
  const messages = Array.isArray(req.messages) ? req.messages : [];
  const lastUser = messages.findLastIndex(message => message?.role === 'user');
  const previous = trace.stages.filter(s => s.key === 'model_request' && dataOf(s).attempt_id)
    .map(dataOf)[state.attempt - 1]?.messages;
  const top = parent.querySelector('.request-picker');
  top.append(el('span', originLabel(req), 'muted'), el('span', messages.length + ' 条输入消息'));
  const tools = button((req.tools?.length || 0) + ' 个工具', () => {
    state.toolCatalogScope = 'request';
    state.toolQuery = '';
    state.toolStatusFilter = 'all';
    state.toolPage = 0;
    return open('tools', undefined, 'tool-catalog');
  }, top);
  tools.className = 'text-link';
  tools.title = '查看这次请求提供给模型的工具';
  const controls = el('div', null, 'reader-controls');
  parent.append(controls);
  const shortcuts = el('div', null, 'toolbar input-view-actions');
  controls.append(shortcuts);
  const modes = el('div', null, 'view-switch');
  shortcuts.append(modes);
  for (const [mode, label] of [['chat', '对话视图'], ['json', '原始 JSON']]) {
    const toggle = button(label, () => {
      state.inputView = mode;
      rerender();
    }, modes);
    toggle.setAttribute('aria-pressed', String(state.inputView === mode));
  }
  if (state.inputView === 'json') {
    hint('这是 AstrBot 交给服务商适配器之前的请求快照。采集时省略或截断的内容会保留标记。', parent);
    const snapshot = {...req};
    delete snapshot.origin;
    parent.append(el('pre', JSON.stringify(snapshot, null, 2), 'input-raw'));
    return;
  }

  const jump = index => {
    state.inputFilter = 'all';
    state.inputQuery = '';
    return open('input', undefined, 'input-message-' + index);
  };
  if (lastUser >= 0) button('最近的 user', () => jump(lastUser), shortcuts);
  button('本次输出', () => open('input', undefined, 'model-output'), shortcuts);
  if (Array.isArray(previous)) {
    let common = 0;
    while (common < Math.min(messages.length, previous.length)
      && JSON.stringify(messages[common]) === JSON.stringify(previous[common])) common++;
    if (common < messages.length) {
      const label = common === previous.length
        ? `新增 ${messages.length - common} 条` : `从 #${common + 1} 开始有变化`;
      const change = button(label, () => jump(common), top);
      change.className = 'text-link';
      change.title = '与上一次请求相比，定位到第一条新增或不同的消息';
    } else {
      top.append(el('small', common === previous.length ? '输入消息与上次相同' :
        `比上次少了末尾 ${previous.length - common} 条消息`, 'muted'));
    }
  }
  const filters = el('div', null, 'toolbar input-filters');
  controls.append(filters);
  const range = select('', [['all','全部角色'], ['instructions','系统指令'], ['user','user'],
    ['assistant','assistant'], ['tool','tool']], state.inputFilter, value => {
    state.inputFilter = value;
    rerender();
  }, filters);
  range.setAttribute('aria-label', '筛选消息角色');
  searchBox('搜索消息', state.inputQuery, value => {
    state.inputQuery = value;
    rerender();
  }, filters);
  const options = el('div', null, 'toolbar input-display-options');
  controls.append(options);
  for (const [key, name, title] of [
    ['decodeUnicode', '解码 Unicode', '将文字中的 Unicode 转义序列转换为可读字符'],
    ['collapseBase64', '折叠 Base64', '隐藏较长的媒体编码，可在原始 JSON 中查看已采集的原文'],
  ]) {
    const label = el('label');
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = state[key];
    checkbox.onchange = () => { state[key] = checkbox.checked; rerender(); };
    label.title = title;
    label.append(checkbox, name);
    options.append(label);
  }
  const guide = el('details', null, 'guide');
  guide.append(el('summary', '阅读说明'));
  const explanation = el('div');
  explanation.append(el('p', '模型按序号读取 messages 里的消息。#50 表示第 50 条输入。下方的“本次模型输出”才是这次生成的回复。'));
  const example = el('div', null, 'example-flow');
  for (const text of ['system 设定规则','user 询问天气','assistant 要求调用工具','tool 返回天气','本次输出']) {
    example.append(el('span', text));
  }
  explanation.append(example, el('p', 'system 和 developer 提供指令。user 可能含时间、引用和插件补充的内容。assistant 可以是过去的回复或工具调用请求，tool 是工具返回的结果。'));
  explanation.append(el('p', 'tools 是本次提供给模型的工具定义，通常会计入输入 Token。模型是否执行了工具，请看“工具”里的执行记录。'));
  explanation.append(el('p', 'extra_user_content_parts 是 AstrBot 暂存图片、引用等附加内容的字段。它们可能已合并进 user，估算用量时请勿重复计算。'));
  explanation.append(el('p', '消息旁的插件名来自本条记录中能匹配的改动快照。点击可查看改动前后内容。显示选项只影响阅读，原始 JSON 保持原样。'));
  guide.append(explanation);
  controls.append(guide);

  const changedSources = changedMessageSources(trace, req, messages);

  const query = state.inputQuery.toLowerCase();
  const visible = messages.map((message, index) => ({message, index})).filter(({message}) => {
    const role = message?.role;
    const matchesRole = state.inputFilter === 'all' || (state.inputFilter === 'instructions'
      ? ['system', 'developer'].includes(role)
      : role === state.inputFilter);
    if (!matchesRole || !query) return matchesRole;
    return JSON.stringify(message).toLowerCase().includes(query)
      || (state.decodeUnicode && JSON.stringify(readableStructure(message, state)).toLowerCase().includes(query));
  });

  // Measure the rendered text again when the sidebar or viewport changes its width.
  const messageSizes = new ResizeObserver(entries => {
    for (const {target} of entries) {
      const full = target.nextElementSibling;
      const limit = parseFloat(getComputedStyle(target).lineHeight) * 15;
      full.hidden = target.scrollHeight <= limit + 1;
    }
  });
  if (visible.length) {
    const directory = el('details', null, 'message-directory');
    directory.append(el('summary', '消息目录 · ' + visible.length + ' 条'));
    directory.dataset.readKey = 'input-directory';
    const rows = el('div', null, 'message-directory-list');
    directory.append(rows);
    scrollTopButton(rows, '消息目录回到顶部');
    const chat = el('div', null, 'input-chat');
    chat.setAttribute('aria-label', '模型请求中的消息');
    parent.append(directory, chat);

    for (const {message, index} of visible) {
      const role = Object.hasOwn(roles, message?.role) ? message.role : 'other';
      const title = '#' + (index + 1) + ' · ' + (roles[role] || '采集标记');
      const entry = el('article', null, 'input-message message-' + role);
      entry.id = 'input-message-' + index;
      entry.dataset.readKey = 'message-' + index;
      entry.tabIndex = -1;
      const content = message?.content;
      const parts = Array.isArray(content) ? content : content == null ? [] : [content];
      const excerpt = parts.find(part => typeof part === 'string' || typeof part?.text === 'string');
      const snippet = readableText(typeof excerpt === 'string' ? excerpt : excerpt?.text || '', state);
      const row = button(title, () => {
        const instruction = entry.querySelector('.message-instruction');
        if (instruction) instruction.open = true;
        entry.focus({preventScroll:true});
        entry.scrollIntoView({block:'start', behavior:'instant'});
      }, rows);
      row.className = 'message-row';
      row.append(el('span', snippet.trim().slice(0,90) || message?.tool_calls?.[0]?.function?.name
        || parts[0]?.type || '', 'muted'));

      const instruction = role === 'system' || role === 'developer';
      let body = entry;
      if (instruction) {
        body = el('details', null, 'message-instruction');
        body.append(el('summary', title));
        entry.append(body);
      } else {
        const label = el('h3', title);
        for (const [name, stage] of changedSources.get(index) || []) {
          const source = button(name, () => open('plugins', undefined, 'plugin-' + stage), label);
          source.className = 'text-link';
          source.title = '查看 ' + name + ' 的改动';
        }
        body.append(label);
      }


      let hasThinking = showThinking(body, readableText(message?.reasoning_content ?? '', state));
      for (const part of parts) {
        if (part?.type === 'think' || typeof part?.think === 'string') {
          hasThinking = showThinking(body, readableText(part.think ?? part.text ?? '', state)) || hasThinking;
          continue;
        }
        const capturedText = typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : null;
        // Shorten the AstrNa history marker in the reader while preserving the snapshot.
        const text = capturedText?.replace(
          /^\[历史图片：已省略原始图像，仅保留占位符\]$/gm,
          '[历史图片：已省略原始图像]',
        ) ?? null;
        if (text === null) {
          raw(typeof part?.type === 'string' ? part.type : '结构化内容', readableStructure(part, state), body);
          continue;
        }
        if (!text) continue;
        const readable = readableText(text, state);
        if (instruction) {
          body.append(el('div', readable, 'message-copy'));
          continue;
        }
        const segment = el('div', null, 'message-segment');
        const copy = el('div', readable, 'message-copy');
        const full = el('details', null, 'message-full');
        const summary = el('summary');
        summary.append(el('span', '展开全文'), el('span', '收起全文'));
        full.append(summary);
        full.hidden = true;
        segment.append(copy, full);
        body.append(segment);
        messageSizes.observe(copy);
      }


      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
      for (const call of calls) {
        const name = call?.function?.name || call?.name || '未知工具';
        raw('模型要求调用 · ' + name, readableStructure(call?.function?.arguments ?? call?.arguments ?? call, state), body);
      }
      if (!parts.length && !calls.length && !hasThinking) {
        body.append(el('div', typeof message === 'string' ? message : '无正文内容', 'muted'));
      }
      raw('本条消息的 JSON', message, body);
      chat.append(entry);
    }
  } else {
    hint(messages.length ? '没有符合筛选条件的消息。' : '本次快照没有输入消息。', parent);
  }
  const response = trace.stages.find(stage => stage.key === 'model_response' && dataOf(stage).attempt_id === req.attempt_id);
  const output = card('本次模型输出', parent);
  output.id = 'model-output';
  if (response) {
    const result = dataOf(response).response;
    const parts = result?.result_chain?.chain;
    const reply = result?._completion_text || (Array.isArray(parts)
      ? parts.map(part => typeof part?.text === 'string' ? part.text : '').join('')
      : '');
    const calls = Array.isArray(result?.tools_call_name) ? result.tools_call_name : [];
    const hasThinking = showThinking(output, readableText(result?.reasoning_content ?? '', state));
    if (reply) output.append(el('div', readableText(reply, state), 'message-copy'));
    if (calls.length) output.append(el('p', '模型要求调用 · ' + calls.join('、')));
    if (!reply && !calls.length && !hasThinking) output.append(el('p', '已采集到响应，可展开查看原始内容。', 'muted'));
    raw('原始响应 JSON', result, output);
  } else {
    const failed = trace.stages.some(stage => ['model_error', 'model_interrupted'].includes(stage.key) && dataOf(stage).attempt_id === req.attempt_id);
    output.append(el('p', failed ? '请求异常或中断，未采集到输出。' : '尚未采集到输出。', 'muted'));
  }
  const advanced=el('details',null,'advanced');advanced.append(el('summary','采集边界与完整原始数据'));parent.append(advanced);
  hint('这是 Provider 转换前快照，不是最终 HTTP 报文。模型能力过滤和格式转换仍可能改变它；序号顺序准确反映此处采集的列表。历史 / 当前内容的真实来源需结合插件改动判断。',advanced);
  raw('额外内容（可能已包含在消息里）',req.extra_user_content_parts,advanced);
  raw('完整请求快照',req,advanced);
  return () => messageSizes.disconnect();
}
