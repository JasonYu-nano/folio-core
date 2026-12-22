import { randomBytes } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { mcpGrantDays } from './mcp-permissions.js'

function escape(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function page(response: ServerResponse, production: boolean, status: number, title: string, content: string, destination = '') {
  // A second submit cancels a slow navigation, after the single-use ticket has
  // already been consumed. Keep the original navigation and submitter value.
  const nonce = destination ? randomBytes(18).toString('base64') : ''
  const scriptPolicy = nonce ? "script-src 'nonce-" + nonce + "'; " : ''
  const once = nonce ? `<script nonce="${nonce}">
let submitted = false
document.querySelector('form').addEventListener('submit', event => {
  if (submitted) event.preventDefault()
  submitted = true
})
</script>` : ''
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; " + scriptPolicy + "form-action 'self' " + destination,
    'x-frame-options': 'DENY', 'x-robots-tag': 'noindex',
  })
  // Both the gateway and the server default to no-referrer. For this form only,
  // keep Origin on same-origin POSTs without sending a Referer to the client callback.
  const policy = destination ? '<meta name="referrer" content="same-origin">' : ''
  response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">${policy}
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · 有数</title>
<style>
*{box-sizing:border-box}body{background:#f4f6f8;color:#162635;font:16px/1.6 system-ui;margin:0;padding:24px;min-height:100svh;display:grid;place-items:center}
main{background:white;width:min(100%,440px);border-radius:24px;padding:clamp(20px,5vw,36px);overflow-wrap:anywhere;box-shadow:0 8px 36px #1232}
strong{color:#146250}h1{font-size:24px;line-height:1.35;margin:24px 0 16px}small{display:block;color:#4a5966}
section{background:#f2f6f6;border-radius:12px;padding:16px;margin:20px 0}.actions{display:flex;gap:12px;margin-top:24px}
fieldset{border:0;margin:20px 0;padding:0;min-width:0}legend{font-weight:600;padding:0}
label{display:flex;align-items:flex-start;gap:10px;padding:14px;border:1px solid #ccd4d9;border-radius:12px;cursor:pointer;margin-top:10px}
label:has(:checked){border-color:#146250;background:#f1faf6}input[type=radio]{margin:4px 0 0;width:18px;height:18px;flex:none;accent-color:#146250}
label:has(:focus-visible){outline:2px solid #146250;outline-offset:3px}label small{margin-top:3px}
button{cursor:pointer;flex:1;font:inherit;font-weight:600;border:0;border-radius:12px;padding:12px;color:inherit}
button:last-child{flex:2;background:#146250;color:white}code{font-size:14px}
</style><main><strong>${production ? '有数' : '有数 · 测试版'}</strong><h1>${title}</h1>${content}</main>${once}</html>`)
}

export function loginFailure(response: ServerResponse, production: boolean, message: string) {
  page(response, production, 400, '未能连接有数', '<p>' + escape(message) + '</p>')
}

// Chromium checks form-action on each redirect. Cursor canonicalizes www with
// a 308 and the bot endpoint then hands off to the native app. These are CSP
// destinations only, never extra redirect_uri values for OAuth registration.
function formDestinations(redirectUri: string) {
  const url = new URL(redirectUri)
  if (url.origin !== 'https://www.cursor.com') return url.origin
  const canonical = 'https://cursor.com' + url.pathname
  // Chromium treats the app protocol as opaque, so only a scheme source matches.
  const app = url.pathname === '/bot/mcp/oauth/callback' ? ' grokbot:' : ''
  return redirectUri + ' ' + canonical + app
}

export function consent(response: ServerResponse, production: boolean, user: string, name: string, redirectUri: string, ticket: string, canRequestEdit: boolean) {
  const choices = canRequestEdit ? `<fieldset><legend>访问权限 · 有效期 ${mcpGrantDays} 天</legend>
<label><input type="radio" name="access" value="read" checked>
<span>只读<small>可查看你有权访问的个人和家庭账本、资产、历史估值、预算和计划。</small></span></label>
<label><input type="radio" name="access" value="edit">
<span>读取并编辑<small>还可按你的权限新增或修改账户、资产、估值、预算、收支和计划。已有计划和同日估值可能被覆盖。</small></span></label>
<small>两种权限都不允许删除记录、管理家庭成员或更改共享权限。</small></fieldset>`
    : `<p>允许后，应用可在 ${mcpGrantDays} 天内读取你有权查看的个人及家庭账本、资产、历史记录和预算等数据，无法修改或删除数据。</p>`
  page(response, production, 200, canRequestEdit ? '允许此应用访问你的账本？' : '允许此应用读取你的账本？', `
<p>当前账号为 <bdi>${escape(user)}</bdi></p>
<section><small>应用自报名称，未经验证</small><bdi>${escape(name)}</bdi>
<small>授权结果将返回本机地址</small><code>${escape(redirectUri)}</code></section>
<form method="post" action="/oauth/decision" autocomplete="off">
<input type="hidden" name="ticket" value="${ticket}">
${choices}
<small>请确认这是你刚刚在本机发起的连接。若链接来自他人，请取消。</small>
<div class="actions"><button name="decision" value="deny">取消</button>
<button name="decision" value="allow">${canRequestEdit ? '确认授权' : '允许只读访问'}</button></div></form>`, formDestinations(redirectUri))
}
