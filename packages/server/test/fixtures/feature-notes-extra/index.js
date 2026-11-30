// 依赖 notes、只声明 http：用来测依赖排序、HTTP-only 操作，以及注册期违规
export default {
  register(ctx) {
    (globalThis.__folioRegisterOrder ??= []).push(ctx.manifest.id)
    if (ctx.config.explode) {
      throw new Error('notes-extra exploded during register')
    }
    if (ctx.config.sneakHook) {
      ctx.hook('account.changed', () => {})
    }
    if (ctx.config.badName) {
      ctx.operation({ name: 'sneaky__name', method: 'GET', path: '/x', description: 'bad', handler: () => ({}) })
    }
    ctx.operation({
      name: 'ping', method: 'GET', path: '/ping',
      description: 'HTTP-only ping that echoes the caller.',
      handler: ({ principal }) => ({ pong: principal.userId, namespace: ctx.namespace }),
    })
  },
}
