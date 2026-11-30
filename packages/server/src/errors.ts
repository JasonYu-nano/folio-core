export class FolioError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

export const invalid = (message: string) => new FolioError(400, 'invalid_input', message)
export const unauthorized = () => new FolioError(401, 'unauthenticated', 'A valid Bearer token or session is required')
export const forbidden = (message = 'The token does not grant this operation') => new FolioError(403, 'forbidden', message)
export const missing = (resource: string) => new FolioError(404, 'not_found', resource + ' was not found')
export const conflict = (message: string) => new FolioError(409, 'conflict', message)

export function report(event: string, details: Record<string, string | number> = {}): void {
  process.stderr.write(JSON.stringify({ timestamp: new Date().toISOString(), event, ...details }) + '\n')
}
