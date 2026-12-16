import { createHash } from "node:crypto";
import type { AdapterHandlers } from "./generated/bot567/v2/Adapter.js";
import type { Delivery__Output as Delivery } from "./generated/bot567/v2/Delivery.js";
import type { MediaHeader__Output as MediaHeader } from "./generated/bot567/v2/MediaHeader.js";
import type { ReplyFrame__Output as Frame } from "./generated/bot567/v2/ReplyFrame.js";

export const chunkSize = 32768;
const mimeByExtension = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"],
  ["mp4", "video/mp4"], ["pdf", "application/pdf"], ["txt", "text/plain"],
]);
const safeName = /^[\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,63}\.([a-z]+)$/u;
const activeByAccount = new Map<string, number>();
type MediaCall = Parameters<AdapterHandlers["SendMedia"]>[0];

export interface MediaPolicy {
  /** Per-file memory budget in bytes. Only two simultaneous receives per account. */
  maxBytes: number;
  /** Check the account, session and destination both before reading and at EOF. */
  allowRoute(route: Delivery): boolean | Promise<boolean>;
  /** Restrict the supported names, formats and per-format sizes before allocation. */
  allowHeader(header: MediaHeader): boolean;
}

function validHeader(header: MediaHeader, policy: MediaPolicy) {
  const { name, mime, size } = header;
  if (Object.keys(header).length !== 3 || Buffer.byteLength(name) > 128 ||
      !Number.isInteger(size) || size <= 0 || size > policy.maxBytes) return false;
  const extension = safeName.exec(name)?.[1];
  return extension !== undefined && mimeByExtension.get(extension) === mime &&
    policy.allowHeader(Object.freeze(header)) === true;
}

/** Keep the payload private until the digest, clean EOF and current route all pass. */
export async function receiveMedia(
  call: MediaCall, policy: MediaPolicy, signal?: AbortSignal,
): Promise<{ route: Delivery; header: MediaHeader; data: Buffer }> {
  const invalid = new Error("Invalid media stream");
  if (!Number.isInteger(policy.maxBytes) || policy.maxBytes <= 0 || policy.maxBytes > 0xffffffff) {
    throw invalid;
  }
  const checkCancelled = () => {
    signal?.throwIfAborted();
    if (call.cancelled) throw new DOMException("Cancelled", "AbortError");
  };
  checkCancelled();
  const cancel = () => call.destroy();
  call.once("cancelled", cancel);
  signal?.addEventListener("abort", cancel, { once: true });
  const frames = call.iterator({ destroyOnReturn: false });
  async function next(content: NonNullable<Frame["content"]>): Promise<Frame> {
    const { done, value } = await frames.next();
    checkCancelled();
    // proto-loader may retain multiple oneof members alongside the discriminator.
    if (done || value?.content !== content || Object.keys(value).length !== 2) throw invalid;
    return value;
  }

  let reservation: string | undefined;
  try {
    const { route } = await next("route");
    if (!route?.account?.platform || !route.account.bot_id || !route.conversation?.id ||
        !["PRIVATE", "GROUP"].includes(route.conversation.scene) ||
        !route.connection_id || !route.delivery_id || route.plain_text || route.image_ref ||
        await policy.allowRoute(route) !== true) throw invalid;
    checkCancelled();

    const key = JSON.stringify([route.account.platform, route.account.bot_id]);
    const count = activeByAccount.get(key) ?? 0;
    if (count >= 2) throw new Error("Too many media streams");
    activeByAccount.set(key, count + 1);
    reservation = key;

    const { media: header } = await next("media");
    if (!header || !validHeader(header, policy)) throw invalid;
    checkCancelled();
    const data = Buffer.alloc(header.size);
    const hash = createHash("sha256");
    for (let offset = 0; offset < data.length;) {
      const { chunk } = await next("chunk");
      if (!Buffer.isBuffer(chunk) || chunk.length !== Math.min(chunkSize, data.length - offset)) {
        throw invalid;
      }
      data.set(chunk, offset);
      hash.update(chunk);
      offset += chunk.length;
    }
    const { sha256 } = await next("sha256");
    if (!Buffer.isBuffer(sha256) || !hash.digest().equals(sha256)) throw invalid;
    if (!(await frames.next()).done || !call.readableEnded) throw invalid;
    checkCancelled();
    if (await policy.allowRoute(route) !== true) throw invalid;
    checkCancelled();
    return { route, header, data };
  } finally {
    if (reservation !== undefined) {
      const remaining = activeByAccount.get(reservation)! - 1;
      if (remaining) activeByAccount.set(reservation, remaining);
      else activeByAccount.delete(reservation);
    }
    call.off("cancelled", cancel);
    signal?.removeEventListener("abort", cancel);
    await frames.return?.();
    checkCancelled();
  }
}
