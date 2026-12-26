interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  content?: Uint8Array | string;
  timeout?: number;
}

/** SDK负责协议与签名，传输只通过宿主fetch。 */
export function createTransport(fetch: typeof globalThis.fetch) {
  return {
    async request(url: string, options: RequestOptions) {
      const content = options.content;
      const response = await fetch(url, {
        method: options.method,
        headers: options.headers,
        body: typeof content === "string" ? content : content ? new Uint8Array(content) : undefined,
        signal: options.timeout ? AbortSignal.timeout(options.timeout) : undefined,
      });
      const headers = Object.fromEntries(response.headers);
      const data = await response.text();
      // SDK 解码时会丢弃根节点，错误 XML 不能当作从未启用版本控制。
      if (response.status === 200 && new URL(url).searchParams.has("versioning")) {
        const document = new window.DOMParser().parseFromString(data, "application/xml");
        const root = document.documentElement;
        if (
          document.doctype ||
          root.nodeName !== "VersioningConfiguration" ||
          root.childElementCount > 1 ||
          (root.firstElementChild &&
            (root.firstElementChild.nodeName !== "Status" ||
              root.firstElementChild.childElementCount)) ||
          [...root.childNodes].some(node => node.nodeType !== 1 && node.textContent?.trim())
        )
          throw new Error("OSS 版本控制响应无效");
      }
      return {
        status: response.status,
        headers,
        data,
        res: { status: response.status, statusCode: response.status, headers },
      };
    },
  };
}
