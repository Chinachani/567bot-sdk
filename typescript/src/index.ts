import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { dirname, isAbsolute, resolve } from "node:path";
import * as grpc from "@grpc/grpc-js";
import { loadFileDescriptorSetFromBuffer } from "@grpc/proto-loader";
import { shutdown } from "./shutdown.js";
import { chunkSize } from "./receive-media.js";
import { accountHandlers, type AccountAdapterOptions } from "./account-adapter.js";
import { imageSourceHeader } from "./image-source.js";
import { validatePhotoActions } from "./photo-actions.js";
import type { PhotoActions } from "./generated/bot567/v2/PhotoActions.js";
import type { ProtoGrpcType } from "./generated/runtime.js";
import type { AdapterHandlers } from "./generated/bot567/v2/Adapter.js";
import type { PluginHandlers } from "./generated/bot567/v2/Plugin.js";
import type { Event__Output as Event } from "./generated/bot567/v2/Event.js";
import type { Block } from "./generated/bot567/v2/Block.js";
import { _bot567_v2_Button_Style as ButtonStyle, type Button } from "./generated/bot567/v2/Button.js";
import type { Message } from "./generated/bot567/v2/Message.js";
import type { ReplyFrame } from "./generated/bot567/v2/ReplyFrame.js";
import type { Cell } from "./generated/bot567/v2/Cell.js";

export type { AccountAdapterOptions, AdapterHandlers, Block, Button, Cell, Event, Message, PhotoActions };
export { photoActions, type PhotoActionOptions } from "./photo-actions.js";
export type { CellAction } from "./generated/bot567/v2/CellAction.js";
export { ButtonStyle };
export { readImageInput, type ImageInput } from "./image-input.js";
export type { MessageContext__Output as MessageContext } from "./generated/bot567/v2/MessageContext.js";
export { receiveMedia, type MediaPolicy } from "./receive-media.js";
export type { MediaHeader__Output as MediaHeader } from "./generated/bot567/v2/MediaHeader.js";
export type { Incoming } from "./generated/bot567/v2/Incoming.js";
export type { ImageRequest__Output as ImageRequest } from "./generated/bot567/v2/ImageRequest.js";
export type { Receipt } from "./generated/bot567/v2/Receipt.js";
export type { Delivery__Output as Delivery } from "./generated/bot567/v2/Delivery.js";

const descriptor = readFileSync(new URL("./runtime.bin", import.meta.url));
const schema = loadFileDescriptorSetFromBuffer(descriptor, {
  keepCase: true, oneofs: true, defaults: true, enums: String, longs: String,
});
const v2 = (grpc.loadPackageDefinition(schema) as unknown as ProtoGrpcType).bot567.v2;

export const heading = (text: string): Block => ({ heading: text });
export const paragraph = (text: string): Block => ({ paragraph: text });
export const prefill = (label: string, command: string): Cell => ({ text: label, prefill: command });
export const message = (...blocks: Block[]): Message => ({ blocks });
export const quoteSource = (...blocks: Block[]): Message => ({ blocks, quote_source: true });

export interface ActionOptions {
  prompt?: string;
  separateReply?: boolean;
}

/** Request a sender-bound plugin command, optionally after one quoted reply. */
export function action(label: string, command: string, options: ActionOptions = {}): Cell {
  const { prompt = "", separateReply = false } = options;
  if (!command || command !== command.trimEnd()) {
    throw new Error("Action command must be nonempty without trailing whitespace");
  }
  if (prompt && separateReply) {
    throw new Error("prompt and separateReply are mutually exclusive");
  }
  return { text: label, action: { command, prompt, separate_reply: separateReply } };
}

export function withPrivateState(event: Event, reply: Message, data: Uint8Array): Message {
  if (!event.private_state || reply.private_update || data.byteLength > 4096) {
    throw new Error("Private update unavailable or invalid");
  }
  return { ...reply, private_update: { revision: event.private_state.revision, data: Buffer.from(data) } };
}

export function replyImage(event: Event): Message {
  if (!event.image_handle) throw new Error("No image handle for this command");
  return message({ reply_image: event.image_handle });
}

export function card(title: string, body = "", options: {
  fields?: [label: string, value: string][];
  collapsed?: boolean;
  resourceKey?: string;
} = {}): Block {
  const { resourceKey } = options;
  if (resourceKey && !/^[a-z][a-z0-9_.-]{0,63}$/.test(resourceKey)) {
    throw new Error("Invalid card resourceKey");
  }
  const fields = (options.fields ?? []).map(([label, value]) => ({ label, value }));
  const card = { title, body, fields, collapsed: options.collapsed ?? false };
  return { card: resourceKey ? { ...card, resource_key: resourceKey } : card };
}

export function itemList(items: (string | Cell)[], ordered = false): Block {
  return { item_list: { items: items.map(c => typeof c === "string" ? { text: c } : c), ordered } };
}

export function table(columns: string[], rows: (string | Cell)[][]): Block {
  return {
    table: {
      columns,
      rows: rows.map(row => {
        if (row.length !== columns.length) throw new Error("Column count mismatch");
        return { cells: row.map(cell => typeof cell === "string" ? { text: cell } : cell) };
      }),
    },
  };
}

export interface ButtonOptions {
  choiceGroup?: number;
  style?: keyof typeof ButtonStyle;
  visitedLabel?: string;
  confirmPrompt?: string;
  confirmText?: string;
  cancelText?: string;
}

const promptURL = /(\/\/|www\.|(?:^|[^a-z0-9+.-])(?:https?|ftp|mailto|tel|data|javascript):)\S/i;
const promptDomain = /(^|[^a-z0-9_-])[a-z0-9]([a-z0-9-]*[a-z0-9])?\.[a-z]{2,}($|[^a-z0-9_-])/i;

export function button(label: string, handler: string, options: ButtonOptions = {}): Button {
  const {
    choiceGroup = 0, style = ButtonStyle.DEFAULT, visitedLabel = "",
    confirmPrompt = "", confirmText = "", cancelText = "",
  } = options;
  if (!Number.isInteger(choiceGroup) || choiceGroup < 0 || choiceGroup > 255) {
    throw new Error("choiceGroup must be an integer from 0 to 255");
  }
  if (!Object.hasOwn(ButtonStyle, style)) throw new Error("Invalid button style");
  if ([...visitedLabel].length > 10) throw new Error("visitedLabel exceeds 10 characters");
  if (!confirmPrompt && (confirmText || cancelText)) {
    throw new Error("confirmText and cancelText require confirmPrompt");
  }
  if ([...confirmPrompt].length > 40 || promptURL.test(confirmPrompt) || promptDomain.test(confirmPrompt)) {
    throw new Error("confirmPrompt must be at most 40 characters without URLs or bare domains");
  }
  if ([...confirmText].length > 4 || [...cancelText].length > 4) {
    throw new Error("confirmText and cancelText must each be at most 4 characters");
  }
  return {
    label, handler, choice_group: choiceGroup, style, visited_label: visitedLabel,
    confirm_prompt: confirmPrompt, confirm_text: confirmText, cancel_text: cancelText,
  };
}

export function buttons(...items: ([label: string, handler: string] | Button)[]): Block {
  const entries = items.map(item =>
    Array.isArray(item) ? { label: item[0], handler: item[1] } : item
  );
  return { buttons: { items: entries } };
}

export interface Media {
  name: string;
  mime: string;
  size: number;
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  actions?: PhotoActions;
}

export function media(name: string, mime: string, data: Uint8Array, actions?: PhotoActions): Media {
  const result: Media = { name, mime, size: data.byteLength, source: [data] };
  if (actions !== undefined) result.actions = actions;
  return result;
}

// Transport framing only. Claim a scoped reference before reading any bytes.
// The adapter must abort signal on lost subscription, connection or authority.
export async function sendImageSource(
  call: Parameters<AdapterHandlers["ReadImage"]>[0], data: Uint8Array, signal: AbortSignal,
): Promise<void> {
  if (!data.length || data.length > 4 << 20 || call.cancelled) throw new Error("Image unavailable");
  signal.throwIfAborted();
  await writeImage(call, Buffer.from(data), signal, () => true);
}

async function writeImage(
  call: Parameters<AdapterHandlers["ReadImage"]>[0], bytes: Buffer, signal: AbortSignal, valid: () => boolean,
) {
  const header = imageSourceHeader(bytes);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const active = AbortSignal.any([signal, controller.signal]);
  call.once("cancelled", cancel);
  try {
    const write = async (frame: ReplyFrame) => {
      active.throwIfAborted();
      if (!valid() || call.cancelled) throw new Error("Image expired");
      if (!call.write(frame)) await once(call, "drain", { signal: active });
    };
    await write({ media: header });
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      await write({ chunk: bytes.subarray(offset, offset + chunkSize) });
    }
    await write({ sha256: createHash("sha256").update(bytes).digest() });
    active.throwIfAborted();
    if (!valid() || call.cancelled) throw new Error("Image expired");
    call.end();
  } finally {
    call.off("cancelled", cancel);
  }
}

async function sendFrames(
  call: grpc.ServerWritableStream<Event, ReplyFrame>, reply: Message | Media, signal: AbortSignal,
  commands: readonly string[], allowPhoto: boolean, limits: Event["media_limits"],
) {
  const write = async (frame: ReplyFrame) => {
    signal.throwIfAborted();
    if (!call.write(frame)) await once(call, "drain", { signal });
  };
  if (!("source" in reply)) {
    await write({ message: reply });
    return;
  }
  const { name, mime, size, source, actions } = reply;
  if (!Number.isSafeInteger(size) || size <= 0 ||
      !limits.some(l => l.mime === mime && size <= (l.max_bytes ?? 0))) {
    throw new Error("Unsupported media");
  }
  const header = { name, mime, size };
  if (actions === undefined) {
    await write({ media: header });
  } else {
    if (!allowPhoto || (mime !== "image/png" && mime !== "image/jpeg")) {
      throw new Error("Photo actions unavailable");
    }
    validatePhotoActions(actions, commands);
    await write({ photo: { media: header, actions } });
  }
  const hash = createHash("sha256");
  let chunk = Buffer.alloc(Math.min(size, chunkSize)), used = 0, left = size;
  for await (const data of source) {
    signal.throwIfAborted();
    if (!data.length || data.length > left) throw new Error("Invalid length");
    for (let at = 0; at < data.length;) {
      const count = Math.min(data.length - at, chunk.length - used);
      chunk.set(data.subarray(at, at + count), used);
      used += count;
      at += count;
      left -= count;
      if (used === chunk.length) {
        hash.update(chunk);
        await write({ chunk });
        chunk = Buffer.alloc(Math.min(left, chunkSize));
        used = 0;
      }
    }
  }
  if (left !== 0) throw new Error("Invalid length");
  await write({ sha256: hash.digest() });
}

export interface PluginOptions {
  id: string;
  commands: readonly string[];
  handlers: readonly string[];
  requiredFeatures?: readonly string[];
  handle: (event: Event, signal: AbortSignal) => Message | Media | Promise<Message | Media>;
}

function checkSocket(path: string) {
  const parent = dirname(path);
  const info = lstatSync(parent);
  if (!isAbsolute(path) || resolve(path) !== path || /[?#%\0]/.test(path) ||
      Buffer.byteLength(path) > 107 || realpathSync(parent) !== parent ||
      !info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.() ||
      lstatSync(path, { throwIfNoEntry: false })) {
    throw new Error("Use a new socket in a private directory");
  }
}

async function listen(path: string, server: grpc.Server, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  checkSocket(path);
  // The socket itself is local to a private directory. Never bind a TCP port.
  await new Promise<void>((ready, reject) => {
    server.bindAsync(`unix://${path}`, grpc.ServerCredentials.createInsecure(), error => {
      if (error) {
        server.forceShutdown();
        reject(new Error("Cannot bind worker socket"));
      } else {
        ready();
      }
    });
  });
  await new Promise<void>(resolve => {
    const close = () => resolve(shutdown(server));
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
  });
}

function localServer() {
  return new grpc.Server({
    "grpc.max_receive_message_length": 65536,
    "grpc.max_send_message_length": 65536,
    "grpc.max_concurrent_streams": 16,
  });
}

export async function servePlugin(path: string, options: PluginOptions, signal: AbortSignal): Promise<void> {
  const server = localServer();
  const { id, handle } = options;
  const commands = [...options.commands];
  const handlers = [...options.handlers];
  const required_features = [...(options.requiredFeatures ?? [])];
  let active = 0;
  function allowed(event: Event) {
    const command = event.text?.split(" ", 1)[0];
    return event.content === "text" && command && commands.includes(command) && event.handler === undefined ||
      event.content === "handler" && event.handler && handlers.includes(event.handler) && event.text === undefined;
  }
  const implementation: PluginHandlers = {
    Handshake(call, done) {
      if (call.request.api_version !== 2 || required_features.some(f => !call.request.features.includes(f))) {
        done({ code: grpc.status.FAILED_PRECONDITION, details: "Unsupported API" });
        return;
      }
      done(null, { api_version: 2, plugin_id: id, commands, handlers, required_features });
    },
    async Handle(call, done) {
      const event = call.request;
      if (!allowed(event)) {
        done({ code: grpc.status.PERMISSION_DENIED, details: "Unregistered operation" });
        return;
      }
      if (active >= 16 || signal.aborted) {
        done({ code: grpc.status.RESOURCE_EXHAUSTED, details: "Worker busy" });
        return;
      }
      active++;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      call.once("cancelled", cancel);
      const request = AbortSignal.any([signal, controller.signal]);
      try {
        if (call.cancelled) return;
        const response = await handle(event, request);
        if (!call.cancelled) {
          if (request.aborted) done({ code: grpc.status.CANCELLED, details: "Cancelled" });
          else if ("source" in response) done({ code: grpc.status.FAILED_PRECONDITION, details: "Media unavailable" });
          else done(null, response);
        }
      } catch {
        if (!call.cancelled) done({ code: grpc.status.INTERNAL, details: "Plugin operation failed" });
      } finally {
        call.off("cancelled", cancel);
        active--;
      }
    },
    async HandleStream(call) {
      const fail = (code: grpc.status) => call.emit("error", { code, details: "Stream unavailable" });
      if (!allowed(call.request) || !call.request.media_limits.length) {
        fail(grpc.status.PERMISSION_DENIED);
        return;
      }
      if (active >= 16 || signal.aborted) {
        fail(grpc.status.RESOURCE_EXHAUSTED);
        return;
      }
      active++;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      call.once("cancelled", cancel);
      const request = AbortSignal.any([signal, controller.signal]);
      try {
        if (call.cancelled) return;
        const allowPhoto = call.request.photo_actions;
        const limits = call.request.media_limits.map(limit => ({ ...limit }));
        const reply = await handle(call.request, request);
        await sendFrames(call, reply, request, commands, allowPhoto, limits);
        if (!call.cancelled) call.end();
      } catch {
        if (!call.cancelled) fail(grpc.status.INTERNAL);
      } finally {
        call.off("cancelled", cancel);
        active--;
      }
    },
  };
  server.addService(v2.Plugin.service, implementation);
  await listen(path, server, signal);
}

/** Serve one account with connection-bound delivery and single-use image references. */
export async function serveAccountAdapter(path: string, options: AccountAdapterOptions, signal: AbortSignal) {
  const handlers = accountHandlers(options, signal, v2.Adapter.service.Watch.responseSerialize, writeImage);
  await serveAdapter(path, handlers, signal);
}

// Adapter implementations are separately trusted and receive no plugin RPCs.
export async function serveAdapter(path: string, handlers: Pick<AdapterHandlers, "Watch" | "Send"> & Partial<Pick<AdapterHandlers, "SendMedia" | "ReadImage">>, signal: AbortSignal): Promise<void> {
  const server = localServer();
  const { SendMedia } = v2.Adapter.service;
  server.addService({
    ...v2.Adapter.service,
    SendMedia: {
      ...SendMedia,
      requestDeserialize(bytes: Buffer) {
        try {
          const frame = SendMedia.requestDeserialize(bytes);
          // proto-loader discards unknown fields. A valid header has all three
          // fields populated, so re-encoding preserves length in any field order.
          if (frame.media && SendMedia.requestSerialize({ media: frame.media }).length !== bytes.length) {
            return {};
          }
          return frame;
        } catch {
          // Treat malformed protobuf as an invalid frame, including after the digest.
          return {};
        }
      },
    },
  }, handlers);
  await listen(path, server, signal);
}
