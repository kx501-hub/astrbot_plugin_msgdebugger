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
  if (!req) return sources;
  const requestStage = trace.stages.findIndex(stage =>
    stage.key === 'model_request' && dataOf(stage).attempt_id === req?.attempt_id,
  );
  const observedStages = requestStage < 0 ? trace.stages : trace.stages.slice(0, requestStage);
  const sameMessage = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  for (const stage of observedStages) {
    if (stage.key !== 'plugin_change') continue;
    const change = dataOf(stage);
    if (!change.changed || !change.source) continue;
    const before = change.before || {};
    const after = change.after || {};
    const beforeMessages = Array.isArray(before.agent_messages) ? before.agent_messages : [];
    const afterMessages = Array.isArray(after.agent_messages) ? after.agent_messages : [];
    for (const changed of afterMessages) {
      if (changed?.role !== 'user' || beforeMessages.some(item => sameMessage(item, changed))) continue;
      const index = messages.findIndex(item => sameMessage(item, changed));
      if (index >= 0) {
        const names = sources.get(index) || new Set();
        names.add(change.source);
        sources.set(index, names);
      }
    }
    if (before.message !== after.message && typeof after.message === 'string' && after.message.length >= 3) {
      for (const [index, message] of messages.entries()) {
        if (message?.role !== 'user') continue;
        const content = Array.isArray(message.content)
          ? message.content.map(part => typeof part === 'string' ? part : part?.text || '').join('\n')
          : typeof message.content === 'string' ? message.content : '';
        if (!content.includes(after.message)) continue;
        const names = sources.get(index) || new Set();
        names.add(change.source);
        sources.set(index, names);
      }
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
  return blocks;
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
      button('查看输入', () => open('input', block.attempt), row).className = 'flow-link';
    } else if (block.kind === 'tool') {
      const end = events.find(stage => stage.key === 'tool_end');
      info.push(end ? (dataOf(end).error ? '执行失败' : '已收到结果') : '开始调用');
      button('查看工具', () => open('tools', undefined, 'tool-event-' + stages.indexOf(first)), row).className = 'flow-link';
    } else if (block.kind === 'echo') info.push(failed ? '复读异常' : '已记录复读操作');
    if (changes.length) {
      const names = [...new Set(changes.map(stage => dataOf(stage).source || '未知插件'))];
      info.push(names.slice(0, 3).join('、') + (names.length > 3 ? ` 等 ${names.length} 个插件` : ''));
      const host = row.querySelector('.flow-link') ? detail : row;
      button('查看改动', () => open('plugins', undefined, 'plugin-' + stages.indexOf(changes[0])), host).className = 'flow-link';
    }
    heading.append(el('strong', block.title));
    if (info.length) heading.append(el('span', info.join(' · '), 'muted'));
    detail.prepend(heading);
    for (const stage of events) {
      const data = dataOf(stage);
      let title = labels[stage.key] || stage.key;
      if (stage.key === 'plugin_change') {
        const fields = Object.keys(data.after || {}).filter(key =>
          JSON.stringify(data.before?.[key]) !== JSON.stringify(data.after?.[key]));
        title = (data.source || '未知插件') + (data.error ? ' · 执行异常' : ' · 改动了 ' + fields.join('、'));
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

export function inputView(trace,req,state,parent,rerender,open) {
  const messages=Array.isArray(req?.messages)?req.messages:[];
  const lastUser=messages.reduce((found,m,i)=>m?.role==='user'?i:found,-1);
  const changedSources = changedMessageSources(trace, req, messages);
  const guide=el('details',null,'guide');
  guide.open=state.guideOpen;
  guide.ontoggle=()=>{state.guideOpen=guide.open;};
  guide.append(el('summary','如何读这份请求快照'));
  guide.append(el('p','消息序号是一次请求中 messages 字段附带消息的排列顺序，不是模型调用次数；输入中的 assistant 包含历史回复或工具调用要求。'));
  guide.append(el('p','tools 是随请求发送的工具目录，模型在生成本次回复时就能看到，并非需要时才读取。工具定义通常也计入输入 Token。'));
  guide.append(el('p','extra_user_content_parts 是 AstrBot 内部字段，仅在内部使用。AstrBot 用它暂存引用内容、图片或插件附加文本等，并在组装请求时追加到 user 消息；不同 Provider 会负责转换成相应格式。因此原始快照里它可能与 messages 中的内容重复，分析或估算 Token 时不要重复计算。'));
  guide.append(el('p','AstrBot 可能把时间、引用和插件附加内容拼进当前请求中的 user 消息，因此它不一定等于原始消息。'));
  const example=el('div',null,'example-flow');
  for(const text of ['system：你是简洁的助手','user：帮我查天气','assistant：要求调用 weather','tool：晴 28℃','本次输出：assistant'])example.append(el('span',text));
  guide.append(example,el('p','前四项是本次输入，最后一项是生成的输出。执行工具后再次请求模型时，工具调用要求和结果会作为上下文带回；实际排列以消息序号为准。'));
  parent.append(guide);
  if(!req) {
    hint('本记录没有逐轮请求快照。以下仅有插件钩子快照，不能补出完整调用顺序。',parent);
    for(const stage of trace.stages.filter(s=>s.key==='request_snapshot'))raw('请求准备阶段的数据',dataOf(stage),parent);
    return;
  }
  const top=el('div',null,'input-summary');
  top.append(el('strong',`一次请求 · ${messages.length} 条输入消息 · ${req.tools?.length || 0} 个可用工具`));
  top.append(el('span', originLabel(req), 'badge'));
  parent.append(top);
  const allRequests=trace.stages.filter(s=>s.key==='model_request'&&dataOf(s).attempt_id).map(dataOf);
  const position=allRequests.findIndex(r=>r.attempt_id===req.attempt_id);
  const previousMessages=allRequests[position-1]?.messages;
  let common=0;
  if(previousMessages) {
    while(common<messages.length&&common<previousMessages.length&&JSON.stringify(messages[common])===JSON.stringify(previousMessages[common]))common++;
    top.append(el('span',common===messages.length&&common===previousMessages.length?'与上一请求的消息列表相同。':`与上一请求相比：前 ${common} 条一致，后 ${messages.length-common} 条可能新增或变化。`,'muted'));
  }
  const shortcuts = el('div', null, 'toolbar input-view-actions');
  parent.append(shortcuts);
  const rawMode = state.inputView === 'json';
  for (const [mode, label] of [['chat', '对话视图'], ['json', '原始 JSON']]) {
    const toggle = button(label, () => {
      state.inputView = mode;
      rerender();
    }, shortcuts);
    toggle.setAttribute('aria-pressed', String(state.inputView === mode));
  }
  button('查看工具目录', () => open('tools'), shortcuts);

  if (rawMode) {
    hint('这是 AstrBot 转换为服务商格式前的采集快照。采集时省略或截断的内容会保留相应标记。', parent);
    const snapshot = {...req};
    delete snapshot.origin;
    parent.append(el('pre', JSON.stringify(snapshot, null, 2), 'input-raw'));
    return;
  }

  const displayOptions = el('div', null, 'toolbar input-display-options');
  displayOptions.append(el('span', '可读显示：', 'muted'));
  for (const [key, enabledLabel, disabledLabel, title] of [
    ['decodeUnicode', '解码 Unicode：开', '解码 Unicode：关', '将文本中的 \\uXXXX 转成字符；不修改原始 JSON。'],
    ['collapseBase64', '折叠 Base64：开', '折叠 Base64：关', '长图片或媒体编码显示为占位说明；原始 JSON 保持不变。'],
  ]) {
    const toggle = button(state[key] ? enabledLabel : disabledLabel, () => {
      state[key] = !state[key];
      rerender();
    }, displayOptions);
    toggle.setAttribute('aria-pressed', String(state[key]));
    toggle.title = title;
  }
  parent.append(displayOptions);

  if (lastUser >= 0) button('定位最近的 user 消息', () => {
    state.inputFilter = 'all';
    state.inputQuery = '';
    return open('input', undefined, 'input-message-' + lastUser);
  }, shortcuts);
  if (previousMessages && common < messages.length) button('定位新增 / 变化', () => {
    state.inputFilter = 'all';
    state.inputQuery = '';
    return open('input', undefined, 'input-message-' + common);
  }, shortcuts);

  const filters = el('div', null, 'toolbar input-filters');
  parent.append(filters);
  select('消息范围', [['all', '全部'], ['instructions', 'system / developer'], ['user', 'user'], ['assistant', 'assistant'], ['tool', 'tool']], state.inputFilter, value => {
    state.inputFilter = value;
    rerender();
  }, filters);
  searchBox('搜索消息内容', state.inputQuery, value => {
    state.inputQuery = value;
    rerender();
  }, filters);

  const query = state.inputQuery.toLowerCase();
  const visible = messages.map((message, index) => ({message, index})).filter(({message}) => {
    const role = message?.role;
    const matchesRole = state.inputFilter === 'all' || (state.inputFilter === 'instructions'
      ? ['system', 'developer'].includes(role)
      : role === state.inputFilter);
    return matchesRole && (!query || JSON.stringify(message).toLowerCase().includes(query));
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
      const row = button(title, () => {
        entry.focus({preventScroll: true});
        entry.scrollIntoView({block: 'start', behavior: 'instant'});
      }, rows);
      row.className = 'message-row';

      const instruction = role === 'system' || role === 'developer';
      let body = entry;
      if (instruction) {
        body = el('details', null, 'message-instruction');
        body.append(el('summary', title));
        entry.append(body);
      } else {
        const label = el('h3', title);
        const sources = [...(changedSources.get(index) || [])];
        if (sources.length) label.append(el('small', sources.join('、')));
        body.append(label);
      }

      const content = message?.content;
      const parts = Array.isArray(content) ? content : content == null ? [] : [content];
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
        // Keep long context skimmable while allowing the full text to be read in place.
        if (!instruction) {
          const segment = el('div', null, 'message-segment');
          const full = el('details', null, 'message-full');
          const summary = el('summary');
          summary.append(el('span', '展开折叠部分'), el('span', '收起折叠部分'));
          full.append(summary);
          const preview = el('div', readable, 'message-copy message-preview');
          const measure = el('div', readable, 'message-copy message-measure');
          segment.append(
            preview,
            el('div', readable, 'message-copy message-expanded'),
            full,
            measure,
          );
          body.append(segment);
          requestAnimationFrame(() => {
            if (!segment.isConnected) return;
            const lineHeight = parseFloat(getComputedStyle(measure).lineHeight) || 20.8;
            if (measure.getBoundingClientRect().height <= lineHeight * 15 + 1) {
              preview.classList.remove('message-preview');
              segment.querySelector('.message-expanded').remove();
              full.remove();
            }
            measure.remove();
          });
        } else {
          body.append(el('div', readable, 'message-copy'));
        }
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
}
