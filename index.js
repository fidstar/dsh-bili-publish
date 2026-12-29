import { buildTools } from './src/tools.js'

export const name = 'dsh-bili-publish'
export const inject = ['tools', 'credentials', 'workingDirectory']

export function apply(ctx) {
  for (const tool of buildTools(ctx)) {
    ctx.tools.register(tool)
  }
}
