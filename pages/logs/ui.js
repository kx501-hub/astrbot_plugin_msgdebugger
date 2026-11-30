/* Shared DOM components. All observed content is rendered as text. */
export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}
export function card(title, parent) {
  const node = el('article', null, 'card');
  node.append(el('h3', title));
  parent.append(node);
  return node;
}
export function raw(title, value, parent, open = false) {
  const details = el('details');
  details.open = open;
  details.append(el('summary', title), el('pre', typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
  parent.append(details);
  return details;
}
export function button(label, action, parent) {
  const node = el('button', label);
  node.type = 'button';
  node.onclick = async () => {
    node.disabled = true;
    try { await action(); }
    catch (error) { document.querySelector('#notice').textContent = error.message; }
    finally { node.disabled = false; }
  };
  parent.append(node);
  return node;
}
export function select(label, options, value, action, parent) {
  const wrapper = el('label', label + ' ');
  const node = el('select');
  for (const [key, title] of options) {
    const option = el('option', title);
    option.value = key;
    node.append(option);
  }
  node.value = value;
  node.onchange = () => Promise.resolve(action(node.value)).catch(error => { document.querySelector('#notice').textContent = error.message; });
  wrapper.append(node);
  parent.append(wrapper);
  return node;
}
export function searchBox(placeholder, value, action, parent) {
  const input=el('input');input.type='search';input.placeholder=placeholder;input.value=value;
  input.setAttribute('aria-label',placeholder);parent.append(input);
  const submit=button('搜索',()=>action(input.value.trim()),parent);
  input.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();submit.click();}};
  input.onsearch=()=>{if(!input.value)submit.click();};
  if(value)button('清空',()=>{input.value='';return action('');},parent);
  return input;
}
export function hint(text, parent) { parent.append(el('p', text, 'hint')); }
export const dataOf = stage => stage?.fields?.find(field => field.key === 'detail')?.json || {};


// Local buttons stay inside their own scroll area. The main button follows
// the page instead when the narrow layout removes the content scrollbar.
export function scrollTopButton(scroller, label, pageLayout) {
  let host = document.body;
  if (!pageLayout) {
    host = el('div', null, 'scroll-area');
    scroller.replaceWith(host);
    host.append(scroller);
  }

  const activeScroller = () => pageLayout?.matches ? window : scroller;
  const control = el('button', '↑', 'scroll-top');
  control.type = 'button';
  control.title = label;
  control.setAttribute('aria-label', label);
  control.hidden = true;
  if (pageLayout) control.classList.add('scroll-top-main');
  host.append(control);

  const update = () => {
    const target = activeScroller();
    control.hidden = (target === window ? window.scrollY : target.scrollTop) < 12;
  };
  control.onclick = () => activeScroller().scrollTo({top: 0, behavior: 'instant'});
  scroller.addEventListener('scroll', update, {passive: true});
  if (pageLayout) {
    window.addEventListener('scroll', update, {passive: true});
    pageLayout.addEventListener('change', update);
  }
  update();
}
