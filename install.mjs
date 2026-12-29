import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { constants, existsSync, lstatSync, realpathSync, readFileSync, writeFileSync, copyFileSync,
  cpSync, mkdtempSync, renameSync, readdirSync, mkdirSync, rmSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'

const here=dirname(fileURLToPath(import.meta.url))
const root=resolve(process.argv[2] || join(homedir(),'SillyTavern'))
const remove=process.argv[3]==='--remove'
const marker='.taverngpt-installed'
const read=file=>readFileSync(file,'utf8')

function install() {
  const [major,minor]=process.versions.node.split('.').map(Number)
  if (major<22 || (major===22 && minor<14)) throw Error('Use Node.js 22.14 or newer')
  if (!existsSync(join(root,'server.js')) || !existsSync(join(root,'config.yaml')))
    throw Error('Укажите папку SillyTavern с config.yaml / Point to SillyTavern with config.yaml')
  const require=createRequire(join(root,'package.json'))
  const pkg=JSON.parse(read(join(root,'package.json')))
  const [v,m]=pkg.version.split('.').map(Number)
  if (!remove && (v!==1 || m<20)) throw Error('Requires SillyTavern 1.20.x or newer 1.x')
  const file=join(root,'config.yaml')
  const raw=read(file)
  function parseConfig(text) {
    try { return require('yaml').parse(text) }
    catch { throw Error('Check config.yaml syntax and SillyTavern dependencies') }
  }
  const config=parseConfig(raw)
  if (!remove && config.enableUserAccounts)
    throw Error('TavernGPT requires single-user SillyTavern / Нужен однопользовательский режим Таверны')
  if (!remove && config.disableCsrfProtection)
    throw Error('CSRF protection required / Включите защиту CSRF в config.yaml')
  if (!remove && config.listen) {
    console.warn('TavernGPT keeps listen unchanged. Sign in on the phone via 127.0.0.1.')
    console.warn('Вход выполняется на телефоне через 127.0.0.1. Ограничьте доступ к Таверне доверенными устройствами.')
    console.warn('Do not expose SillyTavern to the internet / Не открывайте порт Таверны в интернет.')
  }
  const plugins=join(root,'plugins')
  const ui=join(root,'public','scripts','extensions','third-party')
  // The in-app installer owns its Git checkout, including updates and deletion.
  // Only install the server there. Standalone installations still get both parts.
  const globalUI=join(ui,'TavernGPT')
  const localUI=join(root,'data','default-user','extensions','TavernGPT')
  const fromExtension=[localUI,globalUI].some(p=>existsSync(p)&&realpathSync(p)===realpathSync(here))
  const managedByST=fromExtension || [localUI,globalUI].some(p=>
    existsSync(join(p,'.git')) && existsSync(join(p,'manifest.json')))
  const paths=[join(plugins,'TavernGPT')]
  if (!managedByST) paths.push(globalUI)
  for (const p of paths) {
    if (existsSync(p) && (lstatSync(p).isSymbolicLink() || !existsSync(join(p,marker))))
      throw Error('Existing unmanaged folder / Папка занята: '+p)
  }
  const enable=!remove && !config.enableServerPlugins
  if (enable && existsSync(plugins) && readdirSync(plugins).some(x => !['.gitkeep','package.json','TavernGPT'].includes(x)))
    throw Error('Review other plugins before enabling enableServerPlugins in config.yaml')
  let updated=raw
  if (enable) {
    updated=Object.hasOwn(config,'enableServerPlugins')
      ? raw.replace(/^enableServerPlugins:[ \t]*false\b/m,'enableServerPlugins: true')
      : raw+'\nenableServerPlugins: true\n'
    if (parseConfig(updated).enableServerPlugins!==true)
      throw Error('Set enableServerPlugins: true manually')
  }
  if (!remove && !existsSync(join(here,'node_modules','jose','package.json')))
    throw Error('Run npm ci --ignore-scripts first')
  const stage=mkdtempSync(join(root,'.taverngpt-stage-'))
  const rollback=[]
  let cleanup=true
  try {
    if (!remove) {
      mkdirSync(plugins,{recursive:true})
      const server=join(stage,'0')
      mkdirSync(server)
      for (const name of ['index.mjs','store.mjs','plan.mjs','bridge.mjs','lan.mjs'])
        copyFileSync(join(here,'server',name),join(server,name))
      cpSync(join(here,'node_modules','jose'),join(server,'node_modules','jose'),{recursive:true})
      writeFileSync(join(server,marker),'TavernGPT\n')
      if (!managedByST) {
        mkdirSync(ui,{recursive:true})
        const frontend=join(stage,'1')
        mkdirSync(frontend)
        for (const name of ['manifest.json','index.js','style.css'])
          copyFileSync(join(here,name),join(frontend,name))
        writeFileSync(join(frontend,marker),'TavernGPT\n')
      }
    }
    if (enable) {
      const privateDir=join(homedir(),'.taverngpt')
      mkdirSync(privateDir,{recursive:true,mode:0o700})
      if (process.platform!=='win32') chmodSync(privateDir,0o700)
      const backup=join(privateDir,'config-before-taverngpt-'+Date.now()+'.yaml')
      copyFileSync(file,backup,constants.COPYFILE_EXCL)
      chmodSync(backup,0o600)
      writeFileSync(join(stage,'config.yaml'),updated,{mode:0o600})
      console.log('Config backup:',backup)
    }
    for (const [i,p] of paths.entries()) {
      if (existsSync(p)) {
        const old=join(stage,'old-'+i)
        renameSync(p,old)
        rollback.push(()=>renameSync(old,p))
      }
      if (!remove) {
        const source=join(stage,String(i))
        renameSync(source,p)
        rollback.push(()=>renameSync(p,source))
      }
    }
    if (enable) renameSync(join(stage,'config.yaml'),file)
  } catch (e) {
    cleanup=false
    for (const undo of rollback.reverse()) undo()
    cleanup=true
    throw e
  } finally {
    if (cleanup) rmSync(stage,{recursive:true,force:true})
    else console.error('Recovery folder:',stage)
  }
  if (managedByST) console.log('Manage the UI extension in SillyTavern / Интерфейс обновляется и удаляется в Таверне.')
  console.log(remove?'TavernGPT plugin removed. Check enableServerPlugins in config.yaml.':
    'TavernGPT installed. Restart SillyTavern → Extensions → TavernGPT.')
}
try { install() } catch (e) { console.error(e.message); process.exitCode=1 }
