import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, randomBytes, createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHandler, createService } from '../dist/index.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const plugins = fileURLToPath(new URL('../../../../official_plugins/',import.meta.url))
const desktop = 'http://127.0.0.1:45235/callback/agent'
const scope = 'folio.read'
const verifier = randomBytes(32).toString('base64url')
const challenge = createHash('sha256').update(verifier).digest('base64url')

const edit = 'folio.read folio.edit'

async function fixture(t, requested=scope, redirect_uri=desktop, redirects=[redirect_uri], production=false) {
  const dir = mkdtempSync(join(tmpdir(),'folio-mcp-'))
  const key = generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey
  writeFileSync(join(dir,'apple.p8'),key.export({type:'pkcs8',format:'pem'}))
  writeFileSync(join(dir,'apple-id'),'TESTKEY123')
  writeFileSync(join(dir,'token.key'),randomBytes(32).toString('hex'))
  const server = createServer()
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const resource = base + '/mcp'
  const file = join(dir,'config.yaml')
  writeFileSync(file, `host: 127.0.0.1
publicUrl: ${base}
auth:
  providers:
    apple:
      package: '${plugins}folio-auth-apple'
      enabled: true
      config:
        nativeBundleId: cn.thefolio.app.dev
        webClientId: cn.thefolio.app.dev.mcp
        revocation:
          teamId: TESTTEAM12
          keyId: {file: apple-id}
          privateKey: {file: apple.p8}
          tokenKey: {file: token.key}
storage:
  plugin: '${plugins}folio-storage-sqlite'
  path: ./test.db
plugins:
  budget:
    package: '${plugins}folio-plugin-budget'
    enabled: true
mcp:
  enabled: true
  oauth: true
  grokBot: ${redirect_uri !== desktop}
`)
  let service
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await service?.storage.close()
    rmSync(dir,{recursive:true,force:true})
  })
  service = await createService(file)
  service.config.production = production
  server.on('request', createHandler(service))
  const user = await service.users.create('<User>')
  const tx = work => service.storage.transaction(work)
  await tx(db => db.insert('core__identities', {id:randomUUID(),user_id:user.id,provider:'apple',subject:'me',created_at:new Date().toISOString()}))
  const appleLogin = service.identity.provider('apple').provider.webLogin
  appleLogin.exchange = async ({params, nonce}) => {
    if (params.code === 'unlinked') return {subject:'unknown'}
    if (params.code !== nonce) throw Error()
    return {subject:'me'}
  }
  const json = (path,body) => fetch(base+path,{method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json'}})
  const post = (path,data,headers={}) => fetch(base+path,{method:'POST',redirect:'manual',body:new URLSearchParams(data),headers})
  const registration = {client_name:'<Codex>',redirect_uris:redirects,token_endpoint_auth_method:'none',scope:requested}
  const registered = await json('/oauth/register',registration)
  assert.equal(registered.status,201)
  const {client_id} = await registered.json()
  const params = {client_id,redirect_uri,scope:requested,resource,state:'test',response_type:'code',code_challenge:challenge,code_challenge_method:'S256'}
  const authorize = (diff={}) => fetch(base+'/oauth/authorize?'+new URLSearchParams({...params,...diff}),{redirect:'manual'})
  async function begin() {
    const start = await authorize()
    assert.equal(start.status,302)
    const url = new URL(start.headers.get('location'))
    assert.equal(url.origin,'https://appleid.apple.com')
    assert.equal(url.searchParams.get('client_id'),'cn.thefolio.app.dev.mcp')
    assert.equal(url.searchParams.get('response_mode'),'form_post')
    assert.equal(url.searchParams.get('redirect_uri'),base+'/oauth/apple/callback')
    const cookie = start.headers.get('set-cookie').split(';')[0]
    const apple = (binding=cookie,code=url.searchParams.get('nonce')) => post('/oauth/apple/callback',
      {state:url.searchParams.get('state'),code},{cookie:binding,origin:url.origin})
    return {apple,cookie}
  }
  async function approve(decision='allow',access) {
    const {apple,cookie} = await begin()
    assert.equal((await apple('wrong')).status,400)
    const response = await apple()
    assert.equal(response.status,200)
    const html = await response.text()
    assert.equal(response.headers.get('referrer-policy'),'no-referrer')
    assert.match(html,/<meta name="referrer" content="same-origin">/)
    assert.match(html,/30 天/)
    assert.ok(html.includes(production ? '<strong>有数</strong>' : '<strong>有数 · 测试版</strong>'))
    assert.match(html,/&lt;User&gt;/)
    assert.match(html,/&lt;Codex&gt;/)
    assert.ok(html.includes(redirect_uri))
    const csp=response.headers.get('content-security-policy')
    const nonce=/<script nonce="([^"]+)">/.exec(html)[1]
    assert.ok(csp.includes("script-src 'nonce-"+nonce+"';"))
    const destinations=csp.split('form-action ')[1].split(' ')
    const expected=["'self'"]
    if (redirect_uri===cloud || redirect_uri===bot) {
      expected.push(redirect_uri,redirect_uri.replace('www.cursor.com','cursor.com'))
      if (redirect_uri===bot) expected.push('grokbot:')
    } else expected.push(new URL(redirect_uri).origin)
    assert.deepEqual(destinations,expected)
    assert.equal((await apple()).status,400)
    const canChooseEdit = requested===edit || [cloud,bot,web].includes(redirect_uri)
    if (canChooseEdit) {
      assert.match(html,/name="access" value="read" checked/)
      assert.match(html,/name="access" value="edit">/)
    } else assert.ok(!html.includes('value="edit"'))
    const ticket = /name="ticket" value="([^"]+)"/.exec(html)[1]
    const decide = (origin) => post('/oauth/decision',{decision,ticket,...(access && {access})},{origin,cookie})
    assert.equal((await decide('https://example.org')).status,403)
    assert.equal((await decide('null')).status,403)
    assert.equal((await post('/oauth/decision',{decision,ticket},{cookie})).status,403)
    const result = await decide(base)
    if (!canChooseEdit && access==='edit') {
      assert.equal(result.status,400)
      assert.equal((await result.json()).error,'invalid_scope')
      return null
    }
    assert.equal(result.status,303)
    assert.equal(result.headers.get('referrer-policy'),'no-referrer')
    assert.equal((await decide(base)).status,400)
    const callback = new URL(result.headers.get('location'))
    assert.equal(callback.searchParams.get('state'),'test')
    assert.equal(callback.origin+callback.pathname,redirect_uri)
    if (decision === 'deny') assert.equal(callback.searchParams.get('error'),'access_denied')
    return callback.searchParams.get('code')
  }
  const exchange = (code, diff={}) => post('/oauth/token',{client_id,grant_type:'authorization_code',resource,redirect_uri,
    code,code_verifier:verifier,...diff})
  const refresh = (refresh_token,extra={}) => post('/oauth/token',{client_id,grant_type:'refresh_token',refresh_token,resource,...extra})
  const call = (token,path='/mcp') => fetch(base+path,{headers:{authorization:'Bearer '+token}})
  return {service,tx,base,resource,user,registration,client_id,approve,begin,authorize,exchange,refresh,call,json,post}
}

test('desktop discovery, client registration, PKCE, consent and single-use codes', async t => {
  const f = await fixture(t)
  const res = await fetch(f.resource)
  assert.equal(res.status,401)
  assert.match(res.headers.get('www-authenticate'),/oauth-protected-resource\/mcp/)
  const metadata = await (await fetch(f.base+'/.well-known/oauth-protected-resource/mcp')).json()
  assert.deepEqual(metadata.authorization_servers,[f.base])
  assert.equal(metadata.resource,f.resource)
  assert.equal((await f.json('/oauth/register',{...f.registration,redirect_uris:['https://example.org/callback']})).status,400)
  for (const diff of [{scope:'write'},{resource:'https://wrong.test'},{code_challenge_method:'plain'},{redirect_uri:desktop+'x'}]) {
    assert.equal((await f.authorize(diff)).status,400)
  }
  assert.equal((await (await f.begin()).apple(undefined,'unlinked')).status,400)
  assert.equal((await f.service.users.list()).length,2)
  assert.equal(await f.approve('deny'),null)
  assert.equal((await f.tx(db=>db.select('core__mcp_grants'))).length,0)
  for (const diff of [{code_verifier:'x'.repeat(43)},{redirect_uri:desktop+'x'},{resource:'https://wrong.test'},{client_id:randomUUID()}]) {
    assert.equal((await f.exchange(await f.approve(),diff)).status,400)
  }
  const code=await f.approve()
  const attempts=await Promise.all([f.exchange(code),f.exchange(code)])
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,400])
})

test('only MCP accepts delegated credentials, enforces read-only and detects refresh replay', async t => {
  const f=await fixture(t)
  const tokens=await (await f.exchange(await f.approve())).json()
  assert.equal(tokens.scope,scope)
  assert.equal((await f.call(tokens.access_token,'/api/v1/overview')).status,401)
  const client=new Client({name:'test',version:'1'})
  await client.connect(new StreamableHTTPClientTransport(new URL(f.resource),{requestInit:{headers:{authorization:'Bearer '+tokens.access_token}}}))
  const tools=await client.listTools()
  assert.ok(tools.tools.every(tool=>tool.annotations.readOnlyHint))
  const overview=await client.callTool({name:'get_overview',arguments:{}})
  assert.equal(overview.structuredContent.accounts[0].ownerId,f.user.id)
  assert.equal((await client.callTool({name:'create_account',arguments:{name:'denied'}})).isError,true)
  await client.close()
  const grant=(await f.tx(db=>db.select('core__mcp_grants')))[0]
  for(const value of [tokens.access_token,tokens.refresh_token]) assert.ok(!JSON.stringify(grant).includes(value))
  await f.tx(db=>db.update('core__mcp_grants',{id:grant.id},{access_until:new Date(0).toISOString()}))
  assert.equal((await f.call(tokens.access_token)).status,401)
  const next=await (await f.refresh(tokens.refresh_token)).json()
  assert.equal((await f.call(next.access_token)).status,405)
  assert.equal((await f.refresh(tokens.refresh_token)).status,400)
  assert.equal((await f.call(next.access_token)).status,401)
  assert.equal((await f.refresh(next.refresh_token)).status,400)
})

test('MCP revocation, Apple revocation and session deletion invalidate grants, static tokens are read-only', async t => {
  const f=await fixture(t,edit)
  for (const readOnly of [true,false]) {
    const {token}=await f.service.tokens.create({userId:f.user.id,name:'test',readOnly,expiresAt:null})
    assert.equal((await f.call(token)).status,readOnly?405:401)
    assert.equal((await f.call(token,'/api/v1/overview')).status,401)
  }
  for (const mode of ['revoke','session','apple']) {
    const pair=await (await f.exchange(await f.approve('allow','edit'))).json()
    assert.equal((await f.call(pair.access_token)).status,405)
    if (mode==='revoke') {
      const response=await f.post('/oauth/revoke',{token:pair.refresh_token,client_id:f.client_id})
      assert.equal(response.status,200)
    } else if (mode==='session') await f.tx(db=>db.delete('core__sessions',{user_id:f.user.id}))
    else {
      f.service.identity.provider('apple').provider.verifyNotification=async()=>({subject:'me',revokedAt:Date.now()})
      await f.service.identity.receiveNotification('apple','event')
    }
    assert.equal((await f.call(pair.access_token)).status,401)
    assert.equal((await f.refresh(pair.refresh_token)).status,400)
  }
})

test('MCP editing requires client request and explicit confirmation, never a token parameter alone', async t => {
  const basic=await fixture(t)
  assert.equal((await basic.authorize({scope:edit})).status,400)
  assert.equal(await basic.approve('allow','edit'),null)
  const f=await fixture(t,edit)
  assert.equal(await f.approve('deny','edit'),null)
  assert.equal((await f.tx(db=>db.select('core__mcp_grants'))).length,0)
  assert.equal((await f.exchange(await f.approve('allow','read'),{scope:edit})).status,400)
  const pair=await (await f.exchange(await f.approve())).json()
  assert.equal(pair.scope,scope)
  assert.equal((await f.refresh(pair.refresh_token,{scope:edit})).status,400)
  assert.equal((await (await f.refresh(pair.refresh_token)).json()).scope,scope)
})

test('explicit edit allows ledger and budget updates but excludes deletion and sharing', async t => {
  const f=await fixture(t,edit)
  const pair=await (await f.exchange(await f.approve('allow','edit'))).json()
  assert.equal(pair.scope,edit)
  assert.equal((await f.call(pair.access_token,'/api/v1/overview')).status,401)
  const client=new Client({name:'test',version:'1'})
  t.after(()=>client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(f.resource),{requestInit:{headers:{authorization:'Bearer '+pair.access_token}}}))
  const names=(await client.listTools()).tools.map(tool=>tool.name)
  for (const name of ['create_account','update_asset','put_valuation','budget__update_budget']) assert.ok(names.includes(name))
  const call=(name,args)=>client.callTool({name,arguments:args})
  const accountId=(await call('create_account',{name:'卡'})).structuredContent.id
  assert.equal((await call('update_account',{accountId,name:'工资卡'})).structuredContent.name,'工资卡')
  const asset={accountId,name:'现金',category:'liquid',currency:'CNY'}
  const assetId=(await call('create_asset',asset)).structuredContent.id
  const valuation={accountId,assetId,date:'2026-12-01'}
  assert.equal((await call('put_valuation',{...valuation,amountMinor:'500'})).structuredContent.amountMinor,'500')
  const budget={budgetYear:2026,currency:'CNY',title:'餐饮',period:'monthly',amountMinor:'10000'}
  const id=(await call('budget__create_budget',budget)).structuredContent.id
  assert.equal((await call('budget__update_budget',{id,title:'午餐'})).structuredContent.title,'午餐')
  const groupId=randomUUID()
  for (const [name,args] of Object.entries({
    delete_account:{accountId},archive_account:{accountId},delete_valuation:valuation,budget__delete_budget:{id},
    create_group:{name:'家庭'},create_invite:{groupId},put_grant:{groupId,accountId,capability:'history:read'},
  })) {
    assert.ok(!names.includes(name))
    assert.match((await call(name,args)).content[0].text,/^forbidden:/)
  }
  const other=await f.service.users.create('家人')
  const asUser=(userId,name,args)=>f.service.app.call(name,args,{userId,method:'cli',credentialId:null})
  const group=await asUser(other.id,'create_group',{name:'家庭'})
  const invite=await asUser(other.id,'create_invite',{groupId:group.id})
  await asUser(f.user.id,'join_group',{code:invite.code})
  const privateAccount=await asUser(other.id,'create_account',{name:'家庭成员的个人账户'})
  assert.equal((await call('get_account',{accountId:privateAccount.id})).structuredContent.id,privateAccount.id)
  assert.equal((await call('create_asset',{...asset,accountId:privateAccount.id})).isError,true)
})

test('refresh retains or narrows edit access and independent grants stay read-only', async t => {
  const f=await fixture(t,edit)
  const reader=await (await f.exchange(await f.approve('allow','read'))).json()
  const writer=await (await f.exchange(await f.approve('allow','edit'))).json()
  assert.equal((await f.refresh(reader.refresh_token,{scope:edit})).status,400)
  const next=await (await f.refresh(writer.refresh_token)).json()
  assert.equal(next.scope,edit)
  assert.equal((await f.call(writer.access_token)).status,401)
  const narrowed=await (await f.refresh(next.refresh_token,{scope})).json()
  assert.equal(narrowed.scope,scope)
  assert.equal((await f.call(next.access_token)).status,401)
  assert.equal((await f.refresh(narrowed.refresh_token,{scope:edit})).status,400)
  assert.equal((await (await f.refresh(narrowed.refresh_token)).json()).scope,scope)
  assert.equal((await (await f.refresh(reader.refresh_token)).json()).scope,scope)
})

const cloud = 'https://www.cursor.com/agents/mcp/oauth/callback'
const bot = 'https://www.cursor.com/bot/mcp/oauth/callback'
const web = 'https://grok.com/connectors-oauth-exchange-code/'
const legacy = 'cursor://anysphere.cursor-mcp/oauth/callback'
const native = 'grokbot://mcp/oauth/callback'
const local = 'http://localhost:8787/callback'

test('Grok Bot mixed registration only returns enabled callback addresses and binds the code', async t => {
  const f=await fixture(t,scope,cloud,[legacy,cloud,local])
  const result=await f.json('/oauth/register',{redirect_uris:[cloud,bot,web,legacy,native,local,desktop]})
  assert.equal(result.status,201)
  const registered=await result.json()
  assert.deepEqual(registered.redirect_uris,[cloud,bot,web,local,desktop])
  assert.equal(registered.scope,scope)
  for (const uri of [native,legacy,bot,web,desktop,cloud.replace('www.cursor.com','cursor.com')]) {
    assert.equal((await f.authorize({redirect_uri:uri})).status,400)
  }
  assert.equal((await f.authorize({redirect_uri:local})).status,302)
  assert.equal(await f.approve('deny'),null)
  assert.equal((await f.exchange(await f.approve(),{redirect_uri:local})).status,400)
  const pair=await (await f.exchange(await f.approve())).json()
  assert.equal(pair.scope,scope)
  assert.equal((await f.call(pair.access_token)).status,405)
  assert.equal((await f.refresh(pair.refresh_token,{scope:edit})).status,400)
})

test('Grok callbacks are opt-in and matched literally across registration and authorization', async t => {
  const off=await fixture(t)
  assert.equal((await off.json('/oauth/register',{redirect_uris:[cloud]})).status,400)
  const f=await fixture(t,edit,bot)
  for (const uri of [cloud+'/',cloud+'?return=x',cloud+'#x',cloud.replace('www.cursor.com','www.cursor.com.example.org'),
    cloud.replace('https:','http:'),web.slice(0,-1),legacy+'x',cloud.replace('www.cursor.com','cursor.com')]) {
    assert.equal((await f.json('/oauth/register',{redirect_uris:[bot,uri]})).status,400)
    assert.equal((await f.authorize({redirect_uri:uri})).status,400)
  }
  assert.equal((await f.json('/oauth/register',{redirect_uris:[legacy,native]})).status,400)
  const pair=await (await f.exchange(await f.approve('allow','read'))).json()
  assert.equal(pair.scope,scope)
  const editor=await (await f.exchange(await f.approve('allow','edit'))).json()
  assert.equal(editor.scope,edit)
})

test('Grok web consent does not inherit Cursor form destinations', async t => {
  const f=await fixture(t,scope,web)
  assert.equal(await f.approve('deny'),null)
})

test('Grok default registration supports an explicit owner edit choice only on its cloud callback', async t => {
  const f=await fixture(t,scope,cloud,[legacy,cloud,local])
  assert.equal((await f.authorize({scope:edit})).status,400)
  assert.equal(await f.approve('deny','edit'),null)
  assert.equal((await f.exchange(await f.approve('allow','read'),{scope:edit})).status,400)
  const reader=await (await f.exchange(await f.approve('allow','read'))).json()
  const editor=await (await f.exchange(await f.approve('allow','edit'))).json()
  assert.equal(reader.scope,scope)
  assert.equal(editor.scope,edit)
  assert.equal((await f.refresh(reader.refresh_token,{scope:edit})).status,400)
  assert.equal((await (await f.refresh(editor.refresh_token)).json()).scope,edit)
  const loopback=await fixture(t,scope,local,[legacy,cloud,local])
  assert.equal(await loopback.approve('allow','edit'),null)
})

test('MCP grants expire 30 days after issuance, independent of registration, reauthorization and refresh', async t => {
  const day=86400000
  const start=Date.now()
  t.mock.timers.enable({apis:['Date'],now:start})
  const f=await fixture(t,edit)
  const reader=await (await f.exchange(await f.approve('allow','read'))).json()
  t.mock.timers.setTime(start+29*day)
  const writer=await (await f.exchange(await f.approve('allow','edit'))).json()
  const grants=()=>f.tx(db=>db.select('core__mcp_grants'))
  const deadlines=async ()=>(await grants()).map(g=>Date.parse(g.expires_at)).sort()
  assert.deepEqual(await deadlines(),[start+30*day,start+59*day])
  t.mock.timers.setTime(start+30*day-30000)
  const last=await (await f.refresh(reader.refresh_token)).json()
  assert.equal(last.expires_in,30)
  assert.equal((await f.call(last.access_token)).status,405)
  t.mock.timers.setTime(start+30*day)
  assert.equal((await f.call(last.access_token)).status,401)
  assert.equal((await f.refresh(last.refresh_token)).status,400)
  const next=await (await f.refresh(writer.refresh_token)).json()
  assert.equal(next.scope,edit)
  assert.equal(next.expires_in,3600)
  assert.deepEqual(await deadlines(),[start+30*day,start+59*day])
  t.mock.timers.setTime(start+59*day-1000)
  const final=await (await f.refresh(next.refresh_token)).json()
  assert.equal(final.expires_in,1)
  assert.equal((await f.call(final.access_token)).status,405)
  t.mock.timers.setTime(start+59*day)
  assert.equal((await f.call(final.access_token)).status,401)
  assert.equal((await f.refresh(final.refresh_token)).status,400)
})

test('production MCP allows only scoped OAuth, isolates REST and protects the Apple form callback', async t => {
  const f = await fixture(t,edit,desktop,[desktop],true)
  const {token} = await f.service.tokens.create({userId:f.user.id,name:'local',readOnly:true,expiresAt:null})
  assert.equal((await f.call(token)).status,401)
  assert.equal((await fetch(f.resource)).status,401)
  const invalid = await f.post('/oauth/apple/callback',{}, {origin:'https://example.org'})
  assert.equal(invalid.status,403)
  const missing = await (await f.begin()).apple(undefined,'unlinked')
  assert.equal(missing.status,400)
  const info = await missing.text()
  assert.match(info,/登录有数，再回来连接/)
  assert.doesNotMatch(info,/正式版|测试版/)
  for (const access of ['read','edit']) {
    const result = await f.exchange(await f.approve('allow',access))
    assert.equal(result.status,200)
    const pair = await result.json()
    assert.equal(pair.scope,access === 'read' ? scope : edit)
    assert.equal((await f.call(pair.access_token,'/api/v1/overview')).status,401)
    const client = new Client({name:'prod-test',version:'1'})
    await client.connect(new StreamableHTTPClientTransport(new URL(f.resource),{requestInit:{headers:{authorization:'Bearer '+pair.access_token}}}))
    const tools = await client.listTools()
    assert.equal(tools.tools.some(tool=>tool.name==='create_account'),access === 'edit')
    assert.ok(!tools.tools.some(tool=>tool.name.startsWith('delete_')))
    await client.close()
    assert.equal((await f.post('/oauth/revoke',{token:pair.refresh_token,client_id:f.client_id})).status,200)
    assert.equal((await f.call(pair.access_token)).status,401)
  }
})

test('production Grok approval returns only the bound callback to the same browser for navigation', async t => {
  const f = await fixture(t,scope,cloud,[cloud,local],true)
  const headers = {'x-folio-return':'navigation',origin:f.base}
  for (const access of ['read','edit']) {
    const {apple,cookie} = await f.begin()
    const page = await apple()
    assert.match(page.headers.get('content-security-policy'), /connect-src 'self';/)
    const html = await page.text()
    assert.doesNotMatch(html,/正式版|测试版/)
    const ticket = /name="ticket" value="([^"]+)"/.exec(html)[1]
    const data = {ticket,decision:'allow',access,redirect_uri:local}
    const decide = extra => f.post('/oauth/decision', data, {...headers,cookie,...extra})
    assert.equal((await decide({origin:'https://example.org'})).status,403)
    assert.equal((await decide({cookie:'wrong'})).status,400)
    const result = await decide()
    assert.equal(result.status,200)
    assert.equal(result.headers.get('cache-control'),'no-store')
    assert.equal(result.headers.get('referrer-policy'),'no-referrer')
    assert.match(result.headers.get('set-cookie'),/Max-Age=0/i)
    assert.equal(result.headers.get('location'),null)
    const next = new URL((await result.json()).redirect)
    assert.equal(next.origin+next.pathname,cloud)
    assert.equal(next.searchParams.get('state'),'test')
    assert.equal((await decide()).status,400)
    const code = next.searchParams.get('code')
    const pair = await (await f.exchange(code)).json()
    assert.equal(pair.scope,access==='edit' ? edit : scope)
    assert.equal((await f.exchange(code)).status,400)
  }
  const {apple,cookie} = await f.begin()
  const ticket = /name="ticket" value="([^"]+)"/.exec(await (await apple()).text())[1]
  const cancelled = await f.post('/oauth/decision',{ticket,decision:'deny'}, {...headers,cookie})
  assert.equal(cancelled.status,303)
  assert.equal(new URL(cancelled.headers.get('location')).searchParams.get('error'),'access_denied')
})
