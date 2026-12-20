// 测试用身份插件：不联网，code 就是用户在提供方的 subject，便于驱动完整登录流程
export default {
  async open(config, context) {
    const secret = config.secret ? await context.readSecret(config.secret) : undefined
    return {
      ...(config.responseMode && { responseMode: config.responseMode }),
      async verifyNotification(payload) {
        if (payload === 'unavailable') throw new Error('provider unavailable')
        if (payload === 'ignore') return null
        const match = /^revoked:([a-z]+):(\d+)$/.exec(payload)
        if (!match) throw Object.assign(new Error('bad signature'), { code: 'invalid_notification' })
        return { subject: match[1], revokedAt: Number(match[2]) }
      },
      authorizationUrl({ redirectUri, state, nonce, codeChallenge }) {
        const url = new URL('https://idp.test/authorize')
        url.search = new URLSearchParams({ redirect_uri: redirectUri, state, nonce, code_challenge: codeChallenge }).toString()
        return url.href
      },
      async exchange({ params, codeVerifier, nonce }) {
        if (params.error) {
          throw Object.assign(new Error('declined'), { code: 'access_denied' })
        }
        if (!codeVerifier || !nonce) {
          throw new Error('kernel did not supply PKCE verifier or nonce')
        }
        if (params.code === 'boom') {
          throw new Error('upstream exploded ' + (secret ?? ''))
        }
        if (params.code === 'unnamed') return { subject: params.code, name: params.name, email: 'private@idp.test', emailVerified: true }
        return { subject: params.code, name: 'Stub ' + params.code, email: params.code + '@idp.test', emailVerified: true }
      },
    }
  },
}
