import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { protectRoute } from '../lib/route-auth.js'
const root=dirname(dirname(fileURLToPath(import.meta.url)))
let ran=0, passed=0
const req={headers:{host:'untrusted.invalid'},method:'POST'}
const handler=()=>{ran++;return 'accepted'}
async function check(label,getConnection,expected) {
 let status,body,headers
 const res={writeHead:(s,h)=>{status=s;headers=h},end:b=>body=JSON.parse(b)}
 const before=ran
 await protectRoute(handler,getConnection)(req,res)
 assert.equal(status,expected,label)
 assert.equal(ran,before+(expected===undefined?1:0),label+' handler dispatch')
 if(expected) {assert.equal(headers['Cache-Control'],'no-store');assert.ok(body.error)}
 console.log('PASS '+label);passed++
}
await check('缺少服务默认拒绝',()=>undefined,503)
await check('缺少方法默认拒绝',()=>({}),503)
await check('服务访问异常默认拒绝',()=>{throw Error('private')},503)
await check('认证异常默认拒绝',()=>({requestRejection(){throw Error('secret')}}),503)
for(const invalid of [null,false,true,0,200,'401',Promise.resolve(undefined),Promise.reject(Error('private'))])await check('不合法返回值默认拒绝 '+String(invalid),()=>({requestRejection:()=>invalid}),503)
for(const denied of [401,403])await check('宿主拒绝 '+denied,()=>({requestRejection:r=>{assert.equal(r,req);return denied}}),denied)
await check('宿主明确准入才调处理器',()=>({requestRejection:r=>{assert.equal(r,req);return undefined}}),undefined)
let verdict=undefined
const connection={requestRejection:()=>verdict}
await check('不缓存认证通过',()=>connection,undefined);verdict=401
await check('撤销后下一请求即拒绝',()=>connection,401)
// DSH 0.2.3：宿主按 required 策略准入后带 peer 调处理器
async function checkPeer(label,getConnection,peer,expected) {
  let status,body,headers,seen
  const res={writeHead:(s,h)=>{status=s;headers=h},end:b=>body=JSON.parse(b)}
  let calls=0
  const result=await protectRoute((...args)=>{calls++;seen=args;return 'accepted'},getConnection)(req,res,peer)
  assert.equal(status,expected,label)
  assert.equal(calls,expected===undefined?1:0,label+' handler dispatch')
  if(expected) {assert.equal(headers['Cache-Control'],'no-store');assert.ok(body.error)}
  else {assert.equal(result,'accepted');assert.equal(seen[0],req);assert.equal(seen[1],res);if(peer!==undefined&&peer!==null)assert.equal(seen[2],peer,label+' peer 透传')}
  console.log('PASS '+label);passed++
}
const peer={id:'fixture-peer'}
await checkPeer('带 peer 放行（新宿主无 requestRejection）',()=>({admit(){}}),peer,undefined)
await checkPeer('带 peer 放行不依赖 connection 服务',()=>{throw Error('private')},peer,undefined)
let asked=0
await checkPeer('带 peer 时不调用 requestRejection',()=>({requestRejection(){asked++;return 401}}),peer,undefined)
assert.equal(asked,0,'带 peer 时不得调用 requestRejection')
for(const none of [undefined,null]) {
  await checkPeer('无 peer 且无 requestRejection 拒绝 '+String(none),()=>({admit(){}}),none,503)
  await checkPeer('无 peer 时旧宿主准入 '+String(none),()=>({requestRejection:()=>undefined}),none,undefined)
  for(const denied of [401,403])await checkPeer('无 peer 时旧宿主拒绝 '+denied+' '+String(none),()=>({requestRejection:()=>denied}),none,denied)
  await checkPeer('无 peer 时非契约值拒绝 '+String(none),()=>({requestRejection:()=>true}),none,503)
  await checkPeer('无 peer 时认证异常拒绝 '+String(none),()=>({requestRejection(){throw Error('secret')}}),none,503)
}
// 注册处：/api/ 路由须显式声明 auth:'required'，且新宿主形态（带 peer、无 requestRejection）可达处理器
const home=mkdtempSync(join(tmpdir(),'wb-route-auth-'))
try {
  const plugin=join(home,'plugin')
  cpSync(join(root,'lib'),join(plugin,'lib'),{recursive:true})
  cpSync(join(root,'package.json'),join(plugin,'package.json'))
  mkdirSync(join(home,'workspaces'))
  writeFileSync(join(plugin,'config.json'),JSON.stringify({enabled:true,workspaceRoot:join(home,'workspaces'),autoDistill:false,sessionSummary:false}))
  const routes=[]
  const host={connection:{admit(){}},webServer:{register:r=>{routes.push(r);return()=>{}}},effect:fn=>fn()}
  const idx=await import(pathToFileURL(join(plugin,'lib/index.js')))
  idx.apply({inject:(deps,fn)=>{if(deps.includes('webServer'))fn(host)},effect:()=>{}})
  assert.ok(routes.length>0)
  for(const r of routes){assert.ok(r.path.startsWith('/api/'),r.path);assert.equal(r.auth,'required',r.path)}
  console.log('PASS /api/ 路由显式声明 auth required');passed++
  const status=routes.find(r=>r.path==='/api/wb-memory/workspaces')
  let code
  const res={writeHead:s=>code=s,setHeader(){},end(){}}
  const request={url:status.path,method:'GET',headers:{host:'localhost:3190'}}
  await status.handler(request,res,peer)
  assert.equal(code,200,'带 peer 应到达真实处理器')
  await status.handler(request,res)
  assert.equal(code,503,'无 peer 且无 requestRejection 仍拒绝')
  console.log('PASS 注册出的处理器按 peer 放行');passed++
} finally { rmSync(home,{recursive:true,force:true}) }
console.log('route-auth: '+passed+' passed')
