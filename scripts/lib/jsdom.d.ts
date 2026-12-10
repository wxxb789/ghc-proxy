declare module 'jsdom' {
  export class JSDOM {
    constructor(html: string)
    static fragment(html: string): unknown
    readonly window: unknown
  }
}
