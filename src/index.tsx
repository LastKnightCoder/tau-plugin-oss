import { messages } from "./i18n";
import { form } from "./form";
import { definePlugin } from "@tau/plugins";
import type { JsonValue } from "@tau/plugins/sync";
import { createOssSyncProvider } from "./sync";

declare const __PLUGIN_META__: { id: string; name: string; version: string };

export default definePlugin({
  ...__PLUGIN_META__,
  i18n: messages,
  create: () => ({
    activate(context) {
      const create = (config: JsonValue, sessionFetch = context.fetch) =>
        createOssSyncProvider(config, sessionFetch, context.i18n.t);
      context.sync.register({
        ...{
          background: "scoped-fetch-v1" as const,
          preflightReplica: (config: JsonValue, fetch: typeof globalThis.fetch) =>
            create(config, fetch).checkVersioning(),
        },
        id: context.pluginId,
        name: "阿里云 OSS",
        create,
      });
      context.settings.register({ id: "sync", title: "阿里云 OSS", target: "sync", form });
    },
  }),
});
