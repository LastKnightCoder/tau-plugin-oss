import OSS from "ali-oss";
import type { JsonValue, SyncProvider, RemoteFileInfo } from "@tau/plugins/sync";
import zhCN from "./locales/zh-CN.json";
import { createTransport } from "./transport";

// 官方浏览器SDK支持此选项，类型包尚未声明。
const checksumOptions: OSS.PutObjectOptions & { disabledMD5: boolean } = {
  disabledMD5: false,
};

function deletionNames(names: readonly string[], prefix: string) {
  if (!Array.isArray(names) || names.length > 256 || new Set(names).size !== names.length)
    throw new Error("REPLICA_DELETE_INVALID");
  for (const name of prefix ? [prefix, ...names] : names) {
    if (
      typeof name !== "string" ||
      !name ||
      name.length > 4096 ||
      /[\\:%?#\u0000-\u001f\u007f]/.test(name) ||
      name.split("/").some(part => !part || part === "." || part === "..")
    )
      throw new Error("REPLICA_DELETE_INVALID");
  }
  return [...names];
}

type Translate = (key: keyof typeof zhCN) => string;

interface Config {
  accessKeyId: string;
  accessKeySecret: string;
  bucket: string;
  region: string;
  path: string;
}
function parse(value: JsonValue): Config {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("OSS配置无效");
  const text = (key: string) => {
    const field = value[key];
    if (typeof field !== "string" || !field) throw new Error("请填写OSS凭据、桶和区域");
    return field;
  };
  return {
    accessKeyId: text("accessKeyId"),
    accessKeySecret: text("accessKeySecret"),
    bucket: text("bucket"),
    region: text("region"),
    path: typeof value.path === "string" ? value.path : "/",
  };
}

export class OssSyncProvider implements SyncProvider {
  private readonly client: OSS;
  private readonly prefix: string;
  private versionCheck?: Promise<void>;
  private verifiedAt?: number;
  constructor(
    private readonly config: Config,
    private readonly fetch: typeof globalThis.fetch,
    private readonly t: Translate = key => zhCN[key]
  ) {
    const options = {
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      bucket: config.bucket,
      region: config.region,
      authorizationV4: true,
      secure: true,
      urllib: createTransport(fetch),
    };
    this.client = new OSS(options);
    this.prefix = (config.path || "/").replace(/^\/+|\/+$/g, "");
  }
  private key(name: string) {
    return [this.prefix, name.replace(/^\/+/, "")].filter(Boolean).join("/");
  }
  private signedUrl(name: string, method: "GET" | "HEAD" | "DELETE") {
    // SDK支持HEAD签名，但当前类型声明的HTTPMethods漏掉了HEAD。
    const sign = this.client.signatureUrlV4 as (
      method: "GET" | "HEAD" | "DELETE",
      expires: number,
      request: undefined,
      name: string
    ) => Promise<string>;
    return sign.call(this.client, method, 300, undefined, this.key(name));
  }
  async uploadFile(name: string, content: Uint8Array): Promise<boolean> {
    try {
      const result = await this.client.put(this.key(name), new Blob([new Uint8Array(content)]), {
        timeout: 5 * 60 * 1000,
        ...checksumOptions,
        headers: {
          "x-oss-storage-class": "Standard",
          "x-oss-object-acl": "private",
        },
      });
      return result.res.status === 200;
    } catch {
      return false;
    }
  }
  async checkVersioning() {
    const client = this.client as OSS & {
      getBucketVersioning(bucket: string): Promise<{ versionStatus?: string }>;
    };
    let versionStatus: string | undefined;
    try {
      ({ versionStatus } = await client.getBucketVersioning(this.config.bucket));
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      const status = error && typeof error === "object" ? Reflect.get(error, "status") : undefined;
      if (status === 403)
        throw new Error(
          "REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: REPLICA_HTTP_403: " +
            this.t("versioning.permission")
        );
      if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 600)
        throw new Error("REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: REPLICA_HTTP_" + status);
      throw new Error("REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: " + this.t("versioning.unknown"));
    }
    // 只有从未启用版本控制的桶才会执行防覆盖条件。
    if (versionStatus === "Enabled" || versionStatus === "Suspended")
      throw new Error(
        "REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: REPLICA_CONFIGURATION_INCOMPATIBLE: " +
          this.t("versioning.incompatible")
      );
    if (versionStatus !== undefined && versionStatus !== "")
      throw new Error("REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: " + this.t("versioning.unknown"));
  }
  async createFileIfAbsent(name: string, content: Uint8Array): Promise<boolean> {
    const now = Date.now();
    if (this.verifiedAt === undefined || now < this.verifiedAt || now - this.verifiedAt >= 60_000) {
      this.verifiedAt = undefined;
      this.versionCheck ??= this.checkVersioning()
        .then(() => {
          this.verifiedAt = Date.now();
        })
        .finally(() => {
          this.versionCheck = undefined;
        });
      await this.versionCheck;
    }
    await this.client.put(this.key(name), new Blob([new Uint8Array(content)]), {
      ...checksumOptions,
      headers: { "x-oss-forbid-overwrite": "true" },
    });
    return true;
  }
  private async remove(name: string) {
    const response = await this.fetch(await this.signedUrl(name, "DELETE"), {
      method: "DELETE",
      signal: AbortSignal.timeout(60000),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 403) throw new Error("REPLICA_DELETE_FORBIDDEN");
    if (!response.ok && response.status !== 404) throw new Error("OSS删除失败：" + response.status);
  }
  async deleteObjects(names: readonly string[]) {
    const deleted = deletionNames(names, this.prefix);
    for (let offset = 0; offset < deleted.length; offset += 4) {
      const batch = await Promise.allSettled(
        deleted.slice(offset, offset + 4).map(name => this.remove(name))
      );
      const errors = batch.filter(result => result.status === "rejected");
      if (errors.length)
        throw (
          errors.find(item => item.reason?.message === "REPLICA_DELETE_FORBIDDEN") ?? errors[0]
        ).reason;
    }
    return { deleted };
  }
  async downloadFile(name: string): Promise<Uint8Array> {
    const response = await this.fetch(await this.signedUrl(name, "GET"), {
      signal: AbortSignal.timeout(5 * 60 * 1000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw Object.assign(new Error("OSS读取失败：" + response.status), {
        status: response.status,
      });
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  async fileExists(name: string): Promise<boolean> {
    const response = await this.fetch(await this.signedUrl(name, "HEAD"), {
      method: "HEAD",
      signal: AbortSignal.timeout(60000),
    });
    if (response.status === 404) return false;
    if (!response.ok)
      throw Object.assign(new Error("OSS对象检查失败：" + response.status), {
        status: response.status,
      });
    return true;
  }
  async listFiles(prefix?: string): Promise<RemoteFileInfo[]> {
    const root = this.prefix ? this.prefix + "/" : "";
    const fullPrefix = root + (prefix ?? "").replace(/^\/+/, "");
    const seen = new Set<string>();
    const files: RemoteFileInfo[] = [];
    let marker: string | undefined;
    do {
      const page = await this.client.list(
        {
          ...(fullPrefix ? { prefix: fullPrefix } : {}),
          ...(marker ? { marker } : {}),
          "max-keys": 1000,
        },
        {}
      );
      for (const object of page.objects ?? []) {
        if (!object.name || object.name.endsWith("/")) continue;
        if (!object.name.startsWith(fullPrefix) || object.name === root) continue;
        const relative = object.name.slice(root.length);
        files.push({
          name: relative.split("/").pop() || relative,
          path: relative,
          size: object.size || 0,
          lastModified: object.lastModified ? new Date(object.lastModified).getTime() : undefined,
        });
      }
      marker = page.isTruncated ? page.nextMarker : undefined;
      if (page.isTruncated && (!marker || seen.has(marker))) throw new Error("SYNC_LIST_INVALID");
      if (marker) seen.add(marker);
    } while (marker);
    return files;
  }
}

export function createOssSyncProvider(
  config: JsonValue,
  fetch: typeof globalThis.fetch,
  t?: Translate
) {
  return new OssSyncProvider(parse(config), fetch, t);
}
