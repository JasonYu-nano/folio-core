// 测试用身份插件：不联网，code 就是用户在提供方的 subject，便于驱动完整登录流程
export default {
  async open(config, context) {
    const secret = config.secret ? await context.readSecret(config.secret) : undefined
    return {
      ...(config.responseMode && { responseMode: config.responseMode }),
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
        return { subject: params.code, name: 'Stub ' + params.code, email: params.code + '@idp.test', emailVerified: true }
      },
    }
  },
}
