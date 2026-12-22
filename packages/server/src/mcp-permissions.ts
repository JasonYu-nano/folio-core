import type { Principal } from '@folio-ledger/spec'

export const mcpGrantDays = 30
export const readScope = 'folio.read'
export const editScope = 'folio.edit'
export const editScopes = `${readScope} ${editScope}` as const
export type McpScopes = typeof readScope | typeof editScopes

// Edit is an optional addition to read. Reject unsupported or ambiguous requests.
export function parseScopes(value: string): McpScopes | undefined {
  if (value === readScope) return readScope
  if (value === editScopes || value === editScope + ' ' + readScope) return editScopes
  return undefined
}

// New tools, bulk deletion and administrative operations must never become editable by default.
const editable = new Set([
  'create_account', 'update_account', 'create_asset', 'update_asset', 'put_valuation', 'write_valuations',
  'budget__create_budget', 'budget__update_budget', 'budget__create_expense', 'budget__update_expense',
  'budget__create_income_forecast', 'budget__update_income_forecast',
  'allocation__set_plan', 'fire__save_plan', 'dca__create_plan', 'dca__update_plan',
])

export function mayWrite(principal: Principal, tool: string) {
  return !principal.readOnly && (!principal.mcpGrantId || editable.has(tool))
}
