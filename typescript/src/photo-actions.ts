import type { Cell } from "./generated/bot567/v2/Cell.js";
import type { PhotoActions } from "./generated/bot567/v2/PhotoActions.js";

export interface PhotoActionOptions {
  caption?: string;
  /** One-based row-major prompt index. Zero disables direct replies to the photo. */
  replyAction?: number;
  actionTtlSeconds?: number;
}

function validLine(text: unknown, limit: number): text is string {
  return typeof text === "string" && text.trim() !== "" && [...text].length <= limit &&
    !/(?!\u200d)[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(text);
}

export function validatePhotoActions(actions: PhotoActions, commands?: readonly string[]): void {
  const { rows, caption = "", reply_action = 0, action_ttl_seconds = 0 } = actions;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 8) {
    throw new Error("Expected 1 to 8 photo action rows");
  }
  if (caption !== "" && !validLine(caption, 128)) throw new Error("Invalid photo caption");
  if (!Number.isInteger(action_ttl_seconds) || action_ttl_seconds < 0 || action_ttl_seconds > 300) {
    throw new Error("Invalid photo action lifetime");
  }
  let count = 0;
  for (const row of rows) {
    if (!Array.isArray(row?.cells) || row.cells.length < 1 || row.cells.length > 4) {
      throw new Error("Expected 1 to 4 actions per row");
    }
    for (const cell of row.cells) {
      count++;
      if (count > 24 || !cell?.action || (cell.prefill !== undefined && cell.prefill !== "") ||
          !validLine(cell.text, 32)) {
        throw new Error("Invalid photo action cell");
      }
      const { command, prompt = "", separate_reply = false } = cell.action;
      if (!validLine(command, prompt ? 254 : 256) || command.trim() !== command) {
        throw new Error("Invalid photo action command");
      }
      const [name] = command.split(" ", 1);
      if (commands && (!name || !commands.includes(name))) {
        throw new Error("Unregistered photo action command");
      }
      if (typeof separate_reply !== "boolean" || (prompt !== "" && (separate_reply || !validLine(prompt, 64)))) {
        throw new Error("Invalid photo action prompt");
      }
      if (count === reply_action && !prompt) throw new Error("replyAction must select a prompt");
    }
  }
  if (!Number.isInteger(reply_action) || reply_action < 0 || reply_action > count) {
    throw new Error("replyAction is out of range");
  }
}

export function photoActions(rows: readonly (readonly Cell[])[], options: PhotoActionOptions = {}): PhotoActions {
  const { caption = "", replyAction = 0, actionTtlSeconds = 0 } = options;
  const actions = {
    rows: rows.map(cells => ({ cells: [...cells] })),
    caption, reply_action: replyAction, action_ttl_seconds: actionTtlSeconds,
  };
  validatePhotoActions(actions);
  return actions;
}
