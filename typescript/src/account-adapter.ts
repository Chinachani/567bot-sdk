import { once, type EventEmitter } from "node:events";
import { status } from "@grpc/grpc-js";
import type { AdapterHandlers } from "./generated/bot567/v2/Adapter.js";
import type { Conversation } from "./generated/bot567/v2/Conversation.js";
import type { Delivery__Output as Delivery } from "./generated/bot567/v2/Delivery.js";
import type { ImageRequest__Output as ImageRequest } from "./generated/bot567/v2/ImageRequest.js";
import type { Incoming } from "./generated/bot567/v2/Incoming.js";
import type { MediaHeader__Output as MediaHeader } from "./generated/bot567/v2/MediaHeader.js";
import type { Receipt } from "./generated/bot567/v2/Receipt.js";
import { receiveMedia } from "./receive-media.js";

type Result<T> = T | Promise<T>;
type ImageCall = Parameters<AdapterHandlers["ReadImage"]>[0];
type Connection = { id: string; media: boolean; lifetime: AbortController };
type Grant = {
  connection: Connection;
  request: ImageRequest;
  expires: number;
  read: boolean;
  echo: boolean;
};

export interface AccountAdapterOptions {
  platform: string;
  botId: string;
  /** Await each emit in order. Emit LINK_OFFLINE on disconnect and stop on abort. */
  watch(emit: (event: Incoming) => Promise<void>, signal: AbortSignal): Promise<void>;
  /** Verify the live transport and destination. This may run more than once. */
  authorize(route: Delivery, signal: AbortSignal): Result<boolean>;
  /** Never switch to a replacement connection or retry an uncertain delivery. */
  send(route: Delivery, signal: AbortSignal): Result<Receipt>;
  sendMedia?(route: Delivery, media: { header: MediaHeader; data: Buffer }, signal: AbortSignal): Result<Receipt>;
  readImage?(request: ImageRequest, signal: AbortSignal): Result<Uint8Array>;
}

function id(value: unknown): value is string {
  return typeof value === "string" && !!value && Buffer.byteLength(value) <= 192 &&
    !/[\p{White_Space}\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length <= 8192 && /\P{White_Space}/u.test(value) &&
    !/\p{Cs}/u.test(value) && [...value].length <= 4096;
}

function room(c: Conversation | null | undefined): c is Conversation & { id: string; scene: "GROUP" | "PRIVATE" } {
  return !!c && (c.scene === "GROUP" || c.scene === "PRIVATE") && id(c.id) &&
    (c.topic_id === undefined || c.topic_id === "" || id(c.topic_id));
}

function sameRoom(a: Conversation | null, b: Conversation | null) {
  return !!a && !!b && a.scene === b.scene && a.id === b.id && (a.topic_id ?? "") === (b.topic_id ?? "");
}

function eventValid(e: Incoming) {
  if (!room(e.conversation) || !id(e.event_id) || !id(e.sender_id) || !id(e.connection_id) ||
      (e.conversation.scene === "PRIVATE" && e.conversation.id !== e.sender_id) ||
      (e.reply_to !== undefined && e.reply_to !== "" && !id(e.reply_to)) ||
      e.message_context != null || e.source_reference) return false;
  if (e.text !== undefined) {
    return text(e.text) && e.callback_token === undefined && (!e.content || e.content === "text") &&
      (e.image_ref === undefined || e.image_ref === "" || id(e.image_ref));
  }
  return id(e.callback_token) && (!e.content || e.content === "callback_token") && !e.image_ref;
}

function bind(call: EventEmitter & { cancelled: boolean }, parent: AbortSignal, expires?: number) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const signal = AbortSignal.any([controller.signal, parent]);
  const timer = expires === undefined ? undefined : setTimeout(cancel, Math.ceil(expires - performance.now()));
  if (call.cancelled) cancel();
  else call.once("cancelled", cancel);
  return {
    signal,
    active: () => !signal.aborted && !call.cancelled && (expires === undefined || performance.now() < expires),
    close() {
      call.off("cancelled", cancel);
      clearTimeout(timer);
      cancel();
    },
  };
}

export function accountHandlers(
  options: AccountAdapterOptions, lifetime: AbortSignal,
  serialize: (event: Incoming) => Buffer,
  sendImage: (call: ImageCall, data: Buffer, signal: AbortSignal, valid: () => boolean) => Promise<void>,
): AdapterHandlers {
  const { platform, botId, watch, authorize, send, sendMedia, readImage } = options;
  if (!id(platform) || !id(botId) || [watch, authorize, send].some(fn => typeof fn !== "function") ||
      [readImage, sendMedia].some(fn => fn !== undefined && typeof fn !== "function")) {
    throw new Error("Invalid adapter configuration");
  }
  const account = { platform, bot_id: botId };
  const matches = (a: Delivery["account"]) => a?.platform === platform && a.bot_id === botId;
  const grants = new Map<string, Grant>();
  let watching = false, uploading = false, reading = false;
  let connection: Connection | undefined;

  function disconnect() {
    const previous = connection;
    connection = undefined;
    previous?.lifetime.abort();
  }

  function issue(c: Connection, event: Incoming) {
    const now = performance.now();
    const { conversation, image_ref, sender_id, event_id } = event;
    if (!room(conversation) || !image_ref || !event_id || !sender_id) return false;
    // Spent grants survive reconnects until the original deadline.
    for (const [key, grant] of grants) {
      if (now >= grant.expires) grants.delete(key);
      else if (key === image_ref || (grant.request.event_id === event_id &&
               sameRoom(grant.request.conversation, conversation))) return false;
    }
    if (grants.size >= 256) return false;
    grants.set(image_ref, {
      connection: c, expires: now + 15000, read: !!event.image_read, echo: true,
      request: { account, connection_id: c.id, event_id, sender_id, image_ref,
        conversation: { scene: conversation.scene, id: conversation.id, topic_id: conversation.topic_id ?? "" } },
    });
    return true;
  }

  function valid(c: Connection, d: Delivery) {
    return c === connection && !c.lifetime.signal.aborted && matches(d.account) &&
      d.connection_id === c.id && room(d.conversation) && id(d.delivery_id);
  }

  function claim(c: Connection, d: Delivery, q?: ImageRequest) {
    const grant = grants.get(d.image_ref);
    if (!grant || c !== grant.connection || performance.now() >= grant.expires ||
        !sameRoom(grant.request.conversation, d.conversation)) return;
    if (q) {
      if (!grant.read || q.event_id !== grant.request.event_id || q.sender_id !== grant.request.sender_id) return;
      grant.read = false;
    } else {
      if (!grant.echo) return;
      grant.echo = false;
    }
    return grant;
  }

  async function allowed(c: Connection, d: Delivery, rpc: ReturnType<typeof bind>) {
    return valid(c, d) && rpc.active() && await authorize(structuredClone(d), rpc.signal) === true &&
      rpc.active() && c === connection;
  }

  const rejected: Receipt = { status: "REJECTED" };
  const failed = { code: status.INTERNAL, details: "Adapter delivery failed" };
  return {
    async Watch(call) {
      const fail = (code: status) => call.emit("error", { code, details: "Subscription unavailable" });
      if (!matches(call.request)) return fail(status.PERMISSION_DENIED);
      if (watching) return fail(status.ALREADY_EXISTS);
      const features = new Set(call.metadata.get("bot567-watch").flatMap(v =>
        typeof v === "string" ? v.split(",").map(f => f.trim()) : []));
      const media = !!sendMedia && features.has("message.media_stream");
      const images = features.has("message.image_reply");
      const read = images && !!readImage && features.has("message.image_input.v1");
      const sub = bind(call, lifetime);
      if (!sub.active()) {
        sub.close();
        return fail(status.CANCELLED);
      }
      watching = true;
      sub.signal.addEventListener("abort", disconnect, { once: true });
      let pending = false;
      try {
        await watch(async input => {
          try {
            sub.signal.throwIfAborted();
            if (pending) throw new Error("Concurrent emit");
            pending = true;
            const event = structuredClone(input);
            if (event.link !== undefined) {
              if ((event.link !== "LINK_ONLINE" && event.link !== "LINK_OFFLINE") ||
                  Object.keys(event).some(k => k !== "link" && !(k === "content" && event.content === "link"))) {
                throw new Error("Invalid link");
              }
              if (event.link === "LINK_OFFLINE") disconnect();
              if (!features.has("account.link.v1")) return;
            } else {
              if (!eventValid(event) || !event.connection_id) throw new Error("Invalid event");
              event.media_stream = media;
              event.image_read = read && event.text !== undefined;
              if (serialize(event).length > 16384) throw new Error("Event too large");
              if (connection?.id !== event.connection_id) {
                disconnect();
                connection = { id: event.connection_id, lifetime: new AbortController(), media };
              }
              if (event.image_ref && (!images || !issue(connection, event))) return;
            }
            if (!call.write(event)) await once(call, "drain", { signal: sub.signal });
          } catch {
            sub.close();
            throw new Error("Adapter event unavailable");
          } finally {
            pending = false;
          }
        }, sub.signal);
        sub.signal.throwIfAborted();
        call.end();
      } catch {
        if (!call.cancelled) fail(status.INTERNAL);
      } finally {
        sub.close();
        watching = false;
      }
    },
    async Send(call, done) {
      const c = connection, d = call.request;
      if (call.cancelled || !c || !valid(c, d) ||
          (d.image_ref ? !!d.plain_text || !id(d.image_ref) : !text(d.plain_text))) return done(null, rejected);
      const grant = d.image_ref ? claim(c, d) : undefined;
      if (d.image_ref && !grant) return done(null, rejected);
      const rpc = bind(call, c.lifetime.signal, grant?.expires);
      try {
        if (!await allowed(c, d, rpc) || !rpc.active()) return done(null, rejected);
        const receipt = await send(d, rpc.signal);
        if (!receipt) throw new Error("Missing receipt");
        if (!call.cancelled) done(null, receipt);
      } catch {
        if (!call.cancelled) done(failed);
      } finally {
        rpc.close();
      }
    },
    async SendMedia(call, done) {
      if (!sendMedia) return done({ code: status.UNIMPLEMENTED, details: "Media unavailable" });
      const c = connection;
      if (!c?.media || uploading || call.cancelled) return done(null, rejected);
      uploading = true;
      const rpc = bind(call, c.lifetime.signal);
      let sending = false;
      try {
        const { route, header, data } = await receiveMedia(call, {
          maxBytes: 8_000_000,
          allowRoute: d => allowed(c, d, rpc),
          allowHeader: h => ["image/png", "image/jpeg", "video/mp4"].includes(h.mime),
        }, rpc.signal);
        if (!rpc.active()) return done(null, rejected);
        sending = true;
        const receipt = await sendMedia(route, { header, data }, rpc.signal);
        if (!receipt) throw new Error("Missing receipt");
        if (!call.cancelled) done(null, receipt);
      } catch {
        if (!call.cancelled) {
          if (sending) done(failed);
          else done(null, rejected);
        }
      } finally {
        rpc.close();
        uploading = false;
      }
    },
    async ReadImage(call) {
      const fail = (code: status) => call.emit("error", { code, details: "Image unavailable" });
      if (!readImage) return fail(status.UNIMPLEMENTED);
      if (reading) return fail(status.RESOURCE_EXHAUSTED);
      const c = connection, q = call.request;
      const d: Delivery = { account: q.account, conversation: q.conversation, connection_id: q.connection_id,
        delivery_id: q.event_id, image_ref: q.image_ref, plain_text: "" };
      if (call.cancelled || !c || !valid(c, d)) return fail(status.PERMISSION_DENIED);
      const grant = claim(c, d, q);
      if (!grant) return fail(status.PERMISSION_DENIED);
      reading = true;
      const rpc = bind(call, c.lifetime.signal, grant.expires);
      try {
        if (!await allowed(c, d, rpc) || !rpc.active()) return fail(status.PERMISSION_DENIED);
        const bytes = await readImage(structuredClone(grant.request), rpc.signal);
        if (!(bytes instanceof Uint8Array) || bytes.length > 4 << 20) return fail(status.UNAVAILABLE);
        const copy = Buffer.from(bytes);
        if (!await allowed(c, d, rpc) || !rpc.active()) return fail(status.PERMISSION_DENIED);
        await sendImage(call, copy, rpc.signal, rpc.active);
      } catch {
        if (!call.cancelled) fail(status.UNAVAILABLE);
      } finally {
        rpc.close();
        reading = false;
      }
    },
  };
}
