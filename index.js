const key='taverngpt'
const endpoint='http://127.0.0.1:18471/v1'
const context=()=>SillyTavern.getContext()
const tr=(en,ru)=>context().getCurrentLocale()?.toLowerCase().startsWith('ru')?ru:en
let provider, panel, listener, timer, status, models=[], effort
const errors={
  plugin:['Install the server plugin and restart SillyTavern.','Установите серверный модуль и перезапустите SillyTavern.'],
  local:['Open SillyTavern on localhost as the default user.','Откройте Таверну на localhost под основным профилем.'],
  storage:['Check access to the profile in Termux.','Проверьте доступ к профилю в Termux.'],
  login:['Sign-in failed or expired. Try again.','Вход прерван или время истекло. Повторите вход.'],
  revoke:['Signed out locally. Check access in ChatGPT settings.','Локальный сеанс закрыт. Проверьте доступ в настройках ChatGPT.'],
  busy:['Finish the current operation first.','Завершите текущую операцию.'],
  model:['Sign in, connect TavernGPT and select a model.','Войдите, подключите TavernGPT и выберите модель.'],
  catalog:['Refresh models or sign in again.','Обновите список моделей или войдите снова.'],
  effort:['Choose a supported reasoning level.','Выберите доступный уровень рассуждений.'],
}
const message=code=>tr(...(errors[code]||errors.plugin))
async function api(action,body={}) {
  const res=await fetch('/api/plugins/taverngpt/'+action,{
    method:'POST', headers:{...context().getRequestHeaders(),'X-TavernGPT':'1'},
    body:JSON.stringify(body),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(30000),
  })
  if (res.status===404) return {error:'plugin'}
  return res.json()
}

function selectedModel() {
  const ctx=context()
  return ctx.customProviders.active()===provider?.id ? ctx.chatCompletionSettings.custom_model : ''
}
function levels(model) {
  const choices=models.find(m=>m.slug===model)?.efforts
  return choices?.length ? choices : ['none','minimal','low','medium','high','xhigh','max']
}
function renderEffort() {
  if (!effort) return
  const model=selectedModel()
  const labels={
    none:tr('Off','Выкл.'),minimal:tr('Minimal','Минимальное'),low:tr('Low','Низкое'),
    medium:tr('Medium','Среднее'),high:tr('High','Высокое'),
    xhigh:tr('Very high','Очень высокое'),max:tr('Maximum','Максимальное'),
  }
  effort.replaceChildren(new Option(tr('Model default','По умолчанию модели'),''))
  for (const id of levels(model)) {
    if (Object.hasOwn(labels,id)) effort.add(new Option(labels[id]+' · '+id,id))
  }
  const saved=context().extensionSettings[key]?.effort || ''
  if (saved && !levels(model).includes(saved)) effort.add(new Option(message('effort')+' ('+saved+')',saved))
  effort.value=saved
  const name=models.find(m=>m.slug===model)?.name
  panel.querySelector('.tg-model').textContent=name||model||tr('Select a model under API Connections.','Выберите модель в подключениях API.')
}

function confirmPlan() {
  const ctx=context()
  const settings=ctx.extensionSettings[key]??={}
  if (settings.welcomed) return
  settings.welcomed=true
  ctx.saveSettingsDebounced()
  const text=tr('TavernGPT uses your ChatGPT plan. Manage usage and credits in ChatGPT settings.',
    'TavernGPT использует вашу подписку ChatGPT. Лимитами и кредитами можно управлять в настройках ChatGPT.')
  void ctx.callGenericPopup(text,ctx.POPUP_TYPE.TEXT,'',{okButton:tr('Got it','Понятно')})
}

function node(tag,parent,text,cls) {
  const item=document.createElement(tag)
  if (text) item.textContent=text
  if (cls) item.className=cls
  parent.append(item)
  return item
}
function button(parent,text,action) {
  const item=node('button',parent,text,'menu_button')
  item.type='button'
  item.onclick=()=>void update(action)
  return item
}

function setupGuide(parent) {
  const guide=node('div',parent,null,'tg-setup')
  guide.hidden=true
  node('small',guide,tr(
    'For a local installation in ~/SillyTavern, copy this command, stop SillyTavern in Termux with Ctrl+C, then paste and run it. This enables server plugins and restarts SillyTavern. Only use trusted plugins.',
    'Если Таверна в ~/SillyTavern, скопируйте команду. В Termux остановите Таверну через Ctrl+C, вставьте команду и нажмите Enter. Она включит серверные плагины и перезапустит Таверну. Используйте только доверенные плагины.'))
  const field=node('textarea',guide,null,'text_pole')
  field.readOnly=true
  field.rows=4
  field.setAttribute('aria-label',tr('Termux command','Команда для Termux'))
  const label=tr('Copy command','Скопировать команду')
  const copy=node('button',guide,label,'menu_button')
  copy.type='button'
  copy.onclick=async()=>{
    try {
      await navigator.clipboard.writeText(field.value)
      copy.textContent=tr('Copied','Скопировано')
    } catch {
      field.focus()
      field.select()
      copy.textContent=tr('Copy the selected text','Скопируйте выделенный текст')
    }
  }
  node('small',guide,tr('Reload this page after startup.','После запуска обновите эту страницу.'))
  button(guide,tr('Check again','Проверить ещё раз'),'status')
  return guide
}

async function showSetup(root) {
  const field=root.querySelector('.tg-setup textarea')
  let directory='data/default-user/extensions'
  try {
    const response=await fetch('/api/extensions/discover',{cache:'no-store',signal:AbortSignal.timeout(5000)})
    const list=await response.json()
    const item=list.find(e=>e.name==='third-party/TavernGPT')
    if (item?.type==='global') directory='public/scripts/extensions/third-party'
  } catch { /* Default single-user installation. */ }
  field.value='cd ~/SillyTavern && bash '+directory+'/TavernGPT/install.sh && bash start.sh'
  root.querySelector('.tg-setup').hidden=false
}

async function update(action='status') {
  clearTimeout(timer)
  const root=panel
  if (!root) return
  const open=root.querySelector('.tg-open')
  const buttons=root.querySelectorAll('button')
  for (const b of buttons) b.disabled=true
  try {
    const picker=root.querySelector('.tg-account')
    const account=picker.value==='new'?'new':Number(picker.value)
    const data=await api(action,action==='login'?{account}:{})
    if (root!==panel) return
    root.querySelector('.tg-setup').hidden=true
    root.querySelector('.tg-controls').hidden=data.error==='plugin'
    if (data.error==='plugin') {
      status.textContent=message('plugin')
      open.removeAttribute('href')
      await showSetup(root)
      return
    }
    if (data.url) {
      const url=new URL(data.url)
      if (url.origin!=='https://auth.openai.com'||url.pathname!=='/api/accounts/authorize') throw Error()
      open.href=url.href
      data.pending=true
    }
    const waiting=!!data.pending
    picker.parentElement.hidden=waiting||!data.count
    picker.disabled=!!data.connected
    picker.replaceChildren()
    for (let i=0;i<data.count;i++) picker.add(new Option('ChatGPT '+(i+1),String(i)))
    if (data.count&&!data.connected) picker.add(new Option(tr('Add another','Добавить аккаунт'),'new'))
    picker.value=String(data.selected??0)
    if (!waiting) open.removeAttribute('href')
    open.hidden=!waiting||!open.hasAttribute('href')
    root.querySelector('.tg-login').hidden=waiting||!!data.sharing
    root.querySelector('.tg-refresh').hidden=waiting||!data.sharing
    root.querySelector('.tg-logout').hidden=waiting||!data.connected
    root.querySelector('.tg-cancel').hidden=!waiting
    models=data.models||[]
    renderEffort()
    status.textContent=data.error ? message(data.error) :
      waiting ? tr('Finish sign-in in the browser.','Завершите вход в браузере.') :
      data.sharing ? tr('ChatGPT plan connected','Подписка ChatGPT подключена')+' · '+models.length :
      data.connected ? tr('Sign in again to allow plan usage.','Войдите снова и разрешите использование плана.') :
      tr('Sign in to use your ChatGPT plan.','Войдите для использования подписки ChatGPT.')
    if (waiting) timer=setTimeout(()=>void update(),1800)
    if (data.sharing) confirmPlan()
  } catch {
    if (panel===root) {
      status.textContent=tr('Cannot reach SillyTavern. Reload this page.','Нет связи с Таверной. Обновите страницу.')
      if (open.hasAttribute('href')) timer=setTimeout(()=>void update(),3500)
    }
  } finally { for (const b of buttons) b.disabled=false }
}

async function prepare(body,metadata) {
  if (!provider || metadata?.customProviderId!==provider.id) return
  const original=body.custom_url
  // Fail closed when the UI cannot obtain a fresh single-use ticket.
  body.custom_url='http://127.0.0.1:0'
  body.custom_include_headers=''
  try {
    if (original!==endpoint || body.custom_auth?.auth?.mode!=='none') throw Error()
    const value=context().extensionSettings[key]?.effort || ''
    const result=await api('ticket',{model:body.model,effort:value})
    if (!/^[a-f0-9]{48}$/.test(result.ticket||'')) {
      status.textContent=message(result.error)
      toastr.error(status.textContent,'TavernGPT')
      body.messages=[]
      return
    }
    body.custom_include_headers='X-TavernGPT-Request: "'+result.ticket+'"'
    body.custom_url=endpoint
  } catch {
    body.messages=[]
    toastr.error(message('plugin'),'TavernGPT')
  }
}

export function installed() {
  toastr.info(tr('Finish setup under Extensions → TavernGPT.',
    'Завершите настройку в разделе «Расширения → TavernGPT».'),'TavernGPT')
}

export function activate() {
  if (provider) return
  const ctx=context()
  provider=ctx.customProviders.register('chatgpt',{
    label:'TavernGPT',auth:{mode:'none'},models:{mode:'discover'},
    defaults:{custom_url:endpoint},
    controls:{hide:ctx.customProviders.controls.filter(k=>k!=='system_prompt')},
    documentationUrl:'https://developers.openai.com/siwc/token-sharing-open-source',
    note:tr('Sign in under Extensions → TavernGPT. Uses your ChatGPT plan.',
      'Вход в разделе «Расширения → TavernGPT». Используется подписка ChatGPT.'),
  })
  listener=prepare
  ctx.eventSource.on(ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY,listener)
  panel=node('div',document.querySelector('#extensions_settings'),null,'taverngpt-panel')
  const drawer=node('div',panel,null,'inline-drawer')
  const head=node('div',drawer,null,'inline-drawer-toggle inline-drawer-header')
  node('b',head,'TavernGPT')
  node('div',head,null,'inline-drawer-icon fa-solid fa-circle-chevron-down down')
  const body=node('div',drawer,null,'inline-drawer-content')
  status=node('div',body,'…','tg-status')
  status.setAttribute('role','status')
  setupGuide(body)
  const content=node('div',body,null,'tg-controls')
  content.hidden=true
  const account=node('label',content,tr('ChatGPT account','Аккаунт ChatGPT'))
  account.hidden=true
  node('select',account,null,'text_pole tg-account')
  const actions=node('div',content,null,'tg-actions')
  button(actions,'Continue with ChatGPT','login').classList.add('tg-login')
  const open=node('a',actions,tr('Open ChatGPT ↗','Открыть ChatGPT ↗'),'menu_button tg-open')
  open.target='_blank'
  open.rel='noopener noreferrer'
  open.hidden=true
  for (const [action,text] of [['refresh',tr('Refresh models','Обновить модели')],
    ['logout',tr('Sign out','Выйти')],['cancel',tr('Cancel','Отмена')]]) {
    const b=button(actions,text,action)
    b.classList.add('tg-'+action)
    b.hidden=true
  }
  node('small',content,tr('Choose Chat Completion → TavernGPT, connect and select a model.',
    'В подключениях выберите Chat Completion → TavernGPT, подключитесь и выберите модель.'))
  node('div',content,null,'tg-model')
  const label=node('label',content,tr('Reasoning effort','Уровень рассуждений'))
  effort=node('select',label,null,'text_pole tg-effort')
  effort.onchange=()=>{
    const ctx=context()
    ctx.extensionSettings[key]={...ctx.extensionSettings[key],effort:effort.value}
    ctx.saveSettingsDebounced()
  }
  node('small',content,tr('Sends chat context to OpenAI using your ChatGPT plan and any enabled credits.',
    'Контекст чата передаётся OpenAI. Расходуются лимит подписки и разрешённые вами кредиты.'))
  const usage=node('a',content,tr('Manage usage ↗','Управление лимитами ↗'),'tg-usage')
  usage.href='https://chatgpt.com/#settings/Usage'
  usage.target='_blank'
  usage.rel='noopener noreferrer'
  head.addEventListener('click',renderEffort)
  ctx.eventSource.on(ctx.eventTypes.CHATCOMPLETION_MODEL_CHANGED,renderEffort)
  void update()
}

export function disable() {
  const ctx=context()
  clearTimeout(timer)
  if (listener) ctx.eventSource.removeListener(ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY,listener)
  ctx.eventSource.removeListener(ctx.eventTypes.CHATCOMPLETION_MODEL_CHANGED,renderEffort)
  provider?.unregister()
  panel?.remove()
  provider=panel=listener=effort=null
}
export function clean() {
  disable()
  const ctx=context()
  delete ctx.extensionSettings[key]
  ctx.saveSettingsDebounced()
}
