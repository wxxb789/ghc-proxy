export interface HTTPErrorBody {
  error: {
    message: string
    type: string
    param?: string
    code?: string
    details?: Array<{
      path: unknown
      message: string
      code?: string
      expected?: unknown
    }>
  }
}

export interface HTTPErrorOptions {
  headers?: ConstructorParameters<typeof Headers>[0]
}

export class HTTPError extends Error {
  readonly status: number
  readonly body: HTTPErrorBody
  readonly headers: Headers

  constructor(status: number, body: HTTPErrorBody, options: HTTPErrorOptions = {}) {
    super(body.error.message)
    this.name = 'HTTPError'
    this.status = status
    this.body = body
    this.headers = new Headers(options.headers)
  }

  /**
   * Called by the proxy's error mapper rather than relying on Elysia's
   * runtime-specific handling of toResponse().
   */
  toResponse() {
    return Response.json(this.body, { status: this.status, headers: this.headers })
  }
}
